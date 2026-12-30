import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendSessionCatalog, findCodexSessionFile } from '../lib/types/host/session-catalog.js'
import { BackendSessionStore } from '../lib/types/host/backend/registry.js'

const SESSION_ID = '01a235c3-d897-72b4-a271-43ef169bc61a'

async function makeOmpFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-omp-sessions-'))
  const slug = join(root, '--D--Code-Demo--')
  await mkdir(slug)
  const file = join(slug, `2026-12-02T07-59-17-143Z_${SESSION_ID}.jsonl`)
  await writeFile(file, [
    JSON.stringify({ type: 'title', v: 1, title: '示例会话', updatedAt: '2026-12-02T07:59:20.000Z' }),
    JSON.stringify({ type: 'session', version: 3, id: SESSION_ID, cwd: 'D:\\Code\\Demo' }),
  ].join('\n'))
  return { root, slug, file }
}

test('OMP catalog reads title, cwd and merges dsh bindings', async () => {
  const { root, file } = await makeOmpFixture()
  const storeFile = join(root, 'sessions.json')
  try {
    const store = new BackendSessionStore(storeFile)
    await store.prebind({
      dshSessionId: 'session-1',
      backend: 'omp',
      backendSessionId: SESSION_ID,
      backendSessionFile: file,
      cwd: 'D:\\Code\\Demo',
      model: 'deepseek/flash',
      planMode: false,
    })
    const catalog = new BackendSessionCatalog(store, { ompSessionsDir: root })
    const list = await catalog.list('omp')
    assert.equal(list.error, undefined)
    assert.equal(list.sessions.length, 1)
    const entry = list.sessions[0]
    assert.equal(entry.backendSessionId, SESSION_ID)
    assert.equal(entry.title, '示例会话')
    assert.equal(entry.cwd, 'D:\\Code\\Demo')
    assert.equal(entry.dshSessionId, 'session-1')
    assert.equal(catalog.boundDshSession('omp', SESSION_ID), 'session-1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('prebind keeps one binding per backend session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prebind-'))
  try {
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    const record = {
      backend: 'omp',
      backendSessionId: SESSION_ID,
      cwd: '',
      model: '',
      planMode: false,
    }
    await store.prebind({ ...record, dshSessionId: 'session-old' })
    await store.prebind({ ...record, dshSessionId: 'session-new' })
    assert.equal(store.list().length, 1)
    assert.equal(store.get('session-old'), undefined)
    assert.equal(store.get('session-new').prebound, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---- Codex 会话目录（session_index.jsonl + rollout 文件） ----

const CODEX_ID = '01a29ba6-6747-7370-bf4c-d21052210b6c'

async function makeCodexFixture({ withIndex = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-home-'))
  const day = join(root, 'sessions', '2026', '12', '22')
  await mkdir(day, { recursive: true })
  const file = join(day, `rollout-2026-12-22T10-48-23-${CODEX_ID}.jsonl`)
  await writeFile(file, [
    JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, cwd: 'D:\\Code\\Demo' } }),
    JSON.stringify({ type: 'turn_context', payload: { cwd: 'D:\\Code\\Demo', model: 'gpt-5-codex' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修复渲染问题' }] } }),
  ].join('\n'))
  if (withIndex) {
    await writeFile(join(root, 'session_index.jsonl'), `${JSON.stringify({ id: CODEX_ID, thread_name: '渲染修复', updated_at: '2026-12-22T02:50:35.2500971Z' })}\n`)
  }
  return { root, file }
}

test('Codex catalog reads index title plus rollout cwd/model/file', async () => {
  const { root, file } = await makeCodexFixture()
  try {
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    const catalog = new BackendSessionCatalog(store, { codexHomeDir: root })
    const list = await catalog.list('codex')
    assert.equal(list.error, undefined)
    assert.equal(list.sessions.length, 1)
    const entry = list.sessions[0]
    assert.equal(entry.backendSessionId, CODEX_ID)
    assert.equal(entry.title, '渲染修复')
    assert.equal(entry.cwd, 'D:\\Code\\Demo')
    assert.equal(entry.model, 'gpt-5-codex')
    assert.equal(entry.file, file)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex catalog still lists sessions without an index file', async () => {
  const { root } = await makeCodexFixture({ withIndex: false })
  try {
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    const catalog = new BackendSessionCatalog(store, { codexHomeDir: root })
    const list = await catalog.list('codex')
    assert.equal(list.error, undefined)
    assert.equal(list.sessions.length, 1)
    // 没有索引标题时回落到首条真实用户消息。
    assert.equal(list.sessions[0].title, '修复渲染问题')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex catalog reports a missing session directory instead of an empty silent list', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-empty-'))
  try {
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    const catalog = new BackendSessionCatalog(store, { codexHomeDir: root })
    const list = await catalog.list('codex')
    assert.equal(list.sessions.length, 0)
    assert.match(list.error, /未找到 Codex 会话/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex delete removes the rollout file and its index row', async () => {
  const { root, file } = await makeCodexFixture()
  try {
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    await store.prebind({
      dshSessionId: 'session-codex', backend: 'codex', backendSessionId: CODEX_ID,
      cwd: 'D:\\Code\\Demo', model: 'gpt-5-codex', planMode: false,
    })
    const catalog = new BackendSessionCatalog(store, { codexHomeDir: root })
    const result = await catalog.deleteBackendSession('codex', CODEX_ID)
    assert.equal(result.backendDeleted, true)
    assert.equal(result.bindingDeleted, true)
    const { readFile } = await import('node:fs/promises')
    await assert.rejects(readFile(file, 'utf8'))
    const index = await readFile(join(root, 'session_index.jsonl'), 'utf8')
    assert.equal(index.includes(CODEX_ID), false)
    assert.equal((await catalog.list('codex')).sessions.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('Codex catalog uses session_meta.id for forked rollouts, not the filename suffix', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-fork-'))
  const day = join(root, 'sessions', '2026', '12', '22')
  await mkdir(day, { recursive: true })
  const parent = '01a29ba6-6747-7370-bf4c-d21052210b6c'
  const child = '01a29e2a-aacc-7183-a13e-75af93a94ea7'
  const file = join(day, `rollout-2026-12-22T22-32-06-${parent}_${child}.jsonl`)
  await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: parent, session_id: parent, cwd: 'D:\\Code\\Demo' } }) + '\n')
  try {
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    const catalog = new BackendSessionCatalog(store, { codexHomeDir: root })
    const list = await catalog.list('codex')
    assert.equal(list.sessions.length, 1)
    assert.equal(list.sessions[0].backendSessionId, parent)
    assert.equal(list.sessions[0].file, file)
    assert.equal(await findCodexSessionFile(root, parent), file)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex deletes all rollouts of a thread, preserving a different thread with a matching suffix', async t => {
  const { root, file } = await makeCodexFixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const other = file.replace('10-48-23', '12-48-23')
  const fork = file.replace(CODEX_ID, CODEX_ID + '_' + SESSION_ID)
  for (const [path, id] of [[other, SESSION_ID], [fork, CODEX_ID]]) {
    await writeFile(path, JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }))
  }
  const catalog = new BackendSessionCatalog(new BackendSessionStore(join(root, 'sessions.json')), { codexHomeDir: root })
  assert.equal((await catalog.deleteBackendSession('codex', CODEX_ID)).backendDeleted, true)
  assert.equal(await findCodexSessionFile(root, CODEX_ID), undefined)
  assert.equal(await findCodexSessionFile(root, SESSION_ID), other)
})

for (const backend of ['codex', 'opencode', 'omp']) {
  test(backend + ' delete retains the binding when backend record is missing', async t => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-delete-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    await store.prebind({ backend, backendSessionId: SESSION_ID, dshSessionId: 's', cwd: root, model: 'm', planMode: false })
    const catalog = new BackendSessionCatalog(store, { codexHomeDir: root, opencodeDataDir: root, ompSessionsDir: root })
    const result = await catalog.deleteBackendSession(backend, SESSION_ID)
    assert.equal(result.backendDeleted, false)
    assert.equal(result.bindingDeleted, false)
    assert.ok(store.get('s'))
  })
}

test('OpenCode v2 supports listing, history, busy guard and deleting one session', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readOpenCodeHistory } = await import('../lib/types/host/history.js')
  const root = await mkdtemp(join(tmpdir(), 'dsh-oc-v2-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = new DatabaseSync(join(root, 'opencode.db'))
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY,title TEXT,directory TEXT,model TEXT,time_updated INTEGER,time_archived INTEGER,time_busy INTEGER,time_idle INTEGER)")
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER,type TEXT,data TEXT)")
  db.exec("CREATE TABLE session_part (session_id TEXT,message_id TEXT,ordinal INTEGER,type TEXT,data TEXT)")
  db.exec("INSERT INTO session_v2 VALUES ('s','demo','/',NULL,3,NULL,1,2), ('busy','active','/',NULL,2,NULL,3,1)")
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?)').run('u','s',1,'user',JSON.stringify({text:'问题'}))
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?)').run('a','s',2,'assistant',JSON.stringify({model:{id:'m'}}))
  for (const ordinal of [2, 1]) db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?)').run('s','a',ordinal,'text',JSON.stringify({type:'text',text:'答'+ordinal}))
  db.close()
  const catalog = new BackendSessionCatalog(new BackendSessionStore(join(root, 'sessions.json')), { opencodeDataDir: root })
  assert.equal((await catalog.list('opencode')).sessions.length, 2)
  assert.deepEqual(await readOpenCodeHistory(root, 's'), [
    { role: 'user', text: '问题' }, { role: 'assistant', text: '答1\n答2', model: 'm' },
  ])
  assert.equal((await catalog.deleteBackendSession('opencode', 'busy')).backendDeleted, false)
  assert.equal((await catalog.deleteBackendSession('opencode', 's')).backendDeleted, true)
  assert.deepEqual(await readOpenCodeHistory(root, 's'), [])
  assert.deepEqual((await catalog.list('opencode')).sessions.map(entry => entry.backendSessionId), ['busy'])
})
