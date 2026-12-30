import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendToolJournal } from '../lib/types/host/backend/tool-journal.js'

const context = { provider: 'tianque-omp', model: 'laptop/qwen4-max' }

function fakeContext(session) {
  return {
    get: name => (name === 'sessions' ? { get: () => session } : undefined),
  }
}

function fakeSession({ failAssistant = false } = {}) {
  const appended = []
  const session = {
    log: [
      { type: 'turn/start', data: { turn: 7 } },
      { type: 'step/start', data: { turn: 7, step: 1 } },
    ],
    appended,
    append(type, data, opts) {
      if (type === 'assistant/message' && failAssistant) throw new Error('surface rejected')
      const seq = appended.length
      appended.push({ type, data, opts, seq })
      return { seq }
    },
  }
  return session
}

test('projects backend tool calls as an advertised lifecycle', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))

  journal.record('session-1', {
    type: 'tool-call',
    callId: 'call-1',
    name: 'bash',
    arguments: { command: 'ls' },
  }, context)
  journal.record('session-1', {
    type: 'tool-result',
    callId: 'call-1',
    result: { content: [{ type: 'text', text: 'a.txt' }] },
  }, context)

  assert.equal(session.appended.length, 3)
  const [advertise, call, result] = session.appended

  // 1) 先声明：assistant/message 里必须有一个 tool-call 内容块
  assert.equal(advertise.type, 'assistant/message')
  assert.equal(advertise.opts.surfaceOp, 'append')
  const block = advertise.data.message.content[0]
  assert.equal(block.type, 'tool-call')
  assert.equal(block.id, 'call-1')
  assert.equal(block.name, 'bash')
  assert.equal(typeof block.arguments, 'string')
  assert.deepEqual(advertise.data.stream, [])

  // 2) 再调用：name / arguments 必须与声明逐字节一致，否则会话校验失败
  assert.equal(call.type, 'tool/call')
  assert.equal(call.data.callId, block.id)
  assert.equal(call.data.name, block.name)
  assert.equal(call.data.arguments, block.arguments)
  assert.equal(call.data.turn, 7)
  assert.equal(call.data.step, 1)

  // 3) 结果：按 callId 关联，surfaceOp append
  assert.equal(result.type, 'tool/result')
  assert.equal(result.data.message.toolCallId, 'call-1')
  assert.equal(result.data.message.content[0].text, 'a.txt')
  assert.deepEqual(result.opts, { surfaceOp: 'append', sourceEventSeqs: [1] })
})

test('writes nothing when the advertisement is rejected', () => {
  const session = fakeSession({ failAssistant: true })
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', {
    type: 'tool-call',
    callId: 'call-2',
    name: 'bash',
    arguments: { command: 'pwd' },
  }, context)
  // 声明失败时绝不能留下无主的 tool/call，否则会话会变成 corrupt
  assert.equal(session.appended.length, 0)
})

test('ignores non-tool events and survives a missing session', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'text-delta', text: 'hi' }, context)
  assert.equal(session.appended.length, 0)

  const orphan = new BackendToolJournal({ get: () => undefined })
  assert.doesNotThrow(() => orphan.record('session-2', {
    type: 'tool-call',
    callId: 'call-9',
    name: 'read',
    arguments: {},
  }, context))
})

test('clips oversized tool output', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'tool-call', callId: 'call-3', name: 'bash', arguments: {} }, context)
  journal.record('session-1', { type: 'tool-result', callId: 'call-3', result: 'x'.repeat(10_000) }, context)
  const text = session.appended[2].data.message.content[0].text
  assert.ok(text.length < 5_000, `expected clipped text, got ${text.length}`)
  assert.ok(text.endsWith('（已截断）'))
})

test('streaming tool updates append once then replace, keeping a single advertised lifecycle', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'tool-call', callId: 'call-1', name: 'exec', arguments: { command: 'build' } }, context)
  journal.record('session-1', { type: 'tool-update', callId: 'call-1', result: 'line 1\n' }, context)
  journal.record('session-1', { type: 'tool-update', callId: 'call-1', result: 'line 2\n' }, context)
  journal.record('session-1', { type: 'tool-result', callId: 'call-1', result: 'done' }, context)
  const results = session.appended.filter(entry => entry.type === 'tool/result')
  assert.equal(results.length, 3)
  // 首条 append 关联声明序号；其后一律 replace 上一条结果，避免第二条 append 关闭生命周期后再开孤儿
  assert.deepEqual(results[0].opts.sourceEventSeqs, [1])
  assert.equal(results[0].opts.surfaceOp, 'append')
  assert.deepEqual(results[1].opts.surfaceOp, { op: 'replace', startSeq: results[0].seq, endSeq: results[0].seq })
  assert.deepEqual(results[2].opts.surfaceOp, { op: 'replace', startSeq: results[1].seq, endSeq: results[1].seq })
  // replace 只允许改 content：message.id 等非 content 字段必须沿用首条结果
  assert.equal(results[1].data.message.id, results[0].data.message.id)
  assert.equal(results[2].data.message.id, results[0].data.message.id)
})

test('orphan streaming updates without a declared call are ignored', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'tool-update', callId: 'terminal-9', result: 'x' }, context)
  assert.equal(session.appended.length, 0)
})

test('subagent spawn and completion project as a single tool card lifecycle', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'subagent', subagent: { subagentSessionId: 'child-1', name: 'reviewer', task: 'review diff', state: { state: 'running' } } }, context)
  journal.record('session-1', { type: 'subagent', subagent: { subagentSessionId: 'child-1', state: { state: 'running' } } }, context)
  journal.record('session-1', { type: 'subagent', subagent: { subagentSessionId: 'child-1', state: { state: 'idle', stopReason: 'end_turn' } } }, context)
  const calls = session.appended.filter(entry => entry.type === 'tool/call')
  const results = session.appended.filter(entry => entry.type === 'tool/result')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].data.name, 'subagent:reviewer')
  assert.equal(results.length, 1)
  // 收尾后再 running 视为子代理恢复：重新声明一张新卡
  journal.record('session-1', { type: 'subagent', subagent: { subagentSessionId: 'child-1', state: { state: 'running' } } }, context)
  assert.equal(session.appended.filter(entry => entry.type === 'tool/call').length, 2)
})

test('partial then final tool result uses append once and replace afterwards', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'tool-call', callId: 'c1', name: 'write', arguments: { path: 'a' } }, context)
  journal.record('session-1', { type: 'tool-update', callId: 'c1', result: 'partial' }, context)
  journal.record('session-1', { type: 'tool-update', callId: 'c1', result: 'more' }, context)
  journal.record('session-1', { type: 'tool-result', callId: 'c1', result: 'done' }, context)
  const results = session.appended.filter(entry => entry.type === 'tool/result')
  assert.equal(results.length, 3)
  assert.equal(results[0].opts.surfaceOp, 'append')
  assert.deepEqual(results[1].opts.surfaceOp, { op: 'replace', startSeq: results[0].seq, endSeq: results[0].seq })
  assert.deepEqual(results[2].opts.surfaceOp, { op: 'replace', startSeq: results[1].seq, endSeq: results[1].seq })
})

test('orphan tool result advertises a lifecycle before writing', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'tool-result', callId: 'orphan', result: 'late' }, context)
  const types = session.appended.map(entry => entry.type)
  assert.deepEqual(types, ['assistant/message', 'tool/call', 'tool/result'])
  assert.equal(session.appended[2].opts.surfaceOp, 'append')
})

test('settlePending closes an open tool call with an error result', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'tool-call', callId: 'open-1', name: 'bash', arguments: { command: 'x' } }, context)
  journal.settlePending('session-1')
  const results = session.appended.filter(entry => entry.type === 'tool/result')
  assert.equal(results.length, 1)
  assert.equal(results[0].data.message.isError, true)
  assert.equal(results[0].opts.surfaceOp, 'append')
  // 幂等：再调一次不会重复写
  journal.settlePending('session-1')
  assert.equal(session.appended.filter(entry => entry.type === 'tool/result').length, 1)
})

test('settlePending ignores other sessions', () => {
  const session = fakeSession()
  const journal = new BackendToolJournal(fakeContext(session))
  journal.record('session-1', { type: 'tool-call', callId: 'open-1', name: 'bash', arguments: {} }, context)
  journal.settlePending('session-other')
  assert.equal(session.appended.filter(entry => entry.type === 'tool/result').length, 0)
  journal.settlePending('session-1')
  assert.equal(session.appended.filter(entry => entry.type === 'tool/result').length, 1)
})

test('journal isolates identical tool IDs across sessions and retains more than 200 active calls', () => {
  const sessions = { a: fakeSession(), b: fakeSession() }
  const journal = new BackendToolJournal({ get: () => ({ get: id => sessions[id] }) })
  for (let i = 0; i < 220; i++) {
    for (const id of ['a', 'b']) journal.record(id, { type: 'tool-call', callId: String(i), name: 'exec', arguments: { id } }, context)
  }
  for (const id of ['a', 'b']) {
    for (let i = 0; i < 220; i++) journal.record(id, { type: 'tool-result', callId: String(i), result: id }, context)
    journal.settlePending(id)
    const entries = sessions[id].appended
    assert.equal(entries.length, 660)
    assert.ok(entries.filter(e => e.type === 'tool/result').every(e => e.data.message.content[0].text === id))
  }
})
