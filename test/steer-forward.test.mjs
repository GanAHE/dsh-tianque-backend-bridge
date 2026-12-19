import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

function createHarness() {
  const listeners = new Map()
  const steered = []
  const removed = []
  const appended = []
  let releasePrompt
  const gate = new Promise(resolve => { releasePrompt = resolve })
  let promptStarted
  const started = new Promise(resolve => { promptStarted = resolve })

  const message = { id: 'm-steer-1', source: { kind: 'user' }, content: [{ type: 'text', text: '插一句话' }] }
  const agent = {
    id: 'session-1',
    session: {
      id: 'session-1',
      header: { cwd: join(tmpdir(), 'dsh-steer-cwd') },
      deriveMessages: () => [],
      append: (type, data) => appended.push([type, data]),
    },
    inbox: {
      nextStep: [message],
      nextTurn: [],
      remove: id => { removed.push(id); return true },
    },
  }
  const provider = {
    id: 'omp',
    async listModels() { return [] },
    async createSession(options) { return { id: 'omp-1', backend: 'omp', model: options.model ?? '', planMode: false } },
    async resumeSession(options) { return { id: options.backendSessionId, backend: 'omp', model: options.model ?? '', planMode: false } },
    async * prompt() {
      promptStarted()
      await gate
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'complete', stopReason: 'completed' }
    },
    async cancel() {},
    async setModel() {},
    async setThinking() {},
    async setPlanMode() {},
    async steer(text, images) { steered.push({ text, images }) },
    async handlePermission() { return { kind: 'allow', scope: 'once' } },
    async getUsage() { return undefined },
    async getContextUsage() { return undefined },
    async dispose() {},
  }
  const ctx = {
    on(name, fn) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    get(name) {
      if (name !== 'agents') return undefined
      return { get: id => (id === 'session-1' ? agent : undefined), list: () => [agent] }
    },
    logger: { warn() {}, info() {}, error() {} },
    emit() {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => provider })
  return { ctx, registry, agent, message, steered, removed, appended, started, releasePrompt, listeners }
}

async function waitFor(condition, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const userTurn = 'hello'
const baseMessages = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userTurn }] }]

test('steer inserted during an active prompt is forwarded to the backend and removed from DSH inbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-steer-test-'))
  try {
    const h = createHarness()
    const store = new BackendSessionStore(join(dir, 'sessions.json'))
    const adapter = new BackendAdapter(h.ctx, h.registry, store, {})
    const iterator = adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages: baseMessages,
      tools: undefined,
    })[Symbol.asyncIterator]()
    const drain = (async () => { for await (const _chunk of { [Symbol.asyncIterator]: () => iterator }) { /* drain */ } })()

    await h.started
    for (const listener of h.listeners.get('agent/inbox/inserted') ?? []) {
      listener({ agent: h.agent, message: h.message })
    }
    await waitFor(() => h.steered.length === 1)
    assert.equal(h.steered[0].text, '插一句话')
    assert.deepEqual(h.removed, ['m-steer-1'])
    assert.equal(h.appended.at(-1)[0], 'user/message')

    h.releasePrompt()
    await drain
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('follow-up (next-turn) messages and non-user sources are not steered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-steer-test-'))
  try {
    const h = createHarness()
    const store = new BackendSessionStore(join(dir, 'sessions.json'))
    const adapter = new BackendAdapter(h.ctx, h.registry, store, {})
    const iterator = adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages: baseMessages,
      tools: undefined,
    })[Symbol.asyncIterator]()
    const drain = (async () => { for await (const _chunk of { [Symbol.asyncIterator]: () => iterator }) { /* drain */ } })()

    await h.started
    // next-step 里没有它（只放在 next-turn）→ 不转发
    const queued = { id: 'm-next-turn', source: { kind: 'user' }, content: [{ type: 'text', text: '排队' }] }
    h.agent.inbox.nextTurn.push(queued)
    // 非 user 来源（注入上下文）→ 不转发
    const injected = { id: 'm-injected', source: { kind: 'plugin', plugin: 'x' }, content: [{ type: 'text', text: 'ctx' }] }
    h.agent.inbox.nextStep.push(injected)
    for (const listener of h.listeners.get('agent/inbox/inserted') ?? []) {
      listener({ agent: h.agent, message: queued })
      listener({ agent: h.agent, message: injected })
    }
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(h.steered.length, 0)
    assert.deepEqual(h.removed, [])

    h.releasePrompt()
    await drain
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
