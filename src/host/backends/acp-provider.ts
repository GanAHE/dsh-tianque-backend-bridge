import { AcpProjection, type AcpUpdate } from './acp-projection.js'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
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
  /**
   * Plan / 普通模式在该 agent 里的真实取值。OpenCode 用 plan/build，
   * Codex 用 read-only/workspace-write；写错值后端会拒绝，DSH 的 Plan 就落不了地。
   */
  modeValues?: { plan: string; build: string }
  /**
   * Plan 模式真正对应的 config option。Codex 把「规划」放在 `collaboration_mode`
   * （default/plan），`mode` 是权限沙箱（read-only/workspace-write/agent/…），
   * 两者不能混用：把 Plan 写成 mode 会顺手改掉用户的权限范围。
   */
  planOption?: { id: string; plan: string; build: string }
  /** ACP 不公布上下文窗口；由宿主按模型 id 补充，供 DSH 计算压缩预算。 */
  contextWindow?: (modelId: string) => number | undefined
  /**
   * 静默超时：一轮 prompt 连续这么久没有任何事件/响应就中止并报错。
   * 真实 Codex 网关报错时适配器会内部重试数分钟，DSH 侧不能跟着干等。
   * 0 表示关闭。正常长任务会持续流式输出思考/工具事件，不会触发。
   */
  stallTimeoutMs?: number
  /**
   * DSH 沙箱预设 → 该 agent 的权限模式取值（Codex: read-only / workspace-write /
   * agent-full-access）。未提供映射的后端不做任何事，保持自己的行为。
   */
  sandboxModes?: Readonly<Record<string, string>>
  /**
   * 协商的 ACP 协议版本。v2（experimental）能收到 terminal / subagent 等更新变体；
   * 只支持 v1 的 agent（如 OpenCode）会在 initialize 响应校验上失败，自动回退 v1。
   */
  protocol?: 'v1' | 'v2'
}

interface PendingPermission {
  request: BackendPermissionRequest
  resolve: (response: { outcome: { outcome: 'selected'; optionId: string } } | { outcome: { outcome: 'cancelled' } }) => void
}

/** v1/v2 连接的结构化子集：两版 SDK 的请求/通知面一致，避免类型union撕裂。 */
interface AcpConnectionLike {
  agent: {
    request(method: string, params: unknown): Promise<any>
    notify(method: string, params: unknown): Promise<void>
  }
  close(): void
}

interface AgentCapabilitiesLike {
  mcpCapabilities?: { http?: boolean }
  /** 支持 `session/load`（回放历史）；`session/resume` 不可用时的退路。 */
  loadSession?: boolean
  /** 存在（通常是 `{}`）即表示支持 session/delete；不是布尔值。 */
  sessionCapabilities?: { delete?: unknown }
}

/** 归一后的能力视图：v1 的 agentCapabilities.* 与 v2 的 capabilities.session.* 形状不同。 */
export interface NormalizedCapabilities {
  /** true=支持 HTTP MCP；false=明确不支持；undefined=未声明。 */
  mcpHttp?: boolean
  canDeleteSession: boolean
  /** 只有 v1 有 session/load；v2 没有该方法。 */
  loadSession: boolean
}

/**
 * v2 的 initialize 响应把能力放在 `capabilities.session.*`（不是 v1 的
 * `agentCapabilities`），且 mcp.http / delete 都是「对象存在即支持」。按协议版本
 * 归一，避免把 v1 形状套在 v2 上（实测 codex-acp v2 只返回 v2 形状）。
 */
export function normalizeCapabilities(initialized: unknown, protocol: 1 | 2): NormalizedCapabilities {
  if (protocol === 2) {
    const session = (initialized as { capabilities?: { session?: { mcp?: { http?: unknown }; delete?: unknown } } } | undefined)
      ?.capabilities?.session
    const mcp = session?.mcp
    return {
      ...(mcp === undefined || mcp === null ? {} : { mcpHttp: mcp.http !== undefined && mcp.http !== null }),
      canDeleteSession: session?.delete !== undefined && session?.delete !== null,
      loadSession: false,
    }
  }
  const caps = (initialized as { agentCapabilities?: AgentCapabilitiesLike } | undefined)?.agentCapabilities
  return {
    ...(caps?.mcpCapabilities === undefined ? {} : { mcpHttp: caps.mcpCapabilities.http === true }),
    canDeleteSession: caps?.sessionCapabilities?.delete !== undefined && caps?.sessionCapabilities?.delete !== null,
    loadSession: caps?.loadSession === true,
  }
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
const EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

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

  constructor(private readonly onPush?: () => void) {}

  push(value: T): void {
    if (this.closed) return
    this.onPush?.()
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
  // v1 的配置项字段是 id；v2（codex-acp 2.16 实测）改成了 configId。
  return options?.find(option => {
    const shaped = option as unknown as { id?: string; configId?: string }
    return (shaped.id ?? shaped.configId) === id
  })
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
    // ACP 标准字段（Codex）与 OpenCode 早期字段并存；两套都兼容。
    reasoningTokens: counter('thoughtTokens') ?? counter('reasoningTokens'),
    cacheReadTokens: counter('cachedReadTokens') ?? counter('cacheReadTokens'),
    cacheWriteTokens: counter('cachedWriteTokens') ?? counter('cacheWriteTokens'),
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
  private connection: AcpConnectionLike | undefined
  private session: BackendSession | undefined
  private configOptions: readonly SessionConfigOption[] | null | undefined
  private agentCapabilities: AgentCapabilitiesLike | undefined
  private capabilities: NormalizedCapabilities = { canDeleteSession: false, loadSession: false }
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
  private readonly modeValues: { plan: string; build: string }
  private readonly planOption: { id: string; plan: string; build: string } | undefined
  private lastSandbox: string | undefined
  private protocolUsed: 1 | 2 = 1
  private authMethods: string[] = []
  private projection = new AcpProjection()
  private permissionCounter = 0

  constructor(private readonly options: AcpBackendProviderOptions) {
    this.id = options.id ?? 'opencode'
    this.configIds = options.configIds ?? { model: 'model', effort: 'effort', mode: 'mode' }
    this.modeValues = options.modeValues ?? { plan: 'plan', build: 'build' }
    this.planOption = options.planOption
  }

  setPermissionResolver(resolver: (request: BackendPermissionRequest) => Promise<BackendPermissionDecision>): void {
    this.options.resolvePermission = resolver
  }

  private async connect(cwd: string, forceV1 = false): Promise<AcpConnectionLike> {
    debug(`connect id=${this.id} cwd=${cwd} protocol=${forceV1 ? 'v1(fallback)' : this.options.protocol ?? 'v1'}`)
    const spawner = this.options.spawn ?? spawn
    const env = backendEnv(this.options.env)
    if (this.id === 'opencode' && this.options.env?.OPENCODE_DB) {
      mkdirSync(dirname(this.options.env.OPENCODE_DB), { recursive: true })
    }
    const resolved = resolveWindowsCommand(
      this.options.command ?? 'opencode',
      this.options.args ?? ['acp'],
      env,
    )
    let proc: ChildProcess
    try {
      proc = spawner(resolved.command, resolved.args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      // Windows 无 shell spawn 遇到 .cmd/脚本 shim 会 ENOENT；转成可读的后端失败，
      // 绝不让同步异常逃出去把宿主进程带崩。
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`无法启动 ${this.id} 后端命令 ${resolved.command}：${reason}（请在配置页使用识别到的可执行文件，或改用 node + 脚本路径）`)
    }
    this.proc = proc
    // Windows 无 shell spawn 的 ENOENT 走**异步 error 事件**（不是同步 throw）：
    // 不挂 handler 就是未捕获异常，直接把宿主进程带崩（实测崩溃循环根因）。
    let failSpawn: (error: Error) => void = () => {}
    const spawnFailure = new Promise<never>((_, reject) => { failSpawn = reject })
    proc.once('error', error => {
      const reason = error instanceof Error ? error.message : String(error)
      const wrapped = new Error(`无法启动 ${this.id} 后端命令 ${resolved.command}：${reason}（请在配置页使用识别到的可执行文件，或改用 node + 脚本路径）`)
      ;(wrapped as Error & { spawnFailure?: boolean }).spawnFailure = true
      failSpawn(wrapped)
    })
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', chunk => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim() !== '') this.options.onStderr?.(line)
    })
    const useV2 = this.options.protocol === 'v2' && !forceV1
    const sdk = useV2 ? await import('@agentclientprotocol/sdk/experimental/v2') : undefined
    const factory: any = sdk ?? { client, ndJsonStream }
    const app = factory.client({ name: 'dsh-tianque-backend-bridge' })
      .onRequest(methods.client.session.requestPermission, ({ params }: { params: RequestPermissionRequest }) => this.onPermission(params))
      .onNotification(methods.client.session.update, ({ params }: { params: SessionNotification }) => {
        this.onSessionUpdate(params)
        return Promise.resolve()
      })
    const connection = app.connect(factory.ndJsonStream(
      NodeWritable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
      NodeReadable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>,
    )) as AcpConnectionLike
    let initialized: { agentCapabilities?: AgentCapabilitiesLike; protocolVersion?: number }
    try {
      initialized = await withTimeout(
        Promise.race([
          connection.agent.request(methods.agent.initialize, {
          protocolVersion: useV2 ? 2 : PROTOCOL_VERSION,
          clientCapabilities: {
            session: { compaction: true },
          },
          ...(useV2 ? { info: { name: 'dsh-tianque-backend-bridge', version: '0.2.0' } } : {}),
          }),
          spawnFailure,
        ]),
        this.options.startTimeoutMs ?? 120_000,
      )
    } catch (error) {
      // spawn 失败（命令不存在等）不是协议问题：不做 v2→v1 回退，直接报可读错误。
      if ((error as Error & { spawnFailure?: boolean }).spawnFailure === true) {
        connection.close()
        proc.stdin?.end()
        proc.kill('SIGTERM')
        this.proc = undefined
        throw error
      }
      // v2 是 experimental：只支持 v1 的 agent 会在这里失败（响应缺 v2 必需字段等）。
      // 回退 v1 重建连接，保证 OpenCode 等老 agent 不被升级拖坏。
      connection.close()
      proc.stdin?.end()
      proc.kill('SIGTERM')
      this.proc = undefined
      if (!useV2) throw error
      recordEvent('acp', `v2 initialize failed id=${this.id}; falling back to v1: ${error instanceof Error ? error.message : String(error)}`)
      return await this.connect(cwd, true)
    }
    this.protocolUsed = useV2 && initialized.protocolVersion === 2 ? 2 : 1
    this.authMethods = ((initialized as { authMethods?: Array<{ id?: string }> }).authMethods ?? []).map(method => method.id ?? '').filter(Boolean)
    this.connection = connection
    this.agentCapabilities = initialized.agentCapabilities
    this.capabilities = normalizeCapabilities(initialized, this.protocolUsed)
    recordEvent('acp', `connected id=${this.id} protocol=${this.protocolUsed}`)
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
    const http = this.capabilities.mcpHttp
    if (http === false) {
      this.options.onStderr?.(`[${this.id}] agent does not support HTTP MCP; skipping DSH tool bridge injection`)
      return []
    }
    if (http === undefined) {
      this.options.onStderr?.(`[${this.id}] agent did not advertise MCP capabilities; DSH tool bridge may be unavailable`)
    }
    return servers
  }

  /** 只握手不建会话：供配置页「测试连接」使用，不在用户后端留下测试会话。 */
  async probeConnection(): Promise<{ protocol: number; detail: string }> {
    const cwd = join(homedir(), '.dsh', 'tianque-backend-bridge', `${this.id}-probe`)
    mkdirSync(cwd, { recursive: true })
    try {
      await this.connect(cwd)
      const http = this.capabilities.mcpHttp
      const detail = [
        `协议 v${this.protocolUsed}`,
        `HTTP MCP ${http === true ? '可用' : http === false ? '不支持（DSH 工具桥不可注入）' : '未声明'}`,
        this.authMethods.length === 0 ? '登录态未声明' : `认证方式 ${this.authMethods.join('/')}`,
      ].join('；')
      return { protocol: this.protocolUsed, detail }
    } finally {
      await this.closeConnection()
    }
  }

  async listModels(): Promise<BackendModel[]> {
    if (this.options.noModelDiscovery === true) return []
    if (this.modelCache !== undefined && Date.now() - this.modelCache.at < 60_000) return this.modelCache.models
    const cwd = join(homedir(), '.dsh', 'tianque-backend-bridge', `${this.id}-probe`)
    mkdirSync(cwd, { recursive: true })
    const connection = await this.connect(cwd)
    let sessionId: string | undefined
    try {
      const response = await withTimeout(connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }), this.options.startTimeoutMs ?? 60_000)
      sessionId = response.sessionId as string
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
      if (sessionId !== undefined) {
        await withTimeout(connection.agent.request(methods.agent.session.close, { sessionId }), 3000).catch(() => undefined)
        // 模型探测用的临时会话不能留在用户的会话列表里：支持 delete 就删掉。
        if (this.capabilities.canDeleteSession) {
          await withTimeout(connection.agent.request(methods.agent.session.delete, { sessionId }), 3000).catch(() => undefined)
        }
      }
      await this.closeConnection()
    }
  }

  /** 探测还没见过的模型的 effort 档位；有上限，避免异常大的模型表拖慢列表刷新。 */
  private async discoverModelEfforts(connection: AcpConnectionLike, sessionId: string, modelValues: string[]): Promise<void> {
    if (modelValues.length > EFFORT_PROBE_LIMIT) return
    const deadline = Date.now() + EFFORT_PROBE_BUDGET_MS
    // v2 的 set_config_option 必须带 type（同 applyConfigOption）；漏掉的话每个模型的档位
    // 探测都 Invalid params，只能退回当前模型的档位列表。
    const modelType = this.protocolUsed === 2
      ? (configOption(this.configOptions, this.configIds.model)?.type === 'boolean' ? 'boolean' : 'id')
      : undefined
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
          ...(modelType === undefined ? {} : { type: modelType }),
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
    const response = await withTimeout(connection.agent.request(methods.agent.session.new, {
      cwd: options.cwd,
      mcpServers: this.mcpInjection(options),
      additionalDirectories: options.additionalDirectories,
    }), this.options.startTimeoutMs ?? 60_000)
    debug(`new session ${response.sessionId}`)
    this.lastUsage = undefined
    this.configOptions = response.configOptions
    const session: BackendSession = {
      id: response.sessionId,
      backend: this.id,
      model: currentValue(configOption(this.configOptions, this.configIds.model)),
      thinking: currentValue(configOption(this.configOptions, this.configIds.effort)),
      planMode: this.isPlanValue(currentValue(configOption(this.configOptions, this.planConfig().id))),
    }
    this.session = session
    if (options.model !== undefined) await this.setModel(options.model)
    if (options.thinking !== undefined) await this.setThinking(options.thinking)
    if (options.planMode !== undefined) await this.setPlanMode(options.planMode)
    return session
  }

  /**
   * resume 请求：Codex 的会话锁在客户端退出后短暂残留（"in use by another Codex client"），
   * 等一小会儿重试一次；仍被占用就给出可操作的提示，而不是裸抛协议错误。
   */
  private async requestResume(
    connection: AcpConnectionLike,
    params: { sessionId: string; cwd: string; mcpServers: McpServer[] },
  ): Promise<{ configOptions?: readonly SessionConfigOption[] | null }> {
    try {
      return await withTimeout(connection.agent.request(methods.agent.session.resume, params), this.options.startTimeoutMs ?? 60_000)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/in use by another/i.test(message)) throw error
      recordEvent('acp', `resume locked id=${this.id}; retrying once`)
      await new Promise(resolve => setTimeout(resolve, 1_500))
      try {
        return await withTimeout(connection.agent.request(methods.agent.session.resume, params), this.options.startTimeoutMs ?? 60_000)
      } catch (retryError) {
        const retryMessage = retryError instanceof Error ? retryError.message : String(retryError)
        if (/in use by another/i.test(retryMessage)) {
          throw new Error(`该 Codex 会话仍被其它客户端占用（Codex 桌面 / CLI / IDE 插件）。请先在那边关闭会话或退出客户端，再回到 DSH 打开。原始错误：${retryMessage}`)
        }
        throw retryError
      }
    }
  }

  async resumeSession(options: ResumeBackendSessionOptions): Promise<BackendSession> {
    debug(`resumeSession id=${this.id} session=${options.backendSessionId} mcp=${JSON.stringify(options.mcpServers ?? [])}`)
    await this.dispose()
    const connection = await this.connect(options.cwd)
    this.connection = connection
    const params = {
      sessionId: options.backendSessionId,
      cwd: options.cwd,
      mcpServers: this.mcpInjection(options),
    }
    let response: { configOptions?: readonly SessionConfigOption[] | null }
    try {
      response = await this.requestResume(connection, params)
    } catch (error) {
      // 只有「不支持 resume」才退到 session/load；会话被占用等业务错误必须原样
      // （带可操作提示）抛给用户，不能换个方法再撞一次墙并把提示覆盖掉。
      const message = error instanceof Error ? error.message : String(error)
      const unsupported = /method not found|unknown method|unsupported|not implemented|-32601/i.test(message)
      if (!unsupported || !this.capabilities.loadSession) throw error
      recordEvent('acp', `resume unsupported id=${this.id}; falling back to session/load`)
      response = await withTimeout(connection.agent.request(methods.agent.session.load, params), this.options.startTimeoutMs ?? 60_000)
    }
    this.configOptions = response.configOptions
    this.lastUsage = undefined
    const session: BackendSession = {
      id: options.backendSessionId,
      backend: this.id,
      model: currentValue(configOption(this.configOptions, this.configIds.model)),
      thinking: currentValue(configOption(this.configOptions, this.configIds.effort)),
      planMode: this.isPlanValue(currentValue(configOption(this.configOptions, this.planConfig().id))),
    }
    this.session = session
    if (options.model !== undefined) await this.setModel(options.model)
    if (options.thinking !== undefined) await this.setThinking(options.thinking)
    if (options.planMode !== undefined) await this.setPlanMode(options.planMode)
    return session
  }

  /** 静默看门狗：有任何事件就续期；超时则取消本轮并给出可读失败。 */
  private watchStall(queue: AsyncQueue<BackendEvent>): { rearm: () => void; disarm: () => void } {
    const ms = this.options.stallTimeoutMs ?? 120_000
    if (ms <= 0) return { rearm: () => undefined, disarm: () => undefined }
    let timer: NodeJS.Timeout | undefined
    const arm = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (this.permissions.size > 0) { arm(); return }
        recordEvent('acp', `prompt stalled id=${this.id} after ${ms}ms`)
        void this.cancel().catch(() => undefined)
        queue.fail(new Error(`${this.id} 后端 ${Math.round(ms / 1000)} 秒内没有任何响应（上游可能报错或正在重试），已中止本轮；可重试或检查后端登录/网络`))
      }, ms)
      timer.unref()
    }
    arm()
    return { rearm: arm, disarm: () => clearTimeout(timer) }
  }

  async *prompt(input: BackendPrompt): AsyncIterable<BackendEvent> {
    if (this.connection === undefined || this.session === undefined) throw new Error(this.id + ' session is not open')
    if (this.queue) throw new Error('ACP 会话已有请求正在运行')
    input.signal.throwIfAborted()
    let rearm = (): void => undefined
    let disarm = (): void => undefined
    const queue = new AsyncQueue<BackendEvent>(() => rearm())
    const watch = this.watchStall(queue)
    rearm = watch.rearm
    disarm = watch.disarm
    this.context = undefined
    this.usage = undefined
    this.projection = new AcpProjection()
    this.queue = queue
    const prompt: ContentBlock[] = [{ type: 'text', text: input.text }]
    for (const image of input.images ?? []) prompt.push({ type: 'image', data: image.data, mimeType: image.mimeType })
    const responsePromise = this.connection.agent.request(methods.agent.session.prompt, { sessionId: this.session.id, prompt })
    debug(`prompt sent session=${this.session.id}`)
    void responsePromise.then(response => {
      if (this.protocolUsed === 2) {
        // v2 的 prompt 响应只带 messageId；stopReason/usage 走 state_update/usage_update。
        debug(`prompt response(v2) messageId=${String(response.messageId)}`)
        if (this.context !== undefined) queue.push({ type: 'context', usage: this.context })
        return
      }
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
      void this.cancel().catch(() => undefined)
      queue.push({ type: 'complete', stopReason: 'cancelled' })
      queue.close()
    }
    input.signal.addEventListener('abort', onAbort, { once: true })
    if (input.signal.aborted) onAbort()
    try {
      yield* queue
    } finally {
      input.signal.removeEventListener('abort', onAbort)
      disarm()
      this.clearPermissions()
      this.queue = undefined
    }
  }

  /**
   * ACP 后端的辅助请求兜底。
   *
   * Codex/Claude 等后端没有 OMP 的 `--no-session` 临时 RPC。这里用一次独立
   * ACP session，执行 prompt 后关闭，避免 adapter 在上下文压缩/标题阶段直接报
   * UNSUPPORTED_OPTION。辅助请求不会写入主绑定，也不会安装宿主工具。
   */
  async *promptOnce(input: BackendPrompt & { model: string; thinking?: string; cwd: string }): AsyncIterable<BackendEvent> {
    input.signal.throwIfAborted()
    const connection = await this.connect(input.cwd)
    let rearm = (): void => undefined
    let disarm = (): void => undefined
    const queue = new AsyncQueue<BackendEvent>(() => rearm())
    let sessionId: string | undefined
    try {
      const response = await withTimeout(connection.agent.request(methods.agent.session.new, {
        cwd: input.cwd,
        mcpServers: [],
      }), this.options.startTimeoutMs ?? 60_000)
      sessionId = response.sessionId as string
      this.connection = connection
      this.configOptions = response.configOptions
      this.session = {
        id: sessionId,
        backend: this.id,
        model: currentValue(configOption(response.configOptions, this.configIds.model)),
        thinking: currentValue(configOption(response.configOptions, this.configIds.effort)),
        planMode: false,
      }
      // 文本增量走 session/update；不挂 queue 就只会拿到 usage，压缩摘要会是空的。
      this.projection = new AcpProjection()
      this.queue = queue
      if (input.model !== '') await this.setModel(input.model).catch(() => undefined)
      if (input.thinking !== undefined) await this.setThinking(input.thinking).catch(() => undefined)
      if (this.options.sandboxModes?.['read-only']) await this.setPermissionSandbox('read-only')
      input.signal.throwIfAborted()
      const watch = this.watchStall(queue)
      rearm = watch.rearm
      disarm = watch.disarm
      const prompt: ContentBlock[] = [{ type: 'text', text: input.text }]
      for (const image of input.images ?? []) prompt.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      const responsePromise = connection.agent.request(methods.agent.session.prompt, { sessionId, prompt })
      void responsePromise.then(result => {
        if (this.protocolUsed === 2) {
          debug(`promptOnce response(v2) messageId=${String(result.messageId)}`)
          return
        }
        const usage = requestDeltaUsage(undefined, usageFromResponse(result))
        if (usage !== undefined) {
          this.usage = usage
          queue.push({ type: 'usage', usage })
        }
        queue.push({ type: 'complete', stopReason: result.stopReason })
        queue.close()
      }).catch(error => queue.fail(error instanceof Error ? error : new Error(String(error))))
      const onAbort = (): void => {
        void this.cancel().catch(() => undefined)
        queue.push({ type: 'complete', stopReason: 'cancelled' })
        queue.close()
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
      if (input.signal.aborted) onAbort()
      try {
        yield* queue
      } finally {
        input.signal.removeEventListener('abort', onAbort)
      }
    } catch (error) {
      yield { type: 'error', message: error instanceof Error ? error.message : String(error) }
      yield { type: 'complete', stopReason: 'error' }
    } finally {
      disarm()
      this.clearPermissions()
      this.queue = undefined
      if (sessionId !== undefined) {
        await withTimeout(connection.agent.request(methods.agent.session.close, { sessionId }), 3000).catch(() => undefined)
        // 辅助请求（标题 / 压缩摘要）是临时会话：不删就会作为幽灵会话留在 Codex
        // 官方列表里（实测有一条标题「user: Generate the session title …」的假会话）。
        if (this.capabilities.canDeleteSession) {
          await withTimeout(connection.agent.request(methods.agent.session.delete, { sessionId }), 3000).catch(() => undefined)
        }
      }
      this.session = undefined
      await this.closeConnection()
    }
  }

  private onSessionUpdate(notification: SessionNotification): void {
    debug(`update ${notification.update.sessionUpdate} session=${notification.sessionId}`)
    if (this.session === undefined || notification.sessionId !== this.session.id) return
    const queue = this.queue
    if (queue === undefined) return
    const projected = this.projection.project(notification.update as unknown as AcpUpdate)
    if (projected !== undefined) {
      for (const event of projected) queue.push(event)
      return
    }
    const event = this.convertUpdate(notification.update)
    if (event !== undefined) {
      queue.push(event)
      // v2 的回合结束走 state_update(idle)，不在 prompt 响应里；这里负责收尾。
      if (event.type === 'complete') queue.close()
    }
  }

  private convertUpdate(update: SessionUpdate): BackendEvent | undefined {
    // Codex 等 agent 会发标准 union 之外/变体的更新：能投影的投影，投影不了的留调试
    // 痕迹，不再静默丢弃（排查「界面少了一块」时要有线索）。
    const extra = update as unknown as {
      sessionUpdate?: string
      plan?: { type?: string; entries?: unknown[]; content?: string }
      entries?: unknown[]
    }
    if (extra.sessionUpdate === 'notice') {
      const notice = update as unknown as { severity: string; title: string; description?: string }
      if (notice.severity === 'error') return { type: 'error', message: [notice.title, notice.description].filter(Boolean).join(' ') }
    }
    if (extra.sessionUpdate === 'state_update') {
      const state = update as unknown as { state?: string; stopReason?: string; error?: { message?: string } }
      if (state.state === 'idle' && state.stopReason === 'error' && state.error?.message) {
        return { type: 'complete', stopReason: 'error', failure: { code: 'ACP_ERROR', message: state.error.message } }
      }
      if (state.state === 'idle') return { type: 'complete', stopReason: state.stopReason ?? 'end_turn' }
      return undefined
    }
    if (extra.sessionUpdate === 'plan_update') {
      const entries = extra.plan?.type === 'items'
        ? extra.plan.entries ?? []
        : extra.plan?.type === 'markdown' && typeof extra.plan.content === 'string'
          ? [{ content: extra.plan.content, status: 'pending' }]
          : extra.entries ?? []
      return { type: 'plan', entries }
    }
    if (extra.sessionUpdate === 'subagent_spawned' || extra.sessionUpdate === 'subagent_update' || extra.sessionUpdate === 'subagent_state_update') {
      return { type: 'subagent', subagent: update }
    }
    switch (update.sessionUpdate) {
      case 'plan':
        return { type: 'plan', entries: update.entries }
      case 'usage_update': {
        // v2 的 used/size 都是可空字段（可能只带 cost）；null/undefined 不能当成数字用。
        const used = (update as { used?: number | null }).used
        const size = (update as { size?: number | null }).size
        if (typeof used !== 'number' || typeof size !== 'number' || !Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return undefined
        this.context = {
          used,
          size,
          percent: (used / size) * 100,
        }
        return { type: 'context', usage: this.context }
      }
      case 'config_option_update':
        this.configOptions = update.configOptions
        if (this.session) {
          const model = configOption(this.configOptions, this.configIds.model)
          const effort = configOption(this.configOptions, this.configIds.effort)
          const plan = configOption(this.configOptions, this.planConfig().id)
          if (model) this.session.model = currentValue(model)
          if (effort) this.session.thinking = currentValue(effort)
          if (plan) this.session.planMode = this.isPlanValue(currentValue(plan))
        }
        return undefined
      default:
        debug(`unprojected session update ${String((update as { sessionUpdate?: string }).sessionUpdate)} id=${this.id}`)
        return undefined
    }
  }

  private onPermission(params: RequestPermissionRequest): Promise<{ outcome: { outcome: 'selected'; optionId: string } } | { outcome: { outcome: 'cancelled' } }> {
    // v1: { sessionId, toolCall: {...}, options }
    // v2: { sessionId, title, description?, subject?: { type: 'tool_call', toolCall } | { type: 'command', command, cwd }, options }
    // 用 v2 形状的权限请求没有 params.toolCall——直接读会抛 TypeError，用户永远等不到批准。
    const shape = params as unknown as {
      title?: string
      description?: string
      subject?: {
        type?: string
        command?: string
        toolCall?: { toolCallId?: string; kind?: string; title?: string }
        toolCallId?: string
      }
    }
    const toolCall = params.toolCall
      ?? (shape.subject?.type === 'tool_call' ? shape.subject.toolCall : undefined)
    const commandSubject = shape.subject?.type === 'command' ? shape.subject : undefined
    const toolCallId = toolCall?.toolCallId ?? commandSubject?.toolCallId
    this.permissionCounter = (this.permissionCounter ?? 0) + 1
    if (!this.queue || this.session?.id !== params.sessionId) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    const detail = [commandSubject?.command ?? toolCall?.title, shape.description]
      .filter((value, index, values) => typeof value === 'string' && value && value !== shape.title && values.indexOf(value) === index)
      .join('\n')
    const request: BackendPermissionRequest = {
      id: `${params.sessionId}:${toolCallId ?? `permission-${this.permissionCounter}`}`,
      sessionId: params.sessionId,
      toolName: toolCall?.kind ?? (commandSubject !== undefined ? 'command' : 'tool'),
      title: shape.title ?? toolCall?.title ?? `${this.id} approval`,
      ...(detail ? { description: detail } : {}),
      options: params.options.map(option => ({
        id: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
      raw: params,
    }
    if (this.permissions.has(request.id)) request.id += ':' + this.permissionCounter
    this.queue.push({ type: 'permission', request })
    debug(`permission requested ${request.id}`)
    return new Promise(resolve => {
      this.permissions.set(request.id, { request, resolve })
    })
  }

  private clearPermissions(): void {
    for (const pending of this.permissions.values()) pending.resolve({ outcome: { outcome: 'cancelled' } })
    this.permissions.clear()
  }

  async cancel(): Promise<void> {
    if (this.connection === undefined || this.session === undefined) return
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId: this.session.id })
  }

  /** 配置缺失时不能把本地选择当成后端已生效的状态。 */
  private async applyConfigOption(configId: string, value: string): Promise<void> {
    const connection = this.connection
    const session = this.session
    if (connection === undefined || session === undefined) throw new Error(`${this.id} session is not open`)
    const option = configOption(this.configOptions, configId)
    if (option === undefined) throw new Error(this.id + ' 不支持配置 ' + configId)
    const response = await withTimeout(connection.agent.request(methods.agent.session.setConfigOption, {
      sessionId: session.id,
      configId,
      // v2 的 set_config_option 把值做成 union：必须带 type。codex-acp v2 实测
      // params.type 不在 {'boolean','id'} 对应选项类型时直接 Invalid params。
      ...(this.protocolUsed === 2 ? { type: option.type === 'boolean' ? 'boolean' : 'id' } : {}),
      value,
    }), 15_000)
    this.configOptions = response.configOptions
  }

  async setModel(model: string): Promise<void> {
    if (this.connection === undefined || this.session === undefined) throw new Error(`${this.id} session is not open`)
    if (this.session.model === model) return
    await this.applyConfigOption(this.configIds.model, model)
    if (currentValue(configOption(this.configOptions, this.configIds.model)) !== model) throw new Error('后端未确认模型切换：' + model)
    this.session.model = model
    // effort 档位随模型变化（opencode 会重置到该模型默认档），本地的旧值不可信；
    // 用后端返回的当前值覆盖，避免下一轮把「上一模型的档位」当成已经生效而跳过下发。
    const option = configOption(this.configOptions, this.configIds.effort)
    this.session.thinking = option === undefined ? '' : currentValue(option)
  }

  getThinking(): string | undefined { return this.session?.thinking }

  async setThinking(level: string): Promise<void> {
    if (this.connection === undefined || this.session === undefined) throw new Error(`${this.id} session is not open`)
    if (!configOption(this.configOptions, this.configIds.effort)) {
      this.session.thinking = ''
      return
    }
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
      return currentValue(configOption(this.configOptions, this.configIds.effort)) === level
    } catch (error) {
      recordEvent('acp', `effort ${level} rejected for ${this.session?.model ?? ''}: ${error instanceof Error ? error.message : String(error)}`)
      debug(`effort ${level} rejected: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** Plan 用哪个 config option：优先 agent 专属的 planOption，否则退回 mode。 */
  private planConfig(): { id: string; plan: string; build: string } {
    return this.planOption ?? { id: this.configIds.mode, ...this.modeValues }
  }

  /** 该 agent 的取值是否代表 Plan（规划模式）。 */
  private isPlanValue(value: string): boolean {
    return value === this.planConfig().plan
  }

  /** 把 DSH 沙箱预设落到 agent 的权限模式；映射缺失或值相同则不动。 */
  async setPermissionSandbox(sandbox: string): Promise<void> {
    const value = this.options.sandboxModes?.[sandbox]
    if (!this.options.sandboxModes) return
    if (!value || !this.connection || !this.session) throw new Error(this.id + ' 无法应用沙箱 ' + sandbox)
    const active = () => currentValue(configOption(this.configOptions, this.configIds.mode))
    if (this.lastSandbox === sandbox && active() === value) return
    try {
      await this.applyConfigOption(this.configIds.mode, value)
      if (active() !== value) throw new Error('后端未确认权限变更')
      this.lastSandbox = sandbox
      recordEvent('acp', `sandbox ${sandbox} -> mode ${value} id=${this.id}`)
    } catch (error) {
      // 后端不接受该模式时不能静默：DSH 预设与后端实际权限不一致是安全问题。
      const reason = error instanceof Error ? error.message : String(error)
      recordEvent('acp', `sandbox ${sandbox} (mode ${value}) rejected id=${this.id}: ${reason}`)
      this.options.onStderr?.(`[${this.id}] DSH 权限预设 ${sandbox} 无法映射到后端模式 ${value}：${reason}`)
      throw new Error(this.id + ' 权限同步失败，已停止本轮：' + reason)
    }
  }

  async setPlanMode(enabled: boolean): Promise<void> {
    if (this.connection === undefined || this.session === undefined) throw new Error(`${this.id} session is not open`)
    const plan = this.planConfig()
    const option = configOption(this.configOptions, plan.id)
    if (this.session.planMode === enabled && (!option || this.isPlanValue(currentValue(option)) === enabled)) return
    const value = enabled ? plan.plan : plan.build
    try {
      await this.applyConfigOption(plan.id, value)
      if (currentValue(configOption(this.configOptions, plan.id)) !== value) throw new Error('后端未确认模式变更')
      this.session.planMode = enabled
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      recordEvent('acp', `mode ${value} rejected id=${this.id}: ${reason}`)
      throw new Error(this.id + ' 模式切换失败，已停止本轮：' + reason)
    }
  }

  async handlePermission(request: BackendPermissionRequest): Promise<BackendPermissionDecision> {
    const pending = this.permissions.get(request.id)
    const decision = this.options.resolvePermission === undefined
      ? { kind: 'reject', scope: 'once' } as const
      : await this.options.resolvePermission(request).catch(() => ({ kind: 'cancel' } as const))
    const option = matchPermissionOption(request.options, decision)
    if (decision.kind === 'cancel' || option === undefined) pending?.resolve({ outcome: { outcome: 'cancelled' } })
    else pending?.resolve({ outcome: { outcome: 'selected', optionId: option.id } })
    if (this.permissions.get(request.id) === pending) this.permissions.delete(request.id)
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
    this.clearPermissions()
    if (this.connection !== undefined && this.session !== undefined) {
      await withTimeout(this.connection.agent.request(methods.agent.session.close, { sessionId: this.session.id }), 3000).catch(() => undefined)
    }
    this.session = undefined
    this.queue = undefined
    this.lastSandbox = undefined
    this.context = undefined
    await this.closeConnection()
  }
}
