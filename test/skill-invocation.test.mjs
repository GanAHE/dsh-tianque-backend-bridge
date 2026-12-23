import test from 'node:test'
import assert from 'node:assert/strict'
import { skillInvocationsOf } from '../lib/types/host/backend/adapter.js'

const userMessage = (text, source = { kind: 'user' }) => ({
  id: 'm1',
  role: 'user',
  source,
  content: [{ type: 'text', text }],
})

test('collects skill-invocation message texts injected by the /skill gesture', () => {
  const messages = [
    userMessage('/my-skill do this'),
    userMessage('<skill_content name="my-skill">BODY</skill_content>', {
      kind: 'skill-invocation',
      name: 'my-skill',
      form: 'instructions',
    }),
  ]
  assert.deepEqual(skillInvocationsOf(messages), ['<skill_content name="my-skill">BODY</skill_content>'])
})

test('ignores plain user messages, skill-catalog and plugin-sourced messages', () => {
  const messages = [
    userMessage('hello'),
    userMessage('catalog', { kind: 'skill-catalog' }),
    userMessage('plugin notice', { kind: 'plugin', plugin: 'x' }),
  ]
  assert.deepEqual(skillInvocationsOf(messages), [])
})

test('deduplicates repeated invocations and preserves first-seen order', () => {
  const messages = [
    userMessage('A', { kind: 'skill-invocation', name: 'a' }),
    userMessage('B', { kind: 'skill-invocation', name: 'b' }),
    userMessage('A', { kind: 'skill-invocation', name: 'a' }),
  ]
  assert.deepEqual(skillInvocationsOf(messages), ['A', 'B'])
})

test('ignores invocations that precede the latest assistant message (already consumed)', () => {
  const messages = [
    userMessage('OLD BODY', { kind: 'skill-invocation', name: 'old' }),
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    userMessage('/new-skill'),
    userMessage('NEW BODY', { kind: 'skill-invocation', name: 'new' }),
  ]
  assert.deepEqual(skillInvocationsOf(messages), ['NEW BODY'])
})

test('skips empty skill-invocation messages and messages without a source', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '' }], source: { kind: 'skill-invocation' } },
    { role: 'user', content: [{ type: 'text', text: 'x' }] },
  ]
  assert.deepEqual(skillInvocationsOf(messages), [])
})

// ---- adapter.stream 集成：/技能名 注入会进入 promptText，且后续步骤不重复注入 ----
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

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
  const agents = { get: () => undefined, list: () => [] }
  agents.get = id => (id === 'session-1' ? { id: 'session-1', session: { id: 'session-1', header: { cwd: join(tmpdir(), 'dsh-bridge-test-cwd') }, deriveMessages: () => [] } } : undefined)
  const ctx = {
    on () { return () => {} },
    get (name) { return name === 'agents' ? agents : undefined },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => fakeProvider })
  const store = new BackendSessionStore(storePath)
  const adapter = new BackendAdapter(ctx, registry, store, {})
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'tianque-omp',
    model: 'laptop/qwen',
    sessionId: 'session-1',
    messages,
    tools: undefined,
  })) chunks.push(chunk)
  return chunks
}

test('stream forwards DSH skill-invocation content to the backend prompt once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skill-test-'))
  try {
    const fake = makeFakeProvider()
    const storePath = join(dir, 'sessions.json')
    const messages = [
      userMessage('/my-skill do this'),
      userMessage('SKILL BODY HERE', { kind: 'skill-invocation', name: 'my-skill', form: 'instructions' }),
    ]
    await runStream(messages, storePath, fake)
    assert.equal(fake.seen.prompts.length, 1)
    assert.ok(fake.seen.prompts[0].includes('SKILL BODY HERE'), 'first prompt should include the injected skill body')
    assert.ok(fake.seen.prompts[0].includes('/my-skill do this'), 'user text is still present')

    // 下一步：历史里仍带着同一条 skill-invocation 消息，但它已在上一轮 assistant 回复之前，不应重复注入。
    const nextStep = [
      ...messages,
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'response' }] },
    ]
    await runStream(nextStep, storePath, fake)
    assert.equal(fake.seen.prompts.length, 2)
    assert.ok(!fake.seen.prompts[1].includes('SKILL BODY HERE'), 'already-delivered skill body is not resent')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---- auxiliary（purpose）请求：走 promptOnce，不污染主会话 ----
test('purpose requests use promptOnce on a fresh provider and render all messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-aux-test-'))
  try {
    const seen = { once: [], prompts: 0, disposed: 0 }
    const auxProvider = {
      id: 'omp',
      async listModels() { return [] },
      async createSession() { throw new Error('aux should not create a main session') },
      async resumeSession() { throw new Error('aux should not resume a main session') },
      async * prompt() { throw new Error('aux should not use main prompt') },
      async * promptOnce(input) {
        seen.once.push(input)
        yield { type: 'text-delta', text: 'summary' }
        yield { type: 'complete', stopReason: 'completed' }
      },
      async cancel() {},
      async setModel() {}, async setThinking() {}, async setPlanMode() {},
      async handlePermission() { return { kind: 'allow', scope: 'once' } },
      async getUsage() { return undefined }, async getContextUsage() { return undefined },
      async dispose() { seen.disposed += 1 },
    }
    const listeners = new Map()
    const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: 'D:/workspace' }, deriveMessages: () => [] } }
    const ctx = {
      on(name, fn) { const list = listeners.get(name) ?? []; list.push(fn); listeners.set(name, list); return () => {} },
      get(name) { return name === 'agents' ? { get: () => agent, list: () => [agent] } : undefined },
      logger: { warn() {}, info() {}, error() {} }, emit() {},
    }
    const registry = new BackendRegistry({})
    registry.register({ id: 'omp', create: () => auxProvider })
    const store = new BackendSessionStore(join(dir, 'sessions.json'))
    const adapter = new BackendAdapter(ctx, registry, store, {})
    const messages = [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '前半段对话' }] },
      { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'tianque-omp', model: 'm' }, content: [{ type: 'text', text: '回答' }] },
      { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'COMPACTION_INSTRUCTION' }] },
    ]
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'tianque-omp', model: 'laptop/qwen', sessionId: 'session-1',
      messages, purpose: 'compaction',
    })) chunks.push(chunk)
    assert.equal(seen.once.length, 1)
    assert.equal(seen.once[0].cwd, 'D:/workspace')
    // 所有消息都带上（不是只取最后一条）
    assert.ok(seen.once[0].text.includes('前半段对话'))
    assert.ok(seen.once[0].text.includes('回答'))
    assert.ok(seen.once[0].text.includes('COMPACTION_INSTRUCTION'))
    assert.equal(seen.prompts, 0)
    // 辅助请求的临时 provider 必须被释放；模型目录发现（修旧选择器）也会各建一个临时
    // provider 并释放，所以这里只要求「有释放」，不锚定具体实例数。
    assert.ok(seen.disposed >= 1)
    const joined = chunks.map(c => c.type === 'text-delta' ? c.text : '').join('')
    assert.equal(joined, 'summary')
    assert.ok(chunks.some(c => c.type === 'finish'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('purpose requests on a backend without promptOnce fail with a clear error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-aux-test-'))
  try {
    const provider = {
      id: 'omp',
      async listModels() { return [] },
      async createSession() { return { id: 'x', backend: 'omp', model: '', planMode: false } },
      async resumeSession() { throw new Error('unused') },
      async * prompt() { yield { type: 'complete', stopReason: 'completed' } },
      async cancel() {}, async setModel() {}, async setThinking() {}, async setPlanMode() {},
      async handlePermission() { return { kind: 'allow', scope: 'once' } },
      async getUsage() { return undefined }, async getContextUsage() { return undefined },
      async dispose() {},
    }
    const ctx = { on() { return () => {} }, get() { return undefined }, logger: { warn() {}, info() {}, error() {} }, emit() {} }
    const registry = new BackendRegistry({})
    registry.register({ id: 'omp', create: () => provider })
    const adapter = new BackendAdapter(ctx, registry, new BackendSessionStore(join(dir, 's.json')), {})
    await assert.rejects(async () => {
      for await (const _c of adapter.stream({
        provider: 'tianque-omp', model: 'm', sessionId: 'session-1',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }],
        purpose: 'session-title',
      })) { /* drain */ }
    }, /does not support auxiliary requests/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
