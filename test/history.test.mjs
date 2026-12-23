import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importBackendHistory, readOmpHistory } from '../lib/types/host/history.js'

/** 记录 append 调用的假会话。 */
function fakeSession() {
  const events = []
  return {
    events,
    append(type, data, opts) {
      events.push({ type, data, opts })
    },
    deriveMessages: () => events.filter(event => event.type === 'user/message' || event.type === 'assistant/message'),
  }
}

function fakeContext(session) {
  return { get: name => name === 'sessions' ? { get: () => session } : undefined }
}

async function makeOmpFixture(lines) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-history-'))
  const file = join(root, 'session.jsonl')
  await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n'))
  return { root, file }
}

function ompMessage(role, text, extra = {}) {
  return { type: 'message', model: 'qwen3.8-27b', message: { role, content: [{ type: 'text', text }] }, ...extra }
}

test('OMP history keeps real user/assistant text and drops tool and injected records', async () => {
  const { root, file } = await makeOmpFixture([
    { type: 'title', v: 1, title: '示例' },
    { type: 'session', version: 3, cwd: 'D:\\Code\\Demo' },
    ompMessage('user', '第一个问题'),
    { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: '工具输出' }] } },
    ompMessage('assistant', '第一个回答'),
    ompMessage('user', 'system-reminder: 注入内容'),
    ompMessage('assistant', '第二个回答'),
  ])
  try {
    const entries = await readOmpHistory(file)
    assert.deepEqual(entries.map(entry => [entry.role, entry.text]), [
      ['user', '第一个问题'],
      ['assistant', '第一个回答'],
      ['assistant', '第二个回答'],
    ])
    assert.equal(entries[0].model, 'qwen3.8-27b')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('history import writes a context notice, turn/step brackets and surface appends', async () => {
  const { root, file } = await makeOmpFixture([
    { type: 'title', v: 1, title: '' },
    ompMessage('user', '第一个问题'),
    ompMessage('assistant', '第一个回答'),
  ])
  try {
    const session = fakeSession()
    const result = await importBackendHistory(
      fakeContext(session),
      { dshSessionId: 'session-1', backend: 'omp', backendSessionId: 'abc', file, title: '示例会话' },
    )
    assert.equal(result.messages, 2)
    // 首条是上下文提示卡（非用户来源），打开会话即可知道来源与条数。
    const notice = session.events[0]
    assert.equal(notice.type, 'user/message')
    assert.equal(notice.data.source.kind, 'tianque-bridge-notice')
    assert.match(notice.data.content[0].text, /从 OMP 会话「示例会话」打开，已导入最近 2 条历史消息/)
    assert.deepEqual(session.events.slice(1).map(event => event.type), [
      'turn/start',
      'step/start',
      'user/message',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    const user = session.events[3]
    assert.deepEqual(user.opts, { surfaceOp: 'append' })
    assert.equal(user.data.role, 'user')
    assert.equal(user.data.source.kind, 'user')
    const assistant = session.events[4]
    assert.deepEqual(assistant.opts, { surfaceOp: 'append' })
    assert.equal(assistant.data.message.source.provider, 'tianque-omp')
    assert.equal(assistant.data.message.source.model, 'qwen3.8-27b')
    assert.deepEqual(assistant.data.message.content, [{ type: 'text', text: '第一个回答' }])
    assert.deepEqual(session.events[6].data, { turn: 1, reason: { kind: 'completed' } })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('history import starts a new turn for each user message and closes the last one', async () => {
  const { root, file } = await makeOmpFixture([
    ompMessage('user', '问题一'),
    ompMessage('assistant', '回答一'),
    ompMessage('user', '问题二'),
    ompMessage('assistant', '回答二'),
  ])
  try {
    const session = fakeSession()
    const result = await importBackendHistory(
      fakeContext(session),
      { dshSessionId: 'session-1', backend: 'omp', backendSessionId: 'abc', file },
    )
    assert.equal(result.messages, 4)
    // 首条是提示卡，其余是两轮问答的边界与消息。
    assert.deepEqual(session.events.slice(1).map(event => event.type), [
      'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
      'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
    ])
    assert.equal(session.events[7].data.turn, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('history import is skipped when the target session already has messages', async () => {
  const { root, file } = await makeOmpFixture([ompMessage('user', '问题')])
  try {
    const session = fakeSession()
    session.append('user/message', { role: 'user' }, { surfaceOp: 'append' })
    const result = await importBackendHistory(
      fakeContext(session),
      { dshSessionId: 'session-1', backend: 'omp', backendSessionId: 'abc', file },
    )
    assert.equal(result.messages, 0)
    assert.equal(session.events.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('history import reports the reason on a missing OMP file and says so in the session', async () => {
  const session = fakeSession()
  const result = await importBackendHistory(
    fakeContext(session),
    { dshSessionId: 'session-1', backend: 'omp', backendSessionId: 'abc' },
  )
  assert.equal(result.messages, 0)
  assert.equal(result.note, '缺少 OMP 会话文件路径')
  // 失败也要在会话里说明原因，不能又是一个没有解释的空白会话。
  assert.match(session.events[0].data.content[0].text, /未能导入历史：缺少 OMP 会话文件路径/)
})

test('OpenCode history reads text parts in message order', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'dsh-opencode-'))
  const db = new DatabaseSync(join(root, 'opencode.db'))
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT)`)
  const insertMessage = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
  const insertPart = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)')
  insertMessage.run('m1', 'ses_x', 1, JSON.stringify({ role: 'user', modelID: 'v4-flash' }))
  insertPart.run('p1', 'm1', 1, JSON.stringify({ type: 'text', text: '你好' }))
  insertMessage.run('m2', 'ses_x', 2, JSON.stringify({ role: 'assistant', modelID: 'v4-flash' }))
  insertPart.run('p2', 'm2', 2, JSON.stringify({ type: 'text', text: '在的' }))
  insertPart.run('p3', 'm2', 3, JSON.stringify({ type: 'tool', tool: 'read' }))
  // 其他会话的消息不能混进来。
  insertMessage.run('m3', 'ses_other', 4, JSON.stringify({ role: 'user' }))
  insertPart.run('p4', 'm3', 4, JSON.stringify({ type: 'text', text: '别的会话' }))
  db.close()
  try {
    const session = fakeSession()
    const result = await importBackendHistory(
      { get: name => name === 'sessions' ? { get: () => session } : undefined },
      { dshSessionId: 'session-1', backend: 'opencode', backendSessionId: 'ses_x' },
      { opencodeDataDir: root },
    )
    assert.equal(result.messages, 2)
    // 过滤掉首条提示卡，只看真实对话消息。
    assert.deepEqual(
      session.events
        .filter(event => event.type === 'assistant/message' || (event.type === 'user/message' && event.data.source.kind === 'user'))
        .map(event => [event.type, event.data.role ?? event.data.message.role]),
      [['user/message', 'user'], ['assistant/message', 'assistant']],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---- Codex rollout 历史导入 ----

import { mkdir } from 'node:fs/promises'
import { readCodexHistory } from '../lib/types/host/history.js'

const CODEX_ID = '01a29ba6-6747-7370-bf4c-d21052210b6c'

function codexMessage(role, text) {
  return {
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
  }
}

async function makeCodexFixture(lines) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-history-'))
  const day = join(root, 'sessions', '2026', '12', '22')
  await mkdir(day, { recursive: true })
  const file = join(day, `rollout-2026-12-22T10-48-23-${CODEX_ID}.jsonl`)
  await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n'))
  return { root, file }
}

test('Codex history keeps user/assistant text and drops reasoning, tools and injected context', async () => {
  const { root, file } = await makeCodexFixture([
    { type: 'session_meta', payload: { id: CODEX_ID, cwd: 'D:\\Code\\Demo' } },
    { type: 'turn_context', payload: { model: 'gpt-5-codex' } },
    codexMessage('user', '# AGENTS.md instructions for D:\\Code\\Demo'),
    codexMessage('user', '<environment_context>cwd</environment_context>'),
    codexMessage('user', '第一个问题'),
    { type: 'response_item', payload: { type: 'reasoning', summary: [] } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', arguments: '{}' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', output: '工具输出' } },
    codexMessage('assistant', '第一个回答'),
    { type: 'token_usage_record', payload: { model: 'gpt-5-codex', usage: { input_tokens: 10 } } },
  ])
  try {
    const entries = await readCodexHistory(file)
    assert.deepEqual(entries.map(entry => [entry.role, entry.text]), [
      ['user', '第一个问题'],
      ['assistant', '第一个回答'],
    ])
    assert.equal(entries[0].model, 'gpt-5-codex')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('importBackendHistory writes Codex history into the DSH session and finds the rollout by id', async () => {
  const { root } = await makeCodexFixture([
    { type: 'session_meta', payload: { id: CODEX_ID, cwd: 'D:\\Code\\Demo' } },
    codexMessage('user', '问题'),
    codexMessage('assistant', '回答'),
  ])
  try {
    const session = fakeSession()
    const result = await importBackendHistory(
      fakeContext(session),
      { dshSessionId: 'session-codex', backend: 'codex', backendSessionId: CODEX_ID, title: '渲染修复' },
      { codexHomeDir: root },
    )
    assert.equal(result.messages, 2)
    assert.equal(result.note, undefined)
    const texts = session.events
      .filter(event => event.type === 'user/message' || event.type === 'assistant/message')
      .map(event => JSON.stringify(event.data))
    assert.ok(texts.some(text => text.includes('问题')))
    assert.ok(texts.some(text => text.includes('回答')))
    assert.ok(texts[0].includes('Codex'), 'header notice should name the backend')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex history import reports a missing rollout instead of silently importing nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-missing-'))
  try {
    const session = fakeSession()
    const result = await importBackendHistory(
      fakeContext(session),
      { dshSessionId: 'session-codex', backend: 'codex', backendSessionId: CODEX_ID },
      { codexHomeDir: root },
    )
    assert.equal(result.messages, 0)
    assert.match(result.note, /未找到 Codex 会话文件/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
