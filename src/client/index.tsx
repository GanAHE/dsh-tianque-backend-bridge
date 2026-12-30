import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { BACKEND_LABELS, backendOfProvider, type BackendId } from '../shared/routes.js'
import { CONTROL_PORT_BASE, CONTROL_PORT_COUNT } from '../shared/control.js'
import type { ControlDiagnosticsResult, ControlOmpConfigEntry, ControlOmpConfigResult, ControlOmpModelInfo, ControlOmpProviderInfo, ControlOmpProvidersArgs, ControlOmpProvidersResult, ControlOmpUpstreamProvider, ControlBackendDetection, ControlDetectResult, ControlPrebindResult, ControlProbeResult, ControlRequest, ControlResponse, ControlSessionEntry, ControlSessionList, ControlStatus } from '../shared/control.js'

import { OmpConsole } from './omp-console.js'
import { PLUGIN_VERSION } from './version.js'

interface UpdateMapping {
  manager: string
  package: string
}

/** 后端配置的 UI 视图：两个后端共用形状，各自的专属字段互为空。 */
interface BackendSettings {
  enabled: boolean
  command: string
  cwd: string
  stallTimeoutMs?: number
  args?: string[]
  contextWindows?: Record<string, number>
  homeDir?: string
  overlayPath?: string
  sessionsDir?: string
  dataDir?: string
  update: UpdateMapping
}

interface BridgeSettings {
  omp: BackendSettings
  opencode: BackendSettings
  codex: BackendSettings
  tools: { enabled: boolean; allow: string[] }
  control: { request: string; response: string }
}

interface ConfigSnapshot {
  status?: string
  value?: BridgeSettings
  revision?: number
}

interface ConfigFormScope {
  getSnapshot(): ConfigSnapshot
  mutate(ops: Array<{ op: 'set'; path: string[]; value: unknown }>, revision?: number): Promise<unknown>
}

interface SlotRegistry {
  inject(key: string, callback: () => unknown): void
  register(spec: Record<string, unknown>, component: unknown): unknown
}

interface Observable<T> {
  subscribe(listener: (value: T) => void): () => void
  getSnapshot(): T
}

interface SessionRow {
  projectionValues?: { modelSelection?: unknown }
}

interface SessionListState {
  byId: Record<string, SessionRow | undefined>
}

interface SessionBindingLike {
  session: {
    projections: {
      faceOf(key: string): SessionProjectionFace
    }
  }
}

interface SessionProjectionFace {
  getSnapshot(): unknown
}

interface SessionsService {
  list: Observable<SessionListState>
  binding?(sessionId: string): SessionBindingLike | undefined
  /** 新建 DSH 会话并返回其 id。 */
  create?(opts?: { cwd?: string }): Promise<string>
}

/** 客户端会话导航面（dsh-client-ui-workspace）；旧版宿主缺失时功能降级。 */
interface UiWorkspaceLike {
  openSession(target: string): void
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
  /** 可选（新版宿主）：在指定 Workspace 内创建/复用会话并返回 SessionId；用于把导入落进对应侧边栏分组。 */
  connectWorkspace?(workspaceId: string, options?: Record<string, unknown>): Promise<string>
}

/** 宿主 Workspace 行（dsh-api-workspace-controller WorkspaceView 的宽松投影）。 */
interface WorkspaceViewLike {
  workspaceId?: string
  path?: string
  title?: string
}

/** 客户端 workspaces 服务（IWorkspaces 的宽松投影）；旧版宿主可能缺失。 */
interface WorkspacesLike {
  list: {
    getSnapshot(): { items?: readonly WorkspaceViewLike[] } | readonly WorkspaceViewLike[] | undefined
  }
  /** 注册（或幂等返回）一个目录对应的 Workspace；旧版宿主可能缺失。 */
  create?(input: { path: string }): Promise<WorkspaceViewLike>
}

/** Windows 路径大小写不敏感；客户端环境未必有 process，做存在性守卫。 */
const IS_WIN32 = typeof process !== 'undefined' && process.platform === 'win32'

/** 路径归一化：去首尾空白与尾部分隔符；Windows 下转小写。用于 Workspace 目录匹配。 */
function normalizePath(value: string): string {
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  // 浏览器里 process 可能不存在，不能只靠 IS_WIN32：盘符路径 / UNC 也必须按 Windows 规则比较。
  const windowsPath = IS_WIN32 || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
  return windowsPath ? normalized.toLowerCase() : normalized
}

/** 从宽松快照（数组或 { items }）读取 Workspace 列表。 */
function workspaceItems(snapshot: { items?: readonly WorkspaceViewLike[] } | readonly WorkspaceViewLike[] | undefined): readonly WorkspaceViewLike[] {
  if (Array.isArray(snapshot)) return snapshot as readonly WorkspaceViewLike[]
  if (snapshot !== undefined) {
    const items = (snapshot as { items?: readonly WorkspaceViewLike[] }).items
    return items ?? []
  }
  return []
}

interface ModelGroup {
  id: string
  models?: Array<{ id: string; name?: string }>
}

interface ModelDirectoryStateView {
  current?: { provider: string; model: string } | null
  groups: readonly ModelGroup[]
}

interface ModelSelectionResult {
  ok: boolean
  error?: { code?: string; message?: string }
}

interface ModelDirectoryLike {
  store: ModelDirectoryStore
  load(): Promise<ModelDirectoryStateView>
  select(selection: { provider: string; model: string; reasoningEffort?: string }): Promise<unknown>
}

interface ModelDirectoryStore {
  subscribe(listener: () => void): () => void
  getSnapshot(): ModelDirectoryStateView
}

interface ModelDirectoryResolver {
  directoryFor(sessionId: string): ModelDirectoryLike
}

const wrappedModelDirectories = new WeakMap<object, ModelDirectoryLike>()

interface BridgeClientContext {
  configForms: { get(namespace: string): ConfigFormScope }
  slots: SlotRegistry
  sessions?: SessionsService
  modelDirectories?: ModelDirectoryResolver
  effect(callback: () => (() => void) | void, label?: string): unknown
  inject(deps: string[], callback: (child: BridgeClientContext & {
    sidebarRightTabs?: SidebarTabRegistry
    uiWorkspace?: UiWorkspaceLike
    workspaces?: WorkspacesLike
  }) => void): void
}

interface SidebarTabRegistry {
  register(spec: Record<string, unknown>): unknown
}

interface BackendViewProps {
  sessionId?: string
  useProjection?: (key: string) => unknown
  /** 模型目录服务：徽标要读它才知道「当前生效的模型」是什么。 */
  modelDirectories?: ModelDirectoryResolver
}

interface BackendIdentity {
  key: BackendId
  label: string
  route: string
  tint: string
  border: string
  accent: string
}

/** 控制通道请求（client 写配置，host 轮询执行后写回）。 */
interface ControlPanel {
  request<T = unknown>(action: ControlRequest['action'], args?: ControlRequest['args'], timeoutMs?: number): Promise<T>
}

const DEEPSEEK_PATH = 'M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.494 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.822 2.48 2.914.392.051.625.177.891.672-.802.09-2.155.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c-.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z'
const OMP_PATH = 'M10 14h44v9H43v33h-9V23h-9v22h-9V23H10z'
const OPENCODE_PATH = 'M16 6H8v12h8V6zm4 16H4V2h16v20z'
/** Codex 用 OpenAI 官方标识（simple-icons CC0 路径），不再用字母方块冒充品牌图标。 */
const CODEX_PATH = 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z'

const BACKEND_STYLES: Record<BackendId, { tint: string; border: string; accent: string }> = {
  dsh: { tint: 'color-mix(in srgb, #4D6BFE 10%, transparent)', border: 'color-mix(in srgb, #4D6BFE 26%, transparent)', accent: '#4D6BFE' },
  omp: { tint: 'color-mix(in srgb, #D946EF 11%, transparent)', border: 'color-mix(in srgb, #D946EF 28%, transparent)', accent: '#A21CAF' },
  opencode: { tint: 'color-mix(in srgb, #6366F1 11%, transparent)', border: 'color-mix(in srgb, #6366F1 27%, transparent)', accent: '#6B7CFF' },
  claude: { tint: 'color-mix(in srgb, #D97757 11%, transparent)', border: 'color-mix(in srgb, #D97757 28%, transparent)', accent: '#D97757' },
  kimi: { tint: 'color-mix(in srgb, #4C7DFF 11%, transparent)', border: 'color-mix(in srgb, #4C7DFF 28%, transparent)', accent: '#4C7DFF' },
  codex: { tint: 'color-mix(in srgb, #10A37F 11%, transparent)', border: 'color-mix(in srgb, #10A37F 28%, transparent)', accent: '#10A37F' },
  pi: { tint: 'color-mix(in srgb, #7C3AED 11%, transparent)', border: 'color-mix(in srgb, #7C3AED 28%, transparent)', accent: '#7C3AED' },
  codebuddy: { tint: 'color-mix(in srgb, #0FA3B1 11%, transparent)', border: 'color-mix(in srgb, #0FA3B1 28%, transparent)', accent: '#0FA3B1' },
} as const

const BACKEND_ACRONYMS: Partial<Record<BackendId, string>> = {
  claude: 'CL',
  kimi: 'KI',
  pi: 'PI',
  codebuddy: 'CB',
}

function BackendMark({ backend, size = 16 }: { backend: BackendIdentity['key']; size?: number }) {
  const gradientId = useId().replace(/:/g, '')
  if (backend === 'omp') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" style={{ flex: 'none' }}>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FF5CC8" />
            <stop offset=".5" stopColor="#8B5CF6" />
            <stop offset="1" stopColor="#22D3EE" />
          </linearGradient>
        </defs>
        <path fill={`url(#${gradientId})`} d={OMP_PATH} />
      </svg>
    )
  }
  if (backend === 'opencode') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flex: 'none' }}>
        <path fill="#6B7CFF" fillRule="evenodd" clipRule="evenodd" d={OPENCODE_PATH} />
      </svg>
    )
  }
  if (backend === 'codex') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flex: 'none' }}>
        <path fill="#10A37F" d={CODEX_PATH} />
      </svg>
    )
  }
  const acronym = BACKEND_ACRONYMS[backend]
  if (acronym !== undefined) {
    return (
      <span
        aria-hidden="true"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: size,
          height: size,
          flex: 'none',
          borderRadius: 4,
          background: BACKEND_STYLES[backend].accent,
          color: '#fff',
          fontSize: size >= 16 ? 8 : 7,
          fontWeight: 700,
          lineHeight: 1,
        }}
      >
        {acronym}
      </span>
    )
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flex: 'none' }}>
      <path fill="#4D6BFE" d={DEEPSEEK_PATH} />
    </svg>
  )
}

// 与 host 共用 src/shared/routes.ts 的同一张映射表（含 cli-* 迁移别名），两侧不再各写一份。
function backendKeyOf(provider: string | undefined): BackendIdentity['key'] {
  return backendOfProvider(provider) ?? 'dsh'
}

function backendIdentity(provider: string | undefined): BackendIdentity {
  const key = backendKeyOf(provider)
  return { key, label: BACKEND_LABELS[key], route: provider ?? (key === 'dsh' ? 'DSH Native' : ''), ...BACKEND_STYLES[key] }
}

function readSelection(value: unknown): { provider?: string; model?: string } {
  if (value === null || typeof value !== 'object') return {}
  const record = value as Record<string, unknown>
  return {
    provider: typeof record.provider === 'string' ? record.provider : undefined,
    model: typeof record.model === 'string' ? record.model : undefined,
  }
}

function selectionOf(value: unknown): { provider?: string; model?: string } {
  if (value === null || typeof value !== 'object') return {}
  const record = value as Record<string, unknown>
  if (typeof record.provider === 'string' || typeof record.model === 'string') return readSelection(record)
  const next = readSelection(record.next)
  if (next.provider !== undefined || next.model !== undefined) return next
  return readSelection(record.lastUsed)
}

function BackendBadge(props: BackendViewProps) {
  const projected = selectionOf(props.useProjection?.('modelSelection'))
  const current = useDirectoryCurrent(props.sessionId, props.modelDirectories)
  // 会话还没发过消息时，宿主不会下发 modelSelection 投影；模型位这时用的是宿主默认模型
  // （DSH 的目录就是按 `投影.next ?? 默认模型` 算的）。徽标必须读同一个来源，
  // 否则默认走 OMP 的新会话会显示成 Native，和模型位对不上。
  const selection = current.provider !== undefined ? current : projected
  const backend = backendIdentity(selection.provider)
  return (
    <span
      title={`当前后端：${backend.label}${selection.model === undefined ? '' : ` · 模型：${selection.model}`}。首次发送后固定，需要切换请新建会话。`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        height: 28,
        padding: '0 9px 0 7px',
        border: `1px solid ${backend.border}`,
        borderRadius: 7,
        background: backend.tint,
        color: 'var(--dsw-alias-label-primary, #1f2329)',
        fontSize: 12,
        lineHeight: '18px',
        fontWeight: 500,
        whiteSpace: 'nowrap',
        flex: 'none',
      }}
    >
      <BackendMark backend={backend.key} />
      {backend.label}
    </span>
  )
}

function providerOfSession(row: SessionRow | undefined): string | undefined {
  return selectionOf(row?.projectionValues?.modelSelection).provider
}

/**
 * 模型目录里的「当前生效的选择」——模型位显示的就是它。
 *
 * DSH 的目录按 `投影.next ?? 宿主默认模型` 计算：会话发过消息时是用户选过/用过的，
 * 新会话还没有投影时回落到宿主默认模型。只读会话投影的徽标在新会话里是空的，
 * 会把默认走 OMP 的会话显示成 Native。
 */
function useDirectoryCurrent(
  sessionId: string | undefined,
  modelDirectories: ModelDirectoryResolver | undefined,
): { provider?: string; model?: string } {
  const subscribe = useCallback((listener: () => void) => {
    if (sessionId === undefined || modelDirectories === undefined) return () => {}
    try {
      const directory = modelDirectories.directoryFor(sessionId as never)
      const unsubscribe = directory.store.subscribe(listener)
      void directory.load().catch(() => undefined)
      return unsubscribe
    } catch {
      // 会话尚未建立作用域：没有目录可订阅。
      return () => {}
    }
  }, [sessionId, modelDirectories])
  const getSnapshot = useCallback(() => {
    if (sessionId === undefined || modelDirectories === undefined) return undefined
    try {
      const directory = modelDirectories.directoryFor(sessionId as never)
      return (directory.store.getSnapshot() as { current?: unknown }).current
    } catch {
      return undefined
    }
  }, [sessionId, modelDirectories])
  return selectionOf(useSyncExternalStore(subscribe, getSnapshot, getSnapshot))
}

function sessionProjection(sessions: SessionsService | undefined, sessionId: string): unknown {
  try {
    return sessions?.binding?.(sessionId)?.session.projections.faceOf('modelSelection').getSnapshot()
  } catch {
    return undefined
  }
}

function lastUsedProviderOfValue(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.provider === 'string') return record.provider
  return readSelection(record.lastUsed).provider
}

function lastUsedSelectionOfValue(value: unknown): { provider: string; model: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const direct = readSelection(record)
  if (direct.provider !== undefined && direct.model !== undefined) {
    return { provider: direct.provider, model: direct.model }
  }
  const lastUsed = readSelection(record.lastUsed)
  if (lastUsed.provider !== undefined && lastUsed.model !== undefined) {
    return { provider: lastUsed.provider, model: lastUsed.model }
  }
  return undefined
}

function wrapModelDirectory(
  directory: ModelDirectoryLike,
  sessionId: string,
  sessions: SessionsService | undefined,
): ModelDirectoryLike {
  const cached = wrappedModelDirectories.get(directory as object)
  if (cached !== undefined) return cached
  // A blank session may still choose a backend; once a request has used one,
  // the native picker must only expose that backend's provider group.
  // The wrapper keeps an identity-stable snapshot for useSyncExternalStore.
  const lockedBackend = (): BackendIdentity['key'] | undefined => {
    const provider = lastUsedProviderOfValue(
      sessionProjection(sessions, sessionId)
        ?? sessions?.list.getSnapshot().byId[sessionId]?.projectionValues?.modelSelection,
    )
    return provider === undefined ? undefined : backendKeyOf(provider)
  }
  let cachedInput: ModelDirectoryStateView | undefined
  let cachedLock: BackendIdentity['key'] | undefined
  let cachedOutput: ModelDirectoryStateView | undefined
  const filter = (state: ModelDirectoryStateView): ModelDirectoryStateView => {
    const locked = lockedBackend()
    if (state === cachedInput && locked === cachedLock && cachedOutput !== undefined) return cachedOutput
    const groups = locked === undefined
      ? state.groups
      : state.groups.filter(group => backendKeyOf(group.id) === locked)
    const output = groups.length === state.groups.length ? state : { ...state, groups }
    cachedInput = state
    cachedLock = locked
    cachedOutput = output
    return output
  }
  const store = new Proxy(directory.store, {
    get(target, property) {
      if (property === 'getSnapshot') return () => filter(target.getSnapshot())
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  let repaired = false
  const load = async (): Promise<ModelDirectoryStateView> => {
    const state = await directory.load()
    const locked = lockedBackend()
    if (!repaired && locked !== undefined && state.current != null && backendKeyOf(state.current.provider) !== locked) {
      const restore = lastUsedSelectionOfValue(
        sessionProjection(sessions, sessionId)
          ?? sessions?.list.getSnapshot().byId[sessionId]?.projectionValues?.modelSelection,
      )
      if (restore !== undefined) {
        repaired = true
        await directory.select(restore).catch(() => undefined)
        return filter(await directory.load())
      }
    }
    return filter(state)
  }
  const select = async (selection: { provider: string; model: string; reasoningEffort?: string }): Promise<ModelSelectionResult | undefined> => {
    const locked = lockedBackend()
    if (locked !== undefined && backendKeyOf(selection.provider) !== locked) {
      return {
        ok: false,
        error: {
          code: 'BACKEND_IMMUTABLE',
          message: `本会话已绑定 ${BACKEND_LABELS[locked]}，第一次发送后不能再换后端。需要切换请新建会话。`,
        },
      }
    }
    const first = await directory.select(selection) as ModelSelectionResult | undefined
    if (first === undefined || first.ok || first.error?.code !== 'gateway/internal' || !/Failed to fetch/i.test(first.error.message ?? '')) return first
    // A transient transport fault should not turn a valid model pick into a dead end.
    await new Promise(resolve => setTimeout(resolve, 250))
    return await directory.select(selection) as ModelSelectionResult | undefined
  }
  const wrapped = new Proxy(directory, {
    get(target, property) {
      if (property === 'store') return store
      if (property === 'load') return load
      if (property === 'select') return select
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  wrappedModelDirectories.set(directory as object, wrapped)
  return wrapped
}

function SessionBackendMark({ sessionId, sessions }: { sessionId: string; sessions: SessionsService }) {
  const list = sessions.list
  const provider = useSyncExternalStore(
    useCallback(listener => list.subscribe(listener), [list]),
    () => lastUsedProviderOfValue(sessionProjection(sessions, sessionId))
      ?? providerOfSession(list.getSnapshot().byId[sessionId]),
  )
  if (provider === undefined) return null
  const backend = backendIdentity(provider)
  return (
    <span
      title={`后端：${backend.label}`}
      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, flex: 'none' }}
    >
      <BackendMark backend={backend.key} size={14} />
    </span>
  )
}

function BackendSidebarCard(props: BackendViewProps) {
  const projected = selectionOf(props.useProjection?.('modelSelection'))
  const current = useDirectoryCurrent(props.sessionId, props.modelDirectories)
  // 与输入框旁的徽标同源：新会话没有投影时也要显示宿主默认模型（见 BackendBadge）。
  const selection = current.provider !== undefined ? current : projected
  const backend = backendIdentity(selection.provider)
  return (
    <div style={{ padding: 14, display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <strong style={{ fontSize: 13, color: 'var(--dsw-alias-label-primary, #222)' }}>会话后端</strong>
        <BackendBadge {...props} />
      </div>
      <div style={{ display: 'grid', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary, #666)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <span>后端</span>
          <span style={{ color: 'var(--dsw-alias-label-primary, #222)' }}>{backend.label}</span>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <span>模型</span>
          <span style={{ color: 'var(--dsw-alias-label-primary, #222)', textAlign: 'right', overflowWrap: 'anywhere' }}>{selection.model ?? '未选择'}</span>
        </div>
      </div>
      <p style={{ margin: 0, padding: '8px 10px', borderRadius: 6, background: 'var(--dsw-alias-button-ghost-active-fill, transparent)', color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: 11, lineHeight: '17px' }}>
        首次发送后后端固定；需要更换请新建会话。
      </p>
    </div>
  )
}

function BackendTabTitle() {
  return <span>后端</span>
}

const NAMESPACE = 'tianque-backend-bridge'
const BACKEND_TAB_ID = 'dsh-tianque-backend-bridge.backend'
const BACKEND_TAB_KIND = 'tianque-backend'

// 样式只用宿主确实定义的主题变量（曾用 --dsw-alias-interactive-bg-normal /
// --dsw-alias-bg-layer-1，这两者不存在 → 回落到硬编码浅色底，深色主题下白字压浅底，
// 按钮/输入框看起来是空白的）。
const inputStyle: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '8px 10px',
  border: '1px solid var(--dsw-alias-border-l4, var(--dsw-alias-button-ghost-active-border, currentColor))',
  borderRadius: 'var(--dsw-radius-sm, 6px)',
  background: 'var(--dsw-alias-button-ghost-active-fill, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  fontSize: 13,
}

const labelStyle: CSSProperties = {
  display: 'grid',
  gap: 6,
  color: 'var(--dsw-alias-label-secondary, inherit)',
  fontSize: 12,
}

/** 保存操作条：贴在表单末尾，上方留一条分隔线，避免和下面的致谢混在一起。 */
const actionBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 12,
  marginTop: 12,
  paddingTop: 12,
  borderTop: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.35))',
}

/** 页脚（关于/致谢）：静态说明，放在保存条下面，不进表单流。 */
const footerStyle: CSSProperties = {
  marginTop: 4,
  paddingTop: 10,
  borderTop: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.2))',
}

const buttonStyle: CSSProperties = {
  padding: '8px 16px',
  border: '1px solid var(--dsw-alias-button-ghost-active-border, var(--dsw-alias-border-l3, currentColor))',
  borderRadius: 'var(--dsw-radius-sm, 6px)',
  background: 'var(--dsw-alias-button-ghost-active-fill, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  cursor: 'pointer',
}

const dangerButtonStyle: CSSProperties = {
  ...buttonStyle,
  border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent)',
  color: 'var(--dsw-alias-state-error-primary)',
}

/** 卡片容器：取代纯分隔线的扁平布局——圆角、细边框、淡底，形成分组感。 */
const cardStyle: CSSProperties = {
  display: 'grid',
  gap: 14,
  padding: '16px 18px',
  borderRadius: 12,
  border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.28))',
  background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 4%, transparent)',
}

const cardHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
}

const accentBarStyle = (color: string): CSSProperties => ({
  width: 3,
  height: 14,
  borderRadius: 2,
  background: color,
  flex: 'none',
})

const cardTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 13,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-primary, #222)',
}

const cardHintStyle: CSSProperties = {
  margin: 0,
  fontSize: 11,
  lineHeight: '17px',
  color: 'var(--dsw-alias-label-tertiary, #777)',
}

/** 主操作按钮：实色填充，与幽灵按钮形成视觉层级。 */
const primaryButtonStyle = (accent = '#4D6BFE'): CSSProperties => ({
  padding: '8px 16px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-sm, 6px)',
  background: accent,
  color: '#fff',
  fontWeight: 500,
  cursor: 'pointer',
})

/** 概览统计前的语义色圆点：单卡内区分三块数据，不做整块渐变填充。 */
const statDotStyle = (color: string): CSSProperties => ({
  display: 'inline-block',
  width: 7,
  height: 7,
  borderRadius: 999,
  marginRight: 8,
  verticalAlign: 'middle',
  background: color,
})

/** 概览卡内统计列之间的细分隔线。 */
const statDividerStyle: CSSProperties = {
  borderRight: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.18))',
}

const statNumberStyle: CSSProperties = {
  fontSize: 21,
  lineHeight: '25px',
  fontWeight: 700,
  fontVariantNumeric: 'tabular-nums',
  color: 'var(--dsw-alias-label-primary, #222)',
}

const statLabelStyle: CSSProperties = {
  fontSize: 11,
  letterSpacing: '.02em',
  color: 'var(--dsw-alias-label-tertiary, #777)',
}

/** 悬停/反馈样式走注入样式表：内联 style 写不了伪类。 */
const UI_CSS = `
.tq-row{transition:background .12s ease}
.tq-row:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 5%, transparent)}
.tq-group{transition:background .12s ease}
.tq-group:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 10%, transparent)}
.tq-act{background:none;border:none;padding:2px 6px;border-radius:6px;font-size:11.5px;color:var(--dsw-alias-link);cursor:pointer}
.tq-act:hover{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent)}
.tq-act-active{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);color:var(--dsw-alias-state-business-primary)}
.tq-act-active:hover{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent)}
.tq-act:disabled{opacity:.5;cursor:default}
.tq-act-del{color:var(--dsw-alias-state-error-primary)}
.tq-act-del:hover{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)}
`

/** 会话表格：表头/单元格/分组行的统一样式。 */
const thStyle: CSSProperties = {
  textAlign: 'left',
  fontSize: 10.5,
  letterSpacing: '.06em',
  color: 'var(--dsw-alias-label-tertiary, #777)',
  padding: '8px 10px',
  fontWeight: 600,
  background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 6%, transparent)',
  borderBottom: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.28))',
}

const tdStyle: CSSProperties = {
  padding: '10px 10px',
  borderTop: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.10))',
  verticalAlign: 'middle',
}

const groupRowStyle: CSSProperties = {
  padding: '8px 10px',
  cursor: 'pointer',
  background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 8%, transparent)',
  fontWeight: 600,
  fontSize: 12,
}

const groupCountStyle: CSSProperties = {
  marginLeft: 8,
  padding: '0 7px',
  borderRadius: 8,
  background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 12%, transparent)',
  fontSize: 10.5,
  color: 'var(--dsw-alias-label-secondary, #999)',
}

const badgeStyle: CSSProperties = {
  padding: '1px 7px',
  borderRadius: 8,
  background: 'color-mix(in srgb, #4D6BFE 14%, transparent)',
  color: 'var(--dsw-alias-link)',
  fontSize: 11,
  whiteSpace: 'nowrap',
}

/** 开关控件：取代原生 checkbox；启用时轨道填后端色。 */
function Switch({ checked, accent, label, onToggle }: { checked: boolean; accent: string; label: ReactNode; onToggle: (next: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onToggle(!checked)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 10,
        padding: 0,
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: 13,
        cursor: 'pointer',
        textAlign: 'left',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          position: 'relative',
          width: 34,
          height: 20,
          borderRadius: 10,
          flex: 'none',
          background: checked ? accent : 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 16%, transparent)',
          border: checked ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.4))',
          transition: 'background 0.15s ease',
        }}
      >
        <span
          style={{
            position: 'absolute',
            top: 2,
            left: checked ? 18 : 2,
            width: 14,
            height: 14,
            borderRadius: '50%',
            background: '#fff',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.35)',
            transition: 'left 0.15s ease',
          }}
        />
      </span>
      <span>{label}</span>
    </button>
  )
}

/** host 控制端点端口缓存：命中后复用，连接失败时重新扫描。 */
let controlPort: number | undefined

function controlPorts(): number[] {
  const ports: number[] = []
  if (controlPort !== undefined) ports.push(controlPort)
  for (let offset = 0; offset < CONTROL_PORT_COUNT; offset++) {
    const port = CONTROL_PORT_BASE + offset
    if (port !== controlPort) ports.push(port)
  }
  return ports
}

function makeControlPanel(_scope: ConfigFormScope): ControlPanel {
  let queue: Promise<unknown> = Promise.resolve()
  const request = <T,>(action: ControlRequest['action'], args?: ControlRequest['args'], timeoutMs = 30_000): Promise<T> => {
    const run = async (): Promise<T> => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const payload: ControlRequest = { id, action, ...(args === undefined ? {} : { args }) }
      const body = JSON.stringify(payload)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        let lastError = '未知错误'
        for (const port of controlPorts()) {
          try {
            const res = await fetch(`http://127.0.0.1:${port}/control`, {
              method: 'POST',
              // 自定义头让浏览器必须先发预检：跨站页面的请求在浏览器层就被挡住，
              // 端点也不再依赖单一的 Origin 校验。
              headers: { 'Content-Type': 'application/json', 'X-Dsh-Bridge': '1' },
              body,
              signal: controller.signal,
            })
            if (!res.ok) throw new Error(`插件服务返回 HTTP ${res.status}`)
            const parsed = await res.json() as ControlResponse
            controlPort = port
            if (!parsed.ok) throw new Error(parsed.error ?? '请求失败')
            return parsed.data as T
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            // 只有连接类失败才换端口重试；业务错误直接抛出。
            if (/Failed to fetch|NetworkError|Load failed|aborted|fetch/i.test(message)) {
              lastError = message
              continue
            }
            throw error
          }
        }
        throw new Error(
          `无法连接插件服务：请确认插件已启用；刚更新过的话请稍等片刻再试。（${lastError}）`,
        )
      } finally {
        clearTimeout(timer)
      }
    }
    const chained = queue.then(run, run)
    queue = chained.catch(() => undefined)
    return chained
  }
  return { request }
}

interface ConfirmState {
  title: string
  detail: ReactNode
  confirmLabel: string
  onConfirm: () => Promise<void>
}

function ConfirmDialog({ state, busy, onBusy, onClose }: { state: ConfirmState; busy: boolean; onBusy: (v: boolean) => void; onClose: () => void }) {
  const titleId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)

  // 打开时聚焦「取消」，Esc 关闭；执行中不允许关闭，避免确认动作被中途打断。
  useEffect(() => {
    cancelRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0, 0, 0, 0.45)',
      }}
      onClick={() => { if (!busy) onClose() }}
    >
      <div
        onClick={event => event.stopPropagation()}
        style={{
          width: 380,
          maxWidth: 'calc(100vw - 32px)',
          padding: 18,
          borderRadius: 10,
          border: '1px solid var(--dsw-alias-border-l4, var(--dsw-alias-button-ghost-active-border, currentColor))',
          background: 'var(--dsw-alias-button-elevated-fill, var(--dsw-alias-button-floating-fill, #1f1f1f))',
          boxShadow: '0 12px 40px rgba(0,0,0,0.25)',
          display: 'grid',
          gap: 10,
        }}
      >
        <strong id={titleId} style={{ fontSize: 14, color: 'var(--dsw-alias-label-primary, #222)' }}>{state.title}</strong>
        <div style={{ fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #555)' }}>{state.detail}</div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
          <button ref={cancelRef} type="button" style={buttonStyle} disabled={busy} onClick={onClose}>取消</button>
          <button
            type="button"
            style={dangerButtonStyle}
            disabled={busy}
            onClick={() => {
              onBusy(true)
              void state.onConfirm().finally(() => { onBusy(false); onClose() })
            }}
          >
            {busy ? '执行中…' : state.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

function UpdateCard({ backend, control, onVersion }: { backend: 'omp' | 'opencode' | 'codex'; control: ControlPanel; onVersion?: (version: string | undefined, updateAvailable?: boolean) => void }) {
  const [info, setInfo] = useState<ControlStatus['backends'][string]>()
  const [loading, setLoading] = useState(false)
  const [output, setOutput] = useState('')
  const [error, setError] = useState('')
  const isOmp = backend === 'omp'
  /** OMP 更新选项（update.channel / update.auto）。 */
  const [ompOptions, setOmpOptions] = useState<{ channel?: string; auto?: boolean }>()

  const loadOmpOptions = useCallback(async () => {
    if (!isOmp) return
    try {
      const result = await control.request<ControlOmpConfigResult>('ompConfig', { ompConfig: { op: 'list' } }, 20_000)
      const channel = result.entries?.['update.channel']?.value
      const auto = result.entries?.['update.auto']?.value
      setOmpOptions({
        ...(typeof channel === 'string' ? { channel } : {}),
        ...(typeof auto === 'boolean' ? { auto } : {}),
      })
    } catch {
      // 选项读取失败不阻塞版本信息。
    }
  }, [control, isOmp])

  const saveOmpOption = useCallback(async (key: string, value: unknown) => {
    setError('')
    try {
      await control.request('ompConfig', { ompConfig: { op: 'set', key, value } }, 20_000)
      setOmpOptions(previous => key === 'update.channel'
        ? { ...previous, channel: String(value) }
        : { ...previous, auto: value === true })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [control])

  const check = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const status = await control.request<ControlStatus>('status', { backend })
      setInfo(status.backends[backend])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [backend, control])

  useEffect(() => { void check() }, [check])
  useEffect(() => { void loadOmpOptions() }, [loadOmpOptions])
  useEffect(() => { onVersion?.(info?.version, info?.updateAvailable) }, [info, onVersion])

  const update = useCallback(async () => {
    setLoading(true)
    setError('')
    setOutput('')
    try {
      const result = await control.request<{ ok: boolean; output: string }>('update', { backend }, 600_000)
      setOutput(result.output)
      await check()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [backend, control, check])

  return (
    <section style={cardStyle}>
      <div style={cardHeadStyle}>
        <span style={accentBarStyle('#4D6BFE')} />
        <h3 style={cardTitleStyle}>版本与更新</h3>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, flex: 'none' }}>
          <button type="button" style={buttonStyle} disabled={loading} onClick={() => void check()}>
            {loading ? '检查中…' : '检查更新'}
          </button>
          {info?.packageName === undefined && !isOmp ? null : (
            <button type="button" style={primaryButtonStyle()} disabled={loading} onClick={() => void update()}>
              {loading ? '更新中…' : '执行更新'}
            </button>
          )}
        </span>
      </div>
      <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #555)' }}>
        <span>当前版本 <b style={{ color: 'var(--dsw-alias-label-primary, #222)' }}>{info?.version ?? '—'}</b></span>
        {info?.packageCurrent === undefined ? null : (
          <span>已安装 <b style={{ color: 'var(--dsw-alias-label-primary, #222)' }}>{info.packageCurrent}</b></span>
        )}
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          最新版本 <b style={{ color: 'var(--dsw-alias-label-primary, #222)' }}>{info?.latest ?? '—'}</b>
          {info?.updateAvailable === true ? (
            <span style={{ padding: '1px 6px', borderRadius: 8, background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent)', color: 'var(--dsw-alias-state-success-primary)', fontSize: 11 }}>有新版本</span>
          ) : null}
        </span>
        {info?.packageName !== undefined ? (
          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)', fontFamily: 'var(--dsw-font-mono, monospace)' }}>
            {info.manager ?? 'npm'} update -g {info.packageName}
          </span>
        ) : isOmp ? (
          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)', fontFamily: 'var(--dsw-font-mono, monospace)' }}>
            omp update
          </span>
        ) : null}
      </div>
      {isOmp ? (
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            更新通道
            <select
              style={{ ...inputStyle, width: 'auto', padding: '4px 8px', fontSize: 12 }}
              value={ompOptions?.channel ?? 'stable'}
              onChange={event => void saveOmpOption('update.channel', event.target.value)}
            >
              <option value="stable">stable</option>
              <option value="canary">canary</option>
            </select>
          </label>
          <Switch
            checked={ompOptions?.auto === true}
            accent="#A21CAF"
            label="启动时自动更新"
            onToggle={(next: boolean) => void saveOmpOption('update.auto', next)}
          />
        </div>
      ) : null}
      {info?.error === undefined ? null : (
        <div style={{ color: 'var(--dsw-alias-label-tertiary, #777)', fontSize: 11, overflowWrap: 'anywhere' }}>{info.error}</div>
      )}
      {output === '' ? null : (
        <pre style={{ margin: 0, padding: 10, maxHeight: 220, overflow: 'auto', borderRadius: 6, background: 'var(--dsw-alias-button-ghost-active-fill, transparent)', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: 11, lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{output}</pre>
      )}
      {error === '' ? null : <div role="alert" style={{ color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 }}>{error}</div>}
    </section>
  )
}

const DAY_MS = 24 * 60 * 60 * 1000

/** 列表副标题用的相对时间。 */
function formatRelative(iso: string | undefined): string {
  if (iso === undefined) return ''
  const time = new Date(iso).getTime()
  if (Number.isNaN(time)) return ''
  const diff = Date.now() - time
  if (diff < 60_000) return '刚刚'
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < DAY_MS) return `${Math.floor(diff / (60 * 60_000))} 小时前`
  if (diff < 2 * DAY_MS) return '昨天'
  if (diff < 7 * DAY_MS) return `${Math.floor(diff / DAY_MS)} 天前`
  const date = new Date(time)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return sameYear ? `${month}-${day}` : `${date.getFullYear()}-${month}-${day}`
}

/** 目录名（分组标题）；空目录归到「未指定目录」。 */
function projectName(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return '未指定目录'
  const trimmed = cwd.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  return index < 0 ? trimmed : trimmed.slice(index + 1) || trimmed
}

/** 按工作目录分组，组与组内均按最近活动时间倒序。 */
function groupByProject(entries: ControlSessionEntry[]): Array<{ cwd: string; entries: ControlSessionEntry[] }> {
  const buckets = new Map<string, ControlSessionEntry[]>()
  for (const entry of entries) {
    const key = entry.cwd ?? ''
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [entry])
    else bucket.push(entry)
  }
  const groups = [...buckets.entries()].map(([cwd, items]) => ({
    cwd,
    entries: [...items].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')),
  }))
  groups.sort((a, b) => (b.entries[0]?.updatedAt ?? '').localeCompare(a.entries[0]?.updatedAt ?? ''))
  return groups
}

function SessionPanel({ backend, control, uiWorkspace, workspaces, sessions, modelDirectories, onConfirm, onStats }: {
  backend: 'omp' | 'opencode' | 'codex'
  control: ControlPanel
  uiWorkspace?: UiWorkspaceLike
  workspaces?: WorkspacesLike
  sessions?: SessionsService
  modelDirectories?: ModelDirectoryResolver
  onConfirm: (state: ConfirmState) => void
  onStats?: (count: number, groups: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [list, setList] = useState<ControlSessionList>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  // 正在打开的会话：按钮显示「打开中…」并禁用，避免连点建出多个 DSH 会话。
  const [openingId, setOpeningId] = useState<string>()
  const opening = useRef(false)
  // 分组折叠状态：key 为 cwd，默认展开。
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const groups = useMemo(() => groupByProject(list?.sessions ?? []), [list])
  useEffect(() => {
    if (list !== undefined) onStats?.(list.sessions.length, groups.length)
  }, [list, groups, onStats])

  // 懒加载：展开时才发起查询。
  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const result = await control.request<ControlSessionList>('sessions', { backend }, 60_000)
      setList(result)
      if (result.error !== undefined) setError(result.error)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [backend, control])

  const openEntry = useCallback(async (entry: ControlSessionEntry) => {
    if (opening.current) return
    opening.current = true
    setOpeningId(entry.backendSessionId)
    setError('')
    setNotice('')
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    const createSession = (cwd?: string): Promise<string> => Promise.race([
      sessions!.create!(cwd === undefined ? undefined : { cwd }),
      wait(15_000).then(() => { throw new Error('创建会话超时，请重试') }),
    ])
    try {
      const bound = entry.dshSessionId
      // DSH 里还活着 → 直接跳转；会话引用已释放等失败情况回落为「打开」。
      if (bound !== undefined && uiWorkspace !== undefined && sessions?.list.getSnapshot().byId[bound] !== undefined) {
        try {
          uiWorkspace.openSession(bound)
          return
        } catch {
          // 落到下面的新建流程：同一后端会话重新接管。
        }
      }
      if (sessions?.create === undefined || uiWorkspace === undefined) {
        throw new Error('当前环境不支持该操作')
      }
      console.debug(`[tianque-backend-bridge] openEntry: creating session for ${entry.backendSessionId}`)
      // 优先落进与后端目录匹配的 Workspace：侧边栏按 Workspace 成员关系分组，
      // 命中即把导入的会话直接放进对应分组；没有匹配的目录时直接注册新 Workspace。
      // 注意 connectWorkspace 必须作为对象方法调用（保留 this），解构后调用会丢 this。
      const canConnect = typeof uiWorkspace.connectWorkspace === 'function'
      let workspaceId: string | undefined
      if (entry.cwd !== undefined && workspaces !== undefined && canConnect) {
        try {
          const target = normalizePath(entry.cwd)
          workspaceId = workspaceItems(workspaces.list.getSnapshot())
            .find(item => typeof item.path === 'string' && normalizePath(item.path) === target)?.workspaceId
          if (workspaceId === undefined && typeof workspaces.create === 'function') {
            const created = await workspaces.create({ path: entry.cwd })
            workspaceId = created.workspaceId
            console.debug(`[tianque-backend-bridge] openEntry: created workspace ${workspaceId} for ${entry.cwd}`)
          }
        } catch (reason) {
          console.debug(`[tianque-backend-bridge] openEntry: workspace resolve/create failed: ${reason instanceof Error ? reason.message : String(reason)}`)
          workspaceId = undefined
        }
      }
      const createWithCwdFallback = async (): Promise<string> => {
        try {
          return await createSession(entry.cwd)
        } catch (reason) {
          // 后端记录的目录可能已被删除/不可写：退回宿主默认目录再建一次，不再让「打开」直接失败。
          if (entry.cwd === undefined) throw reason
          console.debug(`[tianque-backend-bridge] openEntry: create with cwd failed, retrying: ${reason instanceof Error ? reason.message : String(reason)}`)
          return await createSession()
        }
      }
      let dshSessionId: string
      if (workspaceId !== undefined && canConnect) {
        try {
          dshSessionId = await Promise.race([
            uiWorkspace.connectWorkspace!(workspaceId),
            wait(15_000).then(() => { throw new Error('创建会话超时，请重试') }),
          ])
          console.debug(`[tianque-backend-bridge] openEntry: connected ${dshSessionId} in workspace ${workspaceId}`)
        } catch (reason) {
          console.debug(`[tianque-backend-bridge] openEntry: connectWorkspace failed: ${reason instanceof Error ? reason.message : String(reason)}`)
          dshSessionId = await createWithCwdFallback()
        }
      } else {
        dshSessionId = await createWithCwdFallback()
      }
      console.debug(`[tianque-backend-bridge] openEntry: created ${dshSessionId}`)
      console.debug('[tianque-backend-bridge] openEntry: prebinding')
      // 预绑定既有后端会话：首轮发送即 resume；host 同时把后端历史写入新会话并回填标题。
      const prebound = await control.request<ControlPrebindResult>('prebind', {
        prebind: {
          dshSessionId,
          backend,
          backendSessionId: entry.backendSessionId,
          ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
          ...(entry.model === undefined ? {} : { model: entry.model }),
          ...(entry.file === undefined ? {} : { file: entry.file }),
          ...(entry.title === undefined || entry.title === '' ? {} : { title: entry.title }),
        },
      })
      if ((prebound.imported ?? 0) > 0) setNotice(`已导入 ${prebound.imported} 条历史消息。`)
      else if (prebound.note !== undefined) setNotice(prebound.note)
      // 绑定关系回写到列表：本行立刻变成「已绑定 / 跳转」，不用刷新也不需要再点一次。
      setList(previous => previous === undefined ? previous : {
        ...previous,
        sessions: previous.sessions.map(item => item.backendSessionId === entry.backendSessionId
          ? { ...item, dshSessionId }
          : item),
      })
      // 会话进入列表后再导航，避免刚创建时引用未就绪。
      for (let attempt = 0; attempt < 5; attempt++) {
        if (sessions.list.getSnapshot().byId[dshSessionId] !== undefined) break
        await wait(200)
      }
      try {
        uiWorkspace.openSession(dshSessionId)
        console.debug(`[tianque-backend-bridge] openEntry: opened ${dshSessionId}`)
      } catch {
        setNotice('已创建并绑定会话，请在左侧会话列表中打开。')
      }
      // 模型目录 scope 要等会话被导航激活后才可解析（此前 directoryFor 抛
      // "ui-model-selection: ... resolved no scope"）。这里在导航后重试，把会话切到
      // 对应后端的模型路由；始终切不过去就明确提示，避免用户以为在跟后端说话。
      let modelReady = false
      for (let attempt = 0; attempt < 10 && !modelReady; attempt++) {
        try {
          const directory = modelDirectories?.directoryFor(dshSessionId)
          if (directory === undefined) {
            await wait(300)
            continue
          }
          const state = await directory.load().catch(() => undefined)
          const group = state?.groups.find(candidate => backendKeyOf(candidate.id) === backend)
          const models = group?.models ?? []
          const model = (entry.model !== undefined && models.some(candidate => candidate.id === entry.model))
            ? entry.model
            : models[0]?.id
          if (group === undefined || model === undefined) break
          await directory.select({ provider: group.id, model })
          modelReady = true
          console.debug(`[tianque-backend-bridge] openEntry: model -> ${group.id}/${model}`)
        } catch {
          // scope 尚未就绪：等待后重试。
          await wait(300)
        }
      }
      if (!modelReady) {
        setNotice(current => [
          current,
          `未能自动切到 ${BACKEND_LABELS[backend]} 模型，请在底部手动选择 ${BACKEND_LABELS[backend]} 下的模型后再发送。`,
        ].filter(text => text !== '').join(' '))
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      console.debug(`[tianque-backend-bridge] openEntry failed: ${message}`)
      setError(message)
    } finally {
      opening.current = false
      setOpeningId(undefined)
    }
  }, [backend, control, modelDirectories, sessions, uiWorkspace, workspaces])

  const deleteEntry = useCallback((entry: ControlSessionEntry) => {
    onConfirm({
      title: `删除 ${BACKEND_LABELS[backend]} 会话`,
      detail: (
        <span>
          将删除会话「{entry.title === '' ? entry.backendSessionId : entry.title}」的后端记录与全部消息历史
          {entry.dshSessionId === undefined ? '。' : '，后端删除成功后将归档对应的 DSH 会话。'}
          此操作不可恢复。
        </span>
      ),
      confirmLabel: '确认删除',
      onConfirm: async () => {
        setError('')
        setNotice('')
        try {
          const result = await control.request<{ backendDeleted: boolean; bindingDeleted: boolean; note?: string }>('delete', {
            backend,
            delete: {
              backend,
              backendSessionId: entry.backendSessionId,
              ...(entry.dshSessionId === undefined ? {} : { dshSessionId: entry.dshSessionId }),
            },
          }, 60_000)
          if (!result.backendDeleted) {
            setError(result.note ?? '后端删除未完成，已保留绑定和 DSH 会话。')
          } else if (entry.dshSessionId !== undefined && result.bindingDeleted) {
            try {
              if (!uiWorkspace) throw new Error('工作区不可用')
              await uiWorkspace.archiveSession(entry.dshSessionId, { stopActivity: true })
              setNotice('已删除后端会话，并归档对应的 DSH 会话。')
            } catch (reason) {
              setError('后端已删除，DSH 归档失败：' + String(reason))
            }
          } else {
            setNotice('已删除后端会话。')
          }
          await load()
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      },
    })
  }, [backend, control, load, onConfirm, uiWorkspace])

  return (
    <section style={cardStyle}>
      <div style={cardHeadStyle}>
        <span style={accentBarStyle(BACKEND_STYLES[backend].accent)} />
        <h3 style={cardTitleStyle}>后端会话</h3>
        <span style={{ marginLeft: 8, fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
          {list === undefined ? '按项目分组 · 打开导入历史' : `共 ${list.sessions.length} 个会话 · ${groups.length} 个项目`}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, flex: 'none' }}>
          {list === undefined ? null : (
            <button type="button" style={buttonStyle} disabled={loading} onClick={() => void load()}>
              {loading ? '刷新中…' : '刷新'}
            </button>
          )}
          <button
            type="button"
            style={buttonStyle}
            disabled={loading}
            onClick={() => {
              const next = !open
              setOpen(next)
              if (next && list === undefined) void load()
            }}
          >
            {open ? '收起' : '展开查询'}
          </button>
        </span>
      </div>
      {open ? (
        <div style={{ display: 'grid', gap: 8 }}>
          {/* 操作反馈放在列表上方：列表变长后不会藏在滚动底部。 */}
          {error === '' ? null : <div role="alert" style={{ color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 }}>{error}</div>}
          {notice === '' ? null : <div role="status" style={{ color: 'var(--dsw-alias-state-success-primary)', fontSize: 12 }}>{notice}</div>}
          {list === undefined || list.sessions.length === 0 ? null : (
            <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
              打开会把该会话最近的历史导入新的 DSH 会话，并沿用后端会话标题。
            </div>
          )}
          {loading && list === undefined ? <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #777)' }}>查询中…</div> : null}
          {list === undefined ? null : list.sessions.length === 0 ? (
            <div style={{ padding: '20px 14px', borderRadius: 10, border: '1px dashed var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.35))', textAlign: 'center', fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
              还没有后端会话。先在后端创建一个，再回来导入。
            </div>
          ) : (
            <div style={{ borderRadius: 10, border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22))', overflow: 'hidden', background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 2%, transparent)' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr>
                    <th style={thStyle}>会话</th>
                    <th style={thStyle}>模型</th>
                    <th style={thStyle}>更新</th>
                    <th style={thStyle}>状态</th>
                    <th style={{ ...thStyle, whiteSpace: 'nowrap' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map(group => {
                    const isCollapsed = collapsed[group.cwd] === true
                    return (
                      <Fragment key={group.cwd === '' ? '\u0000empty' : group.cwd}>
                        <tr>
                          <td
                            colSpan={5}
                            className="tq-group"
                            onClick={() => setCollapsed(prev => ({ ...prev, [group.cwd]: !isCollapsed }))}
                            title={group.cwd === '' ? '未指定目录' : group.cwd}
                            style={groupRowStyle}
                          >
                            <span style={{ marginRight: 6, fontSize: 10, opacity: 0.75 }}>{isCollapsed ? '▸' : '▾'}</span>
                            <b>{projectName(group.cwd)}</b>
                            <span style={groupCountStyle}>{group.entries.length}</span>
                            <span style={{ marginLeft: 10, fontWeight: 400, fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
                              {group.cwd === '' ? '' : group.cwd}
                            </span>
                          </td>
                        </tr>
                        {isCollapsed ? null : group.entries.map(entry => (
                          <tr key={entry.backendSessionId} className="tq-row">
                            <td style={tdStyle}>
                              <span style={{ display: 'inline-flex', verticalAlign: '-2px', marginRight: 8 }}>
                                <BackendMark backend={backend} size={14} />
                              </span>
                              <span
                                title={entry.title === '' ? '未命名会话' : entry.title}
                                style={{ fontWeight: entry.title === '' ? 400 : 600, color: entry.title === '' ? 'var(--dsw-alias-label-tertiary, #777)' : 'var(--dsw-alias-label-primary, inherit)' }}
                              >
                                {entry.title === '' ? '未命名会话' : entry.title}
                              </span>
                              <span style={{ marginLeft: 8, fontSize: 10.5, fontFamily: 'var(--dsw-font-mono, monospace)', color: 'var(--dsw-alias-label-tertiary, #777)' }}>
                                {entry.backendSessionId.slice(0, 8)}
                              </span>
                            </td>
                            <td style={{ ...tdStyle, maxWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary, #999)' }}>
                              {entry.model ?? '—'}
                            </td>
                            <td style={{ ...tdStyle, whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-tertiary, #777)' }}>
                              {formatRelative(entry.updatedAt)}
                            </td>
                            <td style={tdStyle}>
                              {entry.dshSessionId === undefined ? null : (
                                <span title={`已绑定 DSH 会话 ${entry.dshSessionId}`} style={badgeStyle}>已绑定</span>
                              )}
                            </td>
                            <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                              <button
                                type="button"
                                className="tq-act"
                                disabled={openingId !== undefined}
                                onClick={() => void openEntry(entry)}
                              >
                                {openingId === entry.backendSessionId
                                  ? '打开中…'
                                  : entry.dshSessionId !== undefined && sessions?.list.getSnapshot().byId[entry.dshSessionId] !== undefined ? '跳转' : '打开'}
                              </button>
                              <button
                                type="button"
                                className="tq-act tq-act-del"
                                disabled={openingId !== undefined}
                                onClick={() => deleteEntry(entry)}
                              >
                                删除
                              </button>
                            </td>
                          </tr>
                        ))}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}
    </section>
  )
}


type OmpConsoleSection = 'models' | 'roles' | 'capability' | 'advanced'

const OMP_ROLE_LABELS: Record<string, string> = {
  default: '默认',
  smol: '快速',
  slow: '深度思考',
  vision: '视觉',
  plan: '规划',
  commit: '提交信息',
  tiny: '轻量',
  memory: '记忆',
  task: '子任务',
  advisor: '顾问',
  judge: '评审',
  widget: '组件',
}
const OMP_ROLE_ORDER = ['default', 'smol', 'slow', 'vision', 'plan', 'commit', 'tiny', 'memory', 'task', 'advisor', 'judge', 'widget']
const OMP_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']
const OMP_APPROVAL_MODES = ['always-ask', 'always-ask-cached', 'write', 'yolo']

function parseRoleValue(value: string): { model: string; effort: string } {
  const trimmed = value.trim()
  const colon = trimmed.lastIndexOf(':')
  if (colon > trimmed.lastIndexOf('/')) return { model: trimmed.slice(0, colon), effort: trimmed.slice(colon + 1) }
  return { model: trimmed, effort: '' }
}

function composeRoleValue(model: string, effort: string): string {
  const trimmedModel = model.trim()
  if (trimmedModel === '') return ''
  const trimmedEffort = effort.trim()
  return trimmedEffort === '' ? trimmedModel : `${trimmedModel}:${trimmedEffort}`
}

/** 文本/数字配置输入：失焦或回车提交，失败时回滚草稿。 */
function ConfigTextField({ value, type = 'string', placeholder, onCommit, style }: {
  value: unknown
  type?: 'string' | 'number'
  placeholder?: string
  onCommit: (value: unknown) => Promise<boolean> | boolean | void
  style?: CSSProperties
}) {
  const text = value === undefined ? '' : typeof value === 'string' ? value : String(value)
  const [draft, setDraft] = useState(text)
  useEffect(() => { setDraft(text) }, [text])
  const commit = async (): Promise<void> => {
    if (draft === text) return
    let next: unknown = draft
    if (type === 'number') {
      const parsed = Number(draft)
      if (draft.trim() === '' || Number.isNaN(parsed)) {
        setDraft(text)
        return
      }
      next = parsed
    }
    const result = await onCommit(next)
    if (result === false) setDraft(text)
  }
  return (
    <input
      style={{ ...inputStyle, ...style }}
      value={draft}
      onChange={event => setDraft(event.target.value)}
      onBlur={() => { void commit() }}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
      placeholder={placeholder}
    />
  )
}

/**
 * 模型 id → 上下文窗口的 JSON 编辑器。
 *
 * 直接在受控 textarea 里 JSON.parse 会把用户敲到一半的文本弹回去，
 * 所以这里保留本地草稿，校验通过后才写回配置。
 */
function ContextWindowsField({ value, onCommit }: {
  value: Record<string, number> | undefined
  onCommit: (value: Record<string, number>) => void
}) {
  const text = JSON.stringify(value ?? {}, null, 2)
  const [draft, setDraft] = useState(text)
  const [error, setError] = useState('')
  useEffect(() => {
    setDraft(JSON.stringify(value ?? {}, null, 2))
    setError('')
  }, [value])
  const apply = (): void => {
    let parsed: unknown
    try {
      parsed = JSON.parse(draft)
    } catch (reason) {
      setError(`JSON 解析失败：${reason instanceof Error ? reason.message : String(reason)}`)
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError('需要一个 JSON 对象：{"模型 id": 窗口 token 数}')
      return
    }
    const windows: Record<string, number> = {}
    for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
        setError(`「${key}」的上下文窗口必须是正整数`)
        return
      }
      windows[key] = raw
    }
    setError('')
    onCommit(windows)
    setDraft(JSON.stringify(windows, null, 2))
  }
  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <textarea
        style={{ ...inputStyle, minHeight: 64, fontFamily: 'var(--dsw-font-mono, monospace)', fontSize: 12, resize: 'vertical', whiteSpace: 'pre', overflowX: 'auto' }}
        rows={3}
        wrap="off"
        value={draft}
        onChange={event => setDraft(event.target.value)}
        spellCheck={false}
        placeholder={'{"gpt-5-codex": 400000}'}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="tq-act" disabled={draft === text} onClick={apply}>应用</button>
        {error === ''
          ? <span style={cardHintStyle}>ACP 不公布窗口时用它补压缩预算；留空表示不覆盖。</span>
          : <span role="alert" style={{ fontSize: 11, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</span>}
      </div>
    </div>
  )
}

/** 数组/对象配置输入：JSON 文本 + 应用按钮。 */
function ConfigJsonField({ value, onCommit }: {
  value: unknown
  onCommit: (value: unknown) => Promise<boolean> | boolean | void
}) {
  const text = JSON.stringify(value ?? null)
  const [draft, setDraft] = useState(text)
  const [localError, setLocalError] = useState('')
  useEffect(() => {
    setDraft(JSON.stringify(value ?? null))
    setLocalError('')
  }, [value])
  const commit = async (): Promise<void> => {
    if (draft === text) return
    let parsed: unknown
    try {
      parsed = JSON.parse(draft)
    } catch (error) {
      setLocalError(`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    setLocalError('')
    const result = await onCommit(parsed)
    if (result === false) setLocalError('保存失败')
  }
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'start' }}>
        <textarea
          style={{ ...inputStyle, fontFamily: 'var(--dsw-font-mono, monospace)', fontSize: 11, minHeight: 42, resize: 'vertical' }}
          value={draft}
          onChange={event => setDraft(event.target.value)}
        />
        <button type="button" className="tq-act" onClick={() => { void commit() }}>应用</button>
      </div>
      {localError === '' ? null : <span style={{ color: 'var(--dsw-alias-state-error-primary)', fontSize: 11 }}>{localError}</span>}
    </div>
  )
}

/** Provider apiKey 输入（只写不读：留空表示不变）。 */
function ProviderApiKeyField({ hasApiKey, onCommit }: {
  hasApiKey: boolean
  onCommit: (value: string) => Promise<boolean> | boolean | void
}) {
  const [draft, setDraft] = useState('')
  const save = async (): Promise<void> => {
    const value = draft.trim()
    if (value === '') return
    const result = await onCommit(value)
    if (result !== false) setDraft('')
  }
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input
        type="password"
        style={{ ...inputStyle, maxWidth: 240 }}
        value={draft}
        onChange={event => setDraft(event.target.value)}
        placeholder={hasApiKey ? '已设置（留空不变）' : '未设置'}
      />
      <button type="button" className="tq-act" disabled={draft.trim() === ''} onClick={() => { void save() }}>设置</button>
    </div>
  )
}

/** 给 provider 添加模型：模型 id + 可选显示名。 */
function AddProviderModelRow({ onAdd }: {
  onAdd: (id: string, name: string) => Promise<boolean> | boolean | void
}) {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const add = async (): Promise<void> => {
    const modelId = id.trim()
    if (modelId === '') return
    const result = await onAdd(modelId, name.trim())
    if (result !== false) {
      setId('')
      setName('')
    }
  }
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 2 }}>
      <input style={{ ...inputStyle, maxWidth: 170 }} value={id} placeholder="模型 id" onChange={event => setId(event.target.value)} />
      <input style={{ ...inputStyle, maxWidth: 170 }} value={name} placeholder="显示名（可选）" onChange={event => setName(event.target.value)} />
      <button type="button" className="tq-act" disabled={id.trim() === ''} onClick={() => { void add() }}>添加模型</button>
    </div>
  )
}


function BackendTab({ backend, panel, control, settings, onPatch, detection, uiWorkspace, workspaces, sessions, modelDirectories, onConfirm, onVersion, onStats }: {
  backend: 'omp' | 'opencode' | 'codex'
  panel: { read(): Promise<BridgeSettings>; write(value: BridgeSettings): Promise<void> }
  control: ControlPanel
  settings: BridgeSettings
  onPatch: (patch: Partial<BackendSettings>) => void
  detection?: ControlBackendDetection
  uiWorkspace?: UiWorkspaceLike
  workspaces?: WorkspacesLike
  sessions?: SessionsService
  modelDirectories?: ModelDirectoryResolver
  onConfirm: (state: ConfirmState) => void
  onVersion?: (version: string | undefined, updateAvailable?: boolean) => void
  onStats?: (count: number, groups: number) => void
}) {
  const isOmp = backend === 'omp'
  const isCodex = backend === 'codex'
  const entry = settings[backend]
  const backendStyles = BACKEND_STYLES[backend]
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<ControlProbeResult>()
  const runProbe = async (): Promise<void> => {
    setProbing(true)
    setProbeResult(undefined)
    try {
      // 带上表单里尚未保存的草稿：否则改了字段直接点测试，测的还是已保存的旧配置。
      setProbeResult(await control.request<ControlProbeResult>('probe', { backend, draft: settings[backend] }, 30_000))
    } catch (error) {
      setProbeResult({ backend, ok: false, models: 0, elapsedMs: 0, error: error instanceof Error ? error.message : String(error) })
    } finally {
      setProbing(false)
    }
  }
  return (
    <>
      <section style={cardStyle}>
        <div style={cardHeadStyle}>
          <span style={accentBarStyle(backendStyles.accent)} />
          <h3 style={cardTitleStyle}>{BACKEND_LABELS[backend]} 配置</h3>
          <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8, flex: 'none' }}>
            {detection === undefined ? null : (
              <span
                title={detection.blockers.join('；') || (detection.cliPath ?? detection.desktopPath ?? '')}
                style={{
                  padding: '2px 9px', borderRadius: 999, fontSize: 11, whiteSpace: 'nowrap',
                  border: `1px solid ${detection.usable ? backendStyles.accent : 'color-mix(in srgb, var(--dsw-alias-state-warn-label) 45%, transparent)'}`,
                  color: detection.usable ? backendStyles.accent : 'var(--dsw-alias-state-warn-label)',
                  background: detection.usable ? backendStyles.tint : 'color-mix(in srgb, var(--dsw-alias-state-warn-label) 10%, transparent)',
                }}
              >
                {detection.installed
                  ? `已识别 ${detection.kind === 'both' ? '桌面+CLI' : detection.kind === 'desktop' ? '桌面' : 'CLI'}${detection.version === undefined ? '' : ` ${detection.version}`}`
                  : '未识别到安装'}
              </span>
            )}
            <Switch
              checked={entry.enabled}
              accent={backendStyles.accent}
              label="启用后端"
              onToggle={(next: boolean) => onPatch({ enabled: next })}
            />
          </span>
        </div>
        {detection === undefined ? null : (
          <div style={{ display: 'grid', gap: 6 }}>
            {detection.blockers.length === 0 ? null : (
              <div role="alert" style={{ fontSize: 11.5, lineHeight: '17px', color: 'var(--dsw-alias-state-warn-label)' }}>
                {detection.blockers.map(blocker => <div key={blocker}>· {blocker}</div>)}
              </div>
            )}
            {detection.suggested === undefined ? null : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  style={buttonStyle}
                  onClick={() => onPatch({
                    enabled: true,
                    command: detection.suggested!.command,
                    ...(detection.suggested!.args === undefined ? {} : { args: detection.suggested!.args }),
                    ...(detection.suggested!.homeDir === undefined ? {} : { homeDir: detection.suggested!.homeDir }),
                  })}
                >使用检测到的配置并启用</button>
                <span style={cardHintStyle}>
                  {detection.suggested.command}{detection.suggested.args === undefined ? '' : ` ${detection.suggested.args.join(' ')}`}
                  {detection.usable ? '（识别为可用，保存后重载插件生效）' : '（存在阻塞项，先按上面提示处理）'}
                </span>
              </div>
            )}
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px 16px', alignItems: 'start' }}>
          <label style={labelStyle}>可执行文件
            <input style={inputStyle} value={entry.command} onChange={event => onPatch({ command: event.target.value })} />
          </label>
          <label style={labelStyle}>静默超时（毫秒，0 表示关闭）
            <input type="number" min={0} step={1000} style={inputStyle} value={entry.stallTimeoutMs ?? 120000}
              onChange={event => onPatch({ stallTimeoutMs: Math.max(0, Number(event.target.value)) })} />
          </label>
          <label style={labelStyle}>默认工作目录
            <input style={inputStyle} value={entry.cwd} onChange={event => onPatch({ cwd: event.target.value })} />
          </label>
          {isCodex ? (
            <label style={{ ...labelStyle, gridColumn: '1 / -1' }}>启动参数（每行一个，按顺序传给可执行文件）
              <textarea
                style={{ ...inputStyle, minHeight: 64, fontFamily: 'var(--dsw-font-mono, monospace)', fontSize: 12, resize: 'vertical', whiteSpace: 'pre', overflowX: 'auto' }}
                rows={3}
                wrap="off"
                spellCheck={false}
                value={(entry.args ?? []).join('\n')}
                onChange={event => onPatch({ args: event.target.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean) })}
                placeholder={'-y\n@agentclientprotocol/codex-acp@2.16.1'}
              />
            </label>
          ) : null}
          {isOmp ? (
            <>
              <label style={labelStyle}>Config overlay（可选）
                <input style={inputStyle} value={entry.overlayPath ?? ''} onChange={event => onPatch({ overlayPath: event.target.value })} placeholder="留空使用 OMP 原生配置" />
              </label>
              <label style={labelStyle}>会话目录（可选）
                <input style={inputStyle} value={entry.sessionsDir ?? ''} onChange={event => onPatch({ sessionsDir: event.target.value })} placeholder="留空使用默认 ~/.omp/agent/sessions" />
              </label>
            </>
          ) : isCodex ? (
            <label style={labelStyle}>Codex 数据目录（可选）
              <input style={inputStyle} value={entry.homeDir ?? ''} onChange={event => onPatch({ homeDir: event.target.value })} placeholder="留空使用 ~/.codex" />
            </label>
          ) : (
            <label style={labelStyle}>数据目录（可选）
              <input style={inputStyle} value={entry.dataDir ?? ''} onChange={event => onPatch({ dataDir: event.target.value })} placeholder="留空使用默认 ~/.local/share/opencode" />
            </label>
          )}
          <label style={labelStyle}>更新包名
            <input style={inputStyle} value={entry.update.package} onChange={event => onPatch({ update: { ...entry.update, package: event.target.value } })} placeholder={isOmp ? '例如 @oh-my-pi/pi-coding-agent' : isCodex ? '@agentclientprotocol/codex-acp' : '例如 @opencode/cli'} />
            <span style={cardHintStyle}>填写后开放更新检查与执行；留空只显示版本。</span>
          </label>
          <label style={labelStyle}>包管理器
            <select style={inputStyle} value={entry.update.manager} onChange={event => onPatch({ update: { ...entry.update, manager: event.target.value } })}>
              <option value="npm">npm</option>
              <option value="bun">bun</option>
            </select>
          </label>
          {isOmp ? null : (
            <label style={{ ...labelStyle, gridColumn: '1 / -1' }}>上下文窗口覆盖（模型 id → token 数）
              <ContextWindowsField value={entry.contextWindows} onCommit={next => onPatch({ contextWindows: next })} />
            </label>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
          <button type="button" style={buttonStyle} disabled={probing} onClick={() => void runProbe()}>
            {probing ? '自检中…' : '测试连接'}
          </button>
          {probeResult === undefined ? (
            <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
              拉起一次后端并读取模型目录，验证命令、登录与协议是否可用（不发送对话）。
            </span>
          ) : probeResult.ok ? (
            <span role="status" style={{ fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' }}>
              连接正常 · {probeResult.detail ?? `发现 ${probeResult.models} 个模型`} · {probeResult.elapsedMs} ms
              {probeResult.detail === undefined && probeResult.models === 0 ? '（后端未公布模型，请检查登录或配置）' : ''}
            </span>
          ) : (
            <span role="alert" style={{ fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' }}>连接失败：{probeResult.error ?? '未知原因'}</span>
          )}
        </div>
        {isCodex ? (
          <p style={{ ...cardHintStyle, marginTop: 10 }}>
            Codex 通过 ACP 适配器接入：默认 <code>npx -y @agentclientprotocol/codex-acp@2.16.1</code>，
            登录沿用本机 Codex（<code>~/.codex/auth.json</code>）。参数里固定了版本号时，更新包后请同步改这里的版本。
            DSH 的 Plan 映射为 Codex 的 <code>collaboration_mode=plan</code>，思考档位走 <code>reasoning_effort</code>；
            权限沙箱 <code>mode</code>（read-only / workspace-write / agent / agent-full-access）由 Codex 自己决定，
            外部进程不受 DSH sandbox 约束。
          </p>
        ) : null}
      </section>

      {isOmp ? <OmpConsole control={control} /> : null}

      <UpdateCard backend={backend} control={control} onVersion={onVersion} />

      <SessionPanel
        backend={backend}
        control={control}
        uiWorkspace={uiWorkspace}
        workspaces={workspaces}
        sessions={sessions}
        modelDirectories={modelDirectories}
        onConfirm={onConfirm}
        onStats={onStats}
      />
    </>
  )
}

export function ConfigSection({ panel, control, services }: {
  panel: { read(): Promise<BridgeSettings>; write(value: BridgeSettings): Promise<void> }
  control: ControlPanel
  services: { sessions?: SessionsService; modelDirectories?: ModelDirectoryResolver; uiWorkspace?: UiWorkspaceLike; workspaces?: WorkspacesLike }
}) {
  const [settings, setSettings] = useState<BridgeSettings>()
  const [savedSnapshot, setSavedSnapshot] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [tab, setTab] = useState<'omp' | 'opencode' | 'codex' | 'general'>('omp')
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [conflicts, setConflicts] = useState<string[]>([])
  const [enabledBlockers, setEnabledBlockers] = useState<Array<{ id: string; blockers: string[] }>>([])
  const [exporting, setExporting] = useState(false)
  const [detection, setDetection] = useState<Record<string, ControlBackendDetection>>({})
  const [stats, setStats] = useState<{ sessions?: number; groups?: number; version?: string; updateAvailable?: boolean }>({})
  const onStats = useCallback((count: number, groups: number) => {
    setStats(previous => ({ ...previous, sessions: count, groups }))
  }, [])
  const onVersion = useCallback((version: string | undefined, updateAvailable?: boolean) => {
    setStats(previous => ({ ...previous, version, updateAvailable }))
  }, [])

  useEffect(() => {
    let active = true
    void panel.read().then(value => {
      if (active) {
        setSettings(value)
        setSavedSnapshot(JSON.stringify(value))
      }
    }).catch(error => {
      if (active) setMessage(error instanceof Error ? error.message : String(error))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [panel])

  // 安装自动识别：打开面板时扫一次（PATH / npm 全局 / 桌面安装 / 登录状态）。
  useEffect(() => {
    let active = true
    void control.request<ControlDetectResult>('detect', undefined, 30_000)
      .then(report => {
        if (!active) return
        const map: Record<string, ControlBackendDetection> = {}
        for (const item of report.backends) map[item.id] = item
        setDetection(map)
      })
      .catch(() => undefined)
    return () => { active = false }
  }, [control])

  // 轻量冲突探测：路由接管冲突（如 CCGUI 占用 cli-*）只在打开面板时提示一次。
  useEffect(() => {
    let active = true
    void control.request<ControlStatus>('conflicts', undefined, 10_000)
      .then(status => { if (active) setConflicts(status.conflicts) })
      .catch(() => undefined)
    return () => { active = false }
  }, [control])

  // 已启用后端的已知阻塞项（命令不可 spawn / 配置缺 catalog 等）在总览置顶提示，
  // 避免「启用后第一轮才发现不能用」。
  useEffect(() => {
    let active = true
    // settings 每次按键都变：防抖，避免每敲一个字就跑一遍 detect（每个后端都要 spawn --version）。
    const timer = setTimeout(() => {
      void control.request<ControlDetectResult>('detect', undefined, 30_000)
        .then(result => {
          if (!active || settings === undefined) return
          setEnabledBlockers(result.backends
            .filter(backend => settings[backend.id as 'omp' | 'opencode' | 'codex']?.enabled === true && backend.blockers.length > 0)
            .map(backend => ({ id: backend.id, blockers: backend.blockers })))
        })
        .catch(() => undefined)
    }, 600)
    return () => { active = false; clearTimeout(timer) }
  }, [control, settings])

  const update = (patch: Partial<BridgeSettings>): void => {
    setMessage('')
    setSettings(previous => previous === undefined ? previous : { ...previous, ...patch })
  }

  const updateBackend = (backend: 'omp' | 'opencode' | 'codex') => (patch: Partial<BackendSettings>): void => {
    setMessage('')
    setSettings(previous => previous === undefined ? previous : {
      ...previous,
      [backend]: { ...previous[backend], ...patch },
    })
  }

  /** 导出诊断 JSON：用户遇到「会话执行报错」时可以直接下载贴给维护者。 */
  const exportDiagnostics = async (): Promise<void> => {
    if (exporting) return
    setExporting(true)
    setMessage('')
    try {
      const bundle = await control.request<ControlDiagnosticsResult>('diagnostics', undefined, 30_000)
      const blob = new Blob([bundle.json], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = bundle.filename
      anchor.click()
      URL.revokeObjectURL(url)
      setMessage(`已导出 ${bundle.filename}`)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setExporting(false)
    }
  }

  const save = async (): Promise<void> => {
    if (settings === undefined) return
    setSaving(true)
    setMessage('')
    try {
      await panel.write(settings)
      setSavedSnapshot(JSON.stringify(settings))
      setMessage('已保存')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <p style={{ color: 'var(--dsw-alias-label-secondary, #555)' }}>加载中…</p>
  if (settings === undefined) return <p role="alert">{message || '配置不可用'}</p>

  const dirty = JSON.stringify(settings) !== savedSnapshot
  const enabledBackends = (['omp', 'opencode', 'codex'] as const).filter(key => settings[key].enabled)

  const tabs: Array<{ key: typeof tab; label: string }> = [
    { key: 'omp', label: 'OMP' },
    { key: 'opencode', label: 'OpenCode' },
    { key: 'codex', label: 'Codex' },
    { key: 'general', label: '通用' },
  ]

  return (
    <div style={{ display: 'grid', gap: 14, maxWidth: 760 }}>
      <style>{UI_CSS}</style>
      <section style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 14, color: 'var(--dsw-alias-label-primary, #222)' }}>天阙后端桥接</strong>
          <span style={{ padding: '1px 7px', borderRadius: 8, background: 'color-mix(in srgb, #4D6BFE 14%, transparent)', color: 'var(--dsw-alias-link)', fontSize: 11, fontWeight: 600 }}>v{PLUGIN_VERSION}</span>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, flex: 'none' }}>
            {(['omp', 'opencode', 'codex'] as const).map(key => (
              <span
                key={key}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '4px 9px',
                  borderRadius: 8,
                  border: `1px solid ${BACKEND_STYLES[key].border}`,
                  background: settings[key].enabled ? BACKEND_STYLES[key].tint : 'transparent',
                  color: settings[key].enabled ? 'var(--dsw-alias-label-primary, inherit)' : 'var(--dsw-alias-label-tertiary, #888)',
                  fontSize: 12,
                  whiteSpace: 'nowrap',
                }}
              >
                <BackendMark backend={key} size={13} />
                {settings[key].enabled ? BACKEND_LABELS[key] : `${BACKEND_LABELS[key]} · 未启用`}
                {detection[key]?.installed === true ? ` · ${detection[key].kind === 'both' ? '桌面+CLI' : detection[key].kind === 'desktop' ? '桌面' : 'CLI'}` : ''}
              </span>
            ))}
          </span>
        </div>
        <p style={{ margin: 0, color: 'var(--dsw-alias-label-secondary, #555)', fontSize: 12, lineHeight: '18px' }}>
          新建会话时选择后端，首次发送后固定；DSH 原生界面、权限与统计保持不变。启用或修改命令后需重载插件 / 重启 DSH 才会注册新后端。
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', borderTop: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.18))', paddingTop: 12 }}>
          <div style={{ display: 'grid', gap: 4, paddingRight: 18, ...statDividerStyle }}>
            <b style={statNumberStyle}>
              <span style={statDotStyle('#4D6BFE')} />
              {enabledBackends.length} / 3
            </b>
            <span style={statLabelStyle}>
              已启用后端{enabledBackends.length === 0 ? '' : `（${enabledBackends.map(key => BACKEND_LABELS[key]).join('、')}）`}
            </span>
          </div>
          <div style={{ display: 'grid', gap: 4, padding: '0 18px', ...statDividerStyle }}>
            <b style={statNumberStyle}>
              <span style={statDotStyle('#8B5CF6')} />
              {stats.sessions ?? '—'}
            </b>
            <span style={statLabelStyle}>后端会话{stats.groups === undefined ? '' : ` · ${stats.groups} 个项目`}</span>
          </div>
          <div style={{ display: 'grid', gap: 4, paddingLeft: 18 }}>
            <b style={statNumberStyle}>
              <span style={statDotStyle(BACKEND_STYLES[tab === 'opencode' ? 'opencode' : tab === 'codex' ? 'codex' : 'omp'].accent)} />
              {tab !== 'general' && !settings[tab].enabled ? '未启用' : (stats.version ?? '—')}
            </b>
            <span style={statLabelStyle}>
               {BACKEND_LABELS[tab === 'opencode' ? 'opencode' : tab === 'codex' ? 'codex' : 'omp']} 当前版本
              {stats.updateAvailable === true ? (
                <span style={{ padding: '1px 6px', borderRadius: 8, background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent)', color: 'var(--dsw-alias-state-success-primary)', fontSize: 11, fontWeight: 600, marginLeft: 6 }}>有新版本</span>
              ) : null}
              {tab !== 'general' && !settings[tab].enabled ? (
                <span style={{ marginLeft: 6, color: 'var(--dsw-alias-label-tertiary, #777)' }}>启用保存后重载插件生效</span>
              ) : null}
            </span>
          </div>
        </div>
      </section>

      {enabledBlockers.length === 0 ? null : (
        <div role="alert" style={{ padding: '10px 12px', borderRadius: 7, border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-label) 40%, transparent)', background: 'color-mix(in srgb, var(--dsw-alias-state-warn-label) 10%, transparent)', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-primary, inherit)' }}>
          已启用后端存在阻塞项：{enabledBlockers.map(entry => `${BACKEND_LABELS[entry.id as BackendId]}（${entry.blockers.join('；')}）`).join('；')}。请先处理后再使用，否则对话会失败。
        </div>
      )}

      {conflicts.length === 0 ? null : (
        <div role="alert" style={{ padding: '10px 12px', borderRadius: 7, border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-label) 40%, transparent)', background: 'color-mix(in srgb, var(--dsw-alias-state-warn-label) 10%, transparent)', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-primary, inherit)' }}>
          检测到插件冲突：{conflicts.join('、')} 已被其他插件占用。请禁用冲突插件后重启，旧会话才能由本插件接管。
        </div>
      )}

      <div
        role="tablist"
        aria-label="Agent后端配置"
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const index = tabs.findIndex(item => item.key === tab)
          const offset = event.key === 'ArrowRight' ? 1 : -1
          const next = tabs[(index + offset + tabs.length) % tabs.length]
          if (next === undefined) return
          setTab(next.key)
          requestAnimationFrame(() => document.getElementById(`tianque-backend-tab-${next.key}`)?.focus())
        }}
        style={{ display: 'flex', gap: 4, padding: 4, borderRadius: 10, border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.25))', background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 6%, transparent)', alignSelf: 'start' }}
      >
        {tabs.map(item => (
          <button
            key={item.key}
            id={`tianque-backend-tab-${item.key}`}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            aria-controls="tianque-backend-panel"
            tabIndex={tab === item.key ? 0 : -1}
            onClick={() => setTab(item.key)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
              padding: '7px 14px',
              border: 'none',
              borderRadius: 7,
              background: tab === item.key ? 'var(--dsw-alias-button-elevated-fill, #fff)' : 'transparent',
              color: tab === item.key ? 'var(--dsw-alias-label-primary, #222)' : 'var(--dsw-alias-label-secondary, #666)',
              fontSize: 13,
              fontWeight: tab === item.key ? 600 : 400,
              cursor: 'pointer',
              boxShadow: tab === item.key ? '0 1px 4px rgba(0, 0, 0, 0.15)' : 'none',
            }}
          >
            <BackendMark backend={item.key === 'general' ? 'dsh' : item.key} size={14} />
            {item.label}
          </button>
        ))}
      </div>

      <div
        role="tabpanel"
        id="tianque-backend-panel"
        aria-labelledby={`tianque-backend-tab-${tab}`}
        style={{ display: 'grid', gap: 8 }}
      >
        {tab === 'omp' ? (
          <BackendTab
            backend="omp"
            panel={panel}
            control={control}
            settings={settings}
            onPatch={updateBackend('omp')}
            detection={detection.omp}
            uiWorkspace={services.uiWorkspace}
            workspaces={services.workspaces}
            sessions={services.sessions}
            modelDirectories={services.modelDirectories}
            onConfirm={setConfirm}
            onVersion={onVersion}
            onStats={onStats}
          />
        ) : null}
        {tab === 'opencode' ? (
          <BackendTab
            backend="opencode"
            panel={panel}
            control={control}
            settings={settings}
            onPatch={updateBackend('opencode')}
            detection={detection.opencode}
            uiWorkspace={services.uiWorkspace}
            workspaces={services.workspaces}
            sessions={services.sessions}
            modelDirectories={services.modelDirectories}
            onConfirm={setConfirm}
            onVersion={onVersion}
            onStats={onStats}
          />
        ) : null}
        {tab === 'codex' ? (
          <BackendTab
            backend="codex"
            panel={panel}
            control={control}
            settings={settings}
            onPatch={updateBackend('codex')}
            detection={detection.codex}
            uiWorkspace={services.uiWorkspace}
            workspaces={services.workspaces}
            sessions={services.sessions}
            modelDirectories={services.modelDirectories}
            onConfirm={setConfirm}
            onVersion={onVersion}
            onStats={onStats}
          />
        ) : null}
        {tab === 'general' ? (
          <>
            <section style={cardStyle}>
              <div style={cardHeadStyle}>
                <span style={accentBarStyle('#4D6BFE')} />
                <h3 style={cardTitleStyle}>诊断</h3>
              </div>
              <p style={cardHintStyle}>
                遇到会话异常时导出诊断信息：版本、配置（敏感字段已隐藏）、模型档位与会话状态，便于快速定位问题。
              </p>
              <div>
                <button type="button" style={primaryButtonStyle()} disabled={exporting} onClick={() => void exportDiagnostics()}>{exporting ? '导出中…' : '导出诊断日志'}</button>
              </div>
            </section>
            <section style={cardStyle}>
              <div style={cardHeadStyle}>
                <span style={accentBarStyle('#4D6BFE')} />
                <h3 style={cardTitleStyle}>DSH 工具</h3>
              </div>
              <Switch
                checked={settings.tools.enabled}
                accent="#4D6BFE"
                label="允许外部后端调用 DSH 工具"
                onToggle={(next: boolean) => update({ tools: { ...settings.tools, enabled: next } })}
              />
              <div style={{ display: 'grid', gap: 14 }}>
                <label style={labelStyle}>允许的工具（逗号分隔）
                  <input style={inputStyle} value={settings.tools.allow.join(', ')} onChange={event => update({ tools: { ...settings.tools, allow: event.target.value.split(',').map(item => item.trim()).filter(Boolean) } })} placeholder="skill, read, grep, glob" />
                </label>
              </div>
              <p style={cardHintStyle}>
                开启后，外部后端可以调用上面列出的 DSH 工具；工具执行仍受 DSH 权限与沙箱限制。
              </p>
            </section>
          </>
        ) : null}
      </div>

      <div style={actionBarStyle}>
        <button type="button" style={primaryButtonStyle()} disabled={saving || !dirty} onClick={() => void save()}>{saving ? '保存中…' : '保存'}</button>
        <span role="status" style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, #555)' }}>
          {message !== '' ? message : dirty ? '有未保存的修改' : ''}
        </span>
      </div>

      {/* 静态说明只放在「通用」页，避免每个 Tab 都重复出现；位置仍在保存条下方。 */}
      {tab === 'general' ? (
        <details style={footerStyle}>
          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #555)' }}>关于与致谢</summary>
          <p style={{ margin: '8px 0 0', color: 'var(--dsw-alias-label-tertiary, #777)', fontSize: 11, lineHeight: '17px' }}>
            版本 v{PLUGIN_VERSION}。感谢 DeepSeek Harness、Oh My Pi、OpenCode，以及 dsh-ccgui、dsh-acp-adapter、dsh-pi-agent 等项目提供的参考与兼容支持。
          </p>
          <p style={{ margin: '6px 0 0', color: 'var(--dsw-alias-label-tertiary, #777)', fontSize: 11, lineHeight: '17px' }}>
            与 CCGUI 等插件不共存：检测到冲突时会在顶部提示，禁用冲突插件后重启即可。
          </p>
        </details>
      ) : null}

      {confirm === undefined ? null : (
        <ConfirmDialog state={confirm} busy={confirmBusy} onBusy={setConfirmBusy} onClose={() => setConfirm(undefined)} />
      )}
    </div>
  )
}

export const inject = ['slots', 'configForms', 'sessions', 'modelDirectories'] as const

export function apply(ctx: Context): void {
  const bridge = ctx as unknown as BridgeClientContext
  const scope = bridge.configForms.get(NAMESPACE)
  const control = makeControlPanel(scope)
  const panel = {
    read: async (): Promise<BridgeSettings> => {
      const snapshot = scope.getSnapshot()
      if (snapshot.value === undefined) throw new Error(snapshot.status === 'ready' ? '配置为空' : '配置尚未就绪')
      return snapshot.value
    },
    write: async (value: BridgeSettings): Promise<void> => {
      const snapshot = scope.getSnapshot()
      await scope.mutate([
        { op: 'set', path: ['omp', 'enabled'], value: value.omp.enabled },
        { op: 'set', path: ['omp', 'command'], value: value.omp.command },
        { op: 'set', path: ['omp', 'cwd'], value: value.omp.cwd },
        { op: 'set', path: ['omp', 'stallTimeoutMs'], value: value.omp.stallTimeoutMs ?? 120000 },
        { op: 'set', path: ['omp', 'overlayPath'], value: value.omp.overlayPath },
        { op: 'set', path: ['omp', 'sessionsDir'], value: value.omp.sessionsDir },
        { op: 'set', path: ['omp', 'update'], value: value.omp.update },
        { op: 'set', path: ['opencode', 'enabled'], value: value.opencode.enabled },
        { op: 'set', path: ['opencode', 'command'], value: value.opencode.command },
        { op: 'set', path: ['opencode', 'cwd'], value: value.opencode.cwd },
        { op: 'set', path: ['opencode', 'stallTimeoutMs'], value: value.opencode.stallTimeoutMs ?? 120000 },
        { op: 'set', path: ['opencode', 'dataDir'], value: value.opencode.dataDir },
        { op: 'set', path: ['opencode', 'contextWindows'], value: value.opencode.contextWindows ?? {} },
        { op: 'set', path: ['opencode', 'update'], value: value.opencode.update },
        { op: 'set', path: ['codex', 'enabled'], value: value.codex.enabled },
        { op: 'set', path: ['codex', 'command'], value: value.codex.command },
        { op: 'set', path: ['codex', 'args'], value: value.codex.args ?? [] },
        { op: 'set', path: ['codex', 'cwd'], value: value.codex.cwd },
        { op: 'set', path: ['codex', 'stallTimeoutMs'], value: value.codex.stallTimeoutMs ?? 120000 },
        { op: 'set', path: ['codex', 'homeDir'], value: value.codex.homeDir ?? '' },
        { op: 'set', path: ['codex', 'contextWindows'], value: value.codex.contextWindows ?? {} },
        { op: 'set', path: ['codex', 'update'], value: value.codex.update },
        { op: 'set', path: ['tools', 'enabled'], value: value.tools.enabled },
        { op: 'set', path: ['tools', 'allow'], value: value.tools.allow },
      ], snapshot.revision)
    },
  }
  const services: { sessions?: SessionsService; modelDirectories?: ModelDirectoryResolver; uiWorkspace?: UiWorkspaceLike; workspaces?: WorkspacesLike } = {
    sessions: bridge.sessions,
    modelDirectories: bridge.modelDirectories,
  }

  bridge.slots.inject('plugins.bundle.config', () => bridge.slots.register({
    name: 'plugins.bundle.config',
    key: 'dsh-tianque-backend-bridge',
    inject: () => ({ panel, control, services }),
  }, ConfigSection))

  bridge.slots.inject('settings.section', () => bridge.slots.register({
    name: 'settings.section',
    id: 'tianque-backend-bridge',
    order: 50,
    label: () => 'Agent后端配置',
    inject: () => ({ panel, control, services }),
  }, ConfigSection))

  const sessions = bridge.sessions
  const modelDirectories = bridge.modelDirectories

  bridge.slots.inject('conversation.session.header.utilities', () => bridge.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'tianque-backend-badge',
    order: 60,
    inject: () => ({ modelDirectories }),
  }, BackendBadge))

  bridge.slots.inject('conversation.input.left', () => bridge.slots.register({
    name: 'conversation.input.left',
    id: 'tianque-backend-badge-input',
    order: 80,
    inject: () => ({ modelDirectories }),
  }, BackendBadge))

  if (sessions !== undefined) {
    bridge.slots.inject('sidebar.session.row.leading', () => bridge.slots.register({
      name: 'sidebar.session.row.leading',
      id: 'tianque-backend-session-mark',
      order: 20,
      inject: () => ({ sessions }),
    }, SessionBackendMark))
  }

  if (modelDirectories !== undefined) {
    const original = modelDirectories.directoryFor
    const patched = (sessionId: string) =>
      wrapModelDirectory(original.call(modelDirectories, sessionId), sessionId, sessions)
    modelDirectories.directoryFor = patched
    bridge.effect(() => () => {
      if (modelDirectories.directoryFor === patched) modelDirectories.directoryFor = original
    }, 'tianque-backend-bridge: model directory lock')
  }

  // uiWorkspace 是可选依赖（旧版宿主可能缺失）：拿到后补进 services 引用。
  bridge.inject(['uiWorkspace'], child => {
    services.uiWorkspace = child.uiWorkspace
  })

  // workspaces 同为可选依赖：用于把后端会话导入落进匹配的侧边栏 Workspace 分组。
  bridge.inject(['workspaces'], child => {
    services.workspaces = child.workspaces
  })

  bridge.inject(['sidebarRightTabs', 'slots'], child => {
    const tabs = child.sidebarRightTabs
    if (tabs === undefined) return
    child.effect(() => {
      tabs.register({
        id: BACKEND_TAB_ID,
        kind: BACKEND_TAB_KIND,
        title: () => '后端',
        guide: [{ id: 'open', order: 60, title: () => '后端', description: () => '查看当前会话使用的底层 Agent 与模型' }],
      })
    }, 'tianque-backend-bridge: backend tab type')
    child.slots.inject('sidebar.right.pane.tab', () => child.slots.register({
      name: 'sidebar.right.pane.tab',
      key: BACKEND_TAB_ID,
      inject: (sessionId: string) => ({ sessionId, modelDirectories }),
    }, BackendSidebarCard))
    child.slots.inject('sidebar.right.pane.tab.title', () => child.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: BACKEND_TAB_ID,
    }, BackendTabTitle))
  })
}
