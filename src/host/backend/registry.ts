import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BackendId, BackendModel, BackendProvider, BackendSession } from './types.js'
import { canonicalBackendId } from '../../shared/routes.js'

export interface BackendSessionRecord {
  dshSessionId: string
  backend: BackendId
  backendSessionId: string
  backendSessionFile?: string
  cwd: string
  model: string
  thinking?: string
  planMode: boolean
  /** 用户显式"打开既有后端会话"的预绑定：未提交轮次的临时绑定清理跳过它。 */
  prebound?: boolean
  createdAt: string
  updatedAt: string
}

export interface BackendProviderFactory {
  readonly id: BackendId
  create(): BackendProvider
  cacheKey?(): string
}

export interface BackendRegistryOptions {
  cachePath?: string
  onModelsUpdated?: (backend: BackendId) => void
  cacheTtlMs?: number
}

export class BackendRegistry {
  private readonly providers = new Map<BackendId, BackendProviderFactory>()
  private readonly modelCache = new Map<BackendId, { at: number; key?: string; models: Array<BackendModel & { backend: BackendId }> }>()
  private readonly modelInFlight = new Map<BackendId, Promise<void>>()
  private readonly cacheReady: Promise<void>
  private readonly cachePath: string | undefined
  private readonly cacheTtlMs: number

  constructor(private readonly options: BackendRegistryOptions = {}) {
    this.cachePath = options.cachePath
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60_000
    this.cacheReady = this.loadModelCache()
  }

  register(factory: BackendProviderFactory): () => void {
    this.providers.set(factory.id, factory)
    return () => {
      if (this.providers.get(factory.id) === factory) this.providers.delete(factory.id)
    }
  }

  create(id: BackendId): BackendProvider {
    const factory = this.providers.get(id)
    if (factory === undefined) throw new Error(`backend provider is not registered: ${id}`)
    return factory.create()
  }

  async listModels(backend?: BackendId): Promise<Array<BackendModel & { backend: BackendId }>> {
    await this.cacheReady
    const ids = backend === undefined ? [...this.providers.keys()] : [backend]
    const catalog: Array<BackendModel & { backend: BackendId }> = []
    for (const id of ids) {
      const cached = this.modelCache.get(id)
      const key = this.providers.get(id)?.cacheKey?.() ?? ''
      const matches = cached !== undefined && (cached.key === undefined || cached.key === key)
      if (matches) catalog.push(...cached.models)
      if (!matches || cached === undefined || Date.now() - cached.at > this.cacheTtlMs) {
        const timer = setTimeout(() => void this.refreshModels(id), matches ? 1_500 : 0)
        timer.unref()
      }
    }
    return catalog
  }

  private async refreshModels(id: BackendId): Promise<void> {
    if (this.modelInFlight.has(id)) return
    const discovery = (async () => {
      const provider = this.create(id)
      try {
        const entries = await Promise.race([
          provider.listModels(),
          new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`backend model discovery timed out: ${id}`)), 15_000).unref() }),
        ])
        const models = entries.map(model => ({ ...model, backend: id }))
        const key = this.providers.get(id)?.cacheKey?.() ?? ''
        this.modelCache.set(id, { at: Date.now(), key, models })
        await this.persistModelCache()
        this.options.onModelsUpdated?.(id)
      } catch {
        // Keep the previous catalog; the next menu open can retry.
      } finally {
        await provider.dispose()
      }
    })()
    this.modelInFlight.set(id, discovery)
    try {
      await discovery
    } finally {
      this.modelInFlight.delete(id)
    }
  }

  private async loadModelCache(): Promise<void> {
    if (this.cachePath === undefined) return
    try {
      const raw = await readFile(this.cachePath, 'utf8')
      const parsed = JSON.parse(raw) as { backends?: Record<string, { at?: number; key?: string; models?: Array<BackendModel & { backend: BackendId }> }> }
      for (const [id, entry] of Object.entries(parsed.backends ?? {})) {
        if (typeof entry.at !== 'number' || !Array.isArray(entry.models)) continue
        this.modelCache.set(id as BackendId, {
          at: entry.at,
          ...(typeof entry.key === 'string' ? { key: entry.key } : {}),
          models: entry.models,
        })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // A broken cache must not block the plugin; the next refresh replaces it.
      }
    }
  }

  private async persistModelCache(): Promise<void> {
    if (this.cachePath === undefined) return
    await mkdir(dirname(this.cachePath), { recursive: true })
    const temporary = join(dirname(this.cachePath), `.${randomUUID()}.models.tmp`)
    const backends = Object.fromEntries([...this.modelCache.entries()].map(([id, entry]) => [id, entry]))
    await writeFile(temporary, JSON.stringify({ version: 1, backends }, null, 2), 'utf8')
    await rename(temporary, this.cachePath)
  }

  async createSession(
    backend: BackendId,
    options: Parameters<BackendProvider['createSession']>[0],
  ): Promise<BackendSession> {
    const provider = this.create(backend)
    try {
      return await provider.createSession(options)
    } finally {
      await provider.dispose()
    }
  }
}

export class BackendSessionStore {
  private records = new Map<string, BackendSessionRecord>()
  private loaded = false

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) return
    let dirty = false
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as { records?: BackendSessionRecord[] }
      for (const record of parsed.records ?? []) {
        const backend = canonicalBackendId(record.backend)
        // 迁移别名（cli-*）只存在于识别层：归一化成规范 key，脏命名不落盘。
        if (backend === undefined) {
          dirty = true
          continue
        }
        if (backend !== record.backend) {
          dirty = true
          record.backend = backend
        }
        // backend: 'dsh' 且指向自己的绑定是历史误写（P1-5），直接清除。
        if (record.backend === 'dsh' && record.backendSessionId === record.dshSessionId) {
          dirty = true
          continue
        }
        this.records.set(record.dshSessionId, record)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.loaded = true
    if (dirty) await this.flush()
  }

  get(dshSessionId: string): BackendSessionRecord | undefined {
    return this.records.get(dshSessionId)
  }

  list(): BackendSessionRecord[] {
    return [...this.records.values()]
  }

  require(dshSessionId: string): BackendSessionRecord {
    const record = this.records.get(dshSessionId)
    if (record === undefined) throw new Error(`no backend session binding for DSH session: ${dshSessionId}`)
    return record
  }

  async put(
    dshSessionId: string,
    session: BackendSession,
    cwd: string,
  ): Promise<BackendSessionRecord> {
    await this.load()
    const now = new Date().toISOString()
    const previous = this.records.get(dshSessionId)
    const record: BackendSessionRecord = {
      dshSessionId,
      backend: session.backend,
      backendSessionId: session.id,
      ...(session.sessionFile === undefined ? {} : { backendSessionFile: session.sessionFile }),
      cwd,
      model: session.model,
      ...(session.thinking === undefined ? {} : { thinking: session.thinking }),
      planMode: session.planMode,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    this.records.set(dshSessionId, record)
    await this.flush()
    return record
  }

  async putIfAbsent(
    dshSessionId: string,
    session: BackendSession,
    cwd: string,
  ): Promise<BackendSessionRecord> {
    await this.load()
    const existing = this.records.get(dshSessionId)
    if (existing !== undefined) {
      if (existing.backend !== session.backend) {
        throw new Error(`BACKEND_IMMUTABLE: ${dshSessionId} requested=${session.backend} bound=${existing.backend} since=${existing.createdAt}`)
      }
      return existing
    }
    return await this.put(dshSessionId, session, cwd)
  }

  /** 预绑定：把一个既有后端会话挂到（新或指定的）DSH 会话上，首轮发送即 resume。 */
  async prebind(record: Omit<BackendSessionRecord, 'createdAt' | 'updatedAt'>): Promise<BackendSessionRecord> {
    await this.load()
    // 同一后端会话只保留一条绑定（旧 DSH 会话已删除时重建）。
    for (const [key, existing] of this.records) {
      if (key !== record.dshSessionId && existing.backend === record.backend && existing.backendSessionId === record.backendSessionId) {
        this.records.delete(key)
      }
    }
    const now = new Date().toISOString()
    const previous = this.records.get(record.dshSessionId)
    const bound: BackendSessionRecord = {
      ...record,
      prebound: true,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    this.records.set(record.dshSessionId, bound)
    await this.flush()
    return bound
  }

  async update(
    dshSessionId: string,
    patch: Partial<Pick<BackendSessionRecord, 'model' | 'thinking' | 'planMode' | 'backendSessionId'>>,
  ): Promise<BackendSessionRecord> {
    const previous = this.require(dshSessionId)
    const record: BackendSessionRecord = { ...previous, ...patch, updatedAt: new Date().toISOString() }
    this.records.set(dshSessionId, record)
    await this.flush()
    return record
  }

  async remove(dshSessionId: string): Promise<void> {
    this.records.delete(dshSessionId)
    await this.flush()
  }

  private async flush(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const temporary = join(dirname(this.filePath), `.${randomUUID()}.tmp`)
    const payload = JSON.stringify({ version: 2, records: [...this.records.values()] }, null, 2)
    await writeFile(temporary, payload, 'utf8')
    await rename(temporary, this.filePath)
  }
}
