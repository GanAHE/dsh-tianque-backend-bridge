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

