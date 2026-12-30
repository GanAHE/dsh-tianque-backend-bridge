import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendSessionStore } from '../lib/types/host/backend/registry.js'

test('session store persists fixed backend bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-backend-store-'))
  try {
    const file = join(root, 'sessions.json')
    const store = new BackendSessionStore(file)
    await store.load()
    await store.put('dsh-1', { id: 'omp-1', backend: 'omp', model: 'provider/model', planMode: false }, '/work')
    const reopened = new BackendSessionStore(file)
    await reopened.load()
    assert.equal(reopened.require('dsh-1').backend, 'omp')
    assert.equal(reopened.require('dsh-1').backendSessionId, 'omp-1')
    assert.equal(JSON.parse(await readFile(file, 'utf8')).records.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('session store creates its parent directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-backend-store-'))
  try {
    const file = join(root, 'nested', 'sessions.json')
    const store = new BackendSessionStore(file)
    await store.load()
    await store.put('dsh-2', { id: 'oc-1', backend: 'opencode', model: 'provider/model', planMode: true }, '/work')
    assert.equal((await reopened(file)).require('dsh-2').planMode, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('putIfAbsent rejects a backend change for an existing session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-backend-store-'))
  try {
    const store = new BackendSessionStore(join(root, 'sessions.json'))
    await store.putIfAbsent('dsh-3', { id: 'omp-1', backend: 'omp', model: 'provider/model', planMode: false }, '/work')
    await assert.rejects(() => store.putIfAbsent('dsh-3', { id: 'oc-1', backend: 'opencode', model: 'provider/model', planMode: false }, '/work'), /BACKEND_IMMUTABLE/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('load self-heals dsh self-bindings and legacy cli-* backends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-backend-store-'))
  try {
    const file = join(root, 'sessions.json')
    await writeFile(file, JSON.stringify({
      version: 1,
      records: [
        { dshSessionId: 'dsh-legacy-dsh', backend: 'dsh', backendSessionId: 'dsh-legacy-dsh', cwd: '/work', model: 'native', planMode: false, createdAt: 'x', updatedAt: 'x' },
        { dshSessionId: 'dsh-legacy-cli', backend: 'cli-pi', backendSessionId: 'pi-1', cwd: '/work', model: 'm', planMode: false, createdAt: 'x', updatedAt: 'x' },
        { dshSessionId: 'dsh-omp', backend: 'omp', backendSessionId: 'omp-1', cwd: '/work', model: 'm', planMode: false, createdAt: 'x', updatedAt: 'x' },
      ],
    }), 'utf8')
    const store = await reopened(file)
    assert.equal(store.get('dsh-legacy-dsh'), undefined)
    assert.equal(store.require('dsh-legacy-cli').backend, 'pi')
    assert.equal(store.require('dsh-omp').backend, 'omp')
    const persisted = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(persisted.version, 2)
    assert.deepEqual(persisted.records.map(record => record.dshSessionId), ['dsh-legacy-cli', 'dsh-omp'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function reopened(file) {
  const store = new BackendSessionStore(file)
  await store.load()
  return store
}

test('concurrent updates to separate sessions do not lose newer snapshots', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-concurrent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'sessions.json')
  const store = new BackendSessionStore(file)
  const ids = Array.from({ length: 40 }, (_, i) => 'id-' + i)
  await Promise.all(ids.map(id => store.put(id, { id, backend: 'codex', model: 'm', planMode: false }, root)))
  await Promise.all(ids.map((id, i) => i % 2 ? store.update(id, { model: id }) : store.remove(id)))
  const next = new BackendSessionStore(file)
  await next.load()
  assert.equal(next.list().length, 20)
  for (const row of next.list()) assert.equal(row.dshSessionId, row.model)
})
