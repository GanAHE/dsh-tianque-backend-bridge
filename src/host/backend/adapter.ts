import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type LlmProviderInfo,
  type RequestMessage,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { BackendId, BackendProvider } from './types.js'
import { BACKEND_LABELS, backendOfProvider } from '../../shared/routes.js'
import { BackendRegistry, BackendSessionStore } from './registry.js'
import { BackendStreamTranslator } from './event-translator.js'
import { recordEvent } from '../diagnostics.js'
import { PermissionBridge } from './permission-bridge.js'
import { BackendToolJournal } from './tool-journal.js'
import { collectFilePaths, pathsFromArguments, presentFiles, type PresentedFile } from './deliverables.js'
import { decideBackend, hasCommittedTurn, legacyReplayId } from './guard.js'
import { bridgeNotice } from './notice.js'
import { DshToolBridge, type ToolModelSelection } from '../tools/dsh-tool-bridge.js'
import { healModelSelector, isKnownModelSelector } from './model-alias.js'
import { readCodexRolloutSessionId } from '../session-catalog.js'
import { createHash } from 'node:crypto'
import { rootAgentsOf, rootOf, serviceOf, unwrapService } from '../service-access.js'

/** agents 注册表接口：get(id) 取 live agent；list 用于还原被改写的 sessionId。 */
interface AgentsRegistry {
  get(id: string): Agent | undefined
  list?(): readonly unknown[]
}

/** DSH inbox 消息的宽松视图（只用于运行中插话转发，避免耦合具体类型）。 */
interface SteerMessageLike {
  id: string
  source?: { kind?: unknown }
  content?: readonly unknown[]
}

/** 进行中后端 prompt 的插话入口。 */
interface ActiveSteer {
  steer(text: string, images: Array<{ data: string; mimeType: string }>): Promise<void>
}

/** DSH attachment store 的最小读取面：把消息里的图片引用读成字节。 */
interface AttachmentStoreFacade {
  readImage?: (ref: unknown, signal?: AbortSignal) => Promise<{
    ref?: { mediaType?: unknown }
    data?: unknown
  }>
}

/**
 * 抽取 user 消息的文本与图片块（extractPrompt 与插话转发共用）。
 *
 * DSH 0.3 的 ImageBlock 是 `{ type:'image', attachment:{ attachmentId, mediaType, ... } }`，
 * 不带 base64；必须通过 attachment store 读字节。兼容旧形状（data/base64 直接内联）。
 */
async function contentOf(
  ctx: Context,
  content: readonly unknown[] | undefined,
  signal?: AbortSignal,
): Promise<{ text: string; images: Array<{ data: string; mimeType: string }> }> {
  const text: string[] = []
  const images: Array<{ data: string; mimeType: string }> = []
  for (const raw of content ?? []) {
    const block = raw as { type?: string; text?: string; attachment?: unknown; offloaded?: unknown } | undefined
    if (block === undefined) continue
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text)
    if (block.type === 'image') {
      if (block.offloaded === true) continue
      const attachment = block.attachment as
        | { data?: unknown; base64?: unknown; mimeType?: unknown; mime_type?: unknown; attachmentId?: unknown; mediaType?: unknown }
        | undefined
      let data = typeof attachment?.data === 'string' ? attachment.data : typeof attachment?.base64 === 'string' ? attachment.base64 : undefined
      let mimeType = typeof attachment?.mimeType === 'string' ? attachment.mimeType : typeof attachment?.mime_type === 'string' ? attachment.mime_type : 'image/png'
      if (data === undefined && typeof attachment?.attachmentId === 'string') {
        const store = serviceOf<AttachmentStoreFacade>(ctx, 'attachments')
          ?? serviceOf<AttachmentStoreFacade>(rootOf(ctx) ?? ctx, 'attachments')
        if (typeof store?.readImage === 'function') {
          try {
            const stored = await store.readImage(attachment, signal)
            if (stored?.data instanceof Uint8Array && stored.data.byteLength > 0) {
              data = Buffer.from(stored.data).toString('base64')
              if (typeof stored.ref?.mediaType === 'string') mimeType = stored.ref.mediaType
              else if (typeof attachment.mediaType === 'string') mimeType = attachment.mediaType
            }
          } catch {
            // 读图失败与旧实现一致：跳过该图片，不让整轮失败。
          }
        }
      }
      if (data !== undefined) images.push({ data, mimeType })
    }
  }
  return { text: text.join('\n'), images }
}

/** ds-bot 的 cache affinity key 生成算法（cache-key.js: stableCacheKey）。 */
function sessionCacheKey(sessionId: string): string {
  const prefix = 'h:session'
  const digest = createHash('sha256').update(JSON.stringify(['session', sessionId])).digest('hex').slice(0, 64 - prefix.length - 1)
  return `${prefix}:${digest}`
}

/**
 * 把 ds-bot 改写的 cache-affinity sessionId（`h:session:<hash>`）还原成真实 session id。
 *
 * ds-bot 的 `llm/stream` 钩子 `cacheAffinitySession` 会把请求的 `options.sessionId`
 * 换成 `stableCacheKey('session', sessionId)`（提高 OpenAI KV-cache 命中率），并且只豁免
 * `local-*` 路由。`tianque-omp` / `tianque-opencode` 不在豁免名单，桥接适配器收到的就是
 * 改写后的 key，`agents.get()` 必然查不到。这里按同一算法对 agents 表里的真实 id 反查，
 * 命中即精确还原（sha256 确定性，非启发式匹配）。
 */
export function resolveCacheSessionId(raw: string, candidateIds: readonly string[]): string | undefined {
  if (!raw.startsWith('h:session:')) return undefined
  for (const id of candidateIds) {
    if (id !== '' && sessionCacheKey(id) === raw) return id
  }
  return undefined
}

/**
 * 收集用户显式 `/技能名` 触发时，DSH 注入的 `<skill_content>` 文本。
 *
 * dsh-tool-skill 的 `agent/pre-step` 钩子会解析用户消息里的 `/name` 手势，
 * 注入 source.kind === 'skill-invocation' 的 user 消息（渲染好的 skill 正文）。
 * 桥接适配器原先只提取 source.kind === 'user' 的消息，这类注入会被跳过，
 * 结果 OMP 只看到字面 `/name` 文本、拿不到技能正文；这里把它们找回来交给后端。
 *
 * 只取「最后一条 assistant 消息之后」的注入：注入消息会被 DSH 写进会话历史，
 * 后续步骤里仍能读到，但它已经随上一轮 assistant 回复消费过了，不需要重发。
 */
export function skillInvocationsOf(messages: readonly RequestMessage[]): string[] {
  let lastAssistant = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  const texts: string[] = []
  for (let index = lastAssistant + 1; index < messages.length; index++) {
    const message = messages[index]
    if (message?.role !== 'user' || !('source' in message) || message.source === undefined) continue
    if ((message.source as { kind?: unknown }).kind !== 'skill-invocation') continue
    const text = message.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])
      .join('\n')
      .trim()
    if (text !== '' && !texts.includes(text)) texts.push(text)
  }
  return texts
}

/**
 * 收集 DSH 注入的用户/项目指令（`source.kind === 'agent-instructions'`）。
 *
 * dsh-agent-instructions 把 AGENTS.md 一类的规则文件、用户全局指令渲染成
 * `role: 'user'`、`source: { kind: 'agent-instructions', form: 'instructions' }`
 * 的消息插进会话历史（见 dsh-agent-instructions/src/index.ts 的 baseline/context 两条构造）。
 *
 * 桥接适配器只取 `source.kind === 'user'` 的最后一条消息，这条指令消息因此被整条丢弃：
 * 后端（OMP）自己维护会话历史，永远看不到用户写的规则。必须显式补回去。
 */
export function instructionBlocksOf(messages: readonly RequestMessage[]): string[] {
  const texts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    if (!('source' in message) || message.source === undefined) continue
    if ((message.source as { kind?: unknown }).kind !== 'agent-instructions') continue
    const text = message.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])
      .join('\n')
      .trim()
    if (text !== '' && !texts.includes(text)) texts.push(text)
  }
  return texts
}

/**
 * 指令正文可能很长（整份 AGENTS.md），且随文件编辑变化。
 * 后端有自己的会话历史，重复发送同一份指令既浪费上下文又让模型误以为规则被反复强调，
 * 因此按内容比对，只在变化时补发一次。
 */
export function instructionBlockOf(texts: readonly string[]): string | undefined {
  if (texts.length === 0) return undefined
  return texts.join('\n\n')
}

function debug(line: string): void {
  if (process.env.TIANQUE_BRIDGE_DEBUG !== '1') return
  try {
    const directory = join(homedir(), '.dsh', 'tianque-backend-bridge')
    mkdirSync(directory, { recursive: true })
    appendFileSync(join(directory, 'debug.log'), `${new Date().toISOString()} ${line}\n`)
  } catch {
    // Diagnostics must not affect the turn.
  }
}

interface PermissionConfigurableProvider extends BackendProvider {
  setPermissionResolver(resolver: (request: import('./types.js').BackendPermissionRequest) => Promise<import('./types.js').BackendPermissionDecision>): void
  setHostTools?(tools: readonly import('./types.js').BackendHostTool[], executor: import('./types.js').BackendHostToolExecutor): Promise<void>
  /** 把 DSH 权限预设的沙箱级别映射到后端自己的权限模式（如 Codex 的 mode）。 */
  setPermissionSandbox?(sandbox: string): Promise<void>
}

export interface BackendAdapterOptions {
  tools?: {
    enabled: boolean
    allow: readonly string[]
  }
}

export class BackendAdapter extends LlmAdapter {
  private readonly providers = new Map<string, BackendProvider>()
  private readonly bridges = new Map<string, DshToolBridge>()
  private readonly sentSkillContext = new Map<string, string>()
  /** 已发给后端的 DSH 指令正文（内容变化时才重发）。 */
  private readonly sentInstructions = new Map<string, string>()
  /** 已下发给后端的宿主工具集指纹（变化时才重新下发）。 */
  private readonly hostToolSignatures = new Map<string, string>()
  private readonly legacyNotice = new Map<string, string>()
  private readonly usageRejected = new Set<string>()
  /** 已交付卡片的路径：同会话不重复发卡。 */
  private readonly presentedPaths = new Map<string, Set<string>>()
  private readonly running = new Set<string>()
  /** 进行中的后端 prompt 的插话入口（sessionId → steer）。 */
  private readonly activeSteers = new Map<string, ActiveSteer>()
  private readonly permissions: PermissionBridge
  /** 后端工具调用的只读投影：界面显示卡片，DSH 不重复执行。 */
  private readonly toolJournal: BackendToolJournal
  private readonly noRetry: ResolvedRetryPolicy
  /** 插件热重载会掐断本轮后端连接；自动重试一次就能接上（新实例会 resume 同一个后端会话）。 */
  private readonly reloadRetry: ResolvedRetryPolicy

  constructor(
    private readonly ctx: Context,
    private readonly registry: BackendRegistry,
    private readonly store: BackendSessionStore,
    private readonly options: BackendAdapterOptions = {},
  ) {
    super()
    this.permissions = new PermissionBridge(ctx)
    this.toolJournal = new BackendToolJournal(ctx)
    this.noRetry = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'dsh-tianque-backend-bridge')
    this.reloadRetry = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: ['BRIDGE_CLOSED'],
      backoff: { initialDelayMs: 1_000, maxDelayMs: 5_000, jitterRatio: 0.1 },
    }, 'dsh-tianque-backend-bridge')
    ctx.on('agent/disposed', ({ agent }) => {
      const sessionId = String(agent.id)
      this.sentSkillContext.delete(sessionId)
      this.sentInstructions.delete(sessionId)
      this.hostToolSignatures.delete(sessionId)
      this.legacyNotice.delete(sessionId)
      this.usageRejected.delete(sessionId)
      this.presentedPaths.delete(sessionId)
      this.activeSteers.delete(sessionId)
      const provider = this.providers.get(sessionId)
      if (provider !== undefined) {
        this.providers.delete(sessionId)
        void provider.dispose().catch(() => undefined)
      }
      void this.closeBridge(sessionId).catch(() => undefined)
    })
    // DSH 运行中插话（steer）：插入 inbox next-step 的用户消息 → 立即转发给可 steer 的后端（OMP）。
    ctx.on('agent/inbox/inserted', (payload) => {
      void this.forwardSteer(payload as unknown as { agent: Agent; message: SteerMessageLike }).catch(() => undefined)
    })
  }

  /**
   * 把 DSH 运行中插话（steer）转发给后端，避免只能在回合结束后当新 prompt 处理。
   *
   * DSH steer 把消息放进 inbox.nextStep，回合边界（当前 step 结束后）才被 claim。
   * 桥接的一个 step 是一整个 OMP prompt，等不到边界 → 这里在消息进入 nextStep 时
   * 立即调用后端 steer（OMP RPC `steer`），让后端在自己的回合内响应。
   *
   * 转发成功后把消息从 inbox 移除并补记 user/message，避免回合结束后 DSH 再把它
   * 当作新一步 claim 而重复发给后端；转发失败保留在 inbox，退回普通排队语义。
   */
  private async forwardSteer(payload: { agent: Agent; message: SteerMessageLike }): Promise<void> {
    const agent = payload?.agent
    const message = payload?.message
    if (agent === undefined || message === undefined) return
    if (message.source?.kind !== 'user') return
    const sessionId = String(agent.id)
    const handler = this.activeSteers.get(sessionId)
    if (handler === undefined) return
    const inbox = (agent as unknown as { inbox?: { nextStep?: readonly SteerMessageLike[]; remove?: (id: string) => boolean } }).inbox
    if (inbox?.nextStep === undefined || !inbox.nextStep.some(entry => entry.id === message.id)) return
    if (typeof inbox.remove !== 'function') return
    const input = await contentOf(this.ctx, message.content)
    if (input.text.trim() === '' && input.images.length === 0) return
    try {
      await handler.steer(input.text, input.images)
    } catch (error) {
      recordEvent('adapter', `steer forward failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    inbox.remove(message.id)
    try {
      const session = agent.session as unknown as { append?: (type: string, data: unknown, opts?: unknown) => unknown }
      session.append?.('user/message', message, { surfaceOp: 'append' })
    } catch {
      // 补记用户消息失败不影响已送达后端的插话。
    }
    recordEvent('adapter', `steer forwarded session=${sessionId} chars=${input.text.length}`)
  }

  /** 取 agents 注册表（root 优先，回退插件 isolate；兼容旧宿主）。 */
  private agentRegistry(): AgentsRegistry | undefined {
    return rootAgentsOf<AgentsRegistry>(this.ctx)
      ?? unwrapService(serviceOf<AgentsRegistry>(this.ctx, 'agents'))
  }

  /**
   * 解析请求里的 sessionId 并取对应 live agent。
   *
   * - 先按原值直接查 agents.get()（常规路径）。
   * - 取不到且形如 `h:session:<hash>`（ds-bot `cacheAffinitySession` 改写的 cache key）时，
   *   用同一算法对 agents 表里的真实 session id 反查，命中即还原。
   *   还原后后续所有逻辑（store 绑定、provider 缓存）都使用真实 sessionId。
   */
  private resolveSession(raw: string): { sessionId: string; agent: Agent } | undefined {
    const registry = this.agentRegistry()
    const direct = registry?.get?.(raw)
    if (direct !== undefined) return { sessionId: raw, agent: direct }
    let ids: string[] = []
    try {
      ids = (registry?.list?.() ?? []).map(entry => {
        const agent = entry as { id?: unknown; session?: { id?: unknown } }
        return String(agent?.session?.id ?? agent?.id ?? '')
      })
    } catch {
      ids = []
    }
    const restored = resolveCacheSessionId(raw, ids)
    if (restored !== undefined) {
      const restoredAgent = registry?.get?.(restored)
      if (restoredAgent !== undefined) {
        recordEvent('adapter', `cache-affinity sessionId restored: ${raw} -> ${restored}`)
        return { sessionId: restored, agent: restoredAgent }
      }
    }
    recordEvent('adapter', `agent lookup missed: id=${raw} agents=${ids.length}`)
    return undefined
  }

  /**
   * 诊断用：列出 root 与 isolate 两处 agents 服务里的 live agent id/status。
   * 用于定位 `agent is not live` 究竟是作用域隔离还是 id 形态不匹配。
   */
  public diagnoseAgents(): Record<string, unknown> {
    const snapshot = (registry: AgentsRegistry & { list?(): readonly unknown[] } | undefined): unknown => {
      if (registry === undefined) return 'none'
      try {
        if (typeof registry.list !== 'function') return 'no-list'
        return (registry.list() as Array<{ id?: unknown; session?: { id?: unknown }; status?: unknown }>).map(agent => ({
          id: String(agent?.id ?? ''),
          sessionId: String(agent?.session?.id ?? ''),
          status: agent?.status === undefined ? undefined : String(agent.status),
        }))
      } catch (error) {
        return `error: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    const root = rootAgentsOf<AgentsRegistry>(this.ctx)
    const local = unwrapService(serviceOf<AgentsRegistry>(this.ctx, 'agents'))
    return {
      rootHasAgents: root !== undefined,
      rootAgents: snapshot(root),
      localHasAgents: local !== undefined,
      localAgents: snapshot(local),
    }
  }

  private async closeBridge(sessionId: string): Promise<void> {
    const bridge = this.bridges.get(sessionId)
    this.bridges.delete(sessionId)
    await bridge?.dispose()
  }

  /** 回收并清掉某个会话缓存的后端 provider（绑定重置、切换后端时用）。 */
  private async dropProvider(sessionId: string): Promise<void> {
    this.sentInstructions.delete(sessionId)
    this.sentSkillContext.delete(sessionId)
    this.hostToolSignatures.delete(sessionId)
    const provider = this.providers.get(sessionId)
    if (provider === undefined) return
    this.providers.delete(sessionId)
    await provider.dispose()
  }

  private async toolBridgeFor(
    agent: Agent,
    schemas: GenerateOptions['tools'],
    modelSelection?: ToolModelSelection,
    signal?: AbortSignal,
  ): Promise<DshToolBridge | undefined> {
    const settings = this.options.tools
    if (settings?.enabled !== true || settings.allow.length === 0 || schemas === undefined) return undefined
    const sessionId = String(agent.id)
    let bridge = this.bridges.get(sessionId)
    if (bridge === undefined) {
      bridge = new DshToolBridge({
        ctx: this.ctx,
        sessionId,
        allow: settings.allow,
        onDebug: line => debug(`tool bridge ${line}`),
      })
      this.bridges.set(sessionId, bridge)
    }
    bridge.updateSchemas(agent, schemas, modelSelection)
    // 把 DSH 系统提示词里 goal / Computer Use 的用法说明附到宿主工具描述上；
    // 外部后端看不到 DSH 自己的 system prompt，缺了这段模型不会用 cua / goal 工具。
    await bridge.refreshGuidance(agent, signal)
    if (!bridge.active) {
      try {
        await bridge.start()
      } catch (error) {
        this.bridges.delete(sessionId)
        await bridge.dispose()
        debug(`tool bridge unavailable: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }
    return bridge
  }

  providerInfo(provider: string): LlmProviderInfo {
    const backend = backendOfProvider(provider)
    return { id: provider, name: backend === undefined ? provider : BACKEND_LABELS[backend] }
  }

  providerRetryPolicy(provider: string): ResolvedRetryPolicy {
    return backendOfProvider(provider) === undefined ? this.noRetry : this.reloadRetry
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const backend = backendOfProvider(provider)
    if (backend === undefined) return []
    const models = await this.registry.listModels(backend)
    return models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      description: model.provider,
      ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities }),
    }))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const backend = backendOfProvider(provider)
    if (backend === undefined) throw new Error(`unknown backend route: ${provider}`)
    const models = await this.registry.ensureModels(backend)
    // 已失效的旧选择器（provider 改名）在这里就修好：DSH 用它算上下文窗口，
    // 修不好时切换模型/压缩会拿「不存在的模型」去比窗口，直接判定失败。
    const healed = healModelSelector(model, models)
    const found = models.find(candidate => candidate.id === healed)
    return {
      provider,
      id: healed,
      name: found?.name ?? healed,
      description: found?.provider,
      context: found?.contextWindow === undefined ? undefined : { contextWindow: found.contextWindow },
      ...(found?.inputModalities === undefined ? {} : { inputModalities: found.inputModalities }),
      reasoning: found?.reasoning === undefined ? undefined : {
        efforts: found.reasoning.efforts.map(effort => ({
          id: ReasoningEffortId(effort.id),
          name: effort.name,
        })),
        defaultEffort: found.reasoning.defaultEffort === undefined ? undefined : ReasoningEffortId(found.reasoning.defaultEffort),
      },
    }
  }

  /**
   * 辅助请求（压缩摘要 / 标题生成）：用临时会话执行，把完整 messages 渲染成文本发给后端，
   * 不写 store、不建工具桥、不碰主会话绑定。DSH 压缩器会把 replay 前缀 + 指令一起发过来，
   * 这里必须把所有消息都带上，不能只取最后一条用户消息。
   */
  private async *streamAuxiliary(options: GenerateOptions, backend: BackendId): AsyncIterable<StreamChunk> {
    const provider = this.registry.create(backend)
    try {
      if (typeof provider.promptOnce !== 'function') {
        throw new LlmError(`backend ${backend} does not support auxiliary requests (${String(options.purpose)})`, 'UNSUPPORTED_OPTION')
      }
      const agent = options.sessionId === undefined ? undefined : this.resolveSession(String(options.sessionId))?.agent
      const cwd = (agent?.session as unknown as { header?: { cwd?: string } } | undefined)?.header?.cwd ?? process.cwd()
      const text: string[] = []
      const images: Array<{ data: string; mimeType: string }> = []
      for (const message of options.messages) {
        const parts = message.content
          .flatMap(block => block.type === 'text' ? [block.text] : [])
          .filter(part => part !== '')
        if (parts.length > 0) text.push(`${message.role}: ${parts.join('\n')}`)
        for (const block of message.content) {
          if (block.type !== 'image') continue
          const attachment = block.attachment as unknown as { data?: unknown; base64?: unknown; mimeType?: unknown; mime_type?: unknown }
          const data = typeof attachment?.data === 'string' ? attachment.data : typeof attachment?.base64 === 'string' ? attachment.base64 : undefined
          if (data === undefined) continue
          const mimeType = typeof attachment?.mimeType === 'string' ? attachment.mimeType : typeof attachment?.mime_type === 'string' ? attachment.mime_type : 'image/png'
          images.push({ data, mimeType })
        }
      }
      const promptText = text.join('\n\n')
      if (promptText === '' && images.length === 0) throw new Error('backend bridge received an empty auxiliary prompt')
      const signal = options.signal ?? new AbortController().signal
      // 辅助请求（压缩摘要 / 标题）可能带着改名前的旧选择器；修不好就丢掉覆盖，
      // 让 OMP 用它自己的当前模型——摘要用错模型远好过整轮切换失败。
      const catalog = await this.registry.ensureModels(backend).catch(() => [])
      const requested = healModelSelector(options.model, catalog)
      // 请求里的选择器彻底失效时，优先沿用这个会话绑定后端的模型（压缩摘要应与
      // 主会话同一后端/模型），实在没有才让后端用默认模型。
      const bound = options.sessionId === undefined
        ? undefined
        : this.store.get(String(options.sessionId))?.model
      const boundModel = bound === undefined ? undefined : healModelSelector(bound, catalog)
      const overrideModel = catalog.length === 0
        ? options.model
        : isKnownModelSelector(requested, catalog)
          ? requested
          : boundModel !== undefined && isKnownModelSelector(boundModel, catalog) ? boundModel : ''
      if (overrideModel !== options.model) {
        recordEvent('adapter', `auxiliary ${String(options.purpose)} model remapped ${options.model} -> ${overrideModel === '' ? '(backend default)' : overrideModel}`)
      }
      recordEvent('adapter', `auxiliary ${String(options.purpose)} backend=${backend} model=${overrideModel} chars=${promptText.length}`)
      const translator = new BackendStreamTranslator()
      for await (const event of provider.promptOnce({
        text: promptText,
        images,
        signal,
        model: overrideModel,
        cwd,
        ...(options.reasoningEffort === undefined ? {} : { thinking: String(options.reasoningEffort) }),
      })) {
        if (event.type === 'permission') {
          await provider.handlePermission(event.request)
          continue
        }
        for (const chunk of translator.push(event)) yield chunk
      }
      for (const chunk of translator.finalize()) yield chunk
    } finally {
      await provider.dispose().catch(() => undefined)
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    const requested = backendOfProvider(options.provider)
    if (requested === undefined) throw new Error(`unknown backend route: ${options.provider}`)
    if (options.purpose !== undefined) {
      yield* this.streamAuxiliary(options, requested)
      return
    }
    if (options.sessionId === undefined) throw new Error('backend bridge requires a session id')
    debug(`stream start provider=${options.provider} model=${options.model} session=${String(options.sessionId)}`)
    const resolved = this.resolveSession(String(options.sessionId))
    if (resolved === undefined) throw new Error(`agent is not live: ${String(options.sessionId)}`)
    const { agent, sessionId } = resolved
    if (this.running.has(sessionId)) throw new Error('同一后端会话已有请求正在运行')
    this.running.add(sessionId)
    try {
      yield* this.streamSession(options, requested, agent, sessionId)
    } catch (error) {
      await this.dropProvider(sessionId).catch(() => undefined)
      throw error
    } finally {
      this.running.delete(sessionId)
    }
  }

  private async *streamSession(options: GenerateOptions, requested: BackendId, agent: Agent, sessionId: string): AsyncIterable<StreamChunk> {
    const decision = decideBackend(this.store, sessionId, requested, hasCommittedTurn(agent))
    if (decision.reset) {
      await this.store.remove(sessionId)
      // 绑定被丢弃时，缓存的后端会话必须一起回收。
      // 否则 providerFor 会命中缓存直接复用旧 provider（不会重建会话、也不会写回绑定），
      // 而 store 里已经没有这条绑定，后续 store.update 会抛
      // 「no backend session binding for DSH session」，整轮直接失败。
      await this.dropProvider(sessionId)
    }
    const backend = decision.backend ?? requested
    if (decision.fallback) {
      recordEvent('adapter', `backend switch ignored session=${sessionId} requested=${requested} -> ${backend}`)
      this.ctx.logger.warn(
        `[tianque-backend-bridge] backend switch ignored: session=${sessionId} requested=${options.provider} → ${requested}, bound=${decision.binding?.backend}, continuing with ${backend}`,
      )
    }
    // 工具桥是辅助能力：DSH 工具 API 变化时最多降级为「不暴露工具」，不允许拖垮整轮。
    let toolBridge: DshToolBridge | undefined
    try {
      toolBridge = await this.toolBridgeFor(agent, options.tools, {
        provider: options.provider,
        model: options.model,
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: String(options.reasoningEffort) }),
      }, options.signal)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      recordEvent('adapter', `tool bridge unavailable: ${message}`)
      debug(`tool bridge unavailable: ${message}`)
    }
    // 切换请求被忽略时沿用已绑定后端上次实际使用的模型/强度，避免跨后端的模型 id 打到错误后端。
    const boundModel = decision.binding?.model
    const requestedModel = decision.fallback && boundModel !== undefined && boundModel !== '' && boundModel !== 'native'
      ? boundModel
      : options.model
    // 绑定 / 会话头里的旧选择器（provider 改名后）先修回当前目录；否则 set_model 报
    // 「Model not found」，寻址到的上下文窗口也缺失，切换模型与压缩都会失败。
    const catalog = await this.registry.ensureModels(backend).catch(() => [])
    const model = healModelSelector(requestedModel, catalog)
    if (model !== requestedModel) {
      recordEvent('adapter', `model selector healed ${requestedModel} -> ${model} session=${sessionId}`)
    }
    const thinking = decision.fallback ? decision.binding?.thinking : options.reasoningEffort
    const provider = await this.providerFor(sessionId, backend, agent, options, model, thinking, toolBridge)
    // 工具集在本步发生变化时，热更新后端的宿主工具声明。
    await this.applyHostTools(sessionId, provider, toolBridge)
    // 本轮的模型窗口：用来识别「聚合型 usage」，避免把累计值当成上下文占用。
    const modelContextWindow = catalog.find(entry => entry.id === model)?.contextWindow ?? await this.resolveModel(options.provider, model)
      .then(info => info.context?.contextWindow)
      .catch(() => undefined)
    const prompt = await extractPrompt(this.ctx, options.messages, options.signal)
    const skillContext = toolBridge?.hasTool('skill') === true ? skillCatalogOf(options.messages) : undefined
    const skillInvocations = skillInvocationsOf(options.messages)
    // DSH 的用户/项目指令（AGENTS.md 一类）以 agent-instructions 消息存在，
    // 不属于「最后一条 user 消息」，必须单独挑出来补发给后端。
    const instructionKey = instructionBlockOf(instructionBlocksOf(options.messages)) ?? ''
    const instructionBlock = instructionKey !== '' && this.sentInstructions.get(sessionId) !== instructionKey
      ? instructionKey
      : undefined
    const notice = this.legacyNotice.get(sessionId)
    if (notice !== undefined) this.legacyNotice.delete(sessionId)
    const planNotice = this.planModeOf(agent)
      ? 'Plan mode is active: plan before executing, and do not modify files or run mutating commands until the user approves the plan.'
      : undefined
    const promptText = [
      ...(notice === undefined ? [] : [notice]),
      ...(instructionBlock === undefined ? [] : [INSTRUCTION_HEADER + instructionBlock]),
      ...(planNotice === undefined ? [] : [planNotice]),
      ...(skillContext === undefined || this.sentSkillContext.get(sessionId) === skillContext ? [] : [skillContext]),
      ...skillInvocations,
      prompt.text,
    ].filter(part => part !== '').join('\n\n')
    debug(`stream prompt text=${promptText.length} images=${prompt.images.length} preview=${JSON.stringify(promptText.slice(0, 80))}`)
    if (promptText === '' && prompt.images.length === 0) throw new Error('backend bridge received an empty user prompt')
    const signal = options.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const configurable = provider as PermissionConfigurableProvider
    configurable.setPermissionResolver?.(request => this.permissions.resolve(agent, request, signal))
    await provider.setModel(model)
    if (thinking !== undefined) await provider.setThinking(thinking)
    const plan = planNotice !== undefined
    await provider.setPlanMode(plan)
    await this.syncSandbox(provider, agent)
    const actualThinking = provider.getThinking ? provider.getThinking() : thinking
    const current = this.store.get(sessionId)
    if (plan && backend === 'omp' && !current?.planMode) {
      agent.inject?.(bridgeNotice('OMP RPC 的规划模式使用提示词约束并拒绝工具审批，无法阻止后端免审批的操作。'))
    }
    if (current?.model !== model || current.planMode !== plan || current.thinking !== actualThinking) {
      await this.store.update(sessionId, { model, planMode: plan, thinking: actualThinking })
    }
    signal.throwIfAborted()
    const translator = new BackendStreamTranslator()
    let contextUsed: number | undefined
    let windowSize = modelContextWindow
    let completed = false
    let failed = false
    // 本轮产物候选：工具参数里的路径 + 正文里的真实路径，轮尾统一发原生交付卡片。
    const produced = new Map<string, string | undefined>()
    let textBuffer = ''
    // 后端支持运行中插话时，登记活跃入口供 inbox steer 事件转发。
    const steerHandler: ActiveSteer | undefined = typeof provider.steer === 'function'
      ? { steer: (text, images) => provider.steer!(text, images) }
      : undefined
    if (steerHandler !== undefined) this.activeSteers.set(sessionId, steerHandler)
    try {
      for await (const event of provider.prompt({ text: promptText, images: prompt.images, signal })) {
        debug(`stream event ${event.type}`)
        if (event.type === 'permission') {
          await provider.handlePermission(event.request)
          continue
        }
        if (event.type === 'context') {
          const { used, size } = event.usage
          if (size > 0) windowSize = modelContextWindow ?? size
          if (used > 0 && used <= size && used <= (windowSize ?? size)) contextUsed = used
          continue
        }
        if (event.type === 'error') failed = true
        if (event.type === 'complete') {
          completed = !failed && !signal.aborted && !event.failure && !['error', 'failed', 'cancelled', 'aborted'].includes(event.stopReason)
        }
        // 后端自己执行的工具：只投影成会话事件供界面显示，不交给 DSH 的工具管线。
        this.toolJournal.record(sessionId, event, { provider: options.provider, model })
        if (event.type === 'tool-call') {
          for (const path of pathsFromArguments(event.arguments)) produced.set(path, `${event.name} 产物`)
        }
        if (event.type === 'text-delta' && textBuffer.length < 200_000) textBuffer += event.text
        for (const chunk of translator.push(event)) yield chunk
      }
    } finally {
      if (steerHandler !== undefined && this.activeSteers.get(sessionId) === steerHandler) {
        this.activeSteers.delete(sessionId)
      }
      // 后端中断/崩溃/取消时仍有已声明的 tool-call 没收尾：DSH 马上要写 step/end，
      // 未闭合的调用会让 step/end 被校验拒绝、整份会话历史无法再加载。先补 error 结果。
      this.toolJournal.settlePending(sessionId)
      if (completed) {
        this.sentInstructions.set(sessionId, instructionKey)
        if (skillContext !== undefined) this.sentSkillContext.set(sessionId, skillContext)
      } else if (this.providers.get(sessionId) === provider) {
        // 取消后迟到的同会话通知不能进入下一轮。
        await this.dropProvider(sessionId).catch(() => undefined)
      }
    }
    debug('stream finalize')
    for (const chunk of translator.finalize()) {
      if (chunk.type === 'usage' && !usageFitsContext(chunk.usage, windowSize)) {
        // 聚合值（会话累计/多步之和）不能当成本次请求的用量：优先后端自报的上下文占用。
        const corrected = correctedUsage(chunk.usage, contextUsed)
        if (!this.usageRejected.has(sessionId)) {
          this.usageRejected.add(sessionId)
          recordEvent('adapter', `usage replaced: aggregate ${chunk.usage.inputTokens + (chunk.usage.cacheReadTokens ?? 0)} tokens > contextWindow ${String(windowSize)} for ${options.provider}/${model}${corrected === undefined ? ' (dropped)' : ` -> contextUsed ${corrected.inputTokens}`}`)
        }
        if (corrected !== undefined) yield { type: 'usage', usage: corrected }
        continue
      }
      yield chunk
    }
    this.presentTurnFiles(sessionId, produced, textBuffer, { provider: options.provider, model })
  }

  /** 轮尾把后端产物声明成 DSH 原生交付卡片（deliverables/presented），失败静默降级。 */
  private presentTurnFiles(
    sessionId: string,
    produced: Map<string, string | undefined>,
    textBuffer: string,
    context: { provider: string; model: string },
  ): void {
    try {
      const sessions = this.ctx.get('sessions') as { get?(id: string): { append(type: string, data: unknown, opts?: unknown): unknown; log?: readonly { type?: string; data?: Record<string, unknown> }[] } | undefined } | undefined
      const session = sessions?.get?.(sessionId)
      if (session === undefined) return
      let turn: number | undefined
      let step: number | undefined
      const log = session.log ?? []
      for (let index = log.length - 1; index >= 0 && (turn === undefined || step === undefined); index--) {
        const event = log[index]
        if (event?.type === 'step/start' && step === undefined && typeof event.data?.step === 'number') step = event.data.step
        if (event?.type === 'turn/start' && turn === undefined && typeof event.data?.turn === 'number') turn = event.data.turn
      }
      if (turn === undefined || step === undefined) return
      const seen = this.presentedPaths.get(sessionId) ?? new Set<string>()
      const files: PresentedFile[] = []
      for (const path of [...produced.keys(), ...collectFilePaths(textBuffer)]) {
        if (seen.has(path) || files.length >= 8) continue
        seen.add(path)
        files.push({ path, ...(produced.get(path) === undefined ? {} : { description: produced.get(path) }) })
      }
      if (files.length === 0) return
      if (presentFiles(session, { turn, step }, files, context)) {
        this.presentedPaths.set(sessionId, seen)
        recordEvent('adapter', `presented ${files.length} deliverable files for ${sessionId}`)
      }
    } catch {
      // 纯展示，失败就算了。
    }
  }

  private planModeOf(agent: Agent): boolean {
    try {
      const plan = this.ctx.get('planMode') as
        | { get(agent: Agent): { active: boolean; pending?: boolean } }
        | undefined
      const value = plan?.get(agent)
      return value?.pending ?? value?.active ?? false
    } catch {
      return false
    }
  }

  /**
   * DSH 权限预设 → 后端权限模式。外部进程不受 DSH sandbox 约束，若后端自己的模式
   * 比 DSH 预设更宽（例如 Codex 默认 agent），只读预设就会形同虚设；这里每轮对齐一次。
   */
  private async syncSandbox(provider: BackendProvider, agent: Agent): Promise<void> {
    const sandbox = this.permissions.specOf(agent)?.sandbox
    if (sandbox === undefined) return
    await (provider as PermissionConfigurableProvider).setPermissionSandbox?.(sandbox)
  }

  private async providerFor(
    dshSessionId: string,
    backend: BackendId,
    agent: Agent,
    options: GenerateOptions,
    model: string,
    thinking: string | undefined,
    toolBridge?: DshToolBridge,
  ): Promise<BackendProvider> {
    const mcpServers = toolBridge?.endpoint === undefined
      ? undefined
      : [{ name: 'dsh-tools', url: toolBridge.endpoint }]
    const existing = this.providers.get(dshSessionId)
    if (existing !== undefined) {
      // 复用缓存的前提是 store 里仍有同后端的绑定记录。
      // agent/pre-step 钩子会先一步清掉未提交会话的临时绑定，这时缓存里的 provider
      // 与 store 已经不一致：直接复用既不会重建会话也不会写回绑定，
      // 后面 store.update 会抛「no backend session binding」把整轮打断。
      const cached = this.store.get(dshSessionId)
      if (existing.id === backend && cached !== undefined && cached.backend === backend) {
        return existing
      }
      // 未提交会话换后端（失败轮次重试）：回收旧 provider 重新建会话，不锁死（P2-14）。
      await this.dropProvider(dshSessionId)
    }
    // 后端归属已由 decideBackend 统一判定，这里只做解析与建连（P0-3）。
    const record = this.store.get(dshSessionId)
    const binding = record !== undefined && record.backend === backend ? record : undefined
    const provider = this.registry.create(backend)
    try {
      const cwd = agent.session.header.cwd
      if (cwd === undefined) throw new Error('agent session has no working directory')
      const legacyId = binding === undefined ? legacyReplayId(options.messages, options.provider, dshSessionId) : undefined
      if (binding === undefined && legacyId !== undefined) {
        try {
          const session = await provider.resumeSession({
            cwd,
            backendSessionId: legacyId,
            model,
            thinking,
            planMode: false,
            ...(mcpServers === undefined ? {} : { mcpServers }),
          })
          await this.store.putIfAbsent(dshSessionId, session, cwd)
        } catch (error) {
          debug(`legacy CCGUI session ${legacyId} could not be resumed: ${error instanceof Error ? error.message : String(error)}`)
          const session = await provider.createSession({
            cwd,
            model,
            thinking,
            planMode: false,
            ...(mcpServers === undefined ? {} : { mcpServers }),
          })
          await this.store.putIfAbsent(dshSessionId, session, cwd)
          this.legacyNotice.set(dshSessionId, LEGACY_RESET_NOTICE)
          // 提示同时进消息流（UI 可见）与下一轮上下文，避免用户误以为旧历史还在（P2-15）。
          agent.inject(bridgeNotice(LEGACY_RESET_NOTICE))
        }
      } else if (binding === undefined) {
        const session = await provider.createSession({
          cwd,
          model,
          thinking,
          planMode: false,
          ...(mcpServers === undefined ? {} : { mcpServers }),
        })
        await this.store.putIfAbsent(dshSessionId, session, cwd)
      } else {
        // OMP 的 resume 按会话文件路径寻址；ACP（Codex / OpenCode）按 sessionId 寻址，
        // 传文件路径会得到「Session not found: <路径>」。backendSessionFile 只给 OMP 用。
        const resumeId = binding.backend === 'omp'
          ? (binding.backendSessionFile ?? binding.backendSessionId)
          : binding.backendSessionId
        try {
          await provider.resumeSession({
            cwd,
            backendSessionId: resumeId,
            model,
            thinking,
            planMode: binding.planMode,
            ...(mcpServers === undefined ? {} : { mcpServers }),
          })
        } catch (error) {
          // 旧绑定：Codex forked rollout 的文件名后缀不是线程 id（session_meta 里的才是），
          // 之前把 fork id 当成了 backendSessionId。用文件头里的真实线程 id 重试并修好绑定。
          const message = error instanceof Error ? error.message : String(error)
          const fixable = binding.backend === 'codex' && binding.backendSessionFile !== undefined && /Session not found/i.test(message)
          if (!fixable) throw error
          const realId = await readCodexRolloutSessionId(binding.backendSessionFile!)
          if (realId === undefined || realId === binding.backendSessionId) throw error
          recordEvent('adapter', `codex binding id healed ${binding.backendSessionId} -> ${realId} session=${dshSessionId}`)
          await provider.resumeSession({
            cwd,
            backendSessionId: realId,
            model,
            thinking,
            planMode: binding.planMode,
            ...(mcpServers === undefined ? {} : { mcpServers }),
          })
          await this.store.update(dshSessionId, { backendSessionId: realId })
        }
      }
    } catch (error) {
      await provider.dispose().catch(() => undefined)
      throw error
    }
    this.providers.set(dshSessionId, provider)
    return provider
  }

  /**
   * 把 DSH 工具以宿主工具的形式下发给后端。
   *
   * 工具集按步骤变化（DSH 逐步放行工具），指纹变了才重新下发，避免每轮多一次 RPC。
   */
  private async applyHostTools(
    sessionId: string,
    provider: BackendProvider,
    toolBridge: DshToolBridge | undefined,
  ): Promise<void> {
    const setHostTools = provider.setHostTools?.bind(provider)
    if (setHostTools === undefined || toolBridge === undefined) return
    const signature = toolBridge.hostToolSignature()
    if (this.hostToolSignatures.get(sessionId) === signature) return
    const definitions = toolBridge.hostToolDefinitions()
    await setHostTools(definitions, (name, args, signal) => toolBridge.callHostTool(name, args, signal))
    this.hostToolSignatures.set(sessionId, signature)
  }

  async dispose(): Promise<void> {
    const providers = [...this.providers.values()]
    const bridges = [...this.bridges.values()]
    this.providers.clear()
    this.bridges.clear()
    this.sentSkillContext.clear()
    this.sentInstructions.clear()
    this.hostToolSignatures.clear()
    this.legacyNotice.clear()
    await Promise.all([...providers.map(provider => provider.dispose()), ...bridges.map(bridge => bridge.dispose())])
  }

  /** 当前活动后端会话数（更新守卫用）。 */
  activeSessionCount(): number {
    return this.providers.size
  }
}

/**
 * 后端自报的 usage 往往是「会话累计」或「一轮里多个内部步骤之和」，用它算上下文压力会把
 * 几百万 token 塞进 262K 的窗口（UI 显示 ~890K / 262K）。超过模型窗口的压力值不可能是
 * 单次请求的 prompt，直接丢弃这条 usage，让 DSH 退回按请求内容估算。
 */
export function usageFitsContext(
  usage: { inputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number },
  contextWindow: number | undefined,
): boolean {
  if (contextWindow === undefined) return true
  const pressure = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return pressure <= contextWindow
}

/**
 * 聚合型 usage 的替代品：后端自己报的上下文占用（opencode 的 usage_update / OMP 的
 * get_state.contextUsage）才是本次请求真实的 prompt 规模。用它作为 input 上报，
 * 输出仍保留本轮真实输出量。
 */
export function correctedUsage(
  usage: { outputTokens: number },
  contextUsed: number | undefined,
): { inputTokens: number; outputTokens: number; totalTokens: number } | undefined {
  if (contextUsed === undefined || !Number.isFinite(contextUsed) || contextUsed <= 0) return undefined
  const input = Math.round(contextUsed)
  return { inputTokens: input, outputTokens: usage.outputTokens, totalTokens: input + usage.outputTokens }
}

const LEGACY_RESET_NOTICE = '（CCGUI 旧后端会话无法恢复，已新建一个后端会话；它不记得旧后端侧的历史。）'

/** 指令段落的来源标注：让后端知道这段是宿主侧的规则，不是用户这一轮的话。 */
const INSTRUCTION_HEADER = 'DSH instructions for this session (user and project rules). Treat them as authoritative.\n\n'

function skillCatalogOf(messages: readonly RequestMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'user' || !('source' in message) || message.source === undefined) continue
    const sourceKind = (message.source as { kind?: unknown }).kind
    if (sourceKind !== 'skill-catalog') continue
    const text = message.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])
      .join('\n')
      .trim()
    if (text === '') continue
    return `DSH skill catalog for this session. Use the DSH skill tool exposed by this connection to load a skill by its exact name. Do not copy or use an external agent's private skill directory for these skills.\n\n${text}`
  }
  return undefined
}

async function extractPrompt(
  ctx: Context,
  messages: readonly RequestMessage[],
  signal?: AbortSignal,
): Promise<{ text: string; images: Array<{ data: string; mimeType: string }> }> {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if ('source' in message && message.source !== undefined) {
      const kind = (message.source as { kind?: unknown }).kind
      // goal-round-driver 的自动续跑提示是 source.kind === 'goal' 的 user 消息；
      // 只认 'user' 会把它整条丢掉，桥接随后报 empty user prompt，goal 无法续跑。
      if (kind !== 'user' && kind !== 'goal') continue
    }
    return await contentOf(ctx, message.content as readonly unknown[], signal)
  }
  return { text: '', images: [] }
}
