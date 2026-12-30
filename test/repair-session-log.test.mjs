import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const frame = input => zstdCompressSync(input, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })

test('repair converts duplicate append tool results into surface replacements', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-repair-log-'))
  const log = join(dir, 'session.v4.jsonl.zstd')
  const header = { type: 'session', version: 4, id: 'session-x', seq: 0 }
  const advert = { type: 'assistant/message', seq: 1, surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'write', arguments: '{}' }] } } }
  const call = { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: '{}' } }
  const partial = { type: 'tool/result', seq: 3, surfaceOp: 'append', sourceEventSeqs: [2], data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', id: 'id-partial', content: [{ type: 'text', text: 'partial' }] } } }
  const final = { type: 'tool/result', seq: 4, surfaceOp: 'append', sourceEventSeqs: [2], data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', id: 'id-final', content: [{ type: 'text', text: 'done' }] } } }
  writeFileSync(log, Buffer.concat([frame(JSON.stringify(header) + '\n'), frame([advert, call, partial, final].map(e => JSON.stringify(e)).join('\n') + '\n')]))
  const run = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'repair-session-log.mjs'), log], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /converted=1/)
  const text = zstdDecompressSync(readFileSync(log).subarray(readFileSync(log).indexOf(Buffer.from('28b52ffd', 'hex'), 4))).toString('utf8')
  const events = text.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  const results = events.filter(e => e.type === 'tool/result')
  assert.equal(results[0].surfaceOp, 'append')
  assert.deepEqual(results[1].surfaceOp, { op: 'replace', startSeq: 3, endSeq: 3 })
  assert.deepEqual(results[1].sourceEventSeqs, [3])
  assert.equal(results[1].data.message.id, 'id-partial')
  assert.deepEqual(results[1].data.message.content, [{ type: 'text', text: 'done' }])
  rmSync(dir, { recursive: true, force: true })
})

test('repair closes unresolved tool calls by inserting a result before step/end and renumbering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-repair-log-'))
  const log = join(dir, 'session.v4.jsonl.zstd')
  const header = { type: 'session', version: 4, id: 'session-x' }
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    { type: 'assistant/message', surfaceOp: 'append', sourceEventSeqs: [9], data: { turn: 2, step: 1, message: { role: 'assistant', content: [] } } },
    { type: 'step/end', data: { turn: 2, step: 1 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ].map((event, seq) => ({ ...event, seq, time: 1000 + seq }))
  writeFileSync(log, Buffer.concat([frame(JSON.stringify(header) + '\n'), frame(events.map(e => JSON.stringify(e)).join('\n') + '\n')]))
  const run = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'repair-session-log.mjs'), log], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /inserted=1/)
  const buffer = readFileSync(log)
  const text = zstdDecompressSync(buffer.subarray(buffer.indexOf(Buffer.from('28b52ffd', 'hex'), 4))).toString('utf8')
  const out = text.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  assert.equal(out.length, 12)
  assert.deepEqual(out.map(e => e.seq), out.map((_, i) => i))
  assert.equal(out[4].type, 'tool/result')
  assert.equal(out[4].data.message.toolCallId, 'c1')
  assert.equal(out[4].data.message.isError, true)
  assert.deepEqual(out[4].sourceEventSeqs, [3])
  assert.equal(out[5].type, 'step/end')
  // 插入点之后的事件与引用整体后移 1
  assert.equal(out[9].type, 'assistant/message')
  assert.deepEqual(out[9].sourceEventSeqs, [10])
  rmSync(dir, { recursive: true, force: true })
})
