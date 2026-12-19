import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { OmpBackendProvider } from '../lib/types/host/backends/omp-provider.js'

/**
 * OMP 原生宿主工具通道（`set_host_tools` + `host_tool_call`）。
 *
 * 原先这里对 `host_tool_call` 一律回「DSH host tools are not enabled」，
 * DSH 工具只能靠会话创建时写死的 MCP 扩展暴露给 OMP：工具集变了也不会更新。
 * 现在走 OMP 自己的宿主工具通道，声明可热更新。
 */
function createStubOmp ({ hostToolCall } = {}) {
  const state = { hostTools: [], toolResults: [], cancelled: [] }

  const send = write => message => write(`${JSON.stringify(message)}\n`)

  const handle = async (frame, write) => {
    const respond = data => send(write)({ type: 'response', id: frame.id, success: true, data })
    switch (frame.type) {
      case 'negotiate_protocol':
      case 'set_subagent_subscription':
        return respond({})
      case 'get_state':
        return respond({ sessionId: 'omp_stub', thinkingLevel: 'low' })
      case 'set_host_tools':
        state.hostTools = frame.tools
        return respond({ toolNames: frame.tools.map(tool => tool.name) })
      case 'host_tool_result':
        state.toolResults.push(frame)
        return undefined
      case 'prompt': {
        if (hostToolCall !== undefined) {
          send(write)({ type: 'host_tool_call', id: 'htc-1', toolCallId: 'tc-1', toolName: hostToolCall.name, arguments: hostToolCall.arguments })
          if (hostToolCall.cancelAfterMs !== undefined) {
            setTimeout(() => {
              send(write)({ type: 'host_tool_cancel', id: 'cancel-1', targetId: 'htc-1' })
            }, hostToolCall.cancelAfterMs).unref()
          }
        }
        send(write)({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } })
        send(write)({ type: 'agent_end', isTerminal: true })
        return respond({ agentInvoked: true })
      }
      case 'abort':
      case 'switch_session':
        return respond({})
      default:
        return respond({})
    }
  }

  const spawn = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = new EventEmitter()
    Object.assign(child, { stdin, stdout, stderr, pid: 2469, exitCode: null, kill: () => { finish(); return true } })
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
    stdout.write(`${JSON.stringify({ type: 'ready' })}\n`)
    return child
  }

  return { spawn, state }
}

const provider = (agent, options = {}) => new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn, ...options })

test('host tools are declared to the backend over set_host_tools', async () => {
  const agent = createStubOmp()
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen' })
  await omp.setHostTools(
    [{ name: 'dsh_read', description: 'DSH native tool "read".', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  )
  assert.equal(agent.state.hostTools.length, 1)
  assert.equal(agent.state.hostTools[0].name, 'dsh_read')
  assert.equal(agent.state.hostTools[0].description, 'DSH native tool "read".')
  assert.deepEqual(agent.state.hostTools[0].parameters, { type: 'object', properties: { path: { type: 'string' } } })
  await omp.dispose()
})

test('a backend host_tool_call is executed by the host executor and answered', async () => {
  const agent = createStubOmp({ hostToolCall: { name: 'dsh_read', arguments: { path: 'a.txt' } } })
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen' })
  const calls = []
  await omp.setHostTools(
    [{ name: 'dsh_read', description: 'DSH native tool "read".', parameters: { type: 'object' } }],
    async (name, args) => {
      calls.push({ name, args })
      return { content: [{ type: 'text', text: 'file body' }] }
    },
  )
  for await (const _event of omp.prompt({ text: 'read a.txt', signal: new AbortController().signal })) { /* drain */ }
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'dsh_read')
  assert.deepEqual(calls[0].args, { path: 'a.txt' })
  assert.equal(agent.state.toolResults.length, 1)
  assert.equal(agent.state.toolResults[0].id, 'htc-1')
  assert.equal(agent.state.toolResults[0].result.content[0].text, 'file body')
  assert.notEqual(agent.state.toolResults[0].isError, true)
  await omp.dispose()
})

test('a failing host tool answers with isError and the message', async () => {
  const agent = createStubOmp({ hostToolCall: { name: 'dsh_read', arguments: {} } })
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen' })
  await omp.setHostTools(
    [{ name: 'dsh_read', description: 'DSH native tool "read".', parameters: { type: 'object' } }],
    async () => { throw new Error('DSH tool exploded') },
  )
  for await (const _event of omp.prompt({ text: 'read', signal: new AbortController().signal })) { /* drain */ }
  assert.equal(agent.state.toolResults.length, 1)
  assert.equal(agent.state.toolResults[0].isError, true)
  assert.equal(agent.state.toolResults[0].result.content[0].text, 'DSH tool exploded')
  await omp.dispose()
})

test('a host_tool_call without an executor is answered with an error instead of hanging', async () => {
  const agent = createStubOmp({ hostToolCall: { name: 'dsh_read', arguments: {} } })
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen' })
  for await (const _event of omp.prompt({ text: 'read', signal: new AbortController().signal })) { /* drain */ }
  assert.equal(agent.state.toolResults.length, 1)
  assert.equal(agent.state.toolResults[0].isError, true)
  assert.match(agent.state.toolResults[0].result.content[0].text, /host tools are not enabled/)
  await omp.dispose()
})

test('a host_tool_cancel aborts the running host tool call', async () => {
  const agent = createStubOmp({ hostToolCall: { name: 'dsh_read', arguments: {}, cancelAfterMs: 20 } })
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen' })
  let aborted = false
  await omp.setHostTools(
    [{ name: 'dsh_read', description: 'DSH native tool "read".', parameters: { type: 'object' } }],
    async (_name, _args, signal) => {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 2000)
        signal.addEventListener('abort', () => { aborted = true; clearTimeout(timer); resolve(undefined) })
      })
      return { content: [{ type: 'text', text: 'late result' }] }
    },
  )
  for await (const _event of omp.prompt({ text: 'read', signal: new AbortController().signal })) { /* drain */ }
  // 取消帧是回合结束后才补发的，等它落到宿主侧再断言。
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(aborted, true, 'the host tool call was aborted')
  assert.equal(agent.state.toolResults.length, 0, 'an aborted call is not answered with a stale result')
  await omp.dispose()
})
