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
import { OmpModelsService, defaultModelsPath } from '../omp-models.js'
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

/** 差值是否含有真实用量：全零差值（如中止时尚无输出）不上报，避免空 usage 污染统计。 */
function hasUsage(usage: BackendUsage): boolean {
  return usage.inputTokens !== 0 || usage.outputTokens !== 0
    || (usage.cacheReadTokens ?? 0) !== 0 || (usage.cacheWriteTokens ?? 0) !== 0
}

export interface OmpBackendProviderOptions {
  command?: string
  extraArgs?: string[]
  overlayPath?: string
  cwd: string
  env?: NodeJS.ProcessEnv
  startTimeoutMs?: number
  stallTimeoutMs?: number
  spawn?: OmpRpcClientOptions['spawn']
  onStderr?: (line: string) => void
  resolvePermission?: (request: BackendPermissionRequest) => Promise<BackendPermissionDecision>
  /** models.yml 路径（测试注入）；默认 ~/.omp/agent/models.yml。 */
  modelsPath?: () => string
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
      stallTimeoutMs: this.options.stallTimeoutMs,
      spawn: this.options.spawn,
      onStderr: this.options.onStderr,
      ...(this.hostToolExecutor === undefined ? {} : { hostToolExecutor: this.hostToolExecutor }),
    })
    try {
      await client.start()
    } catch (error) {
      await client.close().catch(() => undefined)
      throw error
    }
    // 临时会话（模型列表 / 辅助请求）不带宿主工具：辅助请求只做摘要，不该调工具。
    if (!ephemeral && this.hostTools.length > 0) await client.setHostTools(this.hostTools).catch(() => undefined)
    return client
  }

  async listModels(): Promise<BackendModel[]> {
    if (this.modelCache !== undefined && Date.now() - this.modelCache.at < 60_000) return this.modelCache.models
    const client = await this.open(this.options.cwd, true)
    try {
      const models = await this.withYmlThinking(await client.listModels())
      this.modelCache = { at: Date.now(), models }
      return models
    } finally {
      await client.close()
    }
  }

  /**
   * OMP 的 get_available_models 对 reasoning:false 的模型不带 thinking，但 models.yml
   * 里声明的 thinking.levels 就是 set_thinking_level 的合法集合。不补进目录的话，
   * DSH 核心会认为该模型不支持任何档位，会话带 xhigh 等请求直接整轮失败。
   */
  private async withYmlThinking(models: BackendModel[]): Promise<BackendModel[]> {
    let providers: Array<{ id: string; models: Array<{ id: string; thinking?: { levels?: string[]; defaultLevel?: string } }> }>
    try {
      const service = new OmpModelsService({ filePath: this.options.modelsPath ?? defaultModelsPath })
      const result = await service.handle({ op: 'list' })
      providers = result.providers ?? []
    } catch {
      return models
    }
    return models.map(model => {
      if (model.reasoning !== undefined) return model
      const yml = providers.find(provider => provider.id === model.provider)?.models.find(entry => entry.id === model.id.split('/').slice(1).join('/'))
      const levels = yml?.thinking?.levels
      if (levels === undefined || levels.length === 0) return model
      const efforts = levels.map(level => ({ id: level, name: level }))
      const defaultLevel = yml?.thinking?.defaultLevel
      return {
        ...model,
        reasoning: {
          efforts,
          ...(defaultLevel !== undefined && efforts.some(effort => effort.id === defaultLevel) ? { defaultEffort: defaultLevel } : {}),
        },
      }
    })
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
    const sessionPath = this.resolveSessionPath(options.backendSessionId)
    // 会话里保存的模型可能已经从 models.yml 改名/删除（实测改名后 switch_session 报
    // 「Could not restore model <旧名>」）。OMP 的 switch_session 支持带 provider+modelId
    // 覆盖保存的模型，所以恢复时把 DSH 当前选择的模型一起带过去。
    // 选择器不在目录里（如 provider 改名）时退回不带覆盖的 switch，沿用 setModel 的
    // healModelSelector 路径去修。
    let switched = false
    const slash = options.model === undefined ? -1 : options.model.indexOf('/')
    if (slash > 0) {
      try {
        await client.request('switch_session', {
          sessionPath,
          provider: options.model!.slice(0, slash),
          modelId: options.model!.slice(slash + 1),
        })
        switched = true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/model not found/i.test(message)) throw error
      }
    }
    if (!switched) await client.request('switch_session', { sessionPath })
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
    let baseline = await client.getUsage().catch(() => undefined)
    // 最近一段切片的 prompt 规模：OMP 的 get_state.contextUsage.tokens 实测是累计
    // 处理量（会远超窗口），不能直接当上下文占用；用切片压力兜底校正。
    let lastPressure = 0
    try {
      for await (const event of client.prompt(input.text, input.images ?? [], input.signal, this.session.id)) {
        yield event
        // OMP 执行完一个内部工具后会发起下一次 LLM 请求：以工具结果为边界切片用量，
        // 让每段差值≈单次请求的规模。DSH 的上下文压力锚点取最后一条消息的 usage，
        // 切片后不再拿到整轮聚合值（含反复缓存读），压力比例与底部分解一致。
        if (event.type === 'tool-result') {
          const after = await client.getUsage().catch(() => undefined)
          if (after !== undefined) {
            const usage = deltaUsage(baseline, after)
            baseline = after
            if (usage !== undefined && hasUsage(usage)) {
              lastPressure = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
              yield { type: 'usage', usage }
            }
          }
        }
      }
    } finally {
      // 本轮可能被用户取消或插件卸载中断，客户端可能已关闭；后面只做尽力而为的用量补充。
      // 先报上下文占用：adapter 用它校正「聚合型 usage」，顺序反了只能用上一轮的值。
      // 先算尾段切片拿到本轮真实 prompt 规模，再报上下文占用：OMP 的
      // get_state.contextUsage.tokens 是累计处理量，直接上报会把 UI 撑到 666K/262K。
      const after = await client.getUsage().catch(() => undefined)
      let tail: BackendUsage | undefined
      if (after !== undefined) {
        const usage = deltaUsage(baseline, after)
        baseline = after
        // 尾段差值覆盖中止场景：被取消的轮次也能留下最后一段真实用量。
        if (usage !== undefined && hasUsage(usage)) {
          tail = usage
          lastPressure = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
        }
      }
      const rawContext = await client.getContextUsage().catch(() => undefined)
      if (rawContext !== undefined) {
        const context = rawContext.used > rawContext.size && rawContext.size > 0 && lastPressure > 0
          ? { ...rawContext, used: lastPressure, percent: (lastPressure / rawContext.size) * 100 }
          : rawContext
        yield { type: 'context', usage: context }
      }
      if (tail !== undefined) yield { type: 'usage', usage: tail }
    }
  }

  /**
   * 辅助请求（标题/压缩摘要）：用 `--no-session` 的临时进程执行，不污染主会话历史。
   * 用完即关；不碰 this.client / this.session。
   */
  async *promptOnce(input: import('../backend/types.js').BackendPrompt & { model: string; thinking?: string; cwd: string }): AsyncIterable<import('../backend/types.js').BackendEvent> {
    const client = await this.open(input.cwd, true)
    try {
      if (input.model !== '' && input.model !== undefined) {
        // 辅助请求（标题 / 压缩摘要）绝不能因为一个失效的模型选择器整轮失败：
        // 后端拒绝时退回它自己的当前模型，摘要仍能生成。
        try {
          await client.setModel(input.model)
        } catch (error) {
          this.options.onStderr?.(`[omp] auxiliary model ${input.model} rejected, using backend default: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (input.thinking !== undefined) await client.setThinking(input.thinking)
      for await (const event of client.prompt(input.text, input.images ?? [], input.signal, 'auxiliary')) {
        if (event.type === 'permission') {
          client.respondExtensionUi(event.request.id, { type: 'extension_ui_response', id: event.request.id, cancelled: true })
        } else yield event
      }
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
    // 客户端会在 provider 改名后把旧选择器修回目录里的新名字，这里记录真正生效的值。
    this.session.model = await this.client.setModel(model)
  }

  getThinking(): string | undefined { return this.session?.thinking }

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
    const decision = this.session?.planMode || this.options.resolvePermission === undefined
      ? { kind: 'reject', scope: 'once' } as const
      : await this.options.resolvePermission(request).catch(() => ({ kind: 'cancel' } as const))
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
