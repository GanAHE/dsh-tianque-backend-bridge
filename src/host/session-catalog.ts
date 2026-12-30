import { randomUUID } from 'node:crypto'
import { open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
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
  /** Codex home directory (default `~/.codex`). */
  codexHomeDir?: string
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

function defaultCodexHomeDir(): string {
  return join(homedir(), '.codex')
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

/** OpenCode 2.6 使用 session_v2、session_message 和 session_part。 */
export function hasOpenCodeTable(db: import('node:sqlite').DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

function openCodeModel(value: string | null): string | undefined {
  if (!value) return undefined
  if (!value.startsWith('{')) return value
  try {
    const model = JSON.parse(value)
    const id = model.id ?? model.modelID
    return typeof id === 'string' && model.providerID ? model.providerID + '/' + id : undefined
  } catch {
    return undefined
  }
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
    const table = hasOpenCodeTable(db, 'session_v2') ? 'session_v2' : 'session'
    const rows = db.prepare(
      'SELECT id, title, directory, time_updated, model, time_archived FROM ' + table +
      ' WHERE COALESCE(time_archived, 0) = 0 ORDER BY time_updated DESC LIMIT 200',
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
          ...(row.model === null ? {} : { model: openCodeModel(row.model) }),
        })),
    }
  } catch (error) {
    return { backend: 'opencode', sessions: [], error: `OpenCode 会话查询失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    db.close()
  }
}

interface CodexSessionIndexRow { id?: string; thread_name?: string; updated_at?: string }

/** rollout 文件名末尾的 uuid 才是会话 id（fork 文件名里还带着父会话 id）。 */
const CODEX_ROLLOUT_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

/** 只扫 `sessions/YYYY/MM/DD`，避免把 Codex 其它数据目录当日程读。 */
async function codexRolloutFiles(root: string): Promise<string[]> {
  const base = join(root, 'sessions')
  const found: string[] = []
  let years: string[]
  try {
    years = await readdir(base)
  } catch {
    return found
  }
  for (const year of years) {
    if (!/^\d{4}$/.test(year)) continue
    let months: string[]
    try {
      months = await readdir(join(base, year))
    } catch {
      continue
    }
    for (const month of months) {
      if (!/^\d{2}$/.test(month)) continue
      let days: string[]
      try {
        days = await readdir(join(base, year, month))
      } catch {
        continue
      }
      for (const day of days) {
        if (!/^\d{2}$/.test(day)) continue
        let names: string[]
        try {
          names = await readdir(join(base, year, month, day))
        } catch {
          continue
        }
        for (const name of names) {
          if (CODEX_ROLLOUT_ID.test(name)) found.push(join(base, year, month, day, name))
        }
      }
    }
  }
  return found
}

/** 按会话 id 找 rollout 文件（历史导入 / 删除都用它）。 */
export async function findCodexSessionFile(root: string, sessionId: string): Promise<string | undefined> {
  return (await codexRollouts(root)).filter(row => row.id === sessionId).at(-1)?.file
}

/** 文件名与线程 id 不一定相同。列表、导入和删除共享同一套解析规则。 */
async function codexRollouts(root: string) {
  const files = await codexRolloutFiles(root)
  const rows: Array<{ file: string; id: string; mtime: number; head: ReturnType<typeof codexHeadInfo> }> = []
  // 限制并行文件句柄，避免一次打开几千份历史。
  for (let i = 0; i < files.length; i += 12) {
    await Promise.all(files.slice(i, i + 12).map(async file => {
      const info = await stat(file).catch(() => undefined)
      if (!info?.isFile()) return
      const head = codexHeadInfo(await readHeadLines(file, 64 * 1024).catch(() => []))
      const id = head.id ?? CODEX_ROLLOUT_ID.exec(file)?.[1]
      if (id) rows.push({ file, id, mtime: info.mtimeMs, head })
    }))
  }
  return rows.sort((a, b) => a.mtime - b.mtime || a.file.localeCompare(b.file))
}

/** 从会话头部取 cwd / 模型 / 首条真实用户消息（标题兜底）+ 真实线程 id。 */
function codexHeadInfo(lines: string[]): { id?: string; cwd?: string; model?: string; title: string } {
  let id: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let title = ''
  for (const line of lines) {
    if (cwd === undefined && line.includes('"session_meta"')) {
      try {
        const parsed = JSON.parse(line) as { payload?: { cwd?: string; id?: string; session_id?: string } }
        if (typeof parsed.payload?.cwd === 'string' && parsed.payload.cwd !== '') cwd = parsed.payload.cwd
        // forked rollout 的文件名后缀不是真实线程 id；session_meta 的 `id` 才是。
        // (`session_id` 是 fork 的根/父线程 id，会跟别条撞。)
        const metaId = parsed.payload?.id ?? parsed.payload?.session_id
        if (typeof metaId === 'string' && metaId !== '') id = metaId
      } catch {
        // 头部损坏时继续用后续记录。
      }
    }
    if (model === undefined) {
      const matched = /"model"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line)
      if (matched?.[1] !== undefined && matched[1] !== '') model = matched[1]
    }
    if (title === '' && line.includes('"response_item"') && line.includes('"user"')) {
      try {
        const parsed = JSON.parse(line) as { payload?: { type?: string; role?: string; content?: Array<{ type?: string; text?: string }> } }
        const payload = parsed.payload
        if (payload?.type === 'message' && payload.role === 'user') {
          const text = (payload.content ?? [])
            .filter(block => typeof block.text === 'string' && (block.type === 'input_text' || block.type === 'text'))
            .map(block => block.text as string)
            .join(' ')
          if (text.trim() !== '' && !isInjectedUserText(text)) title = trimTitle(text)
        }
      } catch {
        // 单行损坏忽略。
      }
    }
    if (cwd !== undefined && model !== undefined && title !== '') break
  }
  return { ...(id === undefined ? {} : { id }), ...(cwd === undefined ? {} : { cwd }), ...(model === undefined ? {} : { model }), title }
}

/** rollout 文件头部 session_meta 里的真实线程 id（forks 的文件名后缀不可靠）。 */
export async function readCodexRolloutSessionId(file: string): Promise<string | undefined> {
  try {
    return codexHeadInfo(await readHeadLines(file, 64 * 1024)).id
  } catch {
    return undefined
  }
}

/**
 * Codex 会话目录：`session_index.jsonl` 给标题与时间，rollout 文件给 cwd / 模型 / 文件路径。
 * 索引缺失（旧版 CLI）时直接按 rollout 文件枚举，不再报「索引不可用」。
 */
async function listCodexSessions(options: SessionCatalogOptions): Promise<ControlSessionList> {
  const root = options.codexHomeDir ?? defaultCodexHomeDir()
  const byId = new Map((await codexRollouts(root)).map(row => [row.id, row]))
  const index = new Map<string, CodexSessionIndexRow>()
  try {
    const text = await readFile(join(root, 'session_index.jsonl'), 'utf8')
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === '') continue
      try {
        const row = JSON.parse(line) as CodexSessionIndexRow
        if (typeof row.id === 'string' && row.id !== '') index.set(row.id, row)
      } catch {
        // 单行损坏忽略。
      }
    }
  } catch {
    // 没有索引也能用 rollout 文件列表。
  }
  const ids = [...new Set([...byId.keys(), ...index.keys()])]
  if (ids.length === 0) {
    return { backend: 'codex', sessions: [], error: `未找到 Codex 会话（${join(root, 'sessions')}）` }
  }
  const sessions: ControlSessionEntry[] = []
  for (const id of ids) {
    const rollout = byId.get(id)
    const file = rollout?.file
    const row = index.get(id)
    let cwd: string | undefined
    let model: string | undefined
    let title = typeof row?.thread_name === 'string' ? row.thread_name : ''
    let updatedAt = typeof row?.updated_at === 'string' ? row.updated_at : undefined
    if (rollout) {
      cwd = rollout.head.cwd
      model = rollout.head.model
      if (title === '') title = rollout.head.title
      updatedAt = new Date(rollout.mtime).toISOString()
    }
    sessions.push({
      backendSessionId: id,
      title,
      ...(cwd === undefined ? {} : { cwd }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
      ...(model === undefined ? {} : { model }),
      ...(file === undefined ? {} : { file }),
    })
  }
  sessions.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return { backend: 'codex', sessions: sessions.slice(0, 200) }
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
        : backend === 'codex'
          ? await listCodexSessions(this.options)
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
    } else if (backend === 'codex') {
      const root = this.options.codexHomeDir ?? defaultCodexHomeDir()
      const matches = (await codexRollouts(root)).filter(row => row.id === backendSessionId)
      for (const { file, head } of matches) {
        // 无法确认归属时保留文件，不凭 fork 后缀删除。
        if (!head.id || await readCodexRolloutSessionId(file) !== backendSessionId) {
          throw new Error('无法确认 Codex 会话归属，已停止删除')
        }
      }
      for (const { file } of matches) await unlink(file)
      backendDeleted = matches.length > 0
      // 索引里残留的行会让会话列表继续显示已删会话，一并清掉。
      const indexPath = join(root, 'session_index.jsonl')
      try {
        const text = await readFile(indexPath, 'utf8')
        const kept = text.split(/\r?\n/).filter(line => {
          if (line.trim() === '') return false
          try {
            return (JSON.parse(line) as CodexSessionIndexRow).id !== backendSessionId
          } catch {
            return true
          }
        })
        if (kept.length < text.split(/\r?\n/).filter(line => line.trim()).length) {
          const temporary = indexPath + '.' + randomUUID() + '.tmp'
          try {
            await writeFile(temporary, kept.length === 0 ? '' : kept.join('\n') + '\n', 'utf8')
            if (await readFile(indexPath, 'utf8') !== text) throw new Error('Codex 索引正在更新，请刷新后重试')
            await rename(temporary, indexPath)
            backendDeleted = true
          } finally {
            await unlink(temporary).catch(() => undefined)
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    } else if (backend === 'opencode') {
      const dbPath = join(this.options.opencodeDataDir ?? defaultOpenCodeDataDir(), 'opencode.db')
      try {
        const { DatabaseSync } = await import('node:sqlite')
        await stat(dbPath)
        const db = new DatabaseSync(dbPath)
        try {
          db.exec('PRAGMA foreign_keys = ON')
          db.exec('BEGIN IMMEDIATE')
          const v2 = hasOpenCodeTable(db, 'session_v2')
          if (v2) {
            const busy = db.prepare('SELECT time_busy, time_idle FROM session_v2 WHERE id = ?').get(backendSessionId)
            if (Number(busy?.time_busy ?? 0) > Number(busy?.time_idle ?? 0)) throw new Error('会话仍在运行，请先停止')
          }
          const tables = v2 ? ['session_part', 'session_message', 'session_inbox', 'session_asset'] : ['part', 'message', 'todo']
          for (const table of tables) {
            if (hasOpenCodeTable(db, table)) db.prepare('DELETE FROM ' + table + ' WHERE session_id = ?').run(backendSessionId)
          }
          if (hasOpenCodeTable(db, 'event_sequence')) {
            db.prepare('DELETE FROM event_sequence WHERE aggregate_id = ?').run(backendSessionId)
          }
          const deleted = db.prepare(v2 ? 'DELETE FROM session_v2 WHERE id = ?' : 'DELETE FROM session WHERE id = ?').run(backendSessionId)
          if (!deleted.changes) throw new Error('未找到目标会话')
          db.exec('COMMIT')
          backendDeleted = true
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK')
          note = `OpenCode 记录删除失败：${error instanceof Error ? error.message : String(error)}`
        } finally {
          db.close()
        }
      } catch (error) {
        note = `OpenCode 数据库不可用：${error instanceof Error ? error.message : String(error)}`
      }
    }
    const binding = backendDeleted ? this.boundDshSession(backend, backendSessionId) : undefined
    if (binding !== undefined) await this.store.remove(binding)
    return { backendDeleted, bindingDeleted: binding !== undefined, dshDeleted: false, ...(note === undefined ? {} : { note }) }
  }
}
