import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectFilePaths, pathsFromArguments, presentFiles } from '../lib/types/host/backend/deliverables.js'

function fakeSession() {
  const appended = []
  return {
    appended,
    log: [{ type: 'turn/start', data: { turn: 3 } }, { type: 'step/start', data: { turn: 3, step: 1 } }],
    append(type, data, opts) {
      const seq = appended.length
      appended.push({ type, data, opts, seq })
      return { seq }
    },
  }
}

test('presentFiles writes the native deliverables lifecycle in order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-deliverables-'))
  const file = join(dir, 'island.html')
  writeFileSync(file, '<html></html>')
  try {
    const session = fakeSession()
    const ok = presentFiles(session, { turn: 3, step: 1 }, [{ path: file, description: '场景文件' }], { provider: 'tianque-omp', model: 'laptop/qwen' })
    assert.equal(ok, true)
    assert.deepEqual(session.appended.map(entry => entry.type), ['assistant/message', 'tool/call', 'deliverables/presented', 'tool/result'])
    const callId = session.appended[1].data.callId
    assert.equal(session.appended[0].data.message.content[0].id, callId)
    assert.equal(session.appended[0].data.message.content[0].name, 'present')
    assert.equal(session.appended[0].data.message.content[0].arguments, session.appended[1].data.arguments)
    assert.deepEqual(session.appended[2].data, { turn: 3, callId, files: [{ path: file, description: '场景文件' }] })
    assert.equal(session.appended[2].opts, undefined)
    assert.equal(session.appended[3].opts.surfaceOp, 'append')
    assert.deepEqual(session.appended[3].opts.sourceEventSeqs, [1])
    assert.equal(session.appended[3].data.message.toolCallId, callId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('path collection only keeps existing absolute paths from text and tool arguments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-deliverables-paths-'))
  const file = join(dir, 'preview.png')
  writeFileSync(file, 'x')
  const normalized = file.replace(/\\/g, '/')
  try {
    assert.deepEqual(collectFilePaths(`产物： ${file} 。另有 ${join(dir, 'missing.png')}`), [normalized])
    assert.deepEqual(pathsFromArguments({ path: file, content: 'x' }), [normalized])
    assert.deepEqual(pathsFromArguments({ command: 'ls' }), [])
    assert.deepEqual(collectFilePaths('no paths here'), [])
    // 目录根、目录本身、只有斜杠的碎片都不能当交付物（曾产出 "/\\" 这种垃圾卡片路径）
    assert.deepEqual(collectFilePaths('//'), [])
    assert.deepEqual(collectFilePaths('/\\'), [])
    assert.deepEqual(collectFilePaths(dir), [])
    assert.deepEqual(collectFilePaths(`${dir}/`), [])
    // 同一个文件的两种斜杠写法只算一个
    assert.deepEqual(collectFilePaths(`${file} ${normalized}`), [normalized])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('presentFiles refuses empty lists and invalid turns without writing', () => {
  const session = fakeSession()
  assert.equal(presentFiles(session, { turn: 3, step: 1 }, [], { provider: 'p', model: 'm' }), false)
  assert.equal(presentFiles(session, { turn: 0, step: 1 }, [{ path: '/tmp' }], { provider: 'p', model: 'm' }), false)
  assert.equal(session.appended.length, 0)
})
