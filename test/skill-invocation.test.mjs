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
