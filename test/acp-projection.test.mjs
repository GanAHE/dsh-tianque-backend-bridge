import test from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '@deepseek-ai/dsh-session'
import { BackendToolJournal } from '../lib/types/host/backend/tool-journal.js'
import { AcpProjection } from '../lib/types/host/backends/acp-projection.js'

const encode = text => Buffer.from(text).toString('base64')
const terminal = { sessionUpdate: 'terminal_update', terminalId: 'terminal-1' }
const tool = { sessionUpdate: 'tool_call_update', toolCallId: 'call-1' }

test('Codex v2 links terminal snapshots by reference and preserves failed output', () => {
  const projection = new AcpProjection()
  projection.project({ ...terminal, command: 'pwd' })
  const [call] = projection.project({
    ...tool, kind: 'execute', status: 'in_progress',
    content: [{ type: 'terminal', terminalId: terminal.terminalId }],
  })
  assert.equal(call.name, 'execute')
  assert.equal(call.arguments.command, 'pwd')
  projection.project({ ...terminal, sessionUpdate: 'terminal_output_chunk', data: encode('preliminary') })
  projection.project({ ...terminal, output: { data: encode('权限不足') }, exitStatus: { exitCode: 1 } })
  const [result] = projection.project({ ...tool, status: 'failed' })
  assert.equal(result.isError, true)
  assert.match(result.result, /权限不足/)
  assert.doesNotMatch(result.result, /preliminary/)
  assert.deepEqual(projection.project({ ...tool, status: 'failed' }), [])
})

test('v1 raw tool fields, nested v2 text chunks and duplicate assistant snapshots', () => {
  const projection = new AcpProjection()
  const [start] = projection.project({ ...tool, sessionUpdate: 'tool_call', rawInput: { path: 'readme' }, kind: 'read' })
  assert.equal(start.arguments.path, 'readme')
  assert.equal(projection.project({ ...tool, status: 'completed', rawOutput: 'ok' })[0].result, 'ok')
  for (const text of ['你', '好']) projection.project({
    sessionUpdate: 'tool_call_content_chunk', toolCallId: 'x',
    content: { type: 'content', content: { type: 'text', text } },
  })
  assert.equal(projection.project({ ...tool, toolCallId: 'x', status: 'completed' })[0].result, '你好')
  const full = { sessionUpdate: 'agent_message', messageId: 'msg', content: [{ type: 'text', text: '你好' }] }
  assert.equal(projection.project(full)[0].text, '你好')
  assert.deepEqual(projection.project(full), [])
})

test('Codex terminal updates survive DSH surface replacement and full replay', () => {
  const session = Session.create('s')
  const journal = new BackendToolJournal({ get: () => ({ get: () => session }) })
  const context = { provider: 'tianque-codex', model: 'fixture' }
  for (let turn = 1; turn <= 25; turn++) {
    const projection = new AcpProjection()
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    const call = { ...tool, toolCallId: 'call-' + turn }
    for (const update of [
      { ...terminal, command: 'echo demo' },
      { ...call, kind: 'execute', title: 'echo demo', status: 'in_progress', rawInput: { command: 'echo demo' },
        content: [{ type: 'terminal', terminalId: terminal.terminalId }] },
      { ...terminal, sessionUpdate: 'terminal_output_chunk', data: encode('输出') },
      { ...terminal, sessionUpdate: 'terminal_output_chunk', data: encode(String(turn)) },
      { ...terminal, exitStatus: { exitCode: 0 } },
      { ...call, status: 'completed', name: 'exec_command' },
    ]) {
      for (const event of projection.project(update)) journal.record('s', event, context)
    }
    journal.settlePending('s')
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const replay = Session.create('s', JSON.parse(JSON.stringify(session.log)))
  const messages = replay.deriveMessages()
  assert.equal(messages.length, 50)
  assert.equal(messages.at(-1).content[0].text, '输出25')
  assert.equal(messages[0].content[0].name, 'execute')
  assert.equal(JSON.parse(messages[0].content[0].arguments).command, 'echo demo')
})
