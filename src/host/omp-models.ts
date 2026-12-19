import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseDocument, type Document } from 'yaml'
import type {
  ControlOmpProviderInfo,
  ControlOmpProviderModel,
  ControlOmpProvidersArgs,
  ControlOmpProvidersResult,
  ControlOmpUpstreamProvider,
} from '../shared/control.js'

/** 默认 models.yml 路径：`~/.omp/agent/models.yml`。 */
export function defaultModelsPath(): string {
  return join(homedir(), '.omp', 'agent', 'models.yml')
}

export interface OmpModelsServiceOptions {
  /** 测试注入：models.yml 路径。 */
  filePath?: () => string
}

interface RawProvider {
  baseUrl?: unknown
  api?: unknown
  auth?: unknown
  apiKey?: unknown
  models?: unknown
}

interface RootShape {
  providers?: Record<string, RawProvider>
}

function toModel(raw: unknown): ControlOmpProviderModel | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') return undefined
  return {
    id: record.id,
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(typeof record.contextWindow === 'number' ? { contextWindow: record.contextWindow } : {}),
    ...(typeof record.maxTokens === 'number' ? { maxTokens: record.maxTokens } : {}),
    ...(typeof record.reasoning === 'boolean' ? { reasoning: record.reasoning } : {}),
  }
}

function toProvider(id: string, raw: RawProvider | undefined): ControlOmpProviderInfo {
  const provider = raw ?? {}
  const models = Array.isArray(provider.models)
    ? provider.models.map(toModel).filter((model): model is ControlOmpProviderModel => model !== undefined)
    : []
  return {
    id,
    ...(typeof provider.baseUrl === 'string' ? { baseUrl: provider.baseUrl } : {}),
    ...(typeof provider.api === 'string' ? { api: provider.api } : {}),
    ...(typeof provider.auth === 'string' ? { auth: provider.auth } : {}),
    hasApiKey: typeof provider.apiKey === 'string' && provider.apiKey !== '',
    models,
  }
}

/** 从上游 `/models` 响应中提取模型 id（兼容 OpenAI `{data:[{id}]}`、`{models:[{id}|string]}`、纯数组）。 */
export function extractUpstreamModelIds(body: unknown): string[] {
  const ids = new Set<string>()
  const add = (item: unknown): void => {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed !== '') ids.add(trimmed)
      return
    }
    if (item === null || typeof item !== 'object') return
    const record = item as Record<string, unknown>
    const candidate = record.id ?? record.model ?? record.name
    if (typeof candidate === 'string' && candidate.trim() !== '') ids.add(candidate.trim())
  }
  if (Array.isArray(body)) {
    for (const item of body) add(item)
  } else if (body !== null && typeof body === 'object') {
    const record = body as Record<string, unknown>
    const list = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : undefined
    if (list !== undefined) for (const item of list) add(item)
  }
  return [...ids].sort((left, right) => left.localeCompare(right))
}

/**
 * OMP models.yml 读写：provider 目录查看、baseUrl/api/apiKey 设置、模型增删。
 *
 * - 读取时 apiKey 只回报 `hasApiKey`，绝不把密钥下发到客户端。
 * - 写入用 yaml Document 按路径改字段（尽量保留未触及的子树），写前备份
 *   `models.yml.bak-ui-<时间戳>`，原子 rename 落盘。
 */
export class OmpModelsService {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: OmpModelsServiceOptions = {}) {}

  private filePath(): string {
    return this.options.filePath?.() ?? defaultModelsPath()
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action, action)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async load(): Promise<{ doc: Document; root: RootShape }> {
    let text: string
    try {
      text = await readFile(this.filePath(), 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw new Error(code === 'ENOENT' ? `未找到 OMP 模型配置文件：${this.filePath()}` : `读取 OMP 模型配置失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const doc = parseDocument(text)
    if (doc.errors.length > 0) throw new Error(`OMP models.yml 解析失败：${doc.errors[0]!.message.split('\n')[0]}`)
    const root = (doc.toJS() ?? {}) as RootShape
    return { doc, root }
  }

  private async save(doc: Document): Promise<void> {
    const path = this.filePath()
    try {
      await copyFile(path, `${path}.bak-ui-${Date.now()}`)
    } catch {
      // 首次创建时可能没有可备份文件。
    }
    const temporary = join(dirname(path), `.${randomUUID()}.tmp`)
    await writeFile(temporary, doc.toString(), 'utf8')
    await rename(temporary, path)
  }

  private providerOf(root: RootShape, providerId: string | undefined): { id: string; raw: RawProvider } {
    if (typeof providerId !== 'string' || providerId === '') throw new Error('需要 providerId')
    const raw = root.providers?.[providerId]
    if (raw === undefined || raw === null || typeof raw !== 'object') throw new Error(`未知的 OMP provider：${providerId}`)
    return { id: providerId, raw }
  }

  async list(): Promise<ControlOmpProvidersResult> {
    const { root } = await this.load()
    const providers = Object.entries(root.providers ?? {})
      .map(([id, raw]) => toProvider(id, raw))
      .sort((left, right) => left.id.localeCompare(right.id))
    return { op: 'list', providers }
  }

  /** 拉取单个 provider 的上游 `/models`（用 models.yml 的 baseUrl/apiKey，密钥只留主机侧）。 */
  private async fetchUpstreamFor(id: string, raw: RawProvider): Promise<ControlOmpUpstreamProvider> {
    const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : ''
    if (baseUrl === '') return { id, ok: false, models: [], error: '缺少 baseUrl' }
    let url: URL
    try {
      url = new URL(`${baseUrl.replace(/\/+$/, '')}/models`)
    } catch {
      return { id, ok: false, models: [], error: 'baseUrl 不合法' }
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { id, ok: false, models: [], error: '仅支持 http/https' }
    }
    const headers: Record<string, string> = { accept: 'application/json' }
    const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    if (apiKey !== '' && raw.auth !== 'none') headers.authorization = `Bearer ${apiKey}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const response = await fetch(url, { headers, signal: controller.signal })
      if (!response.ok) return { id, ok: false, models: [], error: `HTTP ${response.status}` }
      return { id, ok: true, models: extractUpstreamModelIds(await response.json() as unknown) }
    } catch (error) {
      const message = error instanceof Error
        ? (error.name === 'AbortError' ? '请求超时（8s）' : error.message)
        : String(error)
      return { id, ok: false, models: [], error: message }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 并发拉取所有（或指定）provider 的上游模型清单。 */
  async upstream(providerId?: string): Promise<ControlOmpProvidersResult> {
    const { root } = await this.load()
    const entries = Object.entries(root.providers ?? {})
    const targets = providerId === undefined || providerId === '' ? entries : entries.filter(([id]) => id === providerId)
    if (targets.length === 0) throw new Error(providerId === undefined ? 'models.yml 里没有 provider' : `未知的 OMP provider：${providerId}`)
    const upstream = await Promise.all(targets.map(([id, raw]) => this.fetchUpstreamFor(id, raw ?? {})))
    upstream.sort((left, right) => left.id.localeCompare(right.id))
    return { op: 'upstream', upstream }
  }

  async handle(args: ControlOmpProvidersArgs): Promise<ControlOmpProvidersResult> {
    if (args.op === 'list') return await this.list()
    if (args.op === 'upstream') return await this.upstream(args.providerId)
    if (args.op !== 'setField' && args.op !== 'addModel' && args.op !== 'removeModel') {
      throw new Error(`未知的 ompProviders 操作：${String((args as { op?: unknown }).op)}`)
    }
    return await this.serial(async () => {
      const { doc, root } = await this.load()
      const { id, raw } = this.providerOf(root, args.providerId)
      if (args.op === 'setField') {
        const field = args.field
        if (field !== 'baseUrl' && field !== 'api' && field !== 'apiKey') throw new Error('不支持的 provider 字段')
        const value = (args.value ?? '').trim()
        if (value === '') throw new Error(`${field} 不能为空`)
        doc.setIn(['providers', id, field], value)
        await this.save(doc)
        return { op: 'setField', providerId: id }
      }
      if (args.op === 'addModel') {
        const modelId = (args.model?.id ?? '').trim()
        if (!/^[A-Za-z0-9][\w.:/-]*$/.test(modelId)) throw new Error('模型 id 不合法')
        const existing = Array.isArray(raw.models) ? (raw.models as Array<Record<string, unknown>>) : []
        if (existing.some(model => model?.id === modelId)) throw new Error(`模型 ${modelId} 已存在`)
        const model: Record<string, unknown> = { id: modelId }
        if (typeof args.model?.name === 'string' && args.model.name.trim() !== '') model.name = args.model.name.trim()
        if (typeof args.model?.contextWindow === 'number' && Number.isFinite(args.model.contextWindow)) model.contextWindow = args.model.contextWindow
        if (typeof args.model?.maxTokens === 'number' && Number.isFinite(args.model.maxTokens)) model.maxTokens = args.model.maxTokens
        doc.setIn(['providers', id, 'models'], [...existing, model])
        await this.save(doc)
        return { op: 'addModel', providerId: id }
      }
      if (args.op === 'removeModel') {
        const modelId = args.modelId ?? ''
        if (modelId === '') throw new Error('需要模型 id')
        const existing = Array.isArray(raw.models) ? (raw.models as Array<Record<string, unknown>>) : []
        if (!existing.some(model => model?.id === modelId)) throw new Error(`模型 ${modelId} 不存在`)
        doc.setIn(['providers', id, 'models'], existing.filter(model => model?.id !== modelId))
        await this.save(doc)
        return { op: 'removeModel', providerId: id }
      }
      throw new Error(`未知的 ompProviders 操作：${String((args as { op?: unknown }).op)}`)
    })
  }
}
