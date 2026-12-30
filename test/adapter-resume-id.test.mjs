import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

/** 与宿主 Session 结构一致的假会话。 */
function makeSession (cwd) {
  const session = {
    id: 'session-1',
    header: { cwd },
    log: [
      { type: 'turn/start', data: { turn: 1 }, seq: 0 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 1 },
    ],
    appended: [],
    deriveMessages: () => [{ role: 'assistant' }],
    append (type, data, opts) {
      const seq = session.log.length
      session.log.push({ type, data, seq, ...(opts ?? {}) })
      session.appended.push({ type, data, opts, seq })
      return { seq }
    },
  }
  return session
}

function makeProvider (seen, { failFor = [], resumeResult } = {}) {
  return {
    id: 'codex',
    async listModels () { return [] },
    async createSession (options) { return { id: 'created-session', backend: 'codex', model: options.model ?? '', planMode: false } },
    async resumeSession (options) {
      seen.ids.push(options.backendSessionId)
      if (failFor.includes(options.backendSessionId)) throw new Error(`Session not found: ${options.backendSessionId}`)
      return { id: options.backendSessionId, backend: 'codex', model: options.model ?? '', planMode: false, ...(resumeResult ?? {}) }
    },
    async * prompt () { yield { type: 'complete', stopReason: 'completed' } },
    async cancel () {},
    async setModel () {},
    async setThinking () {},
    async setPlanMode () {},
    async setHostTools () {},
    async handlePermission () { return { kind: 'allow', scope: 'once' } },
    async getUsage () { return undefined },
    async getContextUsage () { return undefined },
    async dispose () {},
  }
}

const userMessage = text => ({ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

async function harness (dir, session, provider, binding) {
  const agent = { id: 'session-1', session }
  const ctx = {
    on () { return () => {} },
    get (name) {
      if (name === 'agents') return { get: id => (id === 'session-1' ? agent : undefined), withInitiator: (_agent, operation) => operation() }
      if (name === 'permissionPresets') return { current: () => 'read-only', resolve: () => ({ sandbox: 'read-only' }) }
      if (name === 'tools') return { executable: () => undefined, async execute () { return { results: [] } } }
      if (name === 'sessions') return { get: () => session }
      return undefined
    },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'codex', create: () => provider })
  const store = new BackendSessionStore(join(dir, 'sessions.json'))
  if (binding) await store.prebind(binding)
  return { store, adapter: new BackendAdapter(ctx, registry, store, { tools: { enabled: false } }) }
}

const runStream = async adapter => {
  for await (const _chunk of adapter.stream({
    provider: 'tianque-codex', model: 'gpt-6.3-astra', sessionId: 'session-1', messages: [userMessage('hi')], tools: [],
  })) { /* drain */ }
}

for (const resume of [false, true]) {
  test('adapter applies sandbox before every prompt including ' + (resume ? 'resume' : 'new') + ' and uses current signal', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-turn-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const provider = makeProvider({ ids: [] })
    const trace = []
    const method = resume ? 'resumeSession' : 'createSession'
    const open = provider[method]
    provider[method] = async opts => { trace.push('open'); return open(opts) }
    provider.setPermissionSandbox = async value => trace.push(value)
    let resolve
    provider.setPermissionResolver = fn => { resolve = fn }
    const signals = []
    provider.prompt = async function * () {
      trace.push('prompt')
      await resolve({ toolName: 'command' })
      yield { type: 'usage', usage: { inputTokens: 500000, outputTokens: 3 } }
      yield { type: 'context', usage: { size: 1000, used: 500 } }
      yield { type: 'complete', stopReason: 'completed' }
    }
    const { adapter } = await harness(dir, makeSession(dir), provider, resume ? {
      dshSessionId: 'session-1', backend: 'codex', backendSessionId: 's', cwd: dir, model: 'm', planMode: false,
    } : undefined)
    t.after(() => adapter.dispose())
    adapter.permissions.resolve = async (_agent, _request, signal) => { signals.push(signal); return { kind: 'cancel' } }
    for (let i = 0; i < 20; i++) {
      const signal = new AbortController().signal
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: 'tianque-codex', model: 'm', sessionId: 'session-1', messages: [userMessage('hi')], tools: [], signal,
      })) chunks.push(chunk)
      assert.equal(signals[i], signal)
      assert.equal(chunks.find(c => c.type === 'usage')?.usage.inputTokens, 500)
    }
    assert.deepEqual(trace, ['open', ...Array(20).fill(['read-only', 'prompt']).flat()])
    provider.setPermissionSandbox = async () => { throw new Error('rejected') }
    await assert.rejects(runStream(adapter), /rejected/)
    assert.equal(signals.length, 20)
  })
}
