import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BackendId, BackendModel, BackendProvider, BackendSession } from './types.js'
import { canonicalBackendId } from '../../shared/routes.js'
import { recordEvent } from '../diagnostics.js'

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

const MODEL_CACHE_TEMP = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.models\.tmp$/i
const STALE_MODEL_CACHE_TEMP_MS = 5 * 60_000
/** 缓存结构版本；模型投影新增字段（如 inputModalities）时递增，旧缓存直接作废重拉。 */
const MODEL_CACHE_VERSION = 2

/** Windows 上目标文件被另一个实例短暂读取时 rename 可能 EPERM/EBUSY，小退避重试几次。 */
async function replaceFile(temporary: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, destination)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
}

/**
 * 清理以前并发写模型缓存遗留的临时文件（`.<uuid>.models.tmp`）。
 * 只删超过 maxAgeMs 的，避免动到其它实例正在写的临时文件。
 */
export async function sweepStaleModelCacheTemps(
  cachePath: string,
  maxAgeMs = STALE_MODEL_CACHE_TEMP_MS,
  now = Date.now(),
): Promise<number> {
  const directory = dirname(cachePath)
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!MODEL_CACHE_TEMP.test(name)) continue
    const path = join(directory, name)
    try {
      const info = await stat(path)
      if (now - info.mtimeMs < maxAgeMs) continue
      await unlink(path)
      removed += 1
    } catch {
      // 已被别的实例清掉或无权访问：跳过。
    }
  }
  return removed
}

export class BackendRegistry {
  private readonly providers = new Map<BackendId, BackendProviderFactory>()
  private readonly modelCache = new Map<BackendId, { at: number; key?: string; models: Array<BackendModel & { backend: BackendId }> }>()
  private readonly modelInFlight = new Map<BackendId, Promise<void>>()
  /** 最近一次模型发现失败原因；诊断包与配置页要能看到「为什么这个后端没有模型」。 */
  private readonly modelErrors = new Map<BackendId, { at: string; message: string }>()
  private persistQueue: Promise<void> = Promise.resolve()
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

  /**
   * 取一个后端的模型目录；目录为空（冷启动 / 刚加载）时等待一次发现完成。
   *
   * 与 {@link listModels} 的区别：这里不会返回「空目录 + 后台刷新」，因为调用方
   * 要用目录修旧模型选择器（provider 改名后）。只有确实没有目录时才阻塞，
   * 已有目录（哪怕已过 TTL）立即返回，不把聊天请求挂在一次发现后面。
   */
  async ensureModels(backend: BackendId): Promise<Array<BackendModel & { backend: BackendId }>> {
    await this.cacheReady
    const factory = this.providers.get(backend)
    if (factory === undefined) return []
    const cached = this.modelCache.get(backend)
    if (cached !== undefined) {
      const matches = cached.key === undefined || cached.key === (factory.cacheKey?.() ?? '')
      // 有目录就先用（陈旧目录修旧选择器也比阻塞好）；空目录在 TTL 内也算已确认，
      // 避免「后端确实没有模型」时每次解析都又起一次发现进程。
      if (matches && (cached.models.length > 0 || Date.now() - cached.at <= this.cacheTtlMs)) return cached.models
    }
    await this.refreshModels(backend, true)
    return this.modelCache.get(backend)?.models ?? []
  }

  private async refreshModels(id: BackendId, retryIfBusy = false): Promise<void> {
    const running = this.modelInFlight.get(id)
    if (running !== undefined) {
      if (!retryIfBusy) return
      // 之前那次发现可能读到的是改动前的目录；等它结束再拉一次。
      await running.catch(() => undefined)
      return await this.refreshModels(id, true)
    }
    const discovery = (async () => {
      let provider: BackendProvider | undefined
      try {
        provider = this.create(id)
        const entries = await Promise.race([
          provider.listModels(),
          new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`backend model discovery timed out: ${id}`)), 15_000).unref() }),
        ])
        const models = entries.map(model => ({ ...model, backend: id }))
        const key = this.providers.get(id)?.cacheKey?.() ?? ''
        this.modelCache.set(id, { at: Date.now(), key, models })
        this.modelErrors.delete(id)
        this.options.onModelsUpdated?.(id)
        // 落盘失败不能挡住内存目录更新与通知；临时文件由 persistModelCache 自己清理。
        await this.persistModelCache().catch(() => undefined)
      } catch (error) {
        // 保留旧目录，下次打开菜单会重试；但失败原因必须留痕：
        // Codex 未登录 / npx 拉包失败时目录为空，静默失败会让用户以为后端坏了。
        const message = error instanceof Error ? error.message : String(error)
        this.modelErrors.set(id, { at: new Date().toISOString(), message })
        recordEvent('models', `discovery failed backend=${id}: ${message}`)
      } finally {
        await provider?.dispose().catch(() => undefined)
      }
    })()
    this.modelInFlight.set(id, discovery)
    try {
      await discovery
    } finally {
      this.modelInFlight.delete(id)
    }
  }

  /**
   * 模型来源发生变化（控制台改了 models.yml / enabledModels）后调用：
   * 丢掉旧目录并立即重新发现，成功后通过 onModelsUpdated 通知宿主刷新选择器。
   */
  async invalidateModels(backend: BackendId): Promise<void> {
    await this.cacheReady
    this.modelCache.delete(backend)
    await this.refreshModels(backend, true)
  }

  /** 模型发现失败快照（诊断用；成功后自动清除）。 */
  modelDiscoveryErrors(): Array<{ backend: BackendId; at: string; message: string }> {
    return [...this.modelErrors.entries()].map(([backend, entry]) => ({ backend, ...entry }))
  }

  private async loadModelCache(): Promise<void> {
    if (this.cachePath === undefined) return
    try {
      const raw = await readFile(this.cachePath, 'utf8')
      const parsed = JSON.parse(raw) as { version?: number; backends?: Record<string, { at?: number; key?: string; models?: Array<BackendModel & { backend: BackendId }> }> }
      if (parsed.version !== MODEL_CACHE_VERSION) {
        // 结构升级（老缓存缺 inputModalities 等新字段）：不信任旧条目，下一次 listModels 立即重拉。
        await sweepStaleModelCacheTemps(this.cachePath).catch(() => 0)
        return
      }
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
    // 以前并发写缓存会在目录里留下很多 `.<uuid>.models.tmp`；启动时清掉足够旧的残留。
    await sweepStaleModelCacheTemps(this.cachePath).catch(() => 0)
  }

  private persistModelCache(): Promise<void> {
    const cachePath = this.cachePath
    if (cachePath === undefined) return Promise.resolve()
    const write = async (): Promise<void> => {
      await mkdir(dirname(cachePath), { recursive: true })
      const temporary = join(dirname(cachePath), `.${randomUUID()}.models.tmp`)
      // 快照在轮到自己写时才取，避免后面排队的旧快照覆盖新目录。
      const backends = Object.fromEntries([...this.modelCache.entries()].map(([id, entry]) => [id, entry]))
      try {
        await writeFile(temporary, JSON.stringify({ version: MODEL_CACHE_VERSION, backends }, null, 2), 'utf8')
        await replaceFile(temporary, cachePath)
      } catch (error) {
        await unlink(temporary).catch(() => undefined)
        throw error
      }
    }
    // 同一实例内串行落盘：7 个后端并发发现时不会再互相 rename 抢同一个目标文件。
    const next = this.persistQueue.then(write, write)
    this.persistQueue = next.catch(() => undefined)
    return next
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
  private loading?: Promise<void>
  private writes = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) return
    this.loading ??= this.readRecords().finally(() => { this.loading = undefined })
    await this.loading
  }

  private async readRecords(): Promise<void> {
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

  /** 串行落盘，避免较早的快照覆盖并发会话的新绑定。 */
  private flush(): Promise<void> {
    const write = this.writes.then(() => this.writeSnapshot())
    this.writes = write.catch(() => undefined)
    return write
  }

  private async writeSnapshot(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const temporary = join(dirname(this.filePath), `.${randomUUID()}.tmp`)
    const payload = JSON.stringify({ version: 2, records: [...this.records.values()] }, null, 2)
    await writeFile(temporary, payload, 'utf8')
    await rename(temporary, this.filePath)
  }
}
