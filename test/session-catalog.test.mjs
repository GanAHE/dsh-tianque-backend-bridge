import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendSessionCatalog } from '../lib/types/host/session-catalog.js'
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
