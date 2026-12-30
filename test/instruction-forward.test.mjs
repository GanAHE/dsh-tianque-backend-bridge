import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { instructionBlockOf, instructionBlocksOf } from '../lib/types/host/backend/adapter.js'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

const userMessage = (text, source = { kind: 'user' }) => ({
  id: 'm1',
  role: 'user',
  source,
  content: [{ type: 'text', text }],
})

const instructionMessage = (text) => userMessage(text, {
  kind: 'agent-instructions',
  form: 'instructions',
})

// ---- 纯函数：指令消息的挑选 ----

test('collects agent-instructions message texts', () => {
  const messages = [
    instructionMessage('# AGENTS.md\n- 用中文回答'),
    userMessage('hello'),
  ]
  assert.deepEqual(instructionBlocksOf(messages), ['# AGENTS.md\n- 用中文回答'])
})

test('ignores non-instruction sources and non-user roles', () => {
  const messages = [
    userMessage('plain'),
    userMessage('catalog', { kind: 'skill-catalog' }),
    userMessage('plugin notice', { kind: 'plugin', plugin: 'x' }),
    userMessage('invocation', { kind: 'skill-invocation' }),
    { id: 's1', role: 'system', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'system rules' }] },
  ]
  assert.deepEqual(instructionBlocksOf(messages), [])
})

test('deduplicates repeated instruction texts and drops empty ones', () => {
  const messages = [
    instructionMessage('RULES'),
    instructionMessage('RULES'),
    instructionMessage('   '),
  ]
  assert.deepEqual(instructionBlocksOf(messages), ['RULES'])
})

test('instructionBlockOf joins multiple blocks and returns undefined when empty', () => {
  assert.equal(instructionBlockOf([]), undefined)
  assert.equal(instructionBlockOf(['A', 'B']), 'A\n\nB')
})

// ---- adapter.stream 集成：指令进入 promptText，且只在内容变化时重发 ----

function makeFakeProvider () {
  const seen = { prompts: [] }
  const provider = {
    id: 'omp',
    seen,
    async listModels () { return [] },
    async createSession (options) { return { id: 'omp-1', backend: 'omp', model: options.model ?? '', planMode: false } },
    async resumeSession (options) { return { id: options.backendSessionId, backend: 'omp', model: options.model ?? '', planMode: false } },
    async * prompt (input) {
      seen.prompts.push(input.text)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'complete', stopReason: 'completed' }
    },
    async cancel () {},
    async setModel () {},
    async setThinking () {},
    async setPlanMode () {},
    async handlePermission () { return { kind: 'allow', scope: 'once' } },
    async getUsage () { return undefined },
    async getContextUsage () { return undefined },
    async dispose () {},
  }
  return provider
}

async function runStream (messages, storePath, fakeProvider) {
  const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: join(tmpdir(), 'dsh-bridge-test-cwd') }, deriveMessages: () => [] } }
  const ctx = {
    on () { return () => {} },
    get (name) { return name === 'agents' ? { get: id => (id === 'session-1' ? agent : undefined), list: () => [agent] } : undefined },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => fakeProvider })
  const store = new BackendSessionStore(storePath)
  const adapter = new BackendAdapter(ctx, registry, store, {})
  for await (const _chunk of adapter.stream({
    provider: 'tianque-omp',
    model: 'laptop/qwen',
    sessionId: 'session-1',
    messages,
    tools: undefined,
  })) { /* drain */ }
}

/** 同一适配器实例连续跑多轮（去重状态挂在适配器上，与真实运行一致）。 */
function makeHarness (storePath, fakeProvider) {
  let history = []
  const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: join(tmpdir(), 'dsh-bridge-test-cwd') }, deriveMessages: () => history } }
  const ctx = {
    on () { return () => {} },
    get (name) { return name === 'agents' ? { get: id => (id === 'session-1' ? agent : undefined), list: () => [agent] } : undefined },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => fakeProvider })
  const store = new BackendSessionStore(storePath)
  const adapter = new BackendAdapter(ctx, registry, store, {})
  return async (messages) => {
    history = messages
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages,
      tools: undefined,
    })) { /* drain */ }
  }
}

test('stream forwards DSH instructions to the backend prompt once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-instruction-test-'))
  try {
    const fake = makeFakeProvider()
    const run = makeHarness(join(dir, 'sessions.json'), fake)
    const messages = [
      instructionMessage('PROJECT RULE: always answer in Chinese'),
      userMessage('build it'),
    ]
    await run(messages)
    assert.equal(fake.seen.prompts.length, 1)
    assert.ok(fake.seen.prompts[0].includes('PROJECT RULE: always answer in Chinese'), 'instruction text reaches the backend')
    assert.ok(fake.seen.prompts[0].includes('build it'), 'user text is still present')
    assert.ok(
      fake.seen.prompts[0].indexOf('PROJECT RULE') < fake.seen.prompts[0].indexOf('build it'),
      'instructions are placed before the user turn',
    )

    // 第二步：同一条指令仍在历史里，不该重复发送。
    const nextStep = [
      ...messages,
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'response' }] },
    ]
    await run(nextStep)
    assert.equal(fake.seen.prompts.length, 2)
    assert.ok(!fake.seen.prompts[1].includes('PROJECT RULE'), 'unchanged instructions are not resent')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stream resends instructions only when their content changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-instruction-test-'))
  try {
    const fake = makeFakeProvider()
    const run = makeHarness(join(dir, 'sessions.json'), fake)
    await run([instructionMessage('RULE A'), userMessage('one')])
    assert.ok(fake.seen.prompts[0].includes('RULE A'))

    // 指令内容变化（AGENTS.md 被编辑）→ 必须重发。
    await run([instructionMessage('RULE B'), userMessage('two')])
    assert.equal(fake.seen.prompts.length, 2)
    assert.ok(fake.seen.prompts[1].includes('RULE B'), 'changed instructions are resent')
    assert.ok(!fake.seen.prompts[1].includes('RULE A'), 'stale instruction text is gone')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
