export type { BackendId } from '../../shared/routes.js'
import type { BackendId } from '../../shared/routes.js'

export interface BackendModel {
  id: string
  name: string
  provider: string
  contextWindow?: number
  /** 后端声明的输入模态（如 text/image）；未知时省略，不能当作“不支持图片”。 */
  inputModalities?: readonly ('text' | 'image')[]
  reasoning?: {
    efforts: Array<{ id: string; name: string }>
    defaultEffort?: string
  }
}

export interface BackendSession {
  id: string
  backend: BackendId
  model: string
  thinking?: string
  planMode: boolean
  sessionFile?: string
}

export interface BackendUsage {
  inputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  cost?: { amount: number; currency: string }
}

export interface BackendContextUsage {
  used: number
  size: number
  percent: number
}

export interface BackendMcpServer {
  name: string
  url: string
}

/**
 * 宿主工具声明（下发给后端，由后端在模型请求里暴露给模型）。
 *
 * 形制对齐 OMP 的 `RpcHostToolDefinition`：name / description / parameters(JSON Schema)。
 * `name` 必须是「对模型可见」的名字，不能与后端内置工具重名（后端会直接拒绝重名注册）。
 */
export interface BackendHostTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** 宿主工具执行结果。 */
/** 宿主工具结果内容：与 OMP host tools / MCP 的 content block 兼容（图片为 base64）。 */
export type BackendHostToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export interface BackendHostToolResult {
  content: BackendHostToolContent[]
  isError?: boolean
}

/** 宿主工具执行器：由适配器提供，负责把工具调用落到 DSH 的工具服务上。 */
export type BackendHostToolExecutor = (
  name: string,
  args: unknown,
  signal: AbortSignal,
) => Promise<BackendHostToolResult>

export interface CreateBackendSessionOptions {
  cwd: string
  model?: string
  thinking?: string
  planMode?: boolean
  additionalDirectories?: string[]
  mcpServers?: BackendMcpServer[]
}

export interface ResumeBackendSessionOptions {
  cwd: string
  backendSessionId: string
  model?: string
  thinking?: string
  planMode?: boolean
  mcpServers?: BackendMcpServer[]
}

export interface BackendPrompt {
  text: string
  images?: Array<{ data: string; mimeType: string }>
  signal: AbortSignal
}

export interface BackendPermissionRequest {
  id: string
  sessionId: string
  toolName: string
  title: string
  description?: string
  options: Array<{
    id: string
    name: string
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
  }>
  raw?: unknown
}

export type BackendPermissionDecision =
  | { kind: 'allow'; scope: 'once' | 'always' }
  | { kind: 'reject'; scope: 'once' | 'always' }
  | { kind: 'cancel' }

/** 宿主主动断开时的失败描述；用于区分「后端自己取消」与「插件被卸载/重载」。 */
export interface BackendEventFailure {
  message: string
  code: string
}

/**
 * 插件被卸载/重载时，后端只会看到连接被关闭并回 cancelled。
 * 用这条失败替换「Backend turn cancelled」，让界面显示真正原因。
 */
export function bridgeTeardownFailure(): BackendEventFailure {
  return {
    code: 'BRIDGE_CLOSED',
    message: '插件已重载或卸载，本轮已中断，请重试',
  }
}

export type BackendEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; callId: string; name: string; arguments: unknown; title?: string }
  | { type: 'tool-result'; callId: string; result: unknown; isError?: boolean }
  | { type: 'tool-update'; callId: string; result: unknown; isError?: boolean }
  | { type: 'plan'; entries: unknown[] }
  | { type: 'subagent'; subagent: unknown }
  | { type: 'permission'; request: BackendPermissionRequest }
  | { type: 'usage'; usage: BackendUsage }
  | { type: 'context'; usage: BackendContextUsage }
  | { type: 'session'; session: BackendSession }
  | { type: 'complete'; stopReason: string; failure?: BackendEventFailure }
  | { type: 'error'; message: string; code?: string }

export interface BackendProvider {
  readonly id: BackendId
  listModels(): Promise<BackendModel[]>
  createSession(options: CreateBackendSessionOptions): Promise<BackendSession>
  resumeSession(options: ResumeBackendSessionOptions): Promise<BackendSession>
  prompt(input: BackendPrompt): AsyncIterable<BackendEvent>
  cancel(): Promise<void>
  setModel(model: string): Promise<void>
  getThinking?(): string | undefined
  setThinking(level: string): Promise<void>
  setPlanMode(enabled: boolean): Promise<void>
  /**
   * 连接自检：只握手（initialize），不建会话、不发 prompt。返回协议版本与可读摘要。
   * 不支持的后端由调用方回退到 listModels。
   */
  probeConnection?(): Promise<{ protocol: number; detail: string }>
  /** 运行中插话（steer）：把文本送进进行中的后端回合。仅支持的后端实现（当前 OMP）。 */
  steer?(text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void>
  /**
   * 一次性请求（会话标题、上下文压缩摘要等辅助模型调用）：用独立的临时会话执行，
   * 不写入主后端会话历史。仅支持的后端实现（当前 OMP）。
   */
  promptOnce?(input: BackendPrompt & { model: string; thinking?: string; cwd: string }): AsyncIterable<BackendEvent>
  /**
   * 把宿主工具直接暴露给后端（OMP 的原生 `set_host_tools` 通道）。
   *
   * 与 MCP 桥的差别：MCP 桥把工具包成一个 MCP server 让后端自己连，
   * 宿主工具声明在会话创建时就被写死（后端中途改不了）；原生通道由后端主动来调用，
   * 且工具集可以随步骤刷新。
   */
  setHostTools?(tools: readonly BackendHostTool[], executor: BackendHostToolExecutor): Promise<void>
  handlePermission(request: BackendPermissionRequest): Promise<BackendPermissionDecision>
  getUsage(): Promise<BackendUsage | undefined>
  getContextUsage(): Promise<BackendContextUsage | undefined>
  dispose(): Promise<void>
}
