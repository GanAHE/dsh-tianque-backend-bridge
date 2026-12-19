import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

/**
 * 回归：未提交会话的临时绑定被清掉后，适配器不能继续复用缓存里的 provider。
 *
 * 生产路径：dsh-agent-loop 的 agent/pre-step 钩子先执行 decideBackend，
 * 未提交（有临时绑定、还没有任何 assistant 回复）时会把绑定从 store 里删掉；
 * 随后适配器的 stream() 里 decideBackend 看到的已经是「没有绑定」，reset=false，
 * 于是 providerFor 会命中 providers 缓存直接复用旧 provider —— 既不重建会话，
 * 也不写回绑定。紧接着 stream() 里的 store.update(sessionId, { planMode })
 * 在没有绑定记录时抛「no backend session binding for DSH session」，整轮直接失败。
 */

/** 每个 provider 实例独立，但计数共享（对齐生产：registry.create 每次返回新实例）。 */
function makeFactory (seen) {
  return () => ({
    id: 'omp',
    async listModels () { return [] },
    async createSession (options) {
      seen.created += 1
      return { id: `omp-${seen.created}`, backend: 'omp', model: options.model ?? '', planMode: false }
    },
    async resumeSession (options) {
      seen.resumed += 1
      return { id: options.backendSessionId, backend: 'omp', model: options.model ?? '', planMode: false }
    },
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
    async dispose () { seen.disposed += 1 },
  })
}

function makeHarness (storePath, seen) {
  // committed=false 时 deriveMessages 里没有任何 assistant 消息（未提交会话）。
  const state = { committed: false }
  const agent = {
    id: 'session-1',
    session: {
      id: 'session-1',
      header: { cwd: join(tmpdir(), 'dsh-bridge-test-cwd') },
      deriveMessages: () => (state.committed ? [{ role: 'assistant' }] : []),
    },
  }
  const ctx = {
    on () { return () => {} },
    get (name) { return name === 'agents' ? { get: id => (id === 'session-1' ? agent : undefined), list: () => [agent] } : undefined },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: makeFactory(seen) })
  const store = new BackendSessionStore(storePath)
  const adapter = new BackendAdapter(ctx, registry, store, {})
  const run = async (messages) => {
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages,
      tools: undefined,
    })) { /* drain */ }
  }
  return { run, store, state }
}

const userMessage = (text) => ({ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

test('a reset binding does not leave the adapter reusing a stale provider', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-provider-reset-test-'))
  try {
    const seen = { created: 0, resumed: 0, disposed: 0, prompts: [] }
    const { run, store } = makeHarness(join(dir, 'sessions.json'), seen)

    await run([userMessage('first')])
    assert.equal(seen.created, 1)
    assert.ok(store.get('session-1') !== undefined, 'binding exists after the first turn')

    // 模拟 agent/pre-step：未提交会话的临时绑定被清掉。
    await store.remove('session-1')
    assert.equal(store.get('session-1'), undefined, 'binding was reset')

    // 修复前：这里会抛「no backend session binding for DSH session: session-1」。
    await run([userMessage('second')])

    assert.equal(seen.created, 2, 'a fresh backend session is created')
    assert.ok(store.get('session-1') !== undefined, 'the binding is restored for the next turn')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an intact binding keeps reusing the cached provider', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-provider-reset-test-'))
  try {
    const seen = { created: 0, resumed: 0, disposed: 0, prompts: [] }
    const { run, store, state } = makeHarness(join(dir, 'sessions.json'), seen)

    await run([userMessage('first')])
    assert.equal(seen.created, 1)
    const bound = store.get('session-1')
    // 第一轮已产生 assistant 回复 → 会话已提交，绑定被钉住。
    state.committed = true
    await run([userMessage('second')])

    assert.equal(seen.created, 1, 'no new backend session when the binding is intact')
    assert.equal(seen.prompts.length, 2, 'the cached provider keeps serving turns')
    assert.equal(store.get('session-1')?.backendSessionId, bound?.backendSessionId, 'the binding is untouched')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
