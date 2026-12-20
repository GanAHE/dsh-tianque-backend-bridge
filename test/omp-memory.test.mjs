import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OmpMemoryService } from '../lib/types/host/omp-memory.js'

/** 造一个带 mnemopi 核心表的临时 SQLite，写入两条记忆（其一已被取代）。 */
function makeDb(dir) {
  const dbPath = join(dir, 'mnemopi.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE episodic_memory (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE NOT NULL,
    content TEXT NOT NULL,
    source TEXT,
    timestamp TEXT,
    session_id TEXT DEFAULT 'default',
    importance REAL DEFAULT 0.5,
    metadata_json TEXT,
    memory_type TEXT DEFAULT 'unknown',
    tier INTEGER DEFAULT 1,
    scope TEXT DEFAULT 'global',
    superseded_by TEXT DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`)
  db.exec('CREATE TABLE memory_embeddings (memory_id TEXT)')
  db.exec('CREATE TABLE annotations (id TEXT, memory_id TEXT, kind TEXT, value TEXT)')
  const ins = db.prepare(
    'INSERT INTO episodic_memory (id, content, source, memory_type, importance, created_at, superseded_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  ins.run('m1', '用户偏好喝茶', 'chat', 'preference', 0.8, '2026-12-20 10:00:00', null)
  ins.run('m2', '已被取代的旧记忆', 'chat', 'fact', 0.5, '2026-12-19 10:00:00', 'm1')
  db.prepare('INSERT INTO memory_embeddings (memory_id) VALUES (?)').run('m1')
  db.close()
  return dbPath
}

test('lists memories, excludes superseded, honors the dbPath override', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-memory-'))
  const dbPath = makeDb(dir)
  try {
    const service = new OmpMemoryService({ dbPath: () => dbPath })
    const result = await service.handle({ op: 'list' })
    assert.equal(result.op, 'list')
    assert.equal(result.dbExists, true)
    assert.equal(result.dbPath, dbPath)
    assert.equal(result.count, 1)
    assert.equal(result.memories.length, 1)
    assert.equal(result.memories[0]?.id, 'm1')
    assert.equal(result.memories[0]?.content, '用户偏好喝茶')
    assert.equal(result.memories[0]?.memoryType, 'preference')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deletes a memory and its related embedding rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-memory-'))
  const dbPath = makeDb(dir)
  try {
    const service = new OmpMemoryService({ dbPath: () => dbPath })
    const result = await service.handle({ op: 'delete', id: 'm1' })
    assert.equal(result.op, 'delete')
    assert.equal(result.deleted, true)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const remaining = db.prepare('SELECT COUNT(*) AS c FROM episodic_memory').get()
    const embeddings = db.prepare('SELECT COUNT(*) AS c FROM memory_embeddings WHERE memory_id = ?').get('m1')
    db.close()
    assert.equal(remaining.c, 1, 'the superseded row m2 remains')
    assert.equal(embeddings.c, 0, 'm1 embedding was removed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing db reports dbExists=false without throwing', async () => {
  const service = new OmpMemoryService({ dbPath: () => join(tmpdir(), 'omp-memory-absent', 'mnemopi.db') })
  const result = await service.handle({ op: 'list' })
  assert.equal(result.dbExists, false)
  assert.equal(result.count, 0)
  assert.deepEqual(result.memories, [])
})

test('status reports the resolved db path and existence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-memory-'))
  const dbPath = makeDb(dir)
  try {
    const service = new OmpMemoryService({ dbPath: () => dbPath })
    const result = await service.handle({ op: 'status' })
    assert.equal(result.op, 'status')
    assert.equal(result.dbExists, true)
    assert.equal(result.dbPath, dbPath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('delete without an id throws', async () => {
  const service = new OmpMemoryService({ dbPath: () => join(tmpdir(), 'omp-memory-x', 'mnemopi.db') })
  await assert.rejects(() => service.handle({ op: 'delete' }), /id/)
})