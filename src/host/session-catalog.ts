import { open, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { ControlDeleteResult, ControlSessionEntry, ControlSessionList } from '../shared/control.js'
import type { BackendId } from '../shared/routes.js'
import type { BackendSessionStore } from './backend/registry.js'

export interface SessionCatalogOptions {
  /** OMP 会话根目录（默认 ~/.omp/agent/sessions），可配置覆盖。 */
  ompSessionsDir?: string
  /** OpenCode 数据目录（默认 ~/.local/share/opencode），可配置覆盖。 */
  opencodeDataDir?: string
  /**
   * DSH 会话是否仍存活（内存态 store 判定）。已 released 的会话不再回报
   * `dshSessionId`，前端据此只给「打开」而不是会失败的「跳转」。
   */
  isLiveDshSession?: (dshSessionId: string) => boolean
}

function defaultOmpSessionsDir(): string {
  return join(homedir(), '.omp', 'agent', 'sessions')
}

function defaultOpenCodeDataDir(): string {
  // OpenCode 使用 XDG 风格数据目录（Windows 上同样是 ~/.local/share/opencode）。
  return join(homedir(), '.local', 'share', 'opencode')
}

/** OMP 会话文件名形如 `2026-12-02T07-59-17-143Z_<uuid>.jsonl`。 */
function parseOmpFileName(name: string): { id: string; updatedAt?: string } | undefined {
  const match = name.match(/^(.+)_([0-9a-f-]{36})\.jsonl$/i)
  if (match === null) return undefined
  // 时间戳为 ISO 的 `-` 转义形（毫秒 3 位），还原为标准 ISO 再解析。
  const stamp = match[1]!.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
  const parsed = new Date(stamp)
  return { id: match[2]!, updatedAt: Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString() }
}

/** 单个会话最多读取的头部字节数；会话文件可达数十 MB，绝不整文件读入。 */
const HEAD_BYTES = 256 * 1024

/** 只读文件头部若干字节并切行（末行可能被截断，丢弃）。 */
async function readHeadLines(path: string, maxBytes = HEAD_BYTES): Promise<string[]> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)
    if (bytesRead >= maxBytes) lines.pop()
    return lines
  } finally {
    await handle.close()
  }
}

/** 桥/宿主注入的内容块，不能当作会话标题。 */
const INJECTED_TEXT = /^(<|DSH skill catalog|system-reminder|Today:|user:|# AGENTS\.md)/i

/** 是否为桥/宿主注入的伪用户内容（标题推导与历史导入共用同一判定）。 */
export function isInjectedUserText(text: string): boolean {
  return INJECTED_TEXT.test(text.trim())
}

function trimTitle(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 48 ? `${flat.slice(0, 48)}…` : flat
}

/** 标题为空时，取首条真实用户消息作为标题。 */
function titleFromUserMessage(lines: string[]): string {
  for (const line of lines) {
    if (!line.startsWith('{"type":"message"') || !line.includes('"role":"user"')) continue
    let record: { message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.message?.role !== 'user') continue
    const text = (record.message.content ?? [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text as string)
      .join(' ')
    if (text.trim() === '' || isInjectedUserText(text)) continue
    return trimTitle(text)
  }
  return ''
}

/** 首个 model_change 记录的模型 id，用于列表副标题。 */
function firstModel(lines: string[]): string | undefined {
  for (const line of lines) {
    if (!line.startsWith('{"type":"model_change"')) continue
    const matched = /"model":"((?:[^"\\]|\\.)*)"/.exec(line)
    if (matched?.[1] !== undefined && matched[1] !== '') return matched[1]
  }
  return undefined
}

async function listOmpSessions(options: SessionCatalogOptions): Promise<ControlSessionList> {
  const root = options.ompSessionsDir ?? defaultOmpSessionsDir()
  const sessions: ControlSessionEntry[] = []
  let slugs: string[]
  try {
    slugs = await readdir(root)
  } catch {
    return { backend: 'omp', sessions, error: `OMP 会话目录不存在：${root}` }
  }
  for (const slug of slugs) {
    let files: string[]
    try {
      files = await readdir(join(root, slug))
    } catch {
      continue
    }
    for (const file of files) {
      const parsed = parseOmpFileName(file)
      if (parsed === undefined) continue
      const path = join(root, slug, file)
      let title = ''
      let cwd = slug
      let updatedAt = parsed.updatedAt
      let model: string | undefined
      try {
        const lines = await readHeadLines(path)
        // 首行是 title 记录；第二行 session 记录携带真实 cwd。
        try {
          const head = JSON.parse(lines[0] ?? '') as { type?: string; title?: string }
          if (head.type === 'title' && typeof head.title === 'string') title = head.title
        } catch {
          // 首行损坏时忽略，继续用后续记录推导。
        }
        try {
          const sessionLine = JSON.parse(lines[1] ?? '') as { type?: string; cwd?: string }
          if (sessionLine.type === 'session' && typeof sessionLine.cwd === 'string' && sessionLine.cwd !== '') {
            cwd = sessionLine.cwd
          }
        } catch {
          // 同上。
        }
        if (title === '') title = titleFromUserMessage(lines)
        model = firstModel(lines)
        // 最后活动时间用文件 mtime（文件名为创建时间，不能反映最近使用）。
        updatedAt = (await stat(path)).mtime.toISOString()
      } catch {
        // 会话文件损坏时仍列出条目，标题回落到 id 前缀。
      }
      sessions.push({
        backendSessionId: parsed.id,
        // 标题留空表示"未命名"，由前端统一显示，避免把 id 前缀当成标题。
        title,
        cwd,
        ...(updatedAt === undefined ? {} : { updatedAt }),
        ...(model === undefined ? {} : { model }),
        file: path,
      })
    }
  }
  sessions.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return { backend: 'omp', sessions }
}

interface OpenCodeSessionRow {
  id: string
  title: string | null
  directory: string | null
  time_updated: number | null
  model: string | null
  time_archived: number | null
}

async function listOpenCodeSessions(options: SessionCatalogOptions): Promise<ControlSessionList> {
  const dbPath = join(options.opencodeDataDir ?? defaultOpenCodeDataDir(), 'opencode.db')
  let DatabaseSync: typeof import('node:sqlite').DatabaseSync
  try {
    ({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    return { backend: 'opencode', sessions: [], error: '当前 Node 运行时缺少 node:sqlite，无法枚举 OpenCode 会话' }
  }
  let db: import('node:sqlite').DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    return { backend: 'opencode', sessions: [], error: `无法打开 OpenCode 数据库：${error instanceof Error ? error.message : String(error)}` }
  }
  try {
    const rows = db.prepare(
      `SELECT id, title, directory, time_updated, model, time_archived FROM session ORDER BY time_updated DESC LIMIT 200`,
    ).all() as unknown as OpenCodeSessionRow[]
    return {
      backend: 'opencode',
      sessions: rows
        .filter(row => row.time_archived === null || row.time_archived === 0)
        .map(row => ({
          backendSessionId: row.id,
          title: row.title ?? '',
          ...(row.directory === null ? {} : { cwd: row.directory }),
          ...(row.time_updated === null ? {} : { updatedAt: new Date(row.time_updated).toISOString() }),
          ...(row.model === null ? {} : { model: row.model }),
        })),
    }
  } catch (error) {
    return { backend: 'opencode', sessions: [], error: `OpenCode 会话查询失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    db.close()
  }
}

export class BackendSessionCatalog {
  constructor(
    private readonly store: BackendSessionStore,
    private readonly options: SessionCatalogOptions = {},
  ) {}

  /** 懒加载：仅在配置页展开对应 tab 时调用。 */
  async list(backend: BackendId): Promise<ControlSessionList> {
    const result = backend === 'omp'
      ? await listOmpSessions(this.options)
      : backend === 'opencode'
        ? await listOpenCodeSessions(this.options)
        : { backend, sessions: [] as ControlSessionEntry[] }
    // 合并 sessions.json 绑定：标出已绑定 DSH 会话的后端会话。
    const bindings = this.store.list()
    for (const entry of result.sessions) {
      const bound = bindings.find(record => record.backend === backend && record.backendSessionId === entry.backendSessionId)
      if (bound === undefined) continue
      if (this.options.isLiveDshSession?.(bound.dshSessionId) === false) continue
      entry.dshSessionId = bound.dshSessionId
    }
    return result
  }

  /** 后端会话已绑定的 DSH 会话（打开/跳转用）。 */
  boundDshSession(backend: BackendId, backendSessionId: string): string | undefined {
    return this.store.list().find(record => record.backend === backend && record.backendSessionId === backendSessionId)?.dshSessionId
  }

  /** 都删语义：后端会话 + 绑定记录一并删除；DSH 会话由调用方决定。 */
  async deleteBackendSession(backend: BackendId, backendSessionId: string): Promise<ControlDeleteResult> {
    let backendDeleted = false
    let note: string | undefined
    if (backend === 'omp') {
      const list = await listOmpSessions(this.options)
      const entry = list.sessions.find(session => session.backendSessionId === backendSessionId)
      if (entry?.file !== undefined) {
        await unlink(entry.file).then(() => { backendDeleted = true }).catch(() => undefined)
      }
    } else if (backend === 'opencode') {
      const dbPath = join(this.options.opencodeDataDir ?? defaultOpenCodeDataDir(), 'opencode.db')
      try {
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(dbPath)
        try {
          db.exec('BEGIN')
          for (const table of ['message', 'part', 'todo', 'session']) {
            db.prepare(`DELETE FROM ${table} WHERE ${table === 'session' ? 'id' : 'session_id'} = ?`).run(backendSessionId)
          }
          db.exec('COMMIT')
          backendDeleted = true
        } catch (error) {
          db.exec('ROLLBACK')
          note = `OpenCode 记录删除失败：${error instanceof Error ? error.message : String(error)}`
        } finally {
          db.close()
        }
      } catch (error) {
        note = `OpenCode 数据库不可用：${error instanceof Error ? error.message : String(error)}`
      }
    }
    const binding = this.boundDshSession(backend, backendSessionId)
    if (binding !== undefined) await this.store.remove(binding).catch(() => undefined)
    return { backendDeleted, bindingDeleted: binding !== undefined, dshDeleted: false, ...(note === undefined ? {} : { note }) }
  }
}
