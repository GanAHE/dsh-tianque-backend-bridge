import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'
import { DshToolBridge } from '../lib/types/host/tools/dsh-tool-bridge.js'

const userMessage = (text, source = { kind: 'user' }) => ({
  id: 'm1',
  role: 'user',
  source,
  content: [{ type: 'text', text }],
})

const goalMessage = text => userMessage(text, { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 })

const schemas = [
  { name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } },
  { name: 'create_goal', description: 'create a goal', parameters: { type: 'object', properties: { objective: { type: 'string' } }, required: ['objective'] } },
  { name: 'get_goal', description: 'read the goal', parameters: { type: 'object', properties: {} } },
  { name: 'update_goal', description: 'update the goal', parameters: { type: 'object', properties: {} } },
  { name: 'cua_run_code', description: 'run a cua TypeScript program', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } },
  { name: 'bash', description: 'not allowed by the test allow list', parameters: { type: 'object', properties: {} } },
]

const GOAL_GUIDANCE = 'GOAL POLICY: create_goal may infer goal intent ...'
const CUA_GUIDANCE = 'CUA POLICY: call cua.getCapabilities() and use cua.getApp() ...'
const otherGuidance = 'UNRELATED SECTION THAT MUST NOT BE FORWARDED'

const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** 一个同时提供 tools / systemPrompt / attachments 的 DSH 0.3 宿主替身。 */
function makeHost () {
  const agent = {
    id: 'session-1',
    status: 'running',
    session: { id: 'session-1', header: { cwd: join(tmpdir(), 'dsh-bridge-goal-cua-test') } },
  }
  const seen = { executed: [], assembleContext: undefined, readImageArgs: [] }
  const agents = {
    get: id => (id === 'session-1' ? agent : undefined),
    list: () => [agent],
    withInitiator: (_agent, operation) => operation(),
  }
  const tools = {
    executable: name => ({ name }),
    async resolve () { return { dispose () {} } },
    async execute ({ calls }) {
      seen.executed.push(calls[0].name)
      if (calls[0].name === 'cua_run_code') {
        return {
          results: [{
            result: {
              content: [
                { type: 'text', text: 'desktop capabilities: ok' },
                { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 8, width: 1, height: 1 } },
              ],
            },
          }],
        }
      }
      return { results: [{ result: { content: [{ type: 'text', text: 'ok' }] } }] }
    },
  }
  const systemPrompt = {
    async assemble (context) {
      seen.assembleContext = context
      return {
        sections: [
          { name: 'tool:goal', text: GOAL_GUIDANCE },
          { name: 'computer-use:dsh-cua', text: CUA_GUIDANCE },
          { name: 'tool:something-else', text: otherGuidance },
        ],
      }
    },
  }
  const attachments = {
    async readImage (ref, signal) {
      seen.readImageArgs.push({ ref, signal })
      return { ref, data: IMAGE_BYTES }
    },
  }
  const services = { agents, tools, systemPrompt, attachments }
  const ctx = {
    get: (name, _strict) => services[name],
    on: () => () => {},
    emit () {},
    logger: { warn () {}, info () {}, error () {} },
  }
  return { ctx, agent, seen }
}

function makeFakeProvider (seen) {
  return {
    id: 'omp',
    async listModels () { return [] },
    async createSession (options) { return { id: 'omp-1', backend: 'omp', model: options.model ?? '', planMode: false } },
    async resumeSession (options) { return { id: options.backendSessionId, backend: 'omp', model: options.model ?? '', planMode: false } },
    async * prompt (input) {
      seen.prompts.push(input.text)
      ;(seen.inputs ??= []).push(input)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'complete', stopReason: 'completed' }
    },
    async setHostTools (tools, executor) {
      seen.hostTools = tools
      seen.hostExecutor = executor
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
}

test('goal rounds reach the backend; goal and CUA host tools carry DSH guidance; CUA images are forwarded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-goal-cua-test-'))
  const { ctx, agent, seen } = makeHost()
  const providerSeen = { prompts: [], hostTools: undefined, hostExecutor: undefined }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => makeFakeProvider(providerSeen) })
  const store = new BackendSessionStore(join(dir, 'sessions.json'))
  const adapter = new BackendAdapter(ctx, registry, store, {
    tools: { enabled: true, allow: ['read', 'get_goal', 'create_goal', 'update_goal', 'cua_run_code'] },
  })
  try {
    const signal = new AbortController().signal
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages: [goalMessage('<goal_round>\nObjective: ship it\nRound: 1/4\n')],
      tools: schemas,
      signal,
    })) { /* drain */ }

    assert.equal(providerSeen.prompts.length, 1)
    assert.match(providerSeen.prompts[0], /<goal_round>[\s\S]*ship it/, 'goal-source user message is sent to the backend')

    assert.equal(seen.assembleContext.agent, agent)
    assert.equal(seen.assembleContext.scope, agent)
    assert.equal(seen.assembleContext.session, agent.session)
    assert.equal(seen.assembleContext.signal, signal)

    const byName = new Map(providerSeen.hostTools.map(tool => [tool.name, tool]))
    assert.deepEqual([...byName.keys()].sort(), [
      'dsh_create_goal', 'dsh_cua_run_code', 'dsh_get_goal', 'dsh_read', 'dsh_update_goal',
    ])
    assert.match(byName.get('dsh_create_goal').description, /create_goal may infer goal intent/)
    assert.match(byName.get('dsh_update_goal').description, /GOAL POLICY/)
    assert.match(byName.get('dsh_cua_run_code').description, /cua\.getCapabilities\(\)/)
    assert.equal(byName.get('dsh_read').description.includes('UNRELATED SECTION'), false)
    assert.equal(byName.has('dsh_bash'), false, 'tools outside the allow list are still not forwarded')

    const result = await providerSeen.hostExecutor('dsh_cua_run_code', { code: 'inspect(await cua.getCapabilities())' }, signal)
    assert.deepEqual(seen.executed, ['cua_run_code'])
    assert.deepEqual(result.content[0], { type: 'text', text: 'desktop capabilities: ok' })
    assert.deepEqual(result.content[1], {
      type: 'image',
      data: Buffer.from(IMAGE_BYTES).toString('base64'),
      mimeType: 'image/png',
    })
    assert.equal(seen.readImageArgs.length, 1)
    assert.equal(seen.readImageArgs[0].ref.attachmentId, 'att-1')
  } finally {
    await adapter.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('an image tool result without an attachment service degrades to a text notice', async () => {
  const { ctx, seen } = makeHost()
  const baseGet = ctx.get
  ctx.get = name => (name === 'attachments' ? undefined : baseGet(name))
  const tool = new DshToolBridge({ ctx, sessionId: 'session-1', allow: ['cua_run_code'] })
  tool.updateSchemas({ id: 'session-1' }, schemas, { provider: 'tianque-omp', model: 'laptop/qwen' })
  const result = await tool.callHostTool('dsh_cua_run_code', { code: '...' }, new AbortController().signal)
  assert.equal(result.content[0].type, 'text')
  assert.match(result.content[0].text, /desktop capabilities/)
  assert.equal(result.content[1].type, 'text')
  assert.match(result.content[1].text, /image block omitted: attachment service is unavailable/)
  assert.deepEqual(seen.executed, ['cua_run_code'])
})

test('user image blocks with DSH attachment references are resolved and sent to the backend', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-goal-cua-image-test-'))
  const { ctx } = makeHost()
  const providerSeen = { prompts: [], hostTools: undefined, hostExecutor: undefined }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => makeFakeProvider(providerSeen) })
  const store = new BackendSessionStore(join(dir, 'sessions.json'))
  const adapter = new BackendAdapter(ctx, registry, store, {})
  try {
    const signal = new AbortController().signal
    const message = {
      id: 'm1',
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'look at this screenshot' },
        { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 8, width: 1, height: 1 } },
      ],
    }
    for await (const _chunk of adapter.stream({
      provider: 'tianque-omp',
      model: 'laptop/qwen',
      sessionId: 'session-1',
      messages: [message],
      tools: undefined,
      signal,
    })) { /* drain */ }

    assert.equal(providerSeen.prompts.length, 1)
    assert.equal(providerSeen.prompts[0], 'look at this screenshot')
    assert.deepEqual(providerSeen.inputs[0].images, [{
      data: Buffer.from(IMAGE_BYTES).toString('base64'),
      mimeType: 'image/png',
    }])
  } finally {
    await adapter.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a host without systemPrompt still exposes tools and skips guidance without failing', async () => {
  const { ctx } = makeHost()
  const baseGet = ctx.get
  ctx.get = name => (name === 'systemPrompt' ? undefined : baseGet(name))
  const tool = new DshToolBridge({ ctx, sessionId: 'session-1', allow: ['cua_run_code'] })
  tool.updateSchemas({ id: 'session-1' }, schemas, { provider: 'tianque-omp', model: 'laptop/qwen' })
  await tool.refreshGuidance({ id: 'session-1' })
  const definition = tool.hostToolDefinitions().find(entry => entry.name === 'dsh_cua_run_code')
  assert.ok(definition)
  assert.equal(definition.description.includes('CUA POLICY'), false)
})

test('guidance is not fetched when no goal or Computer Use tool is exposed', async () => {
  const { ctx, seen } = makeHost()
  const tool = new DshToolBridge({ ctx, sessionId: 'session-1', allow: ['read'] })
  tool.updateSchemas({ id: 'session-1' }, schemas, { provider: 'tianque-omp', model: 'laptop/qwen' })
  await tool.refreshGuidance({ id: 'session-1' })
  assert.equal(seen.assembleContext, undefined)
  assert.equal(tool.hostToolDefinitions()[0].description.includes('GOAL POLICY'), false)
})
