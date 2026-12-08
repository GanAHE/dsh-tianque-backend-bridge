import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { OmpBackendProvider } from '../lib/types/host/backends/omp-provider.js'

/**
 * 进程内 OMP RPC 桩：按 `omp --mode rpc-ui` 的 ndjson 协议扮演后端，
 * 覆盖模型列表、档位被拒、prompt 流和运行中关闭。
 */
function createStubOmp ({
  models = [{ provider: 'laptop', id: 'qwen', name: 'qwen', contextWindow: 200000, reasoning: true, thinking: { efforts: ['low', 'high'] } }],
  promptDelayMs = 0,
} = {}) {
  const state = { model: `${models[0].provider}/${models[0].id}`, thinking: 'low', sessionId: 'omp_stub', prompts: 0 }

  const send = write => message => write(`${JSON.stringify(message)}\n`)

  const handle = async (frame, write) => {
    const respond = data => send(write)({ type: 'response', id: frame.id, success: true, data })
    const fail = error => send(write)({ type: 'response', id: frame.id, success: false, error })
    switch (frame.type) {
      case 'negotiate_protocol':
      case 'set_subagent_subscription':
        return respond({})
      case 'get_available_models':
        return respond({ models })
      case 'set_model':
        state.model = `${frame.provider}/${frame.modelId}`
        return respond({})
      case 'set_thinking_level':
        if (!models[0].thinking.efforts.includes(frame.level)) return fail(`thinking level not supported: ${frame.level}`)
        state.thinking = frame.level
        return respond({})
      case 'get_state':
        return respond({ sessionId: state.sessionId, sessionFile: `/tmp/${state.sessionId}.json`, model: { provider: 'laptop', id: 'qwen' }, thinkingLevel: state.thinking })
      case 'prompt': {
        state.prompts += 1
        send(write)({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } })
        if (promptDelayMs > 0) await new Promise(resolve => setTimeout(resolve, promptDelayMs))
        send(write)({ type: 'agent_end', isTerminal: true })
        return respond({ agentInvoked: true })
      }
      case 'abort':
      case 'switch_session':
        return respond({})
      default:
        return fail(`unknown command ${frame.type}`)
    }
  }

  const spawn = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = new EventEmitter()
    Object.assign(child, { stdin, stdout, stderr, pid: 2468, exitCode: null, kill: () => { finish(); return true } })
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
    // agent 就绪帧：客户端 await readyPromise
    stdout.write(`${JSON.stringify({ type: 'ready' })}\n`)
    return child
  }

  return { spawn, state }
}

const provider = agent => new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn })

test('OMP model discovery keeps per-model thinking efforts and context window', async () => {
  const agent = createStubOmp()
  const models = await provider(agent).listModels()
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'laptop/qwen')
  assert.equal(models[0].contextWindow, 200000)
  assert.deepEqual(models[0].reasoning.efforts.map(entry => entry.id), ['low', 'high'])
})

test('a thinking level the backend refuses keeps the backend level instead of failing', async () => {
  const agent = createStubOmp()
  const omp = provider(agent)
  const session = await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen', thinking: 'max' })
  assert.equal(agent.state.thinking, 'low')
  assert.equal(session.thinking, 'low')
  await omp.dispose()
})

test('an OMP prompt streams text and completes', async () => {
  const agent = createStubOmp()
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen', thinking: 'low' })
  const events = []
  for await (const event of omp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  assert.deepEqual(events.map(event => event.type), ['text-delta', 'complete'])
  assert.equal(events.at(-1).stopReason, 'completed')
  await omp.dispose()
})

test('disposing during an OMP prompt ends it with BRIDGE_CLOSED', async () => {
  const agent = createStubOmp({ promptDelayMs: 50 })
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen', thinking: 'low' })
  const events = []
  const drain = (async () => {
    for await (const event of omp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  })()
  await new Promise(resolve => setTimeout(resolve, 10))
  await omp.dispose()
  await drain
  const complete = events.filter(event => event.type === 'complete').at(-1)
  assert.equal(complete.failure.code, 'BRIDGE_CLOSED')
})