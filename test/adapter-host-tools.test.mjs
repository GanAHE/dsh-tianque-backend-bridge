import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

/**
 * 适配器 → 后端的宿主工具下发。
 *
 * DSH 工具此前只经由 MCP 扩展暴露给 OMP，而扩展文件在会话创建时写死，
 * 工具集变了不会更新；现在改走后端原生 `set_host_tools`，且按指纹热更新。
 */
const readSchema = {
  name: 'read',
  description: 'read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}

function makeProvider () {
  const seen = { hostTools: [], hostToolCalls: [] }
  const provider = {
    id: 'omp',
    seen,
    async listModels () { return [] },
    async createSession (options) { return { id: 'omp-1', backend: 'omp', model: options.model ?? '', planMode: false } },
    async resumeSession (options) { return { id: options.backendSessionId, backend: 'omp', model: options.model ?? '', planMode: false } },
    async * prompt () { yield { type: 'complete', stopReason: 'completed' } },
    async cancel () {},
    async setModel () {},
    async setThinking () {},
    async setPlanMode () {},
    async setHostTools (tools, executor) {
      seen.hostTools.push(tools.map(tool => tool.name))
      seen.executor = executor
    },
    async handlePermission () { return { kind: 'allow', scope: 'once' } },
    async getUsage () { return undefined },
    async getContextUsage () { return undefined },
    async dispose () {},
  }
  return provider
}

function makeHarness (storePath, provider, { tools } = {}) {
  const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: join(tmpdir(), 'dsh-bridge-test-cwd') }, deriveMessages: () => [{ role: 'assistant' }] } }
  const agentsService = {
    get: id => (id === 'session-1' ? agent : undefined),
    withInitiator: (_agent, operation) => operation(),
  }
  const toolsService = {
    executable: name => (name === 'read' ? { name } : undefined),
    async execute () { return { results: [{ result: { content: [{ type: 'text', text: 'file body' }] } }] } },
  }
  const ctx = {
    on () { return () => {} },
    get (name) {
      if (name === 'agents') return agentsService
      if (name === 'tools') return toolsService
      return undefined
    },
    logger: { warn () {}, info () {}, error () {} },
    emit () {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => provider })
  const store = new BackendSessionStore(storePath)
  const adapter = new BackendAdapter(ctx, registry, store, { tools: tools ?? { enabled: true, allow: ['read', 'grep'] } })
  const run = async (messages, schemas) => {
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages,
      tools: schemas,
    })) { /* drain */ }
  }
  return { run, dispose: () => adapter.dispose() }
}

const userMessage = (text) => ({ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

test('the adapter declares the DSH tools to the backend as host tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-host-tools-'))
  let dispose = async () => {}
  let run = async () => {}
  try {
    const provider = makeProvider()
    ;({ run, dispose } = makeHarness(join(dir, 'sessions.json'), provider))
    await run([userMessage('read a.txt')], [readSchema])
    assert.deepEqual(provider.seen.hostTools[0], ['dsh_read'])
  } finally {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the host tool executor runs the DSH tool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-host-tools-'))
  let dispose = async () => {}
  let run = async () => {}
  try {
    const provider = makeProvider()
    ;({ run, dispose } = makeHarness(join(dir, 'sessions.json'), provider))
    await run([userMessage('read a.txt')], [readSchema])
    const result = await provider.seen.executor('dsh_read', { path: 'a.txt' }, new AbortController().signal)
    assert.equal(result.content[0].text, 'file body')
    assert.notEqual(result.isError, true)
  } finally {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('an unchanged tool set is not re-declared on every step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-host-tools-'))
  let dispose = async () => {}
  let run = async () => {}
  try {
    const provider = makeProvider()
    ;({ run, dispose } = makeHarness(join(dir, 'sessions.json'), provider))
    await run([userMessage('one')], [readSchema])
    await run([userMessage('two')], [readSchema])
    assert.equal(provider.seen.hostTools.length, 1, 'the tool declaration is only sent when it changes')
  } finally {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a changed tool set is re-declared to the backend', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-host-tools-'))
  let dispose = async () => {}
  let run = async () => {}
  try {
    const provider = makeProvider()
    ;({ run, dispose } = makeHarness(join(dir, 'sessions.json'), provider))
    await run([userMessage('one')], [readSchema])
    await run([userMessage('two')], [readSchema, { name: 'grep', description: 'search', parameters: { type: 'object' } }])
    assert.equal(provider.seen.hostTools.length, 2)
    assert.deepEqual(provider.seen.hostTools[1], ['dsh_read', 'dsh_grep'])
  } finally {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('no tools are declared when the tool bridge is disabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-host-tools-'))
  let dispose = async () => {}
  let run = async () => {}
  try {
    const provider = makeProvider()
    ;({ run, dispose } = makeHarness(join(dir, 'sessions.json'), provider, { tools: { enabled: false, allow: [] } }))
    await run([userMessage('one')], [readSchema])
    assert.equal(provider.seen.hostTools.length, 0)
  } finally {
    await dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
