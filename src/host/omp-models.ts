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
  ControlOmpThinking,
  ControlOmpUpstreamModelMeta,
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
  const input = Array.isArray(record.input)
    ? record.input.filter((value): value is string => typeof value === 'string' && value !== '')
    : undefined
  const thinking = toThinking(record.thinking)
  return {
    id: record.id,
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(typeof record.contextWindow === 'number' ? { contextWindow: record.contextWindow } : {}),
    ...(typeof record.maxTokens === 'number' ? { maxTokens: record.maxTokens } : {}),
    ...(typeof record.reasoning === 'boolean' ? { reasoning: record.reasoning } : {}),
    ...(input === undefined ? {} : { input }),
    ...(thinking === undefined ? {} : { thinking }),
  }
}

/** `thinking: { mode, levels, defaultLevel }` 的宽松投影；无有效字段时返回 undefined。 */
function toThinking(raw: unknown): ControlOmpThinking | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const levels = Array.isArray(record.levels)
    ? record.levels.filter((value): value is string => typeof value === 'string' && value !== '')
    : []
  const mode = typeof record.mode === 'string' && record.mode !== '' ? record.mode : undefined
  const defaultLevel = typeof record.defaultLevel === 'string' && record.defaultLevel !== '' ? record.defaultLevel : undefined
  if (levels.length === 0 && mode === undefined && defaultLevel === undefined) return undefined
  return {
    ...(mode === undefined ? {} : { mode }),
    levels,
    ...(defaultLevel === undefined ? {} : { defaultLevel }),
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

/** 上游模型条目：id + 可选元数据。 */
export interface ExtractedUpstreamModel extends ControlOmpUpstreamModelMeta {
  id: string
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function at(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key]
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** 常见网关 / aggregator 的上下文窗口字段名，按优先级取第一个正整数。 */
function contextWindowOf(record: Record<string, unknown>): number | undefined {
  const direct = [record.context_length, record.context_window, record.contextWindow, record.max_model_len,
    record.max_input_tokens, record.max_context_tokens, record.n_ctx]
  for (const value of direct) {
    const parsed = positiveInt(value)
    if (parsed !== undefined) return parsed
  }
  return positiveInt(at(record, 'limits')?.context)
    ?? positiveInt(at(record, 'limit')?.context)
    ?? positiveInt(at(record, 'top_provider')?.context_length)
    ?? positiveInt(at(record, 'architecture')?.context_length)
    ?? positiveInt(at(record, 'llama')?.context_length)
}

/** 单次输出上限的常见字段名。 */
function maxTokensOf(record: Record<string, unknown>): number | undefined {
  const direct = [record.max_output_tokens, record.max_completion_tokens, record.maxOutputTokens, record.maxTokens, record.max_tokens]
  for (const value of direct) {
    const parsed = positiveInt(value)
    if (parsed !== undefined) return parsed
  }
  return positiveInt(at(record, 'limits')?.output)
    ?? positiveInt(at(record, 'limit')?.output)
    ?? positiveInt(at(record, 'top_provider')?.max_completion_tokens)
}

/** 输入模态字段名。 */
function inputOf(record: Record<string, unknown>): string[] | undefined {
  const candidates = [record.input_modalities, record.input, at(record, 'architecture')?.input_modalities, at(record, 'modalities')?.input]
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    const values = candidate.filter((value): value is string => typeof value === 'string' && value !== '')
    if (values.length > 0) return values
  }
  return undefined
}

/**
 * 从上游 `/models` 响应中提取模型与可用的元数据
 * （兼容 OpenAI `{data:[{id}]}`、`{models:[{id}|string]}`、纯数组）。
 *
 * 不是所有网关都给上下文：本地 vLLM 风格返回 `context_length` / `max_output_tokens`，
 * 聚合网关常常只有 id。这里按常见字段名尽量取，取不到就只回报 id。
 */
export function extractUpstreamModels(body: unknown): ExtractedUpstreamModel[] {
  const models = new Map<string, ExtractedUpstreamModel>()
  const add = (item: unknown): void => {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed !== '') models.set(trimmed, { id: trimmed })
      return
    }
    if (item === null || typeof item !== 'object') return
    const record = item as Record<string, unknown>
    const candidate = record.id ?? record.model ?? record.name
    if (typeof candidate !== 'string' || candidate.trim() === '') return
    const id = candidate.trim()
    const contextWindow = contextWindowOf(record)
    const maxTokens = maxTokensOf(record)
    const input = inputOf(record)
    models.set(id, {
      id,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(input === undefined ? {} : { input }),
    })
  }
  if (Array.isArray(body)) {
    for (const item of body) add(item)
  } else if (body !== null && typeof body === 'object') {
    const record = body as Record<string, unknown>
    const list = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : undefined
    if (list !== undefined) for (const item of list) add(item)
  }
  return [...models.values()].sort((left, right) => left.id.localeCompare(right.id))
}

/** 从上游 `/models` 响应中提取模型 id（兼容 OpenAI `{data:[{id}]}`、`{models:[{id}|string]}`、纯数组）。 */
export function extractUpstreamModelIds(body: unknown): string[] {
  return extractUpstreamModels(body).map(model => model.id)
}

/** OMP 接受的模型思考档位（`thinking.levels`）。 */
const THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
/** OMP 接受的输入模态。 */
const INPUT_MODALITIES = new Set(['text', 'image'])
/** `model` 补丁里允许出现的字段。 */
const MODEL_PATCH_KEYS = [
  'name', 'contextWindow', 'maxTokens', 'reasoning',
  'input', 'thinkingLevels', 'defaultThinkingLevel', 'thinkingMode',
] as const

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${field} 必须是正整数`)
  return value
}

function stringList(value: unknown, field: string, allowed?: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} 必须是字符串数组`)
  const list = value.map(item => {
    if (typeof item !== 'string' || item.trim() === '') throw new Error(`${field} 里只能放非空字符串`)
    const trimmed = item.trim()
    if (allowed !== undefined && !allowed.has(trimmed)) throw new Error(`${field} 不支持 ${trimmed}`)
    return trimmed
  })
  return [...new Set(list)]
}

/**
 * 把 `model` 补丁写进一个 models.yml 模型条目。
 *
 * - 字段缺省（undefined）= 不改；显式 `null` / 空串 / 空数组 = 删除该字段；
 * - 未列进 {@link MODEL_PATCH_KEYS} 的键（`compat`、`thinking` 之外的扩展字段）一律保留，
 *   所以「编辑显示名 / 窗口 / 档位」不会像旧的「先删再加」那样把 input/compat 抹掉。
 */
export function applyModelFields(target: Record<string, unknown>, patch: ControlOmpProvidersArgs['model']): void {
  if (patch === undefined) return
  const given = MODEL_PATCH_KEYS.filter(key => key in patch)
  if (given.length === 0) throw new Error('没有要更新的模型字段')
  if ('name' in patch) {
    const name = typeof patch.name === 'string' ? patch.name.trim() : patch.name
    if (name === null || name === '') delete target.name
    else if (typeof name === 'string') target.name = name
    else throw new Error('显示名必须是字符串')
  }
  for (const [key, field] of [['contextWindow', '上下文窗口'], ['maxTokens', '最大输出 token']] as const) {
    if (!(key in patch)) continue
    const value = patch[key]
    if (value === null || value === undefined) delete target[key]
    else target[key] = positiveInteger(value, field)
  }
  if ('reasoning' in patch) {
    if (patch.reasoning === null || patch.reasoning === undefined) delete target.reasoning
    else if (typeof patch.reasoning === 'boolean') target.reasoning = patch.reasoning
    else throw new Error('reasoning 必须是布尔值')
  }
  if ('input' in patch) {
    if (patch.input === null || patch.input === undefined) delete target.input
    else {
      const input = stringList(patch.input, '输入模态', INPUT_MODALITIES)
      if (input.length === 0) delete target.input
      else target.input = input
    }
  }
  const current = target.thinking !== null && typeof target.thinking === 'object' && !Array.isArray(target.thinking)
    ? { ...(target.thinking as Record<string, unknown>) }
    : undefined
  let thinking = current
  if ('thinkingLevels' in patch) {
    if (patch.thinkingLevels === null || patch.thinkingLevels === undefined) {
      thinking = undefined
    } else {
      const levels = stringList(patch.thinkingLevels, '思考档位', THINKING_LEVELS)
      thinking = levels.length === 0 ? undefined : { ...(thinking ?? {}), mode: thinking?.mode ?? 'effort', levels }
    }
  }
  if ('thinkingMode' in patch) {
    if (patch.thinkingMode === null || patch.thinkingMode === undefined) {
      if (thinking !== undefined) delete thinking.mode
    } else if (typeof patch.thinkingMode === 'string' && patch.thinkingMode.trim() !== '') {
      thinking = { ...(thinking ?? { levels: [] }), mode: patch.thinkingMode.trim() }
    } else {
      throw new Error('thinkingMode 必须是非空字符串')
    }
  }
  if ('defaultThinkingLevel' in patch) {
    if (patch.defaultThinkingLevel === null || patch.defaultThinkingLevel === undefined) {
      if (thinking !== undefined) delete thinking.defaultLevel
    } else {
      const level = stringList([patch.defaultThinkingLevel], '默认档位', THINKING_LEVELS)[0]!
      thinking = { ...(thinking ?? { mode: 'effort', levels: [level] }), defaultLevel: level }
      const levels = Array.isArray(thinking.levels) ? thinking.levels : []
      if (!levels.includes(level)) thinking.levels = [...levels, level]
    }
  }
  if (thinking === undefined) delete target.thinking
  else target.thinking = thinking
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
      const extracted = extractUpstreamModels(await response.json() as unknown)
      const meta: Record<string, ControlOmpUpstreamModelMeta> = {}
      for (const model of extracted) {
        const entry: ControlOmpUpstreamModelMeta = {}
        if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow
        if (model.maxTokens !== undefined) entry.maxTokens = model.maxTokens
        if (model.input !== undefined) entry.input = model.input
        if (Object.keys(entry).length > 0) meta[model.id] = entry
      }
      return {
        id,
        ok: true,
        models: extracted.map(model => model.id),
        ...(Object.keys(meta).length === 0 ? {} : { meta }),
      }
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
    if (args.op !== 'setField' && args.op !== 'addModel' && args.op !== 'updateModel' && args.op !== 'removeModel') {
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
        if (MODEL_PATCH_KEYS.some(key => key in (args.model ?? {}))) applyModelFields(model, args.model)
        doc.setIn(['providers', id, 'models'], [...existing, model])
        await this.save(doc)
        return { op: 'addModel', providerId: id }
      }
      if (args.op === 'updateModel') {
        const modelId = args.modelId ?? ''
        if (modelId === '') throw new Error('需要模型 id')
        const existing = Array.isArray(raw.models) ? (raw.models as Array<Record<string, unknown>>) : []
        const index = existing.findIndex(model => model?.id === modelId)
        if (index < 0) throw new Error(`模型 ${modelId} 不存在`)
        const updated: Record<string, unknown> = { ...existing[index] }
        // 只改明确给出的字段；未给出的（input/compat/name…）原样保留。
        applyModelFields(updated, args.model)
        doc.setIn(['providers', id, 'models'], existing.map((model, position) => position === index ? updated : model))
        await this.save(doc)
        return { op: 'updateModel', providerId: id, modelId }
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
