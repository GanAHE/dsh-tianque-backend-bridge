import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { BACKEND_LABELS, designRouteOf, type BackendId } from '../shared/routes.js'
import { bridgeNotice } from './backend/notice.js'
import { findCodexSessionFile, hasOpenCodeTable, isInjectedUserText } from './session-catalog.js'

/**
 * 后端会话历史导入。
 *
 * 「打开」既有后端会话时只做预绑定，DSH 会话本身没有事件，界面上就是空白新会话。
 * 这里把后端侧的真实对话（用户 / 助手文本）按 DSH 的事件模型补写进目标会话：
 * 一问一答一个 turn、一个 step，表面事件用 `surfaceOp: 'append'` 追加，
 * 这样会话面板能像 DSH 原生历史一样回放，且不影响下一轮真正发往后端的请求
 * （适配器只取最后一条用户消息，历史上下文仍由后端 resume 提供）。
 */

/** 一条可直接展示的历史消息。 */
export interface HistoryEntry {
  role: 'user' | 'assistant'
  text: string
  model?: string
}

export interface HistoryImportTarget {
  dshSessionId: string
  backend: BackendId
  backendSessionId: string
  /** OMP 会话文件路径；由配置页的会话列表给出。 */
  file?: string
  /** 后端会话标题：写进导入提示，打开后一眼看出是哪段对话。 */
  title?: string
}

export interface HistoryImportOptions {
  /** OMP 会话根目录（默认 ~/.omp/agent/sessions）。 */
  ompSessionsDir?: string
  /** OpenCode 数据目录（默认 ~/.local/share/opencode）。 */
  opencodeDataDir?: string
  /** Codex home directory (future JSONL importer; currently used for a clear note). */
  codexHomeDir?: string
}

export interface HistoryImportResult {
  messages: number
  note?: string
}

/** 只读会话尾部：会话文件可达数十 MB，展示历史不需要整文件读入。 */
const TAIL_BYTES = 4 * 1024 * 1024
/** 最多导入的消息条数与单条 / 总字符上限，避免把超长工具输出灌进 DSH 会话。 */
const MAX_MESSAGES = 60
const MAX_MESSAGE_CHARS = 8000
const MAX_TOTAL_CHARS = 120_000

function defaultOpenCodeDataDir(): string {
  return join(homedir(), '.local', 'share', 'opencode')
}

function defaultCodexHomeDir(): string {
  return join(homedir(), '.codex')
}

/** 只读文件尾部若干字节并切行（首行可能被截断，丢弃）。 */
async function readTailLines(path: string, maxBytes: number): Promise<string[]> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)
    if (start > 0) lines.shift()
    return lines
  } finally {
    await handle.close()
  }
}

function normalizeText(text: string): string {
  const flat = text.replace(/[ \t]+$/gm, '').replace(/\n{4,}/g, '\n\n\n').trim()
  return flat.length > MAX_MESSAGE_CHARS ? `${flat.slice(0, MAX_MESSAGE_CHARS)}\n…（内容过长，已截断）` : flat
}

/** 取消息里的文本块（丢弃 thinking / toolCall / 图片等非文本块）。 */
function textBlocks(content: readonly { type?: string; text?: string }[] | undefined): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('\n')
}

/** 从尾部按条数与字符预算截取（保留最近的对话）。 */
function tailWithinBudget(entries: HistoryEntry[]): HistoryEntry[] {
  const kept: HistoryEntry[] = []
  let total = 0
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!
    if (kept.length >= MAX_MESSAGES) break
    if (total + entry.text.length > MAX_TOTAL_CHARS) break
    total += entry.text.length
    kept.push(entry)
  }
  return kept.reverse()
}

interface OmpMessageRecord {
  type?: string
  model?: string
  message?: { role?: string; content?: Array<{ type?: string; text?: string }> }
}

/** OMP 会话（jsonl）→ 历史消息。 */
export async function readOmpHistory(file: string): Promise<HistoryEntry[]> {
  const lines = await readTailLines(file, TAIL_BYTES)
  const entries: HistoryEntry[] = []
  for (const line of lines) {
    if (!line.includes('"type":"message"')) continue
    let record: OmpMessageRecord
    try {
      record = JSON.parse(line) as OmpMessageRecord
    } catch {
      continue
    }
    if (record.type !== 'message') continue
    const role = record.message?.role
    if (role !== 'user' && role !== 'assistant') continue
    const text = normalizeText(textBlocks(record.message?.content))
    if (text === '') continue
    // 注入到用户消息里的系统上下文（skill 目录、提醒等）不是真实对话。
    if (role === 'user' && isInjectedUserText(text)) continue
    entries.push({
      role,
      text,
      ...(typeof record.model === 'string' && record.model !== '' ? { model: record.model } : {}),
    })
  }
  return tailWithinBudget(entries)
}

interface CodexRecord {
  type?: string
  payload?: {
    type?: string
    role?: string
    model?: string
    content?: Array<{ type?: string; text?: string }>
  }
}

/**
 * Codex rollout（jsonl）→ 历史消息。
 *
 * 只取 `response_item` 里的 message：用户是 `input_text`，助手是 `output_text`；
 * reasoning / custom_tool_call / token_usage 等记录不是对话文本，跳过。
 * AGENTS.md、environment_context 一类注入内容同样跳过（与 OMP 一致）。
 */
export async function readCodexHistory(file: string): Promise<HistoryEntry[]> {
  const lines = await readTailLines(file, TAIL_BYTES)
  const entries: HistoryEntry[] = []
  let model: string | undefined
  for (const line of lines) {
    if (!line.includes('"response_item"') && !line.includes('"model"')) continue
    let record: CodexRecord
    try {
      record = JSON.parse(line) as CodexRecord
    } catch {
      continue
    }
    const payload = record.payload
    if (typeof payload?.model === 'string' && payload.model !== '') model = payload.model
    if (record.type !== 'response_item' || payload?.type !== 'message') continue
    const role = payload.role
    if (role !== 'user' && role !== 'assistant') continue
    const wanted = role === 'user' ? 'input_text' : 'output_text'
    const text = normalizeText((payload.content ?? [])
      .filter(block => typeof block.text === 'string' && (block.type === wanted || block.type === 'text'))
      .map(block => block.text as string)
      .join('\n'))
    if (text === '') continue
    if (role === 'user' && isInjectedUserText(text)) continue
    entries.push({ role, text, ...(model === undefined ? {} : { model }) })
  }
  return tailWithinBudget(entries)
}

interface OpenCodeMessageRow {
  id: string
  message: string
  part: string | null
  role?: string
}

/** OpenCode 数据库 → 历史消息（只取 text 分片，跳过工具与推理分片）。 */
export async function readOpenCodeHistory(dataDir: string, sessionId: string): Promise<HistoryEntry[]> {
  const dbPath = join(dataDir, 'opencode.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare(hasOpenCodeTable(db, 'session_message')
      ? `SELECT m.id AS id, m.type AS role, m.data AS message, p.data AS part
           FROM session_message m LEFT JOIN session_part p
             ON p.message_id = m.id AND p.session_id = m.session_id AND p.type = 'text'
          WHERE m.session_id = ? AND m.type IN ('user', 'assistant')
          ORDER BY m.seq, p.ordinal`
      : `SELECT m.id AS id, m.data AS message, p.data AS part
         FROM message m JOIN part p ON p.message_id = m.id
        WHERE m.session_id = ? AND json_extract(p.data, '$.type') = 'text'
        ORDER BY m.time_created ASC, p.time_created ASC, p.id ASC`,
    ).all(sessionId) as unknown as OpenCodeMessageRow[]
    const grouped = new Map<string, { role: 'user' | 'assistant'; texts: string[]; model?: string }>()
    for (const row of rows) {
      let message: { role?: string; modelID?: string; model?: { id?: string }; text?: string }
      let part: { type?: string; text?: string }
      try {
        message = JSON.parse(row.message)
        part = row.part === null ? {} : JSON.parse(row.part)
      } catch {
        continue
      }
      const role = row.role ?? message?.role
      if (role !== 'user' && role !== 'assistant') continue
      // v2 用户正文直接在 message.data，助手正文按 ordinal 存储在 session_part。
      const text = row.role === 'user' && message.text ? message.text : part?.text
      if (typeof text !== 'string') continue
      if (row.role === 'user' && message.text && grouped.has(row.id)) continue
      const model = message.modelID ?? message.model?.id
      const current = grouped.get(row.id)
        ?? { role, texts: [] as string[], ...(typeof model === 'string' && model !== '' ? { model } : {}) }
      current.texts.push(text)
      grouped.set(row.id, current)
    }
    const entries: HistoryEntry[] = []
    for (const value of grouped.values()) {
      const text = normalizeText(value.texts.join('\n'))
      if (text === '') continue
      if (value.role === 'user' && isInjectedUserText(text)) continue
      entries.push({ role: value.role, text, ...(value.model === undefined ? {} : { model: value.model }) })
    }
    return tailWithinBudget(entries)
  } finally {
    db.close()
  }
}

/** 会话 append 面（只用到追加表面事件的能力）。 */
interface LiveSession {
  append(type: string, data: unknown, opts?: { surfaceOp: 'append' }): unknown
  deriveMessages?(): readonly unknown[]
}

/** 会话标题服务（`@deepseek-ai/dsh-session-title`）；缺失时标题保持自动派生。 */
interface SessionTitleService {
  rename?(session: LiveSession, title: string): unknown
}

function liveSessionOf(ctx: Context, dshSessionId: string): LiveSession | undefined {
  const sessions = ctx.get('sessions') as { get?(sessionId: string): LiveSession | undefined } | undefined
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  return sessions.get(dshSessionId)
}

/** 「创建会话 → 预绑定」几乎同时发生，宿主侧会话可能还没进内存 store，短暂重试。 */
async function waitForSession(ctx: Context, dshSessionId: string): Promise<LiveSession | undefined> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const session = liveSessionOf(ctx, dshSessionId)
    if (session !== undefined) return session
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return undefined
}

/**
 * 用后端会话标题命名目标 DSH 会话（提交 `session/title`，自动派生不再覆盖）。
 *
 * 不这么做的话，DSH 会话标题只会取导入历史里第一条用户消息的前 48 字，
 * 侧边栏里就变成半句话，切走以后根本认不出是哪段对话。
 */
export function applySessionTitle(ctx: Context, dshSessionId: string, title: string | undefined): void {
  const name = title?.trim()
  if (name === undefined || name === '') return
  const session = liveSessionOf(ctx, dshSessionId)
  if (session === undefined) return
  const service = ctx.get('sessionTitle') as SessionTitleService | undefined
  if (service === undefined || typeof service.rename !== 'function') return
  try {
    service.rename(session, name)
  } catch {
    // 标题只是展示信息，命名失败不影响已经完成的绑定与历史导入。
  }
}

/**
 * 把后端历史写进目标 DSH 会话。
 *
 * 导入结果会以一条「上下文提示」写在历史最前面（DSH 把非用户来源的 user/message
 * 渲染成上下文卡片，不是用户气泡）：用户打开会话就知道这段对话来自哪个后端会话、
 * 导入了多少条；导入失败时也能当场看到原因，而不是又得到一个莫名其妙的空白会话。
 *
 * @returns 实际写入的消息条数；失败时带上可展示的说明，不影响已完成的预绑定。
 */
export async function importBackendHistory(
  ctx: Context,
  target: HistoryImportTarget,
  options: HistoryImportOptions = {},
): Promise<HistoryImportResult> {
  if (target.backend !== 'omp' && target.backend !== 'opencode' && target.backend !== 'codex') return { messages: 0 }
  const session = await waitForSession(ctx, target.dshSessionId)
  if (session === undefined) return { messages: 0, note: '目标 DSH 会话不在内存中，未导入历史' }
  // 已有消息的会话不重复导入（同一后端会话可能被接管多次）。
  if ((session.deriveMessages?.().length ?? 0) > 0) return { messages: 0 }
  const label = BACKEND_LABELS[target.backend]
  const title = target.title?.trim() ?? ''
  const sessionName = title === '' ? `（未命名，${target.backendSessionId.slice(0, 8)}）` : `「${title}」`
  let entries: HistoryEntry[] = []
  let note: string | undefined
  if (target.backend === 'omp' && (target.file === undefined || target.file === '')) {
    note = '缺少 OMP 会话文件路径'
  } else {
    try {
      if (target.backend === 'omp') {
        entries = await readOmpHistory(target.file as string)
      } else if (target.backend === 'codex') {
        // 列表给了文件路径就直接用；旧绑定/手工预绑定没有路径时按 id 找 rollout。
        const file = target.file !== undefined && target.file !== ''
          ? target.file
          : await findCodexSessionFile(options.codexHomeDir ?? defaultCodexHomeDir(), target.backendSessionId)
        if (file === undefined) note = '未找到 Codex 会话文件（rollout）'
        else entries = await readCodexHistory(file)
      } else {
        entries = await readOpenCodeHistory(options.opencodeDataDir ?? defaultOpenCodeDataDir(), target.backendSessionId)
      }
    } catch (error) {
      note = `读取后端历史失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  if (entries.length === 0 && note === undefined) note = '后端会话里没有可导入的文本消息'
  const headerText = note === undefined
    ? `从 ${label} 会话${sessionName}打开，已导入最近 ${entries.length} 条历史消息。更早的对话没有复制到 DSH，但后端会话上下文完整，直接继续发送即可。`
    : `从 ${label} 会话${sessionName}打开，但未能导入历史：${note}。后端会话本身仍可继续使用。`
  try {
    session.append('user/message', bridgeNotice(headerText), { surfaceOp: 'append' })
  } catch {
    // 提示卡片失败不影响历史导入本身。
  }
  if (entries.length === 0) return { messages: 0, ...(note === undefined ? {} : { note }) }
  const route = designRouteOf(target.backend) ?? `tianque-${target.backend}`
  let imported = 0
  let turn = 0
  let stepOpen = false
  const closeStep = (): void => {
    if (!stepOpen) return
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    stepOpen = false
  }
  try {
    for (const entry of entries) {
      // 每条用户消息开一个新 turn（助手回复并入同一步），贴近 DSH 原生轮次结构。
      if (entry.role === 'user' || turn === 0) {
        closeStep()
        turn += 1
        session.append('turn/start', { turn })
        session.append('step/start', { turn, step: 1 })
        stepOpen = true
      }
      if (entry.role === 'user') {
        session.append(
          'user/message',
          createUserMessage({ content: [{ type: 'text', text: entry.text }], source: { kind: 'user' } }),
          { surfaceOp: 'append' },
        )
      } else {
        session.append(
          'assistant/message',
          {
            turn,
            step: 1,
            message: createAssistantMessage({
              content: [{ type: 'text', text: entry.text }],
              source: { provider: route, model: entry.model ?? 'history' },
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        )
      }
      imported += 1
    }
    closeStep()
  } catch (error) {
    return {
      messages: imported,
      note: `历史导入中断（已写入 ${imported} 条）：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  return { messages: imported }
}
