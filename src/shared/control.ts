/**
 * 控制通道协议（host 与 client 共用）。
 *
 * 通道走 host 本地 HTTP 端点：client `fetch` POST `/control`（JSON 请求），
 * host 同步返回 JSON 响应。早期版本用「插件配置域往返」，实测 host 侧配置不是
 * 实时视图（client 写入落盘但 host 读不到），已废弃。
 */

/** host 控制端点端口基址；被占用时依次向后尝试 COUNT 个端口。 */
export const CONTROL_PORT_BASE = 39400
export const CONTROL_PORT_COUNT = 10

export interface ControlVersionInfo {
  /** `--version` 解析出的当前版本；探测失败为 undefined。 */
  version?: string
  /** 更新映射的 registry 包名；未配置时更新入口隐藏，仅显示版本。 */
  packageName?: string
  /** 包管理器：npm / bun。 */
  manager?: 'npm' | 'bun'
  /** 包管理器视角的已装版本（npm 全局可见时提供）。 */
  packageCurrent?: string
  /** registry 上的最新版本；检查失败为 undefined。 */
  latest?: string
  updateAvailable?: boolean
  /** 探测/检查的错误提示。 */
  error?: string
}

export interface ControlStatus {
  conflicts: string[]
  activeSessions: number
  backends: Record<string, ControlVersionInfo>
}

export interface ControlUpdateResult {
  ok: boolean
  output: string
}

export interface ControlSessionEntry {
  backendSessionId: string
  title: string
  /** 会话所在目录或 slug；后端未提供时省略。 */
  cwd?: string
  /** ISO 时间。 */
  updatedAt?: string
  model?: string
  /** 已绑定的 DSH 会话 id；未绑定时省略。 */
  dshSessionId?: string
  /** 后端会话文件（OMP）；删除与恢复用。 */
  file?: string
}

export interface ControlSessionList {
  backend: string
  sessions: ControlSessionEntry[]
  /** 枚举失败（缺依赖、目录不存在等）时的说明；成功时省略。 */
  error?: string
}

export interface ControlDeleteRequest {
  backend: string
  backendSessionId: string
  /** 一并删除的 DSH 会话 id（都删语义）。 */
  dshSessionId?: string
}

export interface ControlDeleteResult {
  backendDeleted: boolean
  bindingDeleted: boolean
  dshDeleted: boolean
  /** DSH 侧无法删除等说明。 */
  note?: string
}

export type ControlAction = 'status' | 'conflicts' | 'update' | 'sessions' | 'delete' | 'prebind' | 'diagnostics' | 'probe' | 'detect' | 'ompConfig' | 'ompProviders' | 'ompMemory'

/** 连接自检：拉起一次后端并读模型目录，验证命令 / 登录 / 协议是否真的可用。 */
export interface ControlProbeResult {
  backend: string
  ok: boolean
  /** 发现的模型数量；0 且 ok 表示后端可用但没有公布模型。 */
  models: number
  /** 失败原因（命令不存在、未登录、握手超时等）。 */
  error?: string
  /** 耗时毫秒，便于判断是慢还是挂。 */
  elapsedMs: number
  /** 握手摘要（协议版本 / MCP / 认证方式）；仅握手自检时提供。 */
  detail?: string
}


/** models.yml 里一个模型声明的思考档位（`thinking: { mode, levels, defaultLevel }`）。 */
export interface ControlOmpThinking {
  mode?: string
  levels: string[]
  defaultLevel?: string
}

/** OMP provider 目录里单个模型（models.yml）。 */
export interface ControlOmpProviderModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  /** 声明的输入模态（text / image）。 */
  input?: string[]
  /** 声明的思考档位；未声明时省略。 */
  thinking?: ControlOmpThinking
}

/** OMP models.yml 的 provider 投影（apiKey 只报是否已设置）。 */
export interface ControlOmpProviderInfo {
  id: string
  baseUrl?: string
  api?: string
  auth?: string
  hasApiKey: boolean
  models: ControlOmpProviderModel[]
}

export interface ControlOmpProvidersArgs {
  op: 'list' | 'setField' | 'addModel' | 'updateModel' | 'removeModel' | 'upstream'
  providerId?: string
  field?: 'baseUrl' | 'api' | 'apiKey'
  value?: string
  model?: {
    id?: string
    name?: string | null
    contextWindow?: number | null
    maxTokens?: number | null
    reasoning?: boolean | null
    input?: string[] | null
    thinkingLevels?: string[] | null
    defaultThinkingLevel?: string | null
    thinkingMode?: string | null
  }
  modelId?: string
}

/** 上游 `/models` 响应里能拿到的模型元数据（不是所有网关都给）。 */
export interface ControlOmpUpstreamModelMeta {
  contextWindow?: number
  maxTokens?: number
  input?: string[]
}

/** 某 provider 上游 `/models` 拉取结果。 */
export interface ControlOmpUpstreamProvider {
  id: string
  ok: boolean
  /** 上游返回的模型 id 列表（按字典序）。 */
  models: string[]
  /** 与 `models` 同键的元数据（上游带了上下文 / 最大输出 / 模态时才有）。 */
  meta?: Record<string, ControlOmpUpstreamModelMeta>
  error?: string
}

export interface ControlOmpProvidersResult {
  op: string
  providers?: ControlOmpProviderInfo[]
  providerId?: string
  /** op=updateModel / removeModel 时被改动的模型 id。 */
  modelId?: string
  /** op=upstream 时的各 provider 上游模型清单。 */
  upstream?: ControlOmpUpstreamProvider[]
}

/** OMP 配置条目（`omp config list --json` 的脱敏投影）。 */
export interface ControlOmpConfigEntry {
  value?: unknown
  type?: string
  description?: string
  /** 敏感键（token/key/secret 等）的值不返回给客户端。 */
  redacted?: boolean
}

/** OMP 可用模型（`get_available_models` 投影，供模型/角色配置 UI 用）。 */
export interface ControlOmpModelInfo {
  /** `provider/id` 形式的选择器。 */
  id: string
  name?: string
  provider?: string
  contextWindow?: number
  /** 单次请求最大输出 token（models.yml `maxTokens`）。 */
  maxTokens?: number
  /** 是否声明为推理模型（models.yml `reasoning`）。 */
  reasoning?: boolean
  /** 声明的输入模态（models.yml `input`）。 */
  input?: string[]
  /** models.yml 里声明的思考档位。 */
  thinking?: ControlOmpThinking
  /** 该模型已知的思考档位（无则为空）。 */
  efforts?: string[]
}

export interface ControlOmpConfigArgs {
  op: 'list' | 'set' | 'reset' | 'models'
  key?: string
  value?: unknown
  /** list：绕过短缓存强制刷新。 */
  force?: boolean
}

export interface ControlOmpConfigResult {
  op: 'list' | 'set' | 'reset' | 'models'
  entries?: Record<string, ControlOmpConfigEntry>
  key?: string
  value?: unknown
  output?: string
  models?: ControlOmpModelInfo[]
}

/** OMP 记忆库单条记录（mnemopi SQLite 的 episodic_memory 投影）。 */
export interface ControlOmpMemoryRecord {
  id: string
  content: string
  source?: string
  timestamp?: string
  sessionId?: string
  importance?: number
  memoryType?: string
  tier?: number
  scope?: string
  createdAt?: string
}

export interface ControlOmpMemoryArgs {
  op: 'list' | 'delete' | 'status'
  id?: string
  limit?: number
}

export interface ControlOmpMemoryResult {
  op: 'list' | 'delete' | 'status'
  dbPath?: string
  dbExists?: boolean
  count?: number
  memories?: ControlOmpMemoryRecord[]
  id?: string
  deleted?: boolean
  note?: string
}

/** 本机安装自动识别（Orca 式：先识别桌面/CLI，再给出可用建议与阻塞项）。 */
export interface ControlBackendDetection {
  id: string
  installed: boolean
  kind?: 'cli' | 'desktop' | 'both'
  cliPath?: string
  desktopPath?: string
  version?: string
  authConfigured?: boolean
  usable: boolean
  blockers: string[]
  suggested?: { command: string; args?: string[]; homeDir?: string }
  config?: { provider?: string; baseUrl?: string; model?: string; catalog?: string; catalogMissing?: boolean }
}

export interface ControlDetectResult {
  scannedAt: string
  backends: ControlBackendDetection[]
}

/** 诊断导出：可直接保存成文件的 JSON 文本。 */
export interface ControlDiagnosticsResult {
  filename: string
  json: string
}

export interface ControlPrebindArgs {
  dshSessionId: string
  backend: string
  backendSessionId: string
  cwd?: string
  model?: string
  /** OMP 会话文件路径（resume 用）。 */
  file?: string
  /** 后端会话标题：用它命名新 DSH 会话，打开后能认出是哪段对话。 */
  title?: string
}

export interface ControlRequest {
  id: string
  action: ControlAction
  args?: {
    backend?: string
    /** 「测试连接」时的 UI 草稿（未保存的后端配置），仅用于这一次自检。 */
    draft?: unknown
    delete?: ControlDeleteRequest
    prebind?: ControlPrebindArgs
    ompConfig?: ControlOmpConfigArgs
    ompProviders?: ControlOmpProvidersArgs
    ompMemory?: ControlOmpMemoryArgs
  }
}

export interface ControlPrebindResult {
  bound: true
  /** 已导入目标 DSH 会话的后端历史消息条数。 */
  imported?: number
  /** 历史导入失败/跳过时的说明（不影响绑定）。 */
  note?: string
}

export type ControlResponseData =
  | ControlStatus
  | ControlUpdateResult
  | ControlSessionList
  | ControlDeleteResult
  | ControlPrebindResult
  | ControlProbeResult
  | ControlDetectResult
  | ControlDiagnosticsResult
  | ControlOmpConfigResult
  | ControlOmpProvidersResult
  | ControlOmpMemoryResult

export interface ControlResponse {
  id: string
  ok: boolean
  data?: ControlResponseData
  error?: string
}
