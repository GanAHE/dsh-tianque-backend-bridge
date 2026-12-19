import type { SpawnOptions } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  BackendContextUsage,
  BackendEvent,
  BackendHostTool,
  BackendHostToolExecutor,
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
import { OmpRpcClient, type OmpRpcClientOptions } from './omp-rpc-client.js'
import { matchPermissionOption } from '../backend/permission-match.js'
import { resolveWindowsCommand } from '../windows-command.js'

const USAGE_COUNTERS = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
] as const

/**
 * OMP 的 `get_session_stats` 是会话累计值，而 DSH 的 `usage` 流块按步累加。
 * 直接透传会把累计值当成单步用量：上下文显示成累计输入（2.1M/307K），
 * 底部总量也翻倍。这里取相邻两次统计的差值；缺少基线时宁可不报。
 */
export function deltaUsage(
  before: BackendUsage | undefined,
  after: BackendUsage | undefined,
): BackendUsage | undefined {
  if (before === undefined || after === undefined) return undefined
  const delta: BackendUsage = {}
  for (const field of USAGE_COUNTERS) {
    const next = after[field]
    if (next === undefined) continue
    delta[field] = Math.max(0, next - (before[field] ?? 0))
  }
  if (delta.inputTokens === undefined || delta.outputTokens === undefined) return undefined
  if (after.cost !== undefined) {
    delta.cost = {
      amount: Math.max(0, after.cost.amount - (before.cost?.amount ?? 0)),
      currency: after.cost.currency,
    }
  }
  return delta
}

export interface OmpBackendProviderOptions {
  command?: string
  extraArgs?: string[]
  overlayPath?: string
  cwd: string
  env?: NodeJS.ProcessEnv
  startTimeoutMs?: number
  spawn?: OmpRpcClientOptions['spawn']
  onStderr?: (line: string) => void
  resolvePermission?: (request: BackendPermissionRequest) => Promise<BackendPermissionDecision>
}

export class OmpBackendProvider implements BackendProvider {
  readonly id = 'omp' as const
  private client: OmpRpcClient | undefined
  private session: BackendSession | undefined
  private readonly sessionPaths = new Map<string, string>()
  private modelCache: { at: number; models: BackendModel[] } | undefined
  /** 宿主工具声明与执行器（由适配器在工具桥就绪后注入）。 */
  private hostTools: readonly BackendHostTool[] = []
  private hostToolExecutor: BackendHostToolExecutor | undefined

  constructor(private readonly options: OmpBackendProviderOptions) {}

  setPermissionResolver(resolver: (request: BackendPermissionRequest) => Promise<BackendPermissionDecision>): void {
    this.options.resolvePermission = resolver
  }

  /**
   * 宿主工具（DSH 工具）通过 OMP 原生 `set_host_tools` 通道暴露。
   *
   * 声明与执行器一起给：声明随时可以刷新（工具集随步骤变化），执行器由适配器持有。
   */
  async setHostTools(tools: readonly BackendHostTool[], executor: BackendHostToolExecutor): Promise<void> {
    this.hostTools = tools
    this.hostToolExecutor = executor
    // 执行器可能在建连之后才注入（工具桥就绪晚于会话建立），这里补一次。
    this.client?.setHostToolExecutor(executor)
    await this.client?.setHostTools(tools)
  }

  private args(ephemeral: boolean): string[] {
    return [
      '--mode',
      'rpc-ui',
      '--approval-mode',
      'always-ask',
      ...(ephemeral ? ['--no-session'] : []),
      ...(this.options.overlayPath === undefined ? [] : ['--config', this.options.overlayPath]),
      ...(this.options.extraArgs ?? []),
    ]
  }

  private async open(cwd: string, ephemeral = false): Promise<OmpRpcClient> {
    const resolved = resolveWindowsCommand(
      this.options.command ?? 'omp',
      this.args(ephemeral),
      this.options.env,
    )
    const client = new OmpRpcClient({
      command: resolved.command,
      args: resolved.args,
      cwd,
      env: this.options.env,
      startTimeoutMs: this.options.startTimeoutMs,
      spawn: this.options.spawn,
      onStderr: this.options.onStderr,
      ...(this.hostToolExecutor === undefined ? {} : { hostToolExecutor: this.hostToolExecutor }),
    })
    await client.start()
    // 临时会话（模型列表 / 辅助请求）不带宿主工具：辅助请求只做摘要，不该调工具。
    if (!ephemeral && this.hostTools.length > 0) await client.setHostTools(this.hostTools).catch(() => undefined)
    return client
  }

  async listModels(): Promise<BackendModel[]> {
    if (this.modelCache !== undefined && Date.now() - this.modelCache.at < 60_000) return this.modelCache.models
    const client = await this.open(this.options.cwd, true)
    try {
      const models = await client.listModels()
      this.modelCache = { at: Date.now(), models }
      return models
    } finally {
      await client.close()
    }
  }

  async createSession(options: CreateBackendSessionOptions): Promise<BackendSession> {
    await this.dispose()
    const client = await this.open(options.cwd)
    this.client = client
    const state = await client.request('get_state') as {
      sessionId?: string
      sessionFile?: string
      model?: { provider?: string; id?: string }
      thinkingLevel?: string
    }
    const session: BackendSession = {
      id: String(state.sessionId ?? `omp-${Date.now()}`),
      backend: 'omp',
      // 模型与档位同理：以 get_state 的真实值为准。预置成 options.model 会让下面的 setModel
      // 相等短路，set_model 一次都不下发，后端继续跑自己的默认模型，界面却显示所选模型。
      model: state.model?.provider !== undefined && state.model?.id !== undefined ? `${state.model.provider}/${state.model.id}` : '',
      // 档位可能被后端拒绝（该模型不支持），以 get_state 的真实值为准。
      thinking: state.thinkingLevel ?? options.thinking,
      planMode: options.planMode ?? false,
      sessionFile: state.sessionFile,
    }
    this.session = session
    // 走带容错的 provider setter：档位被拒时不中断建会话。
    if (options.model !== undefined) await this.setModel(options.model)
    if (options.thinking !== undefined) await this.setThinking(options.thinking)
    if (session.planMode) await this.setPlanMode(true)
    return session
  }

  async resumeSession(options: ResumeBackendSessionOptions): Promise<BackendSession> {
    await this.dispose()
    const client = await this.open(options.cwd)
    this.client = client
    await client.request('switch_session', { sessionPath: this.resolveSessionPath(options.backendSessionId) })
    const state = await client.request('get_state') as {
      sessionId?: string
      sessionFile?: string
      model?: { provider?: string; id?: string }
      thinkingLevel?: string
    }
    const session: BackendSession = {
      id: String(state.sessionId ?? options.backendSessionId),
      backend: 'omp',
      // 同 createSession：以 get_state 的真实值为准，避免 setModel 相等短路吞掉 set_model。
      model: state.model?.provider !== undefined && state.model?.id !== undefined ? `${state.model.provider}/${state.model.id}` : '',
      // 档位可能被后端拒绝（该模型不支持），以 get_state 的真实值为准。
      thinking: state.thinkingLevel ?? options.thinking,
      planMode: options.planMode ?? false,
      sessionFile: state.sessionFile,
    }
    this.session = session
    if (options.model !== undefined) await this.setModel(options.model)
    if (options.thinking !== undefined) await this.setThinking(options.thinking)
    if (session.planMode) await this.setPlanMode(true)
    return session
  }

  private resolveSessionPath(id: string): string {
    if (existsSync(id)) return id
    const cached = this.sessionPaths.get(id)
    if (cached !== undefined) return cached
    const root = join(homedir(), '.omp', 'agent', 'sessions')
    const visit = (directory: string): string | undefined => {
      let entries
      try {
        entries = readdirSync(directory, { withFileTypes: true })
      } catch {
        return undefined
      }
      for (const entry of entries) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) {
          const found = visit(path)
          if (found !== undefined) return found
        } else if (entry.isFile() && entry.name.endsWith(`_${id}.jsonl`)) {
          return path
        }
      }
      return undefined
    }
    const found = visit(root)
    if (found !== undefined) this.sessionPaths.set(id, found)
    return found ?? id
  }

  async *prompt(input: BackendPrompt): AsyncIterable<BackendEvent> {
    const client = this.client
    if (client === undefined || this.session === undefined) throw new Error('OMP session is not open')
    const before = await client.getUsage().catch(() => undefined)
    yield* client.prompt(input.text, input.images ?? [], input.signal, this.session.id)
    // 本轮可能被插件卸载中断，客户端已关闭；后面只做尽力而为的用量补充。
    // 先报上下文占用：adapter 用它校正「聚合型 usage」，顺序反了只能用上一轮的值。
    const context = await client.getContextUsage().catch(() => undefined)
    if (context !== undefined) yield { type: 'context', usage: context }
    const after = await client.getUsage().catch(() => undefined)
    const usage = deltaUsage(before, after)
    if (usage !== undefined) yield { type: 'usage', usage }
  }

  /**
   * 辅助请求（标题/压缩摘要）：用 `--no-session` 的临时进程执行，不污染主会话历史。
   * 用完即关；不碰 this.client / this.session。
   */
  async *promptOnce(input: import('../backend/types.js').BackendPrompt & { model: string; thinking?: string; cwd: string }): AsyncIterable<import('../backend/types.js').BackendEvent> {
    const client = await this.open(input.cwd, true)
    try {
      if (input.model !== '' && input.model !== undefined) await client.setModel(input.model)
      if (input.thinking !== undefined) await client.setThinking(input.thinking)
      yield* client.prompt(input.text, input.images ?? [], input.signal, 'auxiliary')
    } finally {
      await client.close()
    }
  }

  async cancel(): Promise<void> {
    await this.client?.cancel()
  }

  async setModel(model: string): Promise<void> {
    if (this.client === undefined || this.session === undefined) throw new Error('OMP session is not open')
    if (this.session.model === model) return
    await this.client.setModel(model)
    this.session.model = model
  }

  async setThinking(level: string): Promise<void> {
    if (this.client === undefined || this.session === undefined) throw new Error('OMP session is not open')
    if (this.session.thinking === level) return
    try {
      await this.client.setThinking(level)
      this.session.thinking = level
    } catch (error) {
      // 档位不在当前模型允许范围内时保留原值，不要让整轮失败（与 ACP 后端一致）。
      this.options.onStderr?.(`[omp] thinking level ${level} rejected: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async setPlanMode(enabled: boolean): Promise<void> {
    if (this.client === undefined || this.session === undefined) throw new Error('OMP session is not open')
    if (this.session.planMode === enabled) return
    await this.client.setPlanMode(enabled)
    this.session.planMode = enabled
  }

  /** 运行中插话（steer）：把文本送进正在跑的 OMP 回合。 */
  async steer(text: string, images: Array<{ data: string; mimeType: string }> = []): Promise<void> {
    if (this.client === undefined || this.session === undefined) throw new Error('OMP session is not open')
    await this.client.steer(text, images)
  }

  async handlePermission(request: BackendPermissionRequest): Promise<BackendPermissionDecision> {
    const decision = this.options.resolvePermission === undefined
      ? { kind: 'reject', scope: 'once' } as const
      : await this.options.resolvePermission(request)
    const option = matchPermissionOption(request.options, decision)
    if (decision.kind === 'cancel' || option === undefined) {
      this.client?.respondExtensionUi(request.id, { type: 'extension_ui_response', id: request.id, cancelled: true })
    } else {
      this.client?.respondExtensionUi(request.id, { type: 'extension_ui_response', id: request.id, value: option.name })
    }
    return decision
  }

  async getUsage(): Promise<BackendUsage | undefined> {
    return await this.client?.getUsage()
  }

  async getContextUsage(): Promise<BackendContextUsage | undefined> {
    return await this.client?.getContextUsage()
  }

  async dispose(): Promise<void> {
    const client = this.client
    this.client = undefined
    this.session = undefined
    await client?.close()
  }
}
