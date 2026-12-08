import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { AcpBackendProvider } from '../lib/types/host/backends/acp-provider.js'

/**
 * 进程内 ACP 桩：不拉起 opencode，只用 ndjson 扮演 agent 侧协议。
 * 用来覆盖「模型档位 / 会话恢复 / 卸载中断」这些真实后端才会踩到的路径。
 */
function createStubAgent ({ models, efforts, promptDelayMs = 0 }) {
  const state = { model: models[0], effort: efforts[models[0]][0], mode: 'build', prompts: 0 }

  const configOptions = () => [
    { id: 'model', name: 'Model', type: 'select', currentValue: state.model, options: models.map(value => ({ value, name: value })) },
    { id: 'effort', name: 'Effort', type: 'select', currentValue: state.effort, options: efforts[state.model].map(value => ({ value, name: value })) },
    { id: 'mode', name: 'Mode', type: 'select', currentValue: state.mode, options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] },
  ]

  const send = (write, message) => write(`${JSON.stringify(message)}\n`)

  const handle = async (request, write) => {
    const { id, method, params } = request
    const fail = message => send(write, { jsonrpc: '2.0', id, error: { code: -32602, message } })
    switch (method) {
      case 'initialize':
        send(write, { jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: false } } } })
        return
      case 'session/new':
        send(write, { jsonrpc: '2.0', id, result: { sessionId: 'ses_stub', configOptions: configOptions() } })
        return
      case 'session/set_config_option': {
        if (params.configId === 'model') {
          if (!models.includes(params.value)) return fail(`Invalid params: model not found: ${params.value}`)
          state.model = params.value
          if (!efforts[state.model].includes(state.effort)) state.effort = efforts[state.model][0]
          return send(write, { jsonrpc: '2.0', id, result: { configOptions: configOptions() } })
        }
        if (params.configId === 'effort') {
          if (!efforts[state.model].includes(params.value)) return fail(`Invalid params: effort not found: ${params.value}`)
          state.effort = params.value
          return send(write, { jsonrpc: '2.0', id, result: { configOptions: configOptions() } })
        }
        if (params.configId === 'mode') {
          if (params.value !== 'plan' && params.value !== 'build') return fail(`Invalid params: mode not found: ${params.value}`)
          state.mode = params.value
          return send(write, { jsonrpc: '2.0', id, result: { configOptions: configOptions() } })
        }
        return fail(`unknown config option: ${params.configId}`)
      }
      case 'session/prompt': {
        state.prompts += 1
        send(write, { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_stub', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
        if (promptDelayMs > 0) await new Promise(resolve => setTimeout(resolve, promptDelayMs))
        send(write, { jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } } })
        return
      }
      case 'session/close':
        send(write, { jsonrpc: '2.0', id, result: {} })
        return
      default:
        send(write, { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } })
    }
  }

  const spawn = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = new EventEmitter()
    Object.assign(child, { stdin, stdout, stderr, pid: 4321, exitCode: null, kill: () => { finish(); return true } })
    let buffer = ''
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      child.exitCode = 0
      child.emit('exit', 0, null)
    }
    stdin.on('data', chunk => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        void handle(JSON.parse(line), text => stdout.write(text))
      }
    })
    stdin.on('finish', finish)
    return child
  }

  return { spawn, state }
}

const provider = agent => new AcpBackendProvider({
  cwd: process.cwd(),
  command: 'stub-opencode',
  spawn: agent.spawn,
})

test('model discovery reports each model its own effort levels', async () => {
  const agent = createStubAgent({
    models: ['laptop/a', 'laptop/b'],
    efforts: { 'laptop/a': ['max', 'default'], 'laptop/b': ['low', 'medium', 'high', 'default'] },
  })
  const models = await provider(agent).listModels()
  assert.deepEqual(models.map(model => model.id), ['laptop/a', 'laptop/b'])
  assert.deepEqual(models[0].reasoning.efforts.map(entry => entry.id), ['max', 'default'])
  assert.deepEqual(models[1].reasoning.efforts.map(entry => entry.id), ['low', 'medium', 'high', 'default'])
})

test('an unsupported effort is mapped to the nearest level the model accepts', async () => {
  const agent = createStubAgent({
    models: ['laptop/a', 'laptop/b'],
    efforts: { 'laptop/a': ['max', 'default'], 'laptop/b': ['low', 'medium', 'high', 'default'] },
  })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd(), model: 'laptop/b', thinking: 'max' })
  assert.equal(acp.session.thinking, 'high')
  await acp.dispose()
})

test('an unsupported mode does not break the turn', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] } })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd() })
  await acp.setPlanMode(true)
  assert.equal(acp.session.planMode, true)
  await acp.dispose()
})

test('a prompt streams through to a stop finish', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] } })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd(), model: 'laptop/a', thinking: 'default' })
  const events = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  assert.deepEqual(events.map(event => event.type), ['text-delta', 'usage', 'complete'])
  assert.equal(events.at(-1).stopReason, 'end_turn')
  await acp.dispose()
})

test('disposing during a prompt ends it with BRIDGE_CLOSED instead of hanging', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] }, promptDelayMs: 50 })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd(), model: 'laptop/a', thinking: 'default' })
  const events = []
  const drain = (async () => {
    for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  })()
  await new Promise(resolve => setTimeout(resolve, 10))
  await acp.dispose()
  await drain
  const complete = events.filter(event => event.type === 'complete').at(-1)
  assert.equal(complete.failure.code, 'BRIDGE_CLOSED')
})