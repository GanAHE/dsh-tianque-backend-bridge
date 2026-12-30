import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type {
  BackendContextUsage,
  BackendEvent,
  BackendEventFailure,
  BackendHostTool,
  BackendHostToolExecutor,
  BackendHostToolResult,
  BackendModel,
  BackendPermissionRequest,
  BackendUsage,
} from '../backend/types.js'
import { bridgeTeardownFailure } from '../backend/types.js'
import { healModelSelector } from '../backend/model-alias.js'

export interface OmpRpcClientOptions {
  command?: string
  args?: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  startTimeoutMs?: number
  stallTimeoutMs?: number
  ephemeral?: boolean
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  onStderr?: (line: string) => void
  /** 宿主工具执行器：OMP 通过 `host_tool_call` 帧请求执行时回调。 */
  hostToolExecutor?: BackendHostToolExecutor
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface ChunkBuffer {
  parts: Buffer[]
  count: number
  byteLength: number
}

export type OmpExtensionUiResponse =
  | { type: 'extension_ui_response'; id: string; value: string }
  | { type: 'extension_ui_response'; id: string; confirmed: boolean }
  | { type: 'extension_ui_response'; id: string; cancelled: true; timedOut?: boolean }

const APPROVAL_OPTION_NAMES = new Set([
  'allow once',
  'always allow',
  'approve once',
  'approve for this session',
  'reject',
  'deny',
])

function backendEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const next = { ...(env ?? process.env) }
  delete next.ELECTRON_RUN_AS_NODE
  delete next.ELECTRON_NO_ATTACH_CONSOLE
  return next
}

export function isOmpApprovalFrame(frame: Record<string, unknown>): boolean {
  if (frame.type !== 'extension_ui_request') return false
  const title = typeof frame.title === 'string' ? frame.title.toLowerCase() : ''
  if (title.includes('allow tool') || title.includes('approval') || title.includes('permission')) return true
  const options = Array.isArray(frame.options) ? frame.options : []
  return options.some(option => typeof option === 'string' && APPROVAL_OPTION_NAMES.has(option.trim().toLowerCase()))
}

export function ompPermissionRequest(frame: Record<string, unknown>, sessionId: string): BackendPermissionRequest {
  const title = typeof frame.title === 'string' ? frame.title : 'OMP approval'
  const options = Array.isArray(frame.options) ? frame.options : []
  return {
    id: String(frame.id ?? randomUUID()),
    sessionId,
    toolName: title.replace(/^allow tool:\s*/i, '').trim() || 'unknown',
    title,
    description: typeof frame.message === 'string' ? frame.message : undefined,
    options: options.flatMap((option, index) => {
      if (typeof option !== 'string') return []
      const normalized = option.trim().toLowerCase()
      const persistent = /\b(always|session)\b/.test(normalized)
      const deny = /\b(reject|deny|disallow|cancel|no|never)\b/.test(normalized)
      if (!deny && !/\b(allow|approve|yes)\b/.test(normalized)) return []
      const kind = deny
        ? persistent ? 'reject_always' : 'reject_once'
        : persistent ? 'allow_always' : 'allow_once'
      return [{ id: String(index), name: option, kind } as const]
    }),
    raw: frame,
  }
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

export class OmpRpcClient extends EventEmitter {
  private readonly proc: ChildProcess
  private readonly pending = new Map<string, PendingRequest>()
  private readonly chunks = new Map<string, ChunkBuffer>()
  private readonly stderr: string[] = []
  private buffer = ''
  private closed = false
  private activePrompt: ((failure: BackendEventFailure) => void) | undefined
  /** 进行中的宿主工具调用（OMP 用 host_tool_cancel 按 id 中止）。 */
  private readonly hostToolCalls = new Map<string, AbortController>()
  /** 宿主工具执行器：可在会话建立之后再注入（工具桥就绪时机晚于建连）。 */
  private hostToolExecutor: BackendHostToolExecutor | undefined
  private nextId = 0
  private protocolVersion = 1
  private readonly readyPromise: Promise<void>
  private readonly exitPromise: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (error: Error) => void

  constructor(private readonly options: OmpRpcClientOptions) {
    super()
    this.hostToolExecutor = options.hostToolExecutor
    const spawner = options.spawn ?? spawn
    this.proc = spawner(options.command ?? 'omp', options.args ?? ['--mode', 'rpc-ui', ...(options.ephemeral === true ? ['--no-session'] : [])], {
      cwd: options.cwd,
      env: backendEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    this.exitPromise = new Promise<void>((resolve) => {
      this.proc.once('exit', () => resolve())
    })
    this.proc.stdin?.on('error', error => {
      this.activePrompt?.({ code: 'OMP_STDIN', message: error.message })
      for (const request of this.pending.values()) request.reject(error)
      this.pending.clear()
    })
    this.proc.stdout?.setEncoding('utf8')
    this.proc.stdout?.on('data', chunk => this.onData(chunk))
    this.proc.stderr?.setEncoding('utf8')
    this.proc.stderr?.on('data', chunk => {
      const text = chunk.toString()
      this.stderr.push(text)
      if (this.stderr.length > 100) this.stderr.shift()
      for (const line of text.split(/\r?\n/)) if (line.trim() !== '') this.options.onStderr?.(line)
    })
    this.proc.once('error', error => {
      this.closed = true
      this.activePrompt?.({ code: 'OMP_EXIT', message: error.message })
      this.rejectReady(error)
      for (const request of this.pending.values()) request.reject(error)
      this.pending.clear()
    })
    this.proc.once('exit', code => {
      this.closed = true
      const error = new Error(`omp exited with code ${String(code)}`)
      this.activePrompt?.({ code: 'OMP_EXIT', message: error.message })
      this.rejectReady(error)
      for (const request of this.pending.values()) request.reject(error)
      this.pending.clear()
    })
  }

  async start(): Promise<void> {
    const timeout = setTimeout(() => {
      this.rejectReady(new Error('omp RPC ready timeout'))
    }, this.options.startTimeoutMs ?? 120_000)
    try {
      await this.readyPromise
      await this.request('negotiate_protocol', { protocolVersion: 2 })
      this.protocolVersion = 2
      await this.request('set_subagent_subscription', { level: 'progress' }).catch(() => undefined)
    } finally {
      clearTimeout(timeout)
    }
  }

  get stderrTail(): string {
    return this.stderr.join('').slice(-4000)
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index: number
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (line.trim() === '') continue
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(line) as Record<string, unknown>
      } catch {
        this.options.onStderr?.(`invalid omp RPC JSON: ${line.slice(0, 200)}`)
        continue
      }
      this.dispatch(frame)
    }
  }

  private dispatch(frame: Record<string, unknown>): void {
    if (frame.type === 'ready') {
      this.resolveReady()
      return
    }
    if (frame.type === 'rpc_chunk') {
      this.acceptChunk(frame)
      return
    }
    if (frame.type === 'response') {
      const id = typeof frame.id === 'string' ? frame.id : undefined
      const request = id === undefined ? undefined : this.pending.get(id)
      if (request !== undefined && id !== undefined) {
        this.pending.delete(id)
        if (frame.success === false) request.reject(new Error(String(frame.error ?? 'omp RPC command failed')))
        else request.resolve(frame.data)
      }
      this.emit('frame', frame)
      return
    }
    this.emit('frame', frame)
    if (frame.type === 'extension_ui_request') {
      if (!isOmpApprovalFrame(frame)) void this.autoExtensionUi(frame)
    } else if (frame.type === 'host_tool_call') {
      void this.runHostTool(frame)
    } else if (frame.type === 'host_tool_cancel') {
      // OMP 中止一次宿主工具调用：按 targetId 找到对应的执行并 abort。
      const targetId = typeof frame.targetId === 'string' ? frame.targetId : ''
      this.hostToolCalls.get(targetId)?.abort()
    } else if (frame.type === 'host_uri_request') {
      this.sendRaw({ type: 'host_uri_result', id: frame.id, isError: true, error: 'DSH host URI schemes are not enabled' })
    }
  }

  private acceptChunk(frame: Record<string, unknown>): void {
    const chunkId = typeof frame.chunkId === 'string' ? frame.chunkId : ''
    const index = typeof frame.index === 'number' ? frame.index : -1
    const count = typeof frame.count === 'number' ? frame.count : -1
    const byteLength = typeof frame.byteLength === 'number' ? frame.byteLength : -1
    const data = typeof frame.data === 'string' ? frame.data : ''
    if (chunkId === '' || index < 0 || count < 1 || byteLength < 0) return
    let buffer = this.chunks.get(chunkId)
    if (buffer === undefined) {
      buffer = { parts: [], count, byteLength }
      this.chunks.set(chunkId, buffer)
    }
    if (buffer.count !== count || buffer.byteLength !== byteLength || index !== buffer.parts.length) {
      this.chunks.delete(chunkId)
      return
    }
    buffer.parts.push(Buffer.from(data, 'base64'))
    if (buffer.parts.length !== count) return
    this.chunks.delete(chunkId)
    const bytes = Buffer.concat(buffer.parts)
    if (bytes.length !== buffer.byteLength) return
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
      this.dispatch(parsed)
    } catch {
      this.options.onStderr?.('invalid reassembled omp RPC frame')
    }
  }

  private async autoExtensionUi(frame: Record<string, unknown>): Promise<void> {
    const method = frame.method
    if (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor') {
      this.sendRaw({ type: 'extension_ui_response', id: frame.id, cancelled: true })
    }
  }

  /**
   * 执行 OMP 请求的宿主工具调用。
   *
   * OMP 的原生 host tools 通道：模型选中工具后 OMP 发 `host_tool_call`，
   * 宿主执行完用 `host_tool_result` 回传；执行期间 OMP 可以发 `host_tool_cancel` 中止。
   */
  private async runHostTool(frame: Record<string, unknown>): Promise<void> {
    const id = typeof frame.id === 'string' ? frame.id : ''
    const name = typeof frame.toolName === 'string' ? frame.toolName : ''
    if (id === '' || name === '') {
      if (id !== '') {
        this.sendRaw({ type: 'host_tool_result', id, isError: true, result: { content: [{ type: 'text', text: 'malformed host tool call' }] } })
      }
      return
    }
    const executor = this.hostToolExecutor
    if (executor === undefined) {
      this.sendRaw({ type: 'host_tool_result', id, isError: true, result: { content: [{ type: 'text', text: 'DSH host tools are not enabled' }] } })
      return
    }
    const controller = new AbortController()
    this.hostToolCalls.set(id, controller)
    try {
      const result = await executor(name, frame.arguments, controller.signal)
      if (controller.signal.aborted) return
      this.sendRaw({
        type: 'host_tool_result',
        id,
        ...(result.isError === true ? { isError: true } : {}),
        result: { content: result.content, details: {} },
      })
    } catch (error) {
      if (controller.signal.aborted) return
      this.sendRaw({
        type: 'host_tool_result',
        id,
        isError: true,
        result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] },
      })
    } finally {
      this.hostToolCalls.delete(id)
    }
  }

  private sendRaw(frame: Record<string, unknown>): void {
    if (this.closed) return
    this.proc.stdin?.write(`${JSON.stringify(frame)}\n`)
  }

  request(type: string, fields: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('omp RPC client is closed'))
    const id = typeof fields.id === 'string' ? fields.id : `cmd-${++this.nextId}`
    const { id: _id, ...payload } = fields
    return new Promise<unknown>((resolve, reject) => {
      const timeout = type === 'prompt' ? undefined : setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('OMP RPC 超时：' + type))
      }, this.options.startTimeoutMs ?? 30_000)
      timeout?.unref()
      this.pending.set(id, {
        resolve: value => { clearTimeout(timeout); resolve(value) },
        reject: error => { clearTimeout(timeout); reject(error) },
      })
      this.sendRaw({ id, type, ...payload })
    })
  }

  respondExtensionUi(id: string, response: OmpExtensionUiResponse): void {
    this.sendRaw(response)
  }

  async listModels(): Promise<BackendModel[]> {
    const result = await this.request('get_available_models') as { models?: Array<Record<string, unknown>> }
    return (result.models ?? []).map(model => {
      // OMP 的 get_available_models 带回每个模型声明的 input（text/image）。
      // 不把它映射给 DSH，CUA 截图准入会认为这条路由不支持图片（MODEL_DOES_NOT_SUPPORT_IMAGES）。
      const inputs = Array.isArray(model.input)
        ? model.input.filter((value): value is 'text' | 'image' => value === 'text' || value === 'image')
        : undefined
      // models.yml 里 reasoning:false 但声明了 thinking.levels 的模型同样接受档位
      // （levels 就是 set_thinking_level 的合法集合）。只按 reasoning 标志发布会让
      // DSH 核心认为「不支持任何档位」，会话带着 xhigh 等请求直接 UNSUPPORTED_REASONING_EFFORT。
      const thinking = model.thinking !== null && typeof model.thinking === 'object'
        ? model.thinking as Record<string, unknown>
        : undefined
      const declared = [thinking?.levels, thinking?.efforts]
        .find(Array.isArray) as string[] | undefined
      const levels = declared?.filter((value): value is string => typeof value === 'string')
      const defaultLevel = typeof thinking?.defaultLevel === 'string' ? thinking.defaultLevel : undefined
      const efforts = levels !== undefined && levels.length > 0
        ? levels.map(value => ({ id: value, name: value }))
        : this.thinkingEfforts(model)
      const reasoning = model.reasoning === true || (levels !== undefined && levels.length > 0)
        ? {
            efforts,
            ...(defaultLevel !== undefined && efforts.some(effort => effort.id === defaultLevel) ? { defaultEffort: defaultLevel } : {}),
          }
        : undefined
      return {
        id: `${String(model.provider)}/${String(model.id)}`,
        name: String(model.name ?? model.id),
        provider: String(model.provider),
        contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : undefined,
        ...(inputs === undefined ? {} : { inputModalities: inputs }),
        reasoning,
      }
    })
  }

  private thinkingEfforts(model: Record<string, unknown>): Array<{ id: string; name: string }> {
    const thinking = model.thinking
    if (thinking !== null && typeof thinking === 'object') {
      const efforts = (thinking as Record<string, unknown>).efforts
      if (Array.isArray(efforts)) return efforts.filter((value): value is string => typeof value === 'string').map(value => ({ id: value, name: value }))
    }
    return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(value => ({ id: value, name: value }))
  }

  /**
   * 选择模型；返回真正生效的选择器。
   *
   * OMP 的 `set_model` 用 `provider/modelId` 精确匹配 `enabledModels` 目录，provider
   * 改名后旧名会回 `Model not found`。这里在失败时按当前目录把「provider 段已消失、
   * id 段唯一」的旧选择器修一次再下发，避免一次改名让旧会话永久报错。
   */
  async setModel(selector: string): Promise<string> {
    const slash = selector.indexOf('/')
    if (slash <= 0) throw new Error(`invalid OMP model selector: ${selector}`)
    try {
      await this.request('set_model', { provider: selector.slice(0, slash), modelId: selector.slice(slash + 1) })
      return selector
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/model not found/i.test(message)) throw error
      const healed = healModelSelector(selector, await this.listModels().catch(() => []))
      if (healed === selector) throw error
      const healedSlash = healed.indexOf('/')
      await this.request('set_model', { provider: healed.slice(0, healedSlash), modelId: healed.slice(healedSlash + 1) })
      this.options.onStderr?.(`[omp] model selector remapped: ${selector} -> ${healed}`)
      return healed
    }
  }

  async setThinking(level: string): Promise<void> {
    await this.request('set_thinking_level', { level })
  }

  /** 注入宿主工具执行器（工具桥在会话建立之后才就绪）。 */
  setHostToolExecutor(executor: BackendHostToolExecutor | undefined): void {
    this.hostToolExecutor = executor
  }

  /**
   * 下发宿主工具声明（OMP 原生 `set_host_tools` 通道）。
   *
   * OMP 侧会把它注册成模型可见的工具并刷新工具表；重复调用即热更新，
   * 因此工具集随步骤变化时可以直接再下发一次，不用重开会话。
   */
  async setHostTools(tools: readonly BackendHostTool[]): Promise<void> {
    await this.request('set_host_tools', {
      tools: tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    })
  }

  /**
   * OMP 的 plan mode 只有 TUI 入口（`/plan` 是 `handleTui` 命令，RPC 文本模式不认）。
   * 在 RPC 下发 `/plan` 会被当成普通提示词发给模型——实测 OMP 日志出现
   * `Model request preparation`——等于污染模型输入。
   *
   * 因此这里不再下发斜杠命令：plan 语义由适配器以提示段落告知后端（见 adapter 的
   * planNotice），DSH 侧的 plan 状态仍由宿主自行执行工具限制。
   */
  async setPlanMode(_enabled: boolean): Promise<void> {
    // 刻意为空：见上方说明。
  }

  async getUsage(): Promise<BackendUsage | undefined> {
    const stats = await this.request('get_session_stats') as {
      tokens?: Record<string, number>
      cost?: number
    }
    if (stats.tokens === undefined) return undefined
    return {
      inputTokens: stats.tokens.input,
      outputTokens: stats.tokens.output,
      reasoningTokens: stats.tokens.reasoning,
      cacheReadTokens: stats.tokens.cacheRead,
      cacheWriteTokens: stats.tokens.cacheWrite,
      totalTokens: stats.tokens.total,
      cost: typeof stats.cost === 'number' ? { amount: stats.cost, currency: 'USD' } : undefined,
    }
  }

  async getContextUsage(): Promise<BackendContextUsage | undefined> {
    const state = await this.request('get_state') as { contextUsage?: { tokens?: number; contextWindow?: number; percent?: number } }
    const usage = state.contextUsage
    if (usage?.tokens === undefined || usage.contextWindow === undefined) return undefined
    return {
      used: usage.tokens,
      size: usage.contextWindow,
      percent: usage.percent ?? (usage.tokens / usage.contextWindow) * 100,
    }
  }

  async *prompt(text: string, images: Array<{ data: string; mimeType: string }>, signal: AbortSignal, sessionId: string): AsyncIterable<BackendEvent> {
    signal.throwIfAborted()
    const queue = new AsyncQueue<BackendEvent>()
    const id = `prompt-${++this.nextId}`
    let finished = false
    const stall = this.options.stallTimeoutMs ?? 120_000
    let timer: NodeJS.Timeout | undefined
    const rearm = (): void => {
      clearTimeout(timer)
      if (stall <= 0 || finished) return
      timer = setTimeout(() => {
        if (this.hostToolCalls.size > 0) { rearm(); return }
        void this.cancel().catch(() => undefined)
        queue.fail(new Error('OMP 后端长时间没有响应，已停止本轮'))
      }, stall)
      timer.unref()
    }
    const finish = (stopReason: string, failure?: BackendEventFailure): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      queue.push({ type: 'complete', stopReason, ...(failure === undefined ? {} : { failure }) })
      queue.close()
    }
    const onFrame = (frame: Record<string, unknown>): void => {
      if (frame.type !== 'response') rearm()
      if (frame.type === 'message_update') {
        const event = frame.assistantMessageEvent
        if (event !== null && typeof event === 'object') {
          const update = event as Record<string, unknown>
          if (update.type === 'text_delta' && typeof update.delta === 'string') queue.push({ type: 'text-delta', text: update.delta })
          if (update.type === 'thinking_delta' && typeof update.delta === 'string') queue.push({ type: 'reasoning-delta', text: update.delta })
        }
      } else if (frame.type === 'tool_execution_start') {
        queue.push({ type: 'tool-call', callId: String(frame.toolCallId), name: String(frame.toolName), arguments: frame.args, title: typeof frame.intent === 'string' ? frame.intent : undefined })
      } else if (frame.type === 'tool_execution_update') {
        queue.push({ type: 'tool-update', callId: String(frame.toolCallId), result: frame.partialResult })
      } else if (frame.type === 'tool_execution_end') {
        queue.push({ type: 'tool-result', callId: String(frame.toolCallId), result: frame.result, isError: frame.isError === true })
      } else if (frame.type === 'extension_ui_request' && isOmpApprovalFrame(frame)) {
        queue.push({ type: 'permission', request: ompPermissionRequest(frame, sessionId) })
      } else if (frame.type === 'subagent_lifecycle' || frame.type === 'subagent_progress' || frame.type === 'subagent_event') {
        queue.push({ type: 'subagent', subagent: frame })
      } else if (frame.type === 'agent_end' && frame.isTerminal !== false) {
        finish('completed')
      } else if (frame.type === 'prompt_result' && frame.id === id && frame.agentInvoked === false) {
        finish('completed')
      } else if (frame.type === 'response' && frame.id === id && frame.success === false) {
        queue.fail(new Error(String(frame.error ?? 'omp prompt failed')))
      } else if (frame.type === 'extension_error') {
        queue.push({ type: 'error', message: String(frame.error ?? 'omp extension error') })
      }
    }
    const onAbort = (): void => {
      void this.request('abort').catch(() => undefined)
      finish('cancelled')
    }
    rearm()
    this.on('frame', onFrame)
    this.activePrompt = failure => finish('error', failure)
    signal.addEventListener('abort', onAbort, { once: true })
    void this.request('prompt', { message: text, images: images.map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType })), id })
      .then(result => {
        if (result !== null && typeof result === 'object' && (result as Record<string, unknown>).agentInvoked === false) finish('completed')
      })
      .catch(error => queue.fail(error instanceof Error ? error : new Error(String(error))))
    try {
      for await (const event of queue) {
        if (event.type === 'permission') clearTimeout(timer)
        yield event
        if (event.type === 'permission') rearm()
      }
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
      this.activePrompt = undefined
      signal.removeEventListener('abort', onAbort)
      this.off('frame', onFrame)
    }
  }

  /** 运行中插话：把消息送进当前正在跑的 OMP 回合（RPC `steer`）。 */
  async steer(text: string, images: Array<{ data: string; mimeType: string }> = []): Promise<void> {
    await this.request('steer', {
      message: text,
      ...(images.length === 0 ? {} : { images: images.map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType })) }),
    })
  }

  async cancel(): Promise<void> {
    await this.request('abort').catch(() => undefined)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // 插件重载/卸载会直接关掉 RPC，进行中的 prompt 需要一条可读失败，否则界面会一直等。
    const active = this.activePrompt
    this.activePrompt = undefined
    active?.(bridgeTeardownFailure())
    // 进行中的宿主工具调用也要中止，否则执行器会一直挂着直到超时。
    for (const controller of this.hostToolCalls.values()) controller.abort()
    this.hostToolCalls.clear()
    this.proc.stdin?.end()
    await Promise.race([this.exitPromise, new Promise<void>(resolve => { setTimeout(resolve, 3000).unref() })])
    if (this.proc.exitCode === null) this.proc.kill('SIGTERM')
  }
}
