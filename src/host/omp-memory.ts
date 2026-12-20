import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ControlOmpMemoryArgs,
  ControlOmpMemoryRecord,
  ControlOmpMemoryResult,
} from '../shared/control.js'

/** `~` 开头的路径展开为用户主目录。 */
function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/') || p.startsWith('\\~')) return join(homedir(), p.replace(/^\\?~/, ''))
  return p
}

/**
 * 记忆库候选路径（按顺序探测，取第一个存在的）。
 *
 * OMP 的 mnemopi 后端默认把库放在 agent 目录下的 `mnemopi/mnemopi.db`（可用
 * `mnemopi.dbPath` 覆盖，见 OmpMemoryServiceOptions.dbPath）；mnemopi 包自身的
 * 缺省是 `MNEMOPI_DATA_DIR` 或 `~/.hermes/mnemopi/data/mnemopi.db`。这里把常见
 * 落点都列为候选，命中哪个用哪个。
 */
function candidateDbPaths(): string[] {
  const home = homedir()
  const paths: string[] = []
  const envDir = process.env.MNEMOPI_DATA_DIR
  if (envDir !== undefined && envDir !== '') paths.push(join(envDir, 'mnemopi.db'))
  paths.push(join(home, '.omp', 'agent', 'mnemopi', 'mnemopi.db'))
  paths.push(join(home, '.omp', 'mnemopi', 'mnemopi.db'))
  paths.push(join(home, '.hermes', 'mnemopi', 'data', 'mnemopi.db'))
  return paths
}

export interface OmpMemoryServiceOptions {
  /**
   * 显式 DB 路径覆盖（如来自 `mnemopi.dbPath` 配置）。返回空则回退候选路径。
   * 异步：宿主从 OMP 配置读取该键。
   */
  dbPath?: () => string | undefined | Promise<string | undefined>
}

/** 单行 → ControlOmpMemoryRecord（缺失字段省略）。 */
function toRecord(row: Record<string, unknown>): ControlOmpMemoryRecord {
  const text = (v: unknown): string | undefined =>
    v === null || v === undefined ? undefined : String(v)
  const record: ControlOmpMemoryRecord = {
    id: String(row.id ?? ''),
    content: typeof row.content === 'string' ? row.content : '',
  }
  const source = text(row.source)
  const timestamp = text(row.timestamp)
  const sessionId = text(row.sessionId)
  const memoryType = text(row.memoryType)
  const scope = text(row.scope)
  const createdAt = text(row.createdAt)
  if (source !== undefined) record.source = source
  if (timestamp !== undefined) record.timestamp = timestamp
  if (sessionId !== undefined) record.sessionId = sessionId
  if (typeof row.importance === 'number') record.importance = row.importance
  if (memoryType !== undefined) record.memoryType = memoryType
  if (typeof row.tier === 'number') record.tier = row.tier
  if (scope !== undefined) record.scope = scope
  if (createdAt !== undefined) record.createdAt = createdAt
  return record
}

/**
 * OMP 记忆存储读取通道：直接读 mnemopi 的 SQLite（episodic_memory 表）。
 *
 * 只做「查看 + 删除」最小集；local / hindsight 等后端的存储后续再补。
 * 库不存在时返回 dbExists=false（不报错），让 UI 提示「尚未启用记忆后端」。
 */
export class OmpMemoryService {
  constructor(private readonly options: OmpMemoryServiceOptions = {}) {}

  private async resolveDbPath(): Promise<string> {
    let explicit: string | undefined
    try {
      explicit = await this.options.dbPath?.()
    } catch {
      explicit = undefined
    }
    if (explicit !== undefined && explicit !== '') return expandHome(explicit)
    const candidates = candidateDbPaths()
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
    return candidates[0] ?? ''
  }

  async handle(args: ControlOmpMemoryArgs): Promise<ControlOmpMemoryResult> {
    switch (args.op) {
      case 'list':
        return await this.list(args.limit ?? 200)
      case 'delete':
        return await this.remove(args.id ?? '')
      case 'status': {
        const dbPath = await this.resolveDbPath()
        return { op: 'status', dbPath, dbExists: existsSync(dbPath) }
      }
      default:
        throw new Error(`未知的 ompMemory 操作：${String((args as { op?: unknown }).op)}`)
    }
  }

  private async list(limit: number): Promise<ControlOmpMemoryResult> {
    const dbPath = await this.resolveDbPath()
    if (!existsSync(dbPath)) {
      return { op: 'list', dbPath, dbExists: false, count: 0, memories: [] }
    }
    const bounded = Math.max(1, Math.min(limit, 1000))
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = db
        .prepare(
          `SELECT id, content, source, timestamp, session_id AS sessionId, importance,
                  memory_type AS memoryType, tier, scope, created_at AS createdAt
           FROM episodic_memory
           WHERE superseded_by IS NULL
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(bounded) as Array<Record<string, unknown>>
      const memories = rows.map(toRecord)
      return { op: 'list', dbPath, dbExists: true, count: memories.length, memories }
    } finally {
      db.close()
    }
  }

  private async remove(id: string): Promise<ControlOmpMemoryResult> {
    if (id === '') throw new Error('delete 需要 id 参数')
    const dbPath = await this.resolveDbPath()
    if (!existsSync(dbPath)) return { op: 'delete', id, deleted: false, note: '记忆库不存在' }
    const db = new DatabaseSync(dbPath)
    try {
      // 先清理关联行（向量 / 标注），表或列缺失时跳过。
      for (const table of ['memory_embeddings', 'annotations']) {
        try {
          db.prepare(`DELETE FROM ${table} WHERE memory_id = ?`).run(id)
        } catch {
          /* 该表/列在此版本不存在，忽略。 */
        }
      }
      const result = db.prepare('DELETE FROM episodic_memory WHERE id = ?').run(id)
      return { op: 'delete', id, deleted: Number(result.changes) > 0 }
    } finally {
      db.close()
    }
  }
}