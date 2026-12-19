export type { BackendId } from '../../shared/routes.js'
import type { BackendId } from '../../shared/routes.js'

export interface BackendModel {
  id: string
  name: string
  provider: string
  contextWindow?: number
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
  setThinking(level: string): Promise<void>
  setPlanMode(enabled: boolean): Promise<void>
  /** 运行中插话（steer）：把文本送进进行中的后端回合。仅支持的后端实现（当前 OMP）。 */
  steer?(text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void>
  /**
   * 一次性请求（会话标题、上下文压缩摘要等辅助模型调用）：用独立的临时会话执行，
   * 不写入主后端会话历史。仅支持的后端实现（当前 OMP）。
   */
  promptOnce?(input: BackendPrompt & { model: string; thinking?: string; cwd: string }): AsyncIterable<BackendEvent>
  handlePermission(request: BackendPermissionRequest): Promise<BackendPermissionDecision>
  getUsage(): Promise<BackendUsage | undefined>
  getContextUsage(): Promise<BackendContextUsage | undefined>
  dispose(): Promise<void>
}
