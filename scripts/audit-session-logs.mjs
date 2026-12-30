/**
 * 会话历史安全审计：扫描 DSH 会话日志里「桥接写入类」损坏（致命：整份历史拒绝加载）。
 *
 * 检查三类：
 *  - orphan：tool/result 无声明/未开始的生命周期；
 *  - dup-append：同一 call 第二条 surfaceOp 'append' 的 tool/result（v4 校验首条即关闭生命周期）；
 *  - identity：tool/result replace 的非 content 字段与被覆盖结果不一致（content-only 规则）。
 *
 * 用法：node scripts/audit-session-logs.mjs [sessionsRoot] [--repair]
 * 默认只检查并以非零退出码报告；--repair 对命中文件调用 repair-session-log.mjs（自动备份）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 4247762216
const root = process.argv[2] !== undefined && !process.argv[2].startsWith('--') ? process.argv[2] : join(homedir(), '.dsh', 'sessions')
const repair = process.argv.includes('--repair')

function readLog(path) {
  const buffer = readFileSync(path)
  const lines = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid frame magic at ${offset}`)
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
    const text = zstdDecompressSync(buffer.subarray(start, offset)).toString('utf8')
    for (const line of text.split(/\r?\n/)) if (line.trim() !== '') lines.push(JSON.parse(line))
  }
  return lines
}

function classAudit(events) {
  const advertised = new Set()
  const started = new Set()
  const appendResult = new Map()
  const bySeq = new Map(events.map(event => [event.seq, event]))
  const issues = []
  const pending = new Set()
  for (const event of events) {
    if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type === 'tool-call') { advertised.add(block.id); pending.add(block.id) }
      }
      continue
    }
    if (event.type === 'tool/call') {
      started.add(event.data?.callId)
      continue
    }
    if (event.type === 'step/end' || event.type === 'turn/end') {
      // 未闭合的 tool-call 会让 step/end 被校验器拒绝、整份历史无法加载。
      if (pending.size > 0) issues.push(`unresolved@${event.seq}`)
      pending.clear()
      continue
    }
    if (event.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId ?? event.data?.toolCallId
    if (event.surfaceOp === 'append') {
      if (!advertised.has(callId) || !started.has(callId)) issues.push(`orphan@${event.seq}`)
      else if (appendResult.has(callId)) issues.push(`dup-append@${event.seq}`)
      pending.delete(callId)
      appendResult.set(callId, event.seq)
    } else if (event.surfaceOp?.op === 'replace') {
      const original = bySeq.get(event.surfaceOp.startSeq)
      if (original?.type === 'tool/result') {
        const a = JSON.stringify({ ...original.data.message, content: null })
        const b = JSON.stringify({ ...event.data.message, content: null })
        if (a !== b) issues.push(`identity@${event.seq}`)
      }
    }
  }
  return issues
}

const hits = []
let scanned = 0
for (const project of readdirSync(root)) {
  const projectDir = join(root, project)
  if (!statSync(projectDir).isDirectory()) continue
  for (const session of readdirSync(projectDir)) {
    const log = join(projectDir, session, 'session.v4.jsonl.zstd')
    if (!existsSync(log)) continue
    scanned += 1
    try {
      const issues = classAudit(readLog(log))
      if (issues.length > 0) hits.push({ log, issues })
    } catch (error) {
      hits.push({ log, issues: [`decode:${error.message}`] })
    }
  }
}
console.log(`scanned=${scanned} corrupt=${hits.length}`)
for (const hit of hits) console.log(`${hit.log}  ${hit.issues.slice(0, 4).join(',')}`)
if (repair) {
  for (const hit of hits) {
    if (hit.issues.some(issue => issue.startsWith('decode:'))) continue
    const run = spawnSync(process.execPath, [join(import.meta.dirname, 'repair-session-log.mjs'), hit.log], { encoding: 'utf8' })
    console.log(run.status === 0 ? `repaired ${hit.log}` : `repair failed ${hit.log}: ${run.stderr}`)
  }
}
process.exit(hits.length === 0 ? 0 : 1)
