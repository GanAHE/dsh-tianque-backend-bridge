import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

/** 与宿主 Session 结构一致的假会话：log 里能看到 turn/start、step/start，append 返回 seq。 */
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

function makeHarness (storePath, provider, session, extraCtx = {}) {
  const agent = { id: 'session-1', session }
  const agentsService = { get: id => (id === 'session-1' ? agent : undefined), withInitiator: (_agent, operation) => operation() }
  const toolsService = { executable: () => undefined, async execute () { return { results: [] } } }
  const ctx = {
    on () { return () => {} },
    get (name) {
      if (name === 'agents') return agentsService
      if (name === 'tools') return toolsService
      if (name === 'sessions') return { get: () => session }
      return extraCtx[name]
    },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => provider })
  const store = new BackendSessionStore(storePath)
  const adapter = new BackendAdapter(ctx, registry, store, { tools: { enabled: false } })
  const run = async (messages) => {
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages,
      tools: [],
    })) { /* drain */ }
  }
  return { run, dispose: () => adapter.dispose() }
}

function makeProvider (events) {
  return {
    id: 'omp',
    async listModels () { return [] },
    async createSession (options) { return { id: 'backend-session-1', backend: 'omp', model: options.model ?? '', planMode: false } },
    async resumeSession (options) { return { id: options.backendSessionId, backend: 'omp', model: options.model ?? '', planMode: false } },
    async * prompt () { for (const event of events) yield event },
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

test('an interrupted turn closes the open tool call so step/end validation cannot fail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-journal-'))
  const session = makeSession(dir)
  const provider = makeProvider([
    { type: 'text-delta', text: 'working' },
    { type: 'tool-call', callId: 'call-open-1', name: 'write', arguments: { path: 'a.txt' } },
    { type: 'complete', stopReason: 'completed' },
  ])
  const harness = makeHarness(join(dir, 'sessions.json'), provider, session)
  try {
    await harness.run([userMessage('write a file')])
    const results = session.appended.filter(entry => entry.type === 'tool/result')
    assert.equal(results.length, 1, 'open tool call must be closed before the host writes step/end')
    assert.equal(results[0].data.message.toolCallId, 'call-open-1')
    assert.equal(results[0].data.message.isError, true)
    assert.equal(results[0].opts.surfaceOp, 'append')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a completed tool call is not double-closed at stream end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-journal-'))
  const session = makeSession(dir)
  const provider = makeProvider([
    { type: 'tool-call', callId: 'call-1', name: 'write', arguments: { path: 'a.txt' } },
    { type: 'tool-result', callId: 'call-1', result: 'ok' },
    { type: 'complete', stopReason: 'completed' },
  ])
  const harness = makeHarness(join(dir, 'sessions.json'), provider, session)
  try {
    await harness.run([userMessage('write a file')])
    const results = session.appended.filter(entry => entry.type === 'tool/result')
    assert.equal(results.length, 1, 'a settled tool call must not get another result at stream end')
    assert.notEqual(results[0].data.message.isError, true)
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('files written by the backend become native deliverables cards at turn end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-journal-'))
  const file = join(dir, 'island.html')
  await writeFile(file, '<html></html>')
  const session = makeSession(dir)
  const provider = makeProvider([
    { type: 'text-delta', text: `已生成场景文件： ${file}` },
    { type: 'complete', stopReason: 'completed' },
  ])
  const harness = makeHarness(join(dir, 'sessions.json'), provider, session)
  try {
    await harness.run([userMessage('make an island')])
    const presented = session.appended.filter(entry => entry.type === 'deliverables/presented')
    assert.equal(presented.length, 1, 'turn tail must declare produced files as deliverables')
    assert.deepEqual(presented[0].data.files.map(entry => entry.path), [file.replace(/\\/g, '/')])
    assert.equal(presented[0].data.turn, 1)
    assert.ok(session.appended.some(entry => entry.type === 'tool/call' && entry.data.name === 'present'))
    assert.ok(session.appended.some(entry => entry.type === 'tool/result'))
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the same file is presented only once per session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-journal-'))
  const file = join(dir, 'island.html')
  await writeFile(file, '<html></html>')
  const session = makeSession(dir)
  const provider = makeProvider([
    { type: 'text-delta', text: `文件： ${file}` },
    { type: 'complete', stopReason: 'completed' },
  ])
  const harness = makeHarness(join(dir, 'sessions.json'), provider, session)
  try {
    await harness.run([userMessage('one')])
    session.log.push({ type: 'turn/start', data: { turn: 2 }, seq: session.log.length })
    session.log.push({ type: 'step/start', data: { turn: 2, step: 1 }, seq: session.log.length })
    await harness.run([userMessage('two')])
    assert.equal(session.appended.filter(entry => entry.type === 'deliverables/presented').length, 1)
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
