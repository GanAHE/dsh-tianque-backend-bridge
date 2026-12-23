import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

/**
 * 回归：OMP provider 改名（AIFramware → tianque-local-ai）后，旧会话里记着的
 * `AIFramware/...` 选择器会让 `set_model` 回 Model not found，并把「切换模型时
 * 的上下文压缩」一起打断（Cannot switch ...: context compaction failed）。
 */

const CATALOG = [
  { id: 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k', name: 'Qwen4 DF2', provider: 'tianque-local-ai', contextWindow: 262144, backend: 'omp' },
  { id: 'tianque-local-ai/qwen4-35b-a3b-abliterated-ud-iq4-xs-df2-256k', name: 'Qwen4 UD IQ4', provider: 'tianque-local-ai', contextWindow: 262144, backend: 'omp' },
]
const STALE = 'AIFramware/qwen4-35b-a3b-abliterated-df2-256k'

const userMessage = text => ({ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

function makeFakeProvider (seen) {
  return {
    id: 'omp',
    async listModels () { return CATALOG },
    async createSession (options) { return { id: 'omp-1', backend: 'omp', model: options.model ?? '', planMode: false } },
    async resumeSession (options) { return { id: options.backendSessionId, backend: 'omp', model: options.model ?? '', planMode: false } },
    async * prompt (input) {
      seen.prompts.push(input)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'complete', stopReason: 'completed' }
    },
    async * promptOnce (input) {
      seen.auxiliary.push(input)
      yield { type: 'text-delta', text: 'summary' }
      yield { type: 'complete', stopReason: 'completed' }
    },
    async cancel () {},
    async setModel (model) { seen.setModels.push(model) },
    async setThinking () {},
    async setPlanMode () {},
    async handlePermission () { return { kind: 'allow', scope: 'once' } },
    async getUsage () { return undefined },
    async getContextUsage () { return undefined },
    async dispose () {},
  }
}

function makeAgent () {
  return {
    id: 'session-1',
    session: { id: 'session-1', header: { cwd: join(tmpdir(), 'dsh-bridge-heal-cwd') }, deriveMessages: () => [{ role: 'assistant' }] },
  }
}

async function makeAdapter (storePath, seen) {
  const agent = makeAgent()
  const ctx = {
    on () { return () => {} },
    get (name) { return name === 'agents' ? { get: id => (id === 'session-1' ? agent : undefined), list: () => [agent] } : undefined },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => makeFakeProvider(seen) })
  const store = new BackendSessionStore(storePath)
  await store.load()
  return { adapter: new BackendAdapter(ctx, registry, store, {}), store, registry }
}

async function withAdapter (run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-heal-'))
  const seen = { setModels: [], prompts: [], auxiliary: [] }
  const { adapter, store, registry } = await makeAdapter(join(dir, 'sessions.json'), seen)
  // 已提交轮次 + 绑定里留着改名前的选择器。
  await store.put('session-1', { id: 'omp-1', backend: 'omp', model: STALE, planMode: false }, join(tmpdir(), 'dsh-bridge-heal-cwd'))
  try {
    await run({ adapter, store, registry, seen })
  } finally {
    await adapter.dispose()
    await rm(dir, { recursive: true, force: true })
  }
}

test('a stream with a stale model heals it, persists the binding, and reaches the backend', async () => {
  await withAdapter(async ({ adapter, store, seen }) => {
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: STALE,
      sessionId: 'session-1',
      messages: [userMessage('hello')],
      tools: undefined,
    })) { /* drain */ }

    assert.deepEqual(seen.setModels, ['tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k'])
    assert.equal(seen.prompts.length, 1)
    assert.equal(store.get('session-1').model, 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k')
  })
})

test('resolveModel reports the healed id and the real context window', async () => {
  await withAdapter(async ({ adapter }) => {
    const info = await adapter.resolveModel('tianque-omp', STALE)
    assert.equal(info.id, 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k')
    assert.equal(info.name, 'Qwen4 DF2')
    assert.equal(info.context?.contextWindow, 262144)
  })
})

test('an ignored backend switch also heals the bound model instead of using the stale one', async () => {
  await withAdapter(async ({ adapter, seen }) => {
    for await (const _chunk of adapter.stream({
      provider: 'tianque-opencode',
      model: 'opencode/some-other-model',
      sessionId: 'session-1',
      messages: [userMessage('hello')],
      tools: undefined,
    })) { /* drain */ }
    assert.deepEqual(seen.setModels, ['tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k'])
  })
})

test('auxiliary requests (compaction) heal the model instead of failing', async () => {
  await withAdapter(async ({ adapter, seen }) => {
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: STALE,
      sessionId: 'session-1',
      purpose: 'compaction',
      messages: [userMessage('summarize this')],
    })) { /* drain */ }
    assert.equal(seen.auxiliary.length, 1)
    assert.equal(seen.auxiliary[0].model, 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k')
  })
})

test('auxiliary requests drop a selector that cannot be healed and let the backend choose', async () => {
  await withAdapter(async ({ adapter, store, seen }) => {
    // 请求与绑定两头都指向已消失的模型：只剩「让后端用默认模型」这一条路。
    await store.update('session-1', { model: 'gone-provider/removed-model' })
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'gone-provider/removed-model',
      sessionId: 'session-1',
      purpose: 'session-title',
      messages: [userMessage('title me')],
    })) { /* drain */ }
    assert.equal(seen.auxiliary.length, 1)
    assert.equal(seen.auxiliary[0].model, '')
  })
})

test('auxiliary requests fall back to the session binding model before dropping the override', async () => {
  await withAdapter(async ({ adapter, store, seen }) => {
    // 绑定被修成当前目录里的模型；请求里仍是已彻底失效的旧选择器。
    await store.update('session-1', { model: 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k' })
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'gone-provider/removed-model',
      sessionId: 'session-1',
      purpose: 'compaction',
      messages: [userMessage('summarize')],
    })) { /* drain */ }
    assert.equal(seen.auxiliary.length, 1)
    assert.equal(seen.auxiliary[0].model, 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k')
  })
})

test('a missing model under a still-existing provider is not guessed', async () => {
  await withAdapter(async ({ adapter, seen }) => {
    // provider 段仍在目录里（tianque-local-ai），只是这个 id 不存在：不要跨渠道猜。
    const info = await adapter.resolveModel('tianque-omp', 'tianque-local-ai/removed-model-v9')
    assert.equal(info.id, 'tianque-local-ai/removed-model-v9')
    assert.equal(info.context, undefined)
    assert.equal(seen.setModels.length, 0)
  })
})
