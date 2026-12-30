/**
 * 修复被「重复 append 工具结果」写坏的 DSH 会话历史（SessionFormatError:
 * tool/result … has no advertised tool lifecycle）。
 *
 * 背景：桥接旧版把流式部分结果与最终结果都按 surfaceOp 'append' 写 tool/result；
 * v4 校验里第一条 append 结果即关闭该 call 的生命周期，第二条 append 被判孤儿，
 * 整份历史拒绝加载。本脚本把同 call 的后续 append 结果改写成 replace（覆盖上一条
 * 结果表面节点），并丢弃 truly 无主的孤儿结果；不改动 seq，故无需重排引用。
 *
 * 用法：node scripts/repair-session-log.mjs <session.v4.jsonl.zstd|会话目录> [--dry-run]
 * 改写前自动备份为 <原文件>.bak-<时间戳>。
 */
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 4247762216
const target = process.argv[2]
const dryRun = process.argv.includes('--dry-run')
if (target === undefined) {
  console.error('usage: node scripts/repair-session-log.mjs <session.v4.jsonl.zstd|dir> [--dry-run]')
  process.exit(2)
}
const logPath = existsSync(target) && statSync(target).isDirectory() ? join(target, 'session.v4.jsonl.zstd') : target
if (!existsSync(logPath)) {
  console.error(`not found: ${logPath}`)
  process.exit(2)
}

/** 结构扫描拼接 zstd 帧（与 dsh-session-persistence-jsonl 的容器格式一致）。 */
function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid frame magic at ${offset}`)
    offset += 4
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    for (;;) {
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      offset += blockType === 1 ? 1 : blockSize
      if (lastBlock) break
    }
    if (checksum) offset += 4
    frames.push([start, offset])
  }
  return frames
}

const buffer = readFileSync(logPath)
const lines = []
for (const [start, end] of scanFrames(buffer)) {
  const text = zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
  for (const line of text.split(/\r?\n/)) if (line.trim() !== '') lines.push(line)
}
const events = lines.map(line => JSON.parse(line))

const advertised = new Set()
for (const event of events) {
  if (event.type !== 'assistant/message') continue
  for (const block of event.data?.message?.content ?? []) {
    if (block?.type === 'tool-call' && typeof block.id === 'string') advertised.add(block.id)
  }
}
const started = new Set()
const bySeq = new Map(events.map(event => [event.seq, event]))
const appendResultSeq = new Map()
let converted = 0
let dropped = 0
const kept = []
for (const event of events) {
  if (event.type === 'tool/call') {
    started.add(event.data?.callId)
    kept.push(event)
    continue
  }
  if (event.type === 'tool/result' && event.surfaceOp !== 'append' && event.surfaceOp?.op === 'replace') {
    const original = bySeq.get(event.surfaceOp.startSeq)
    if (original?.type === 'tool/result' && original.data?.message !== undefined) {
      const before = JSON.stringify({ ...event.data.message, content: null })
      const target = { ...original.data.message, content: event.data.message?.content }
      if (before !== JSON.stringify({ ...target, content: null })) {
        event.data.message = target
        converted += 1
      }
    }
    kept.push(event)
    continue
  }
  if (event.type === 'tool/result' && event.surfaceOp === 'append') {
    const callId = event.data?.message?.toolCallId ?? event.data?.toolCallId
    if (!advertised.has(callId) || !started.has(callId)) {
      dropped += 1
      continue
    }
    const previous = appendResultSeq.get(callId)
    if (previous !== undefined) {
      event.surfaceOp = { op: 'replace', startSeq: previous, endSeq: previous }
      event.sourceEventSeqs = [previous]
      // replace 只允许改 content：非 content 字段（含 message.id）沿用被覆盖的那条结果。
      const original = bySeq.get(previous)
      if (original?.data?.message !== undefined) {
        event.data.message = { ...original.data.message, content: event.data.message?.content }
      }
      converted += 1
    }
    appendResultSeq.set(callId, event.seq)
    kept.push(event)
    continue
  }
  kept.push(event)
}

// ── 未闭合的 tool-call 收尾 ────────────────────────────────────────────────
// 会话校验在 step/end、turn/end 处要求所有已声明的 tool-call 都已闭合。旧版桥接
// （未含 settlePending）在后端中断时会留下未闭合调用 → 整份历史拒绝加载。
// 修复：在该 step/end 之前插入一条 isError 的 tool/result，之后的 seq 与所有引用整体后移。
let repairedEvents = kept
let inserted = 0

function pendingAtBoundaries(list) {
  const pending = new Map()
  const insertions = new Map()
  for (const event of list) {
    if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type === 'tool-call' && typeof block.id === 'string') pending.set(block.id, { callSeq: undefined })
      }
    } else if (event.type === 'tool/call') {
      const entry = pending.get(event.data?.callId)
      if (entry !== undefined) entry.callSeq = event.seq
    } else if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      pending.delete(event.data?.message?.toolCallId)
    } else if (event.type === 'step/end' || event.type === 'turn/end') {
      if (pending.size > 0) {
        insertions.set(event, [...pending.entries()].map(([callId, entry]) => ({ callId, callSeq: entry.callSeq, turn: event.data?.turn, step: event.data?.step })))
        pending.clear()
      }
    }
  }
  return insertions
}

const headerEvent = kept[0]?.type === 'session' ? kept[0] : undefined
const bodyEvents = headerEvent === undefined ? kept : kept.slice(1)
const insertions = pendingAtBoundaries(bodyEvents)
if (insertions.size > 0) {
  const oldToNew = new Map()
  const out = []
  const synthetic = new Set()
  let seq = 0
  for (const event of bodyEvents) {
    const list = insertions.get(event)
    if (list !== undefined) {
      for (const pendingCall of list) {
        const callSeq = pendingCall.callSeq === undefined ? undefined : oldToNew.get(pendingCall.callSeq)
        const resultEvent = {
          type: 'tool/result',
          seq,
          time: event.time ?? Date.now(),
          surfaceOp: 'append',
          ...(callSeq === undefined ? {} : { sourceEventSeqs: [callSeq] }),
          data: {
            turn: pendingCall.turn,
            step: pendingCall.step,
            message: {
              role: 'tool',
              source: { kind: 'tool', callId: pendingCall.callId },
              toolCallId: pendingCall.callId,
              content: [{ type: 'text', text: '工具调用未返回结果（回合中断，桥接已补记结果）' }],
              isError: true,
              id: randomUUID(),
            },
          },
        }
        out.push(resultEvent)
        synthetic.add(resultEvent)
        seq += 1
        inserted += 1
      }
    }
    oldToNew.set(event.seq, seq)
    event.seq = seq
    seq += 1
    out.push(event)
  }
  const mapSeq = value => (oldToNew.has(value) ? oldToNew.get(value) : value)
  for (const event of out) {
    if (synthetic.has(event)) continue
    if (Array.isArray(event.sourceEventSeqs)) event.sourceEventSeqs = event.sourceEventSeqs.map(mapSeq)
    if (event.surfaceOp !== null && typeof event.surfaceOp === 'object') {
      event.surfaceOp = { ...event.surfaceOp, startSeq: mapSeq(event.surfaceOp.startSeq), endSeq: mapSeq(event.surfaceOp.endSeq) }
    }
    if (Array.isArray(event.data?.messageSeqs)) event.data.messageSeqs = event.data.messageSeqs.map(mapSeq)
    if (Array.isArray(event.data?.shadowedSeqs)) event.data.shadowedSeqs = event.data.shadowedSeqs.map(mapSeq)
    if (event.data?.shadowedRange !== undefined && event.data?.shadowedRange !== null) {
      event.data.shadowedRange = { ...event.data.shadowedRange, start: mapSeq(event.data.shadowedRange.start), end: mapSeq(event.data.shadowedRange.end) }
    }
  }
  repairedEvents = headerEvent === undefined ? out : [headerEvent, ...out]
}

console.log(`events=${events.length} converted=${converted} dropped=${dropped} inserted=${inserted}`)
if (dryRun) {
  console.log('dry-run: no write')
  process.exit(0)
}
if (converted === 0 && dropped === 0 && inserted === 0) {
  console.log('nothing to repair')
  process.exit(0)
}
const backup = `${logPath}.bak-${Date.now()}`
copyFileSync(logPath, backup)
const header = repairedEvents[0]
const body = repairedEvents.slice(1).map(event => JSON.stringify(event)).join('\n') + '\n'
const checksummed = input => zstdCompressSync(input, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
writeFileSync(logPath, Buffer.concat([checksummed(JSON.stringify(header) + '\n'), checksummed(body)]))
console.log(`repaired: ${logPath}\nbackup: ${backup}`)
