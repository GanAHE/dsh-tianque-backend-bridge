import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveWindowsCommand } from '../windows-command.js'
import { Readable as NodeReadable, Writable as NodeWritable } from 'node:stream'
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ContentBlock,
  type McpServer,
  type RequestPermissionRequest,
  type SessionConfigOption,
  type SessionNotification,
  type SessionUpdate,
} from '@agentclientprotocol/sdk'
import type { BackendId } from '../backend/types.js'
import { bridgeTeardownFailure } from '../backend/types.js'
import { recordEvent } from '../diagnostics.js'
import type {
  BackendContextUsage,
  BackendEvent,
  BackendEventFailure,
  BackendModel,
  BackendPermissionDecision,
  BackendPermissionRequest,
  BackendPrompt,
  BackendProvider,
  BackendSession,
  BackendUsage,
  CreateBackendSessionOptions,
  ResumeBackendSessionOptions,
} from '../backend/types.js'
import { matchPermissionOption } from '../backend/permission-match.js'

export interface AcpBackendProviderOptions {
  /** 规范 backend key；同时作为 sessions.json 里记录的 backend（不再写死 opencode）。 */
  id?: BackendId
  command?: string
  args?: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  startTimeoutMs?: number
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  onStderr?: (line: string) => void
  resolvePermission?: (request: BackendPermissionRequest) => Promise<BackendPermissionDecision>
  /** legacy agent 不做模型探测（否则会为每个后端拉起一个 npx 进程）。 */
  noModelDiscovery?: boolean
  /** 各 agent 的 configOption id 不同；缺对应 id 时 setter 只更新本地状态。 */
  configIds?: { model: string; effort: string; mode: string }
  /** ACP 不公布上下文窗口；由宿主按模型 id 补充，供 DSH 计算压缩预算。 */
  contextWindow?: (modelId: string) => number | undefined
}

interface PendingPermission {
  request: BackendPermissionRequest
  resolve: (response: { outcome: { outcome: 'selected'; optionId: string } } | { outcome: { outcome: 'cancelled' } }) => void
}

interface AgentCapabilitiesLike {
  mcpCapabilities?: { http?: boolean }
}

function debug(line: string): void {
  if (process.env.TIANQUE_BRIDGE_DEBUG !== '1') return
  try {
    const directory = join(homedir(), '.dsh', 'tianque-backend-bridge')
    mkdirSync(directory, { recursive: true })
    appendFileSync(join(directory, 'debug.log'), `${new Date().toISOString()} acp ${line}\n`)
  } catch {
    // Diagnostics must not affect the turn.
  }
}

/** 模型档位探测：模型数上限 + 单次超时，避免把模型列表刷新拖死。 */
const EFFORT_PROBE_LIMIT = 60
const EFFORT_PROBE_TIMEOUT_MS = 1_500
/** 整体预算：模型探测必须在 registry 的 15s 发现超时内结束。 */
const EFFORT_PROBE_BUDGET_MS = 8_000

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/** 档位高低顺序；请求档位不存在时用它挑最近的合法档位（max → high）。 */
const EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function nearestEffort(level: string, values: string[]): string | undefined {
  const wanted = EFFORT_ORDER.indexOf(level)
  if (wanted < 0) return undefined
  let below: string | undefined
  let above: string | undefined
  for (const value of values) {
    const rank = EFFORT_ORDER.indexOf(value)
    if (rank < 0) continue
    if (rank <= wanted) {
      if (below === undefined || EFFORT_ORDER.indexOf(below) < rank) below = value
    } else if (above === undefined || rank < EFFORT_ORDER.indexOf(above)) {
      above = value
    }
  }
  return below ?? above
}

function backendEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const next = { ...(env ?? process.env) }
  delete next.ELECTRON_RUN_AS_NODE
  delete next.ELECTRON_NO_ATTACH_CONSOLE
  return next
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private waiters: Array<{ resolve: (value: IteratorResult<T>) => void; reject: (error: Error) => void }> = []
  private closed = false
  private failure: Error | undefined

  push(value: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter.resolve({ value, done: false })
    else this.values.push(value)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true })
  }

  fail(error: Error): void {
    if (this.closed) return
    this.failure = error
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async (): Promise<IteratorResult<T>> => {
        if (this.values.length > 0) return { value: this.values.shift()!, done: false }
        if (this.failure !== undefined) throw this.failure
        if (this.closed) return { value: undefined, done: true }
        return await new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject })
        })
      },
    }
  }
}

function configOption(options: readonly SessionConfigOption[] | null | undefined, id: string): SessionConfigOption | undefined {
  return options?.find(option => option.id === id)
}

function selectOptions(option: SessionConfigOption | undefined): Array<{ value: string; name: string }> {
  if (option === undefined || option.type !== 'select') return []
  return option.options.flatMap(entry => 'options' in entry ? entry.options : [entry])
}

function currentValue(option: SessionConfigOption | undefined): string {
  return option === undefined ? '' : String(option.currentValue)
}

function mcpServersOf(options: { mcpServers?: Array<{ name: string; url: string }> }): McpServer[] {
  return (options.mcpServers ?? []).map(server => ({
    name: server.name,
    type: 'http' as const,
    url: server.url,
    headers: [],
  }))
}

/** ACP 的 usage 是会话累计值（opencode 等），这里只取分量，total 交给翻译层按 DSH 契约重算。 */
function usageFromResponse(response: unknown): BackendUsage | undefined {
  if (response === null || typeof response !== 'object') return undefined
  const usage = (response as Record<string, unknown>).usage
  if (usage === null || typeof usage !== 'object') return undefined
  const value = usage as Record<string, unknown>
  const counter = (field: string): number | undefined => {
    const entry = value[field]
    return typeof entry === 'number' && Number.isFinite(entry) ? entry : undefined
  }
  const parsed: BackendUsage = {
    inputTokens: counter('inputTokens'),
    outputTokens: counter('outputTokens'),
    reasoningTokens: counter('reasoningTokens'),
    cacheReadTokens: counter('cacheReadTokens'),
    cacheWriteTokens: counter('cacheWriteTokens'),
  }
  return parsed.inputTokens === undefined || parsed.outputTokens === undefined ? undefined : parsed
}

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

/**
 * 把「会话累计 usage」折算成「本次请求 usage」。
 * 任一计数回退说明后端换了会话，直接返回绝对值。
 */
export function requestDeltaUsage(previous: BackendUsage | undefined, next: BackendUsage | undefined): BackendUsage | undefined {
  if (next === undefined) return undefined
  if (previous === undefined) return next
  for (const field of USAGE_FIELDS) {
    const after = next[field]
    const before = previous[field]
    if (after !== undefined && before !== undefined && after < before) return next
  }
  const delta: BackendUsage = {}
  for (const field of USAGE_FIELDS) {
    const after = next[field]
    if (after === undefined) continue
    delta[field] = after - (previous[field] ?? 0)
  }
  return delta.inputTokens === undefined || delta.outputTokens === undefined ? undefined : delta
}

/** 通用 ACP 后端：opencode / claude / kimi / codex / pi / codebuddy 共用一套 client + ndJsonStream + agent.initialize。 */
export class AcpBackendProvider implements BackendProvider {
  readonly id: BackendId
  private proc: ChildProcess | undefined
  private connection: ClientConnection | undefined
  private session: BackendSession | undefined
  private configOptions: readonly SessionConfigOption[] | null | undefined
  private agentCapabilities: AgentCapabilitiesLike | undefined
  private queue: AsyncQueue<BackendEvent> | undefined
  private readonly permissions = new Map<string, PendingPermission>()
  private usage: BackendUsage | undefined
  /** 上一次 prompt 响应的累计 usage；用来折算本次请求的增量。 */
  private lastUsage: BackendUsage | undefined
  private context: BackendContextUsage | undefined
  private modelCache: { at: number; models: BackendModel[] } | undefined
  /**
   * 每个模型真实的 effort 档位。ACP 的 configOptions 是会话级的，档位随模型变化
   * （opencode 侧文案就是 "Available effort levels for this model"），
   * 只探测一次会话会把某个模型的档位套给全部模型，切模型时就会 Invalid params: effort not found。
   */
  private readonly modelEfforts = new Map<string, { efforts: Array<{ id: string; name: string }>; current: string }>()
  private readonly configIds: { model: string; effort: string; mode: string }

  constructor(private readonly options: AcpBackendProviderOptions) {
    this.id = options.id ?? 'opencode'
    this.configIds = options.configIds ?? { model: 'model', effort: 'effort', mode: 'mode' }
  }

  setPermissionResolver(resolver: (request: BackendPermissionRequest) => Promise<BackendPermissionDecision>): void {
    this.options.resolvePermission = resolver
  }

  private async connect(cwd: string): Promise<ClientConnection> {
    debug(`connect id=${this.id} cwd=${cwd}`)
    const spawner = this.options.spawn ?? spawn
    const env = backendEnv(this.options.env)
    const resolved = resolveWindowsCommand(
      this.options.command ?? 'opencode',
      this.options.args ?? ['acp'],
      env,
    )
    const proc = spawner(resolved.command, resolved.args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc = proc
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', chunk => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim() !== '') this.options.onStderr?.(line)
    })
    const app = client({ name: 'dsh-tianque-backend-bridge' })
      .onRequest(methods.client.session.requestPermission, ({ params }) => this.onPermission(params))
      .onNotification(methods.client.session.update, ({ params }) => {
        this.onSessionUpdate(params)
        return Promise.resolve()
      })
    const connection = app.connect(ndJsonStream(
      NodeWritable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
      NodeReadable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>,
    ))
    const initialized = await withTimeout(
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          elicitation: { form: true },
          session: { compaction: true },
        },
      }),
      this.options.startTimeoutMs ?? 120_000,
    ) as { agentCapabilities?: AgentCapabilitiesLike }
    this.agentCapabilities = initialized.agentCapabilities
    recordEvent('acp', `connected id=${this.id}`)
    debug(`initialized capabilities=${JSON.stringify(initialized.agentCapabilities)}`)
    return connection
  }

  private async closeConnection(): Promise<void> {
    const connection = this.connection
    const proc = this.proc
    this.connection = undefined
    this.proc = undefined
    connection?.close()
    proc?.stdin?.end()
    if (proc !== undefined) {
      await Promise.race([
        new Promise<void>(resolve => proc.once('exit', () => resolve())),
        new Promise<void>(resolve => { setTimeout(resolve, 3000).unref() }),
      ])
      if (proc.exitCode === null) proc.kill('SIGTERM')
    }
  }

  /** 按 agentCapabilities 过滤 MCP 注入；不支持时跳过并 warn，避免工具桥静默失效（P2-16）。 */
  private mcpInjection(options: { mcpServers?: Array<{ name: string; url: string }> }): McpServer[] {
    const servers = mcpServersOf(options)
    if (servers.length === 0) return []
    const http = this.agentCapabilities?.mcpCapabilities?.http
    if (http === false) {
      this.options.onStderr?.(`[${this.id}] agent does not support HTTP MCP; skipping DSH tool bridge injection`)
      return []
    }
    if (http === undefined) {
      this.options.onStderr?.(`[${this.id}] agent did not advertise MCP capabilities; DSH tool bridge may be unavailable`)
    }
    return servers
  }

  async listModels(): Promise<BackendModel[]> {
    if (this.options.noModelDiscovery === true) return []
    if (this.modelCache !== undefined && Date.now() - this.modelCache.at < 60_000) return this.modelCache.models
    const cwd = join(homedir(), '.dsh', 'tianque-backend-bridge', `${this.id}-probe`)
    mkdirSync(cwd, { recursive: true })
    const connection = await this.connect(cwd)
    let sessionId: string | undefined
    try {
      const response = await connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
      sessionId = response.sessionId
      this.configOptions = response.configOptions
      const modelOption = configOption(response.configOptions, this.configIds.model)
      const effortOption = configOption(response.configOptions, this.configIds.effort)
      const fallbackEfforts = selectOptions(effortOption).map(option => ({ id: option.value, name: option.name }))
      const modelValues = selectOptions(modelOption).map(option => option.value)
      if (fallbackEfforts.length > 0) await this.discoverModelEfforts(connection, sessionId, modelValues)
      const models = selectOptions(modelOption).map(option => {
        const reasoning = this.effortsFor(option.value, fallbackEfforts, currentValue(effortOption))
        return {
          id: option.value,
          name: option.name,
          provider: option.value.split('/')[0] ?? this.id,
          contextWindow: this.options.contextWindow?.(option.value),
          ...(reasoning === undefined ? {} : { reasoning }),
        }
      })
      this.modelCache = { at: Date.now(), models }
      return models
    } finally {
      if (sessionId !== undefined) await connection.agent.request(methods.agent.session.close, { sessionId }).catch(() => undefined)
      await this.closeConnection()
    }
  }

  /** 探测还没见过的模型的 effort 档位；有上限，避免异常大的模型表拖慢列表刷新。 */
  private async discoverModelEfforts(connection: ClientConnection, sessionId: string, modelValues: string[]): Promise<void> {
    if (modelValues.length > EFFORT_PROBE_LIMIT) return
    const deadline = Date.now() + EFFORT_PROBE_BUDGET_MS
    for (const value of modelValues) {
      if (this.modelEfforts.has(value)) continue
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        debug('effort probe budget exhausted; keeping session-level effort list')
        return
      }
      try {
        const response = await withTimeout(connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: this.configIds.model,
          value,
        }), Math.min(EFFORT_PROBE_TIMEOUT_MS, remaining))
        const option = configOption(response.configOptions, this.configIds.effort)
        this.modelEfforts.set(value, {
          efforts: selectOptions(option).map(entry => ({ id: entry.value, name: entry.name })),
          current: currentValue(option),
        })
      } catch (error) {
        debug(`effort probe failed for ${value}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private effortsFor(
    model: string,
    fallback: Array<{ id: string; name: string }>,
    fallbackCurrent: string,
  ): BackendModel['reasoning'] | undefined {
    const discovered = this.modelEfforts.get(model)
    const efforts = discovered !== undefined && discovered.efforts.length > 0 ? discovered.efforts : fallback
    if (efforts.length === 0) return undefined
    const defaultEffort = discovered !== undefined && discovered.current !== '' ? discovered.current : fallbackCurrent
    return { efforts, defaultEffort }
  }

  async createSession(options: CreateBackendSessionOptions): Promise<BackendSession> {
    debug(`createSession id=${this.id} model=${options.model ?? ''} mcp=${JSON.stringify(options.mcpServers ?? [])}`)
    await this.dispose()
    const connection = await this.connect(options.cwd)
    this.connection = connection
    const response = await connection.agent.request(methods.agent.session.new, {
      cwd: options.cwd,
      mcpServers: this.mcpInjection(options),
      additionalDirectories: options.additionalDirectories,
    })
    debug(`new session ${response.sessionId}`)
    this.lastUsage = undefined
    this.configOptions = response.configOptions
    const session: BackendSession = {
      id: response.sessionId,
      backend: this.id,
      model: currentValue(configOption(this.configOptions, this.configIds.model)),
      thinking: currentValue(configOption(this.configOptions, this.configIds.effort)),
      planMode: currentValue(configOption(this.configOptions, this.configIds.mode)) === 'plan',
    }
    this.session = session
    if (options.model !== undefined) await this.setModel(options.model)
    if (options.thinking !== undefined) await this.setThinking(options.thinking)
    if (options.planMode !== undefined) await this.setPlanMode(options.planMode)
    return session
  }

  async resumeSession(options: ResumeBackendSessionOptions): Promise<BackendSession> {
    debug(`resumeSession id=${this.id} session=${options.backendSessionId} mcp=${JSON.stringify(options.mcpServers ?? [])}`)
    await this.dispose()
    const connection = await this.connect(options.cwd)
    this.connection = connection
    const response = await connection.agent.request(methods.agent.session.resume, {
      sessionId: options.backendSessionId,
      cwd: options.cwd,
      mcpServers: this.mcpInjection(options),
    })
    this.configOptions = response.configOptions
    this.lastUsage = undefined
    const session: BackendSession = {
      id: options.backendSessionId,
      backend: this.id,
      model: currentValue(configOption(this.configOptions, this.configIds.model)),
      thinking: currentValue(configOption(this.configOptions, this.configIds.effort)),
      planMode: currentValue(configOption(this.configOptions, this.configIds.mode)) === 'plan',
    }
    this.session = session
    if (options.model !== undefined) await this.setModel(options.model)
    if (options.thinking !== undefined) await this.setThinking(options.thinking)
    if (options.planMode !== undefined) await this.setPlanMode(options.planMode)
    return session
  }

  async *prompt(input: BackendPrompt): AsyncIterable<BackendEvent> {
    if (this.connection === undefined || this.session === undefined) throw new Error(`${this.id} session is not open`)
    const queue = new AsyncQueue<BackendEvent>()
    this.queue = queue
    const prompt: ContentBlock[] = [{ type: 'text', text: input.text }]
    for (const image of input.images ?? []) prompt.push({ type: 'image', data: image.data, mimeType: image.mimeType })
    const responsePromise = this.connection.agent.request(methods.agent.session.prompt, { sessionId: this.session.id, prompt })
    debug(`prompt sent session=${this.session.id}`)
    void responsePromise.then(response => {
      recordEvent('acp', `prompt stop=${response.stopReason} model=${this.session?.model ?? ''} thinking=${this.session?.thinking ?? ''}`)
      debug(`prompt response stop=${response.stopReason}`)
      const cumulative = usageFromResponse(response)
      const usage = requestDeltaUsage(this.lastUsage, cumulative)
      this.lastUsage = cumulative
      if (usage !== undefined) {
        this.usage = usage
        queue.push({ type: 'usage', usage })
      }
      if (this.context !== undefined) queue.push({ type: 'context', usage: this.context })
      queue.push({ type: 'complete', stopReason: response.stopReason })
      queue.close()
    }).catch(error => queue.fail(error instanceof Error ? error : new Error(String(error))))
    const onAbort = (): void => {
      void this.cancel()
      queue.push({ type: 'complete', stopReason: 'cancelled' })
      queue.close()
    }
    input.signal.addEventListener('abort', onAbort, { once: true })
    if (input.signal.aborted) onAbort()
    try {
      yield* queue
    } finally {
      input.signal.removeEventListener('abort', onAbort)
      this.queue = undefined
    }
  }

  private onSessionUpdate(notification: SessionNotification): void {
    debug(`update ${notification.update.sessionUpdate} session=${notification.sessionId}`)
    if (this.session === undefined || notification.sessionId !== this.session.id) return
    const queue = this.queue
    if (queue === undefined) return
    const event = this.convertUpdate(notification.update)
    if (event !== undefined) queue.push(event)
  }

  private convertUpdate(update: SessionUpdate): BackendEvent | undefined {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return update.content.type === 'text' ? { type: 'text-delta', text: update.content.text } : undefined
      case 'agent_thought_chunk':
        return update.content.type === 'text' ? { type: 'reasoning-delta', text: update.content.text } : undefined
      case 'tool_call':
        return {
          type: 'tool-call',
          callId: update.toolCallId,
          name: update.kind ?? 'tool',
          arguments: update.rawInput,
          title: update.title,
        }
      case 'tool_call_update':
        if (update.status === 'completed' || update.status === 'failed') {
          return { type: 'tool-result', callId: update.toolCallId, result: update.rawOutput, isError: update.status === 'failed' }
        }
        return { type: 'tool-update', callId: update.toolCallId, result: update.rawOutput }
      case 'plan':
        return { type: 'plan', entries: update.entries }
      case 'usage_update':
        this.context = {
          used: update.used,
          size: update.size,
          percent: update.size > 0 ? (update.used / update.size) * 100 : 0,
        }
        return { type: 'context', usage: this.context }
      case 'config_option_update':
        this.configOptions = update.configOptions
        return undefined
      default:
        return undefined
    }
  }

  private onPermission(params: RequestPermissionRequest): Promise<{ outcome: { outcome: 'selected'; optionId: string } } | { outcome: { outcome: 'cancelled' } }> {
    const request: BackendPermissionRequest = {
      id: `${params.sessionId}:${params.toolCall.toolCallId}`,
      sessionId: params.sessionId,
      toolName: params.toolCall.kind ?? 'tool',
      title: params.toolCall.title ?? `${this.id} approval`,
      options: params.options.map(option => ({
        id: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
      raw: params,
    }
    this.queue?.push({ type: 'permission', request })
    debug(`permission requested ${request.id}`)
    return new Promise(resolve => {
      this.permissions.set(request.id, { request, resolve })
    })
  }

  async cancel(): Promise<void> {
    if (this.connection === undefined || this.session === undefined) return
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId: this.session.id })
  }

  /** 该 agent 没有对应 configOption 时只更新本地状态、不发请求（P1-8）。 */
  private async applyConfigOption(configId: string, value: string): Promise<void> {
    const connection = this.connection
    const session = this.session
    if (connection === undefined || session === undefined) throw new Error(`${this.id} session is not open`)
    if (configOption(this.configOptions, configId) === undefined) return
    const response = await connection.agent.request(methods.agent.session.setConfigOption, {
      sessionId: session.id,
      configId,
      value,
    })
    this.configOptions = response.configOptions
  }

  async setModel(model: string): Promise<void> {
    if (this.connection === undefined || this.session === undefined) throw new Error(`${this.id} session is not open`)
    if (this.session.model === model) return
    await this.applyConfigOption(this.configIds.model, model)
    this.session.model = model
    // effort 档位随模型变化（opencode 会重置到该模型默认档），本地的旧值不可信；
    // 用后端返回的当前值覆盖，避免下一轮把「上一模型的档位」当成已经生效而跳过下发。
    const option = configOption(this.configOptions, this.configIds.effort)
    this.session.thinking = option === undefined ? '' : currentValue(option)
  }

  async setThinking(level: string): Promise<void> {
    if (this.connection === undefined || this.session === undefined) throw new Error(`${this.id} session is not open`)
    if (this.session.thinking === level) return
    if (await this.tryEffort(level)) {
      this.session.thinking = level
      return
    }
    // ACP 的 effort 档位随模型变化，session/resume 之后读到的列表可能还是上一个模型的；
    // 用当前模型重放一次 config option 刷新档位后重试，仍不接受就退到后端当前档位——不能因为档位不合规让整轮失败。
    await this.applyConfigOption(this.configIds.model, this.session.model).catch(error => {
      debug(`refresh model options failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (await this.tryEffort(level)) {
      this.session.thinking = level
      return
    }
    const option = configOption(this.configOptions, this.configIds.effort)
    const nearest = nearestEffort(level, selectOptions(option).map(entry => entry.value))
    if (nearest !== undefined && nearest !== currentValue(option) && await this.tryEffort(nearest)) {
      this.session.thinking = nearest
      recordEvent('acp', `effort ${level} -> nearest ${nearest} for ${this.session.model}`)
      debug(`effort ${level} rejected by ${this.session.model}; using nearest ${nearest}`)
      return
    }
    this.session.thinking = option === undefined ? '' : currentValue(option)
    recordEvent('acp', `effort ${level} unsupported for ${this.session.model}; keeping ${this.session.thinking}`)
    debug(`effort ${level} rejected by ${this.session.model}; keeping ${this.session.thinking}`)
  }

  /** effort 被后端拒绝时返回 false（不同模型的合法档位不同），不抛错。 */
  private async tryEffort(level: string): Promise<boolean> {
    try {
      await this.applyConfigOption(this.configIds.effort, level)
      return true
    } catch (error) {
      recordEvent('acp', `effort ${level} rejected for ${this.session?.model ?? ''}: ${error instanceof Error ? error.message : String(error)}`)
      debug(`effort ${level} rejected: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  async setPlanMode(enabled: boolean): Promise<void> {
    if (this.connection === undefined || this.session === undefined) throw new Error(`${this.id} session is not open`)
    if (this.session.planMode === enabled) return
    try {
      await this.applyConfigOption(this.configIds.mode, enabled ? 'plan' : 'build')
      this.session.planMode = enabled
    } catch (error) {
      // 后端不支持该 mode 时保持原状，同样不中断本轮。
      debug(`mode ${enabled ? 'plan' : 'build'} rejected: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async handlePermission(request: BackendPermissionRequest): Promise<BackendPermissionDecision> {
    const pending = this.permissions.get(request.id)
    const decision = this.options.resolvePermission === undefined
      ? { kind: 'reject', scope: 'once' } as const
      : await this.options.resolvePermission(request)
    const option = matchPermissionOption(request.options, decision)
    if (decision.kind === 'cancel' || option === undefined) pending?.resolve({ outcome: { outcome: 'cancelled' } })
    else pending?.resolve({ outcome: { outcome: 'selected', optionId: option.id } })
    this.permissions.delete(request.id)
    return decision
  }

  async getUsage(): Promise<BackendUsage | undefined> {
    return this.usage
  }

  async getContextUsage(): Promise<BackendContextUsage | undefined> {
    return this.context
  }

  async dispose(): Promise<void> {
    // 有进行中的 prompt 时先给出可读失败：session/close 会让后端以 cancelled 结束本轮。
    if (this.queue !== undefined) {
      recordEvent('acp', `disposed during prompt id=${this.id} model=${this.session?.model ?? ''}`)
      this.queue.push({ type: 'complete', stopReason: 'error', failure: bridgeTeardownFailure() })
      this.queue.close()
    }
    if (this.connection !== undefined && this.session !== undefined) {
      await this.connection.agent.request(methods.agent.session.close, { sessionId: this.session.id }).catch(() => undefined)
    }
    this.session = undefined
    this.queue = undefined
    this.permissions.clear()
    await this.closeConnection()
  }
}
