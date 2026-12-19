import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { BACKEND_LABELS, backendOfProvider, type BackendId } from '../shared/routes.js'
import { CONTROL_PORT_BASE, CONTROL_PORT_COUNT } from '../shared/control.js'
import type { ControlDiagnosticsResult, ControlOmpConfigEntry, ControlOmpConfigResult, ControlOmpModelInfo, ControlOmpProviderInfo, ControlOmpProvidersArgs, ControlOmpProvidersResult, ControlOmpUpstreamProvider, ControlPrebindResult, ControlRequest, ControlResponse, ControlSessionEntry, ControlSessionList, ControlStatus } from '../shared/control.js'

declare const __PLUGIN_VERSION__: string

const PLUGIN_VERSION = typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : 'dev'

interface UpdateMapping {
  manager: string
  package: string
}

/** 后端配置的 UI 视图：两个后端共用形状，各自的专属字段互为空。 */
interface BackendSettings {
  enabled: boolean
  command: string
  cwd: string
  overlayPath?: string
  sessionsDir?: string
  dataDir?: string
  update: UpdateMapping
}

interface BridgeSettings {
  omp: BackendSettings
  opencode: BackendSettings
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
}

/** Windows 路径大小写不敏感；客户端环境未必有 process，做存在性守卫。 */
const IS_WIN32 = typeof process !== 'undefined' && process.platform === 'win32'

/** 路径归一化：去首尾空白与尾部分隔符；Windows 下转小写。用于 Workspace 目录匹配。 */
function normalizePath(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, '')
  return IS_WIN32 ? trimmed.toLowerCase() : trimmed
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
  codex: 'CX',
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
  const selection = selectionOf(props.useProjection?.('modelSelection'))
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
  const selection = selectionOf(props.useProjection?.('modelSelection'))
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
  border: '1px solid color-mix(in srgb, #e5484d 55%, transparent)',
  color: '#e5484d',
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
.tq-act{background:none;border:none;padding:2px 6px;border-radius:6px;font-size:11.5px;color:#7C9AFF;cursor:pointer}
.tq-act:hover{background:color-mix(in srgb, #4D6BFE 12%, transparent)}
.tq-act-active{background:color-mix(in srgb, #D946EF 16%, transparent);color:#E879F9}
.tq-act-active:hover{background:color-mix(in srgb, #D946EF 20%, transparent)}
.tq-act:disabled{opacity:.5;cursor:default}
.tq-act-del{color:#e57373}
.tq-act-del:hover{background:color-mix(in srgb, #e5484d 12%, transparent)}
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
  color: '#7C9AFF',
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

function UpdateCard({ backend, control, onVersion }: { backend: 'omp' | 'opencode'; control: ControlPanel; onVersion?: (version: string | undefined) => void }) {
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
  useEffect(() => { onVersion?.(info?.version) }, [info, onVersion])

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
            <span style={{ padding: '1px 6px', borderRadius: 8, background: 'color-mix(in srgb, #16a34a 14%, transparent)', color: '#16a34a', fontSize: 11 }}>有新版本</span>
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
      {error === '' ? null : <div role="alert" style={{ color: '#e5484d', fontSize: 12 }}>{error}</div>}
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
  backend: 'omp' | 'opencode'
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
      // 命中即把导入的会话直接放进对应分组；找不到或失败时沿用原创建路径。
      const connect = uiWorkspace.connectWorkspace
      let workspaceId: string | undefined
      if (entry.cwd !== undefined && workspaces !== undefined && connect !== undefined) {
        try {
          const target = normalizePath(entry.cwd)
          workspaceId = workspaceItems(workspaces.list.getSnapshot())
            .find(item => typeof item.path === 'string' && normalizePath(item.path) === target)?.workspaceId
        } catch {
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
      if (workspaceId !== undefined && connect !== undefined) {
        try {
          dshSessionId = await Promise.race([
            connect(workspaceId),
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
          {entry.dshSessionId === undefined ? '。' : '，并把对应的 DSH 会话一并删除（含消息历史）。'}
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
          if (entry.dshSessionId !== undefined) {
            await uiWorkspace?.archiveSession(entry.dshSessionId, { stopActivity: true }).catch(() => undefined)
          }
          setNotice(result.backendDeleted
            ? (entry.dshSessionId === undefined ? '已删除后端会话。' : '已删除后端会话，并归档了对应的 DSH 会话。')
            : `后端删除未完成${result.note === undefined ? '' : `：${result.note}`}`)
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
          {error === '' ? null : <div role="alert" style={{ color: '#e5484d', fontSize: 12 }}>{error}</div>}
          {notice === '' ? null : <div role="status" style={{ color: '#16a34a', fontSize: 12 }}>{notice}</div>}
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
      {localError === '' ? null : <span style={{ color: '#e5484d', fontSize: 11 }}>{localError}</span>}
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

/** OMP 控制台：模型列表 / 角色 / 能力（computer use 等）/ 高级（全部配置键）。 */
function OmpConsole({ control }: { control: ControlPanel }) {
  const [entries, setEntries] = useState<Record<string, ControlOmpConfigEntry>>()
  const [models, setModels] = useState<ControlOmpModelInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [section, setSection] = useState<OmpConsoleSection>('models')
  const [enabledDraft, setEnabledDraft] = useState<string[]>([])
  const [roleDraft, setRoleDraft] = useState<Record<string, string>>({})
  const [providers, setProviders] = useState<ControlOmpProviderInfo[]>()
  const [presetName, setPresetName] = useState('')
  const [modelQuery, setModelQuery] = useState('')
  const [upstream, setUpstream] = useState<Record<string, ControlOmpUpstreamProvider>>()
  const [upstreamBusy, setUpstreamBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [config, modelResult, providerResult] = await Promise.all([
        control.request<ControlOmpConfigResult>('ompConfig', { ompConfig: { op: 'list' } }, 30_000),
        control.request<ControlOmpConfigResult>('ompConfig', { ompConfig: { op: 'models' } }, 30_000).catch(() => undefined),
        control.request<ControlOmpProvidersResult>('ompProviders', { ompProviders: { op: 'list' } }, 30_000).catch(() => undefined),
      ])
      const nextEntries = config.entries ?? {}
      setEntries(nextEntries)
      setModels(modelResult?.models ?? [])
      setProviders(providerResult?.providers ?? [])
      setEnabledDraft(Array.isArray(nextEntries.enabledModels?.value) ? [...(nextEntries.enabledModels.value as string[])] : [])
      const roles = nextEntries.modelRoles?.value
      setRoleDraft(roles !== null && typeof roles === 'object' ? { ...(roles as Record<string, string>) } : {})
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [control])

  useEffect(() => { void load() }, [load])

  const apply = useCallback(async (key: string, value: unknown): Promise<boolean> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await control.request('ompConfig', { ompConfig: { op: 'set', key, value } }, 30_000)
      setEntries(previous => previous === undefined ? previous : { ...previous, [key]: { ...previous[key], value } })
      setNotice(`已保存 ${key}`)
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally {
      setBusy(false)
    }
  }, [control])

  const toggleModel = (id: string): void => {
    setEnabledDraft(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id])
  }

  const saveModels = async (): Promise<void> => {
    await apply('enabledModels', enabledDraft)
  }

  const saveRoles = async (): Promise<void> => {
    const next: Record<string, string> = {}
    for (const role of Object.keys(roleDraft)) {
      const value = roleDraft[role]?.trim() ?? ''
      if (value !== '') next[role] = value
    }
    await apply('modelRoles', next)
  }

  const providerCall = useCallback(async (args: ControlOmpProvidersArgs): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await control.request<ControlOmpProvidersResult>('ompProviders', { ompProviders: args }, 30_000)
      const refreshed = await control.request<ControlOmpProvidersResult>('ompProviders', { ompProviders: { op: 'list' } }, 30_000)
      setProviders(refreshed.providers ?? [])
      setNotice('已保存 models.yml')
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally {
      setBusy(false)
    }
  }, [busy, control])

  const fetchUpstream = useCallback(async (): Promise<void> => {
    if (upstreamBusy) return
    setUpstreamBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await control.request<ControlOmpProvidersResult>('ompProviders', { ompProviders: { op: 'upstream' } }, 60_000)
      const map: Record<string, ControlOmpUpstreamProvider> = {}
      for (const item of result.upstream ?? []) map[item.id] = item
      setUpstream(map)
      setNotice('已拉取上游模型列表')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setUpstreamBusy(false)
    }
  }, [control, upstreamBusy])

  const addUpstreamModel = useCallback(async (providerId: string, modelId: string): Promise<void> => {
    const ok = await providerCall({ op: 'addModel', providerId, model: { id: modelId } })
    if (!ok) return
    const selector = `${providerId}/${modelId}`
    setModels(previous => previous.some(model => model.id === selector) ? previous : [...previous, { id: selector, name: modelId, provider: providerId }])
    setEnabledDraft(previous => previous.includes(selector) ? previous : [...previous, selector])
    setNotice(`已把 ${selector} 加入 models.yml 并勾选，点击「保存模型」后启用`)
  }, [providerCall])

  const presetValue = (): Record<string, unknown> => {
    const raw = entries?.modelPresets?.value
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {}
  }

  const savePreset = async (): Promise<void> => {
    const name = presetName.trim()
    if (!/^[a-zA-Z][\w-]*$/.test(name)) {
      setError('预设名需以字母开头，仅含字母、数字、- 或 _')
      return
    }
    const modelRoles: Record<string, string> = {}
    for (const role of Object.keys(roleDraft)) {
      const value = roleDraft[role]?.trim() ?? ''
      if (value !== '') modelRoles[role] = value
    }
    if (Object.keys(modelRoles).length === 0) {
      setError('当前没有可保存的角色配置')
      return
    }
    const ok = await apply('modelPresets', { ...presetValue(), [name]: { modelRoles } })
    if (ok) setPresetName('')
  }

  const applyPreset = async (name: string, preset: { modelRoles?: Record<string, string> }): Promise<void> => {
    const roles = preset?.modelRoles
    if (roles === null || typeof roles !== 'object') return
    setRoleDraft({ ...roles })
    await apply('modelRoles', { ...roles })
  }

  const deletePreset = async (name: string): Promise<void> => {
    const next = presetValue()
    delete next[name]
    await apply('modelPresets', next)
  }

  const switchRow = (key: string, label: string, hint?: string): ReactNode => {
    const checked = entries?.[key]?.value === true
    return (
      <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'grid', gap: 2 }}>
          <span style={{ fontSize: 12 }}>{label}</span>
          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>{hint ?? key}</span>
        </div>
        <Switch checked={checked} accent="#A21CAF" label={checked ? '开' : '关'} onToggle={(next: boolean) => { void apply(key, next) }} />
      </div>
    )
  }

  const fieldRow = (key: string, label: string, type: 'string' | 'number' = 'string', placeholder?: string): ReactNode => (
    <label key={key} style={{ ...labelStyle, maxWidth: 280 }}>
      {label}
      <ConfigTextField
        value={entries?.[key]?.value}
        type={type}
        placeholder={placeholder}
        onCommit={value => apply(key, value)}
      />
    </label>
  )

  const selectRow = (key: string, label: string, options: string[]): ReactNode => {
    const raw = entries?.[key]?.value
    const value = typeof raw === 'string' ? raw : ''
    const list = value === '' || options.includes(value) ? options : [value, ...options]
    return (
      <label key={key} style={{ ...labelStyle, maxWidth: 280 }}>
        {label}
        <select
          style={inputStyle}
          value={value}
          onChange={event => { void apply(key, event.target.value) }}
        >
          {value === '' ? <option value="">（未设置）</option> : null}
          {list.map(option => <option key={option} value={option}>{option}</option>)}
        </select>
      </label>
    )
  }

  let body: ReactNode
  if (section === 'models') {
    const knownIds = models.map(model => model.id)
    const candidateIds = [...knownIds]
    for (const id of enabledDraft) if (!candidateIds.includes(id)) candidateIds.push(id)
    const nameOf = new Map(models.map(model => [model.id, model.name ?? '']))
    const savedEnabled = Array.isArray(entries?.enabledModels?.value) ? (entries.enabledModels.value as string[]) : []
    const modelsDirty = enabledDraft.length !== savedEnabled.length || enabledDraft.some(id => !savedEnabled.includes(id))
    const needle = modelQuery.trim().toLowerCase()
    const byProvider = new Map<string, string[]>()
    for (const id of candidateIds) {
      const slash = id.indexOf('/')
      const provider = slash < 0 ? '其他' : id.slice(0, slash)
      if (needle !== '' && !id.toLowerCase().includes(needle) && !(nameOf.get(id) ?? '').toLowerCase().includes(needle)) continue
      const list = byProvider.get(provider) ?? []
      list.push(id)
      byProvider.set(provider, list)
    }
    const toggleProvider = (ids: string[], next: boolean): void => {
      setEnabledDraft(previous => next
        ? [...new Set([...previous, ...ids])]
        : previous.filter(id => !ids.includes(id)))
    }
    const shownCount = [...byProvider.values()].reduce((sum, ids) => sum + ids.length, 0)
    const modelCardStyle: CSSProperties = {
      display: 'grid',
      gap: 3,
      padding: '9px 11px',
      borderRadius: 10,
      border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.2))',
      background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 3%, transparent)',
      alignContent: 'start',
    }
    body = (
      <>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, #666)' }}>
            已启用 <b style={{ color: 'var(--dsw-alias-label-primary, #222)' }}>{enabledDraft.length}</b> / {candidateIds.length} 个模型
          </span>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
            <button type="button" className="tq-act" onClick={() => setEnabledDraft([...candidateIds])}>全选</button>
            <button type="button" className="tq-act" onClick={() => setEnabledDraft([])}>清空</button>
            <button type="button" className="tq-act" onClick={() => void load()}>刷新</button>
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input
            style={{ ...inputStyle, maxWidth: 260 }}
            value={modelQuery}
            onChange={event => setModelQuery(event.target.value)}
            placeholder="搜索模型 id / 显示名"
          />
          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>显示 {byProvider.size} 个 provider · {shownCount} 个模型</span>
        </div>
        {byProvider.size === 0 ? (
          <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
            {candidateIds.length === 0 ? '没有可列出的模型（OMP 模型清单为空）。' : '没有匹配的模型。'}
          </span>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(255px, 1fr))', gap: 8, maxHeight: 320, overflow: 'auto', paddingRight: 4, alignContent: 'start' }}>
            {[...byProvider.entries()].map(([provider, ids]) => {
              const allOn = ids.every(id => enabledDraft.includes(id))
              return (
                <div key={provider} style={modelCardStyle}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingBottom: 2 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--dsw-alias-label-primary, #222)' }}>{provider}</span>
                    <span style={{ fontSize: 10.5, color: 'var(--dsw-alias-label-tertiary, #777)' }}>{ids.length}</span>
                    <button
                      type="button"
                      className="tq-act"
                      style={{ marginLeft: 'auto', fontSize: 11 }}
                      onClick={() => toggleProvider(ids, !allOn)}
                    >
                      {allOn ? '取消' : '全选'}
                    </button>
                  </div>
                  {ids.map(id => (
                    <label key={id} style={{ display: 'flex', alignItems: 'flex-start', gap: 7, fontSize: 12, cursor: 'pointer', padding: '2px 0', lineHeight: '16px' }}>
                      <input
                        type="checkbox"
                        style={{ marginTop: 2, accentColor: '#A21CAF' }}
                        checked={enabledDraft.includes(id)}
                        onChange={() => toggleModel(id)}
                      />
                      <span style={{ display: 'grid', gap: 1, minWidth: 0 }}>
                        <span style={{ fontFamily: 'var(--dsw-font-mono, monospace)', fontSize: 11.5, overflowWrap: 'anywhere' }}>{id}</span>
                        {nameOf.get(id) !== undefined && nameOf.get(id) !== '' && nameOf.get(id) !== id ? (
                          <span style={{ color: 'var(--dsw-alias-label-tertiary, #777)', fontSize: 10.5 }}>{nameOf.get(id)}</span>
                        ) : null}
                      </span>
                    </label>
                  ))}
                </div>
              )
            })}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" style={primaryButtonStyle('#A21CAF')} disabled={busy || !modelsDirty} onClick={() => void saveModels()}>保存模型</button>
          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
            {modelsDirty ? '有未保存的修改（enabledModels）' : '与当前配置一致'}
          </span>
        </div>
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #555)' }}>
            上游模型发现（逐个 provider 请求 /models）
          </summary>
          <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="tq-act" disabled={upstreamBusy || providers === undefined} onClick={() => void fetchUpstream()}>
                {upstreamBusy ? '拉取中…' : '拉取上游模型列表'}
              </button>
              <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
                使用 models.yml 的 baseUrl / apiKey 请求上游 /models（密钥只留在主机侧）
              </span>
            </div>
            {upstream === undefined ? null : (
              <div style={{ display: 'grid', gap: 8 }}>
                {(providers ?? []).map(provider => {
                  const result = upstream[provider.id]
                  if (result === undefined) return null
                  const inCatalog = new Set(provider.models.map(model => model.id))
                  const missing = result.models.filter(id => !inCatalog.has(id))
                  return (
                    <div key={provider.id} style={{ border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.18))', borderRadius: 8, padding: '9px 11px', display: 'grid', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <b style={{ fontSize: 12 }}>{provider.id}</b>
                        {result.ok ? (
                          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
                            上游 {result.models.length} 个 · 未收录 {missing.length} 个
                          </span>
                        ) : (
                          <span style={{ fontSize: 11, color: '#e5484d' }}>拉取失败：{result.error ?? '未知错误'}</span>
                        )}
                      </div>
                      {result.ok && missing.length === 0 ? (
                        <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>上游模型均已收录在 models.yml。</span>
                      ) : null}
                      {result.ok && missing.length > 0 ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {missing.map(id => (
                            <span key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '2px 6px 2px 8px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22))', fontSize: 11 }}>
                              <code style={{ fontFamily: 'var(--dsw-font-mono, monospace)', overflowWrap: 'anywhere' }}>{id}</code>
                              <button type="button" className="tq-act" disabled={busy} onClick={() => void addUpstreamModel(provider.id, id)}>添加</button>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </details>
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #555)' }}>
            Provider 与模型目录（models.yml）{providers === undefined ? '' : ` · ${providers.length} 个 provider`}
          </summary>
          {providers === undefined ? (
            <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>未读到 models.yml。</span>
          ) : (
            <div style={{ display: 'grid', gap: 10, marginTop: 8 }}>
              {providers.map(provider => (
                <div key={provider.id} style={{ border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.18))', borderRadius: 8, padding: '10px 12px', display: 'grid', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <b style={{ fontSize: 12 }}>{provider.id}</b>
                    <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
                      {provider.api ?? ''}{provider.auth === undefined ? '' : ` · auth: ${provider.auth}`}
                    </span>
                    <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>{provider.models.length} 个模型</span>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary, #666)' }}>baseUrl</span>
                    <ConfigTextField
                      value={provider.baseUrl}
                      placeholder="https://…"
                      style={{ maxWidth: 300 }}
                      onCommit={value => providerCall({ op: 'setField', providerId: provider.id, field: 'baseUrl', value: String(value) })}
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary, #666)' }}>apiKey</span>
                    <ProviderApiKeyField
                      hasApiKey={provider.hasApiKey}
                      onCommit={value => providerCall({ op: 'setField', providerId: provider.id, field: 'apiKey', value })}
                    />
                  </div>
                  <div style={{ display: 'grid', gap: 4 }}>
                    {provider.models.map(model => (
                      <div key={model.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                        <span style={{ fontFamily: 'var(--dsw-font-mono, monospace)' }}>{model.id}</span>
                        {model.name === undefined || model.name === '' ? null : (
                          <span style={{ color: 'var(--dsw-alias-label-tertiary, #777)', fontSize: 11 }}>{model.name}</span>
                        )}
                        <button
                          type="button"
                          className="tq-act tq-act-del"
                          disabled={busy}
                          onClick={() => void providerCall({ op: 'removeModel', providerId: provider.id, modelId: model.id })}
                        >
                          删除
                        </button>
                      </div>
                    ))}
                    <AddProviderModelRow
                      onAdd={(modelId, name) => providerCall({ op: 'addModel', providerId: provider.id, model: { id: modelId, ...(name === '' ? {} : { name }) } })}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </details>
      </>
    )
  } else if (section === 'roles') {
    const keys = [...OMP_ROLE_ORDER.filter(key => key in roleDraft), ...Object.keys(roleDraft).filter(key => !OMP_ROLE_ORDER.includes(key))]
    const options = models.map(model => model.id)
    body = (
      <>
        <p style={cardHintStyle}>
          各角色使用的模型（<code>modelRoles</code>），格式为 <code>provider/model</code> 或 <code>provider/model:effort</code>。
        </p>
        {keys.length === 0 ? (
          <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #777)' }}>未配置任何角色。</span>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            {keys.map(role => {
              const raw = roleDraft[role] ?? ''
              const parsed = parseRoleValue(raw)
              const effort = parsed.effort
              return (
                <div key={role} style={{ display: 'grid', gridTemplateColumns: '120px 1fr 88px', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 12 }}>
                    {OMP_ROLE_LABELS[role] ?? role} <code style={{ fontSize: 10.5, color: 'var(--dsw-alias-label-tertiary, #777)' }}>{role}</code>
                  </span>
                  <select
                    style={inputStyle}
                    value={parsed.model}
                    onChange={event => setRoleDraft(previous => ({ ...previous, [role]: composeRoleValue(event.target.value, effort) }))}
                  >
                    <option value="">（未设置）</option>
                    {(parsed.model !== '' && !options.includes(parsed.model) ? [parsed.model, ...options] : options).map(id => <option key={id} value={id}>{id}</option>)}
                  </select>
                  <input
                    style={inputStyle}
                    value={effort}
                    list={`omp-efforts-${role}`}
                    placeholder="档位"
                    onChange={event => setRoleDraft(previous => ({ ...previous, [role]: composeRoleValue(parsed.model, event.target.value) }))}
                  />
                  <datalist id={`omp-efforts-${role}`}>
                    {OMP_EFFORTS.map(level => <option key={level} value={level} />)}
                  </datalist>
                </div>
              )
            })}
          </div>
        )}
        <div>
          <button type="button" style={primaryButtonStyle('#A21CAF')} disabled={busy} onClick={() => void saveRoles()}>保存角色</button>
        </div>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #666)' }}>模型预设（modelPresets）</div>
        {(() => {
          const rawPresets = entries?.modelPresets?.value
          const presets: Array<[string, { modelRoles?: Record<string, string> }]> =
            rawPresets !== null && typeof rawPresets === 'object' && !Array.isArray(rawPresets)
              ? Object.entries(rawPresets as Record<string, { modelRoles?: Record<string, string> }>)
              : []
          return (
            <>
              {presets.length === 0 ? (
                <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>还没有保存的预设。</span>
              ) : (
                <div style={{ display: 'grid', gap: 6 }}>
                  {presets.map(([name, preset]) => (
                    <div key={name} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 12 }}>{name}</span>
                      <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>
                        {Object.keys(preset?.modelRoles ?? {}).length} 个角色
                      </span>
                      <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                        <button type="button" className="tq-act" disabled={busy} onClick={() => void applyPreset(name, preset)}>应用</button>
                        <button type="button" className="tq-act tq-act-del" disabled={busy} onClick={() => void deletePreset(name)}>删除</button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  style={{ ...inputStyle, maxWidth: 180 }}
                  value={presetName}
                  placeholder="新预设名称"
                  onChange={event => setPresetName(event.target.value)}
                />
                <button type="button" className="tq-act" disabled={busy || presetName.trim() === ''} onClick={() => void savePreset()}>保存当前角色为预设</button>
              </div>
            </>
          )
        })()}
      </>
    )
  } else if (section === 'capability') {
    body = (
      <>
        <p style={cardHintStyle}>常用开关直接写 OMP 配置；保存后对新开 / 恢复的 OMP 会话生效。</p>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #666)' }}>Computer Use</div>
        <div style={{ display: 'grid', gap: 8 }}>
          {switchRow('computer.enabled', '启用 computer use', 'computer.enabled · 截图、键鼠输入、无障碍脚本前奏')}
          {fieldRow('computer.display', '显示器（active / all / 显示器 id）', 'string', 'active')}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            {fieldRow('computer.maxWidth', '截图最大宽度', 'number')}
            {fieldRow('computer.maxHeight', '截图最大高度', 'number')}
          </div>
          {switchRow('computer.agentCursor', '显示智能体光标', 'computer.agentCursor')}
          {fieldRow('computer.takeover', '窗口输入接管策略', 'string', 'fallback')}
        </div>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #666)' }}>浏览器与联网</div>
        <div style={{ display: 'grid', gap: 8 }}>
          {switchRow('browser.enabled', '启用浏览器 eval 前奏', 'browser.enabled')}
          {switchRow('browser.headless', '无头运行浏览器', 'browser.headless')}
          {switchRow('web_search.enabled', '启用 web_search 工具', 'web_search.enabled')}
        </div>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #666)' }}>审批与上下文</div>
        <div style={{ display: 'grid', gap: 8 }}>
          {selectRow('tools.approvalMode', '默认工具审批模式', OMP_APPROVAL_MODES)}
          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>桥接运行时会话的审批以 DSH 会话权限预设为准（OMP 侧始终询问，由桥接代为判定）；此项用于独立运行 OMP。</span>
          {switchRow('compaction.enabled', '自动压缩上下文', 'compaction.enabled')}
          {fieldRow('compaction.thresholdPercent', '压缩阈值（%）', 'number')}
          {selectRow('defaultThinkingLevel', '默认思考档位', OMP_EFFORTS)}
        </div>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #666)' }}>技能</div>
        <div style={{ display: 'grid', gap: 8 }}>
          {switchRow('skills.enabled', '启用 OMP 技能发现', 'skills.enabled')}
          {switchRow('skills.enableSkillCommands', '启用 OMP 技能斜杠命令', 'skills.enableSkillCommands')}
          <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>DSH 技能：在对话输入框键入 /技能名 显式引用（已转发到 OMP），模型也可通过 DSH skill 工具调用（需在「通用 → DSH 工具」允许 skill）。</span>
        </div>
      </>
    )
  } else {
    const allKeys = Object.keys(entries ?? {}).sort()
    const needle = query.trim().toLowerCase()
    const filtered = needle === ''
      ? allKeys
      : allKeys.filter(key => key.toLowerCase().includes(needle) || (entries?.[key]?.description ?? '').toLowerCase().includes(needle))
    const visible = expanded ? filtered : filtered.slice(0, 60)
    body = (
      <>
        <p style={cardHintStyle}>直接编辑 OMP 的全部配置键（共 {allKeys.length} 个）。修改经 omp 官方 CLI 校验后写入。</p>
        <input
          style={inputStyle}
          value={query}
          onChange={event => { setQuery(event.target.value); setExpanded(false) }}
          placeholder="搜索配置键或说明，例如 computer / compaction / model"
        />
        <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>匹配 {filtered.length} 项</span>
        <div style={{ display: 'grid', maxHeight: 400, overflow: 'auto', paddingRight: 6 }}>
          {visible.map(key => {
            const entry = entries?.[key]
            const type = entry?.type ?? ''
            let editor: ReactNode
            if (entry === undefined || entry.redacted === true) {
              editor = <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)' }}>敏感值（不回显）</span>
            } else if (type === 'boolean') {
              const checked = entry.value === true
              editor = (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Switch checked={checked} accent="#A21CAF" label={checked ? 'true' : 'false'} onToggle={(next: boolean) => { void apply(key, next) }} />
                </div>
              )
            } else if (type === 'number') {
              editor = <ConfigTextField value={entry.value} type="number" onCommit={value => apply(key, value)} style={{ maxWidth: 200 }} />
            } else if (type === 'string') {
              editor = <ConfigTextField value={entry.value} onCommit={value => apply(key, value)} style={{ maxWidth: 360 }} />
            } else {
              editor = <ConfigJsonField value={entry.value} onCommit={value => apply(key, value)} />
            }
            return (
              <div key={key} style={{ display: 'grid', gap: 4, padding: '8px 0', borderTop: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.12))' }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                  <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{key}</code>
                  {type === '' ? null : <span style={{ fontSize: 10.5, color: 'var(--dsw-alias-label-tertiary, #777)' }}>{type}</span>}
                </div>
                {entry?.description === undefined ? null : (
                  <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #777)', lineHeight: '16px' }}>{entry.description}</span>
                )}
                {editor}
              </div>
            )
          })}
        </div>
        {filtered.length > visible.length ? (
          <button type="button" className="tq-act" onClick={() => setExpanded(true)}>显示全部（还有 {filtered.length - visible.length} 项）</button>
        ) : null}
      </>
    )
  }

  return (
    <section style={cardStyle}>
      <div style={cardHeadStyle}>
        <span style={accentBarStyle('#A21CAF')} />
        <h3 style={cardTitleStyle}>OMP 控制台</h3>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, flex: 'none' }}>
          <button type="button" className="tq-act" disabled={loading} onClick={() => void load()}>{loading ? '加载中…' : '刷新'}</button>
        </span>
      </div>
      <p style={cardHintStyle}>直接读写 OMP 自己的配置（模型列表、角色、computer use 等）；写入经 omp CLI 校验，保存后对新会话生效。</p>
      <div
        role="tablist"
        aria-label="OMP 控制台分区"
        style={{
          display: 'inline-flex',
          gap: 2,
          padding: 3,
          borderRadius: 9,
          border: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.25))',
          background: 'color-mix(in srgb, var(--dsw-alias-label-primary, #808080) 6%, transparent)',
          alignSelf: 'start',
        }}
      >
        {([
          { key: 'models', label: '模型' },
          { key: 'roles', label: '角色' },
          { key: 'capability', label: '能力' },
          { key: 'advanced', label: '高级' },
        ] as Array<{ key: OmpConsoleSection; label: string }>).map(item => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={section === item.key}
            onClick={() => setSection(item.key)}
            style={{
              padding: '5px 14px',
              border: 'none',
              borderRadius: 6,
              background: section === item.key ? 'color-mix(in srgb, #A21CAF 26%, transparent)' : 'transparent',
              color: section === item.key ? '#E879F9' : 'var(--dsw-alias-label-secondary, #666)',
              fontSize: 12,
              fontWeight: section === item.key ? 600 : 400,
              cursor: 'pointer',
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      {error === '' ? null : <div role="alert" style={{ color: '#e5484d', fontSize: 12 }}>{error}</div>}
      {notice === '' ? null : <div style={{ color: 'var(--dsw-alias-label-secondary, #555)', fontSize: 11 }}>{notice}</div>}
      {entries === undefined && loading ? <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #777)' }}>加载 OMP 配置…</span> : body}
    </section>
  )
}

function BackendTab({ backend, panel, control, settings, onPatch, uiWorkspace, workspaces, sessions, modelDirectories, onConfirm, onVersion, onStats }: {
  backend: 'omp' | 'opencode'
  panel: { read(): Promise<BridgeSettings>; write(value: BridgeSettings): Promise<void> }
  control: ControlPanel
  settings: BridgeSettings
  onPatch: (patch: Partial<BackendSettings>) => void
  uiWorkspace?: UiWorkspaceLike
  workspaces?: WorkspacesLike
  sessions?: SessionsService
  modelDirectories?: ModelDirectoryResolver
  onConfirm: (state: ConfirmState) => void
  onVersion?: (version: string | undefined) => void
  onStats?: (count: number, groups: number) => void
}) {
  const isOmp = backend === 'omp'
  const entry = settings[backend]
  const backendStyles = BACKEND_STYLES[backend]
  return (
    <>
      <section style={cardStyle}>
        <div style={cardHeadStyle}>
          <span style={accentBarStyle(backendStyles.accent)} />
          <h3 style={cardTitleStyle}>{BACKEND_LABELS[backend]} 配置</h3>
          <span style={{ marginLeft: 'auto', flex: 'none' }}>
            <Switch
              checked={entry.enabled}
              accent={backendStyles.accent}
              label="启用后端"
              onToggle={(next: boolean) => onPatch({ enabled: next })}
            />
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px 16px' }}>
          <label style={labelStyle}>可执行文件
            <input style={inputStyle} value={entry.command} onChange={event => onPatch({ command: event.target.value })} />
          </label>
          <label style={labelStyle}>默认工作目录
            <input style={inputStyle} value={entry.cwd} onChange={event => onPatch({ cwd: event.target.value })} />
          </label>
          {isOmp ? (
            <>
              <label style={labelStyle}>Config overlay（可选）
                <input style={inputStyle} value={entry.overlayPath ?? ''} onChange={event => onPatch({ overlayPath: event.target.value })} placeholder="留空使用 OMP 原生配置" />
              </label>
              <label style={labelStyle}>会话目录（可选）
                <input style={inputStyle} value={entry.sessionsDir ?? ''} onChange={event => onPatch({ sessionsDir: event.target.value })} placeholder="留空使用默认 ~/.omp/agent/sessions" />
              </label>
            </>
          ) : (
            <label style={labelStyle}>数据目录（可选）
              <input style={inputStyle} value={entry.dataDir ?? ''} onChange={event => onPatch({ dataDir: event.target.value })} placeholder="留空使用默认 ~/.local/share/opencode" />
            </label>
          )}
          <label style={labelStyle}>更新包名（可选，配置后开放更新检查与执行）
            <input style={inputStyle} value={entry.update.package} onChange={event => onPatch({ update: { ...entry.update, package: event.target.value } })} placeholder={isOmp ? '例如 @oh-my-pi/pi-coding-agent' : '例如 @opencode/cli'} />
          </label>
          <label style={labelStyle}>包管理器
            <select style={inputStyle} value={entry.update.manager} onChange={event => onPatch({ update: { ...entry.update, manager: event.target.value } })}>
              <option value="npm">npm</option>
              <option value="bun">bun</option>
            </select>
          </label>
        </div>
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
  const [tab, setTab] = useState<'omp' | 'opencode' | 'general'>('omp')
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [conflicts, setConflicts] = useState<string[]>([])
  const [exporting, setExporting] = useState(false)
  const [stats, setStats] = useState<{ sessions?: number; groups?: number; version?: string }>({})
  const onStats = useCallback((count: number, groups: number) => {
    setStats(previous => ({ ...previous, sessions: count, groups }))
  }, [])
  const onVersion = useCallback((version: string | undefined) => {
    setStats(previous => ({ ...previous, version }))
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

  // 轻量冲突探测：路由接管冲突（如 CCGUI 占用 cli-*）只在打开面板时提示一次。
  useEffect(() => {
    let active = true
    void control.request<ControlStatus>('conflicts', undefined, 10_000)
      .then(status => { if (active) setConflicts(status.conflicts) })
      .catch(() => undefined)
    return () => { active = false }
  }, [control])

  const update = (patch: Partial<BridgeSettings>): void => {
    setMessage('')
    setSettings(previous => previous === undefined ? previous : { ...previous, ...patch })
  }

  const updateBackend = (backend: 'omp' | 'opencode') => (patch: Partial<BackendSettings>): void => {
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
  const enabledBackends = (['omp', 'opencode'] as const).filter(key => settings[key].enabled)

  const tabs: Array<{ key: typeof tab; label: string }> = [
    { key: 'omp', label: 'OMP' },
    { key: 'opencode', label: 'OpenCode' },
    { key: 'general', label: '通用' },
  ]

  return (
    <div style={{ display: 'grid', gap: 14, maxWidth: 760 }}>
      <style>{UI_CSS}</style>
      <section style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 14, color: 'var(--dsw-alias-label-primary, #222)' }}>天阙后端桥接</strong>
          <span style={{ padding: '1px 7px', borderRadius: 8, background: 'color-mix(in srgb, #4D6BFE 14%, transparent)', color: '#7C9AFF', fontSize: 11, fontWeight: 600 }}>v{PLUGIN_VERSION}</span>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, flex: 'none' }}>
            {(['omp', 'opencode'] as const).map(key => (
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
              </span>
            ))}
          </span>
        </div>
        <p style={{ margin: 0, color: 'var(--dsw-alias-label-secondary, #555)', fontSize: 12, lineHeight: '18px' }}>
          新建会话时选择后端，首次发送后固定；DSH 原生界面、权限与统计保持不变。
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', borderTop: '1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.18))', paddingTop: 12 }}>
          <div style={{ display: 'grid', gap: 4, paddingRight: 18, ...statDividerStyle }}>
            <b style={statNumberStyle}>
              <span style={statDotStyle('#4D6BFE')} />
              {enabledBackends.length} / 2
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
              <span style={statDotStyle(BACKEND_STYLES[tab === 'opencode' ? 'opencode' : 'omp'].accent)} />
              {stats.version ?? '—'}
            </b>
            <span style={statLabelStyle}>{BACKEND_LABELS[tab === 'opencode' ? 'opencode' : 'omp']} 当前版本</span>
          </div>
        </div>
      </section>

      {conflicts.length === 0 ? null : (
        <div role="alert" style={{ padding: '10px 12px', borderRadius: 7, border: '1px solid color-mix(in srgb, #d97706 40%, transparent)', background: 'color-mix(in srgb, #d97706 10%, transparent)', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-primary, inherit)' }}>
          检测到插件冲突：{conflicts.join('、')} 已被其他插件占用。请禁用冲突插件后重启，旧会话才能由本插件接管。
        </div>
      )}

      <div
        role="tablist"
        aria-label="后端配置"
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
        { op: 'set', path: ['omp', 'overlayPath'], value: value.omp.overlayPath },
        { op: 'set', path: ['omp', 'sessionsDir'], value: value.omp.sessionsDir },
        { op: 'set', path: ['omp', 'update'], value: value.omp.update },
        { op: 'set', path: ['opencode', 'enabled'], value: value.opencode.enabled },
        { op: 'set', path: ['opencode', 'command'], value: value.opencode.command },
        { op: 'set', path: ['opencode', 'cwd'], value: value.opencode.cwd },
        { op: 'set', path: ['opencode', 'dataDir'], value: value.opencode.dataDir },
        { op: 'set', path: ['opencode', 'update'], value: value.opencode.update },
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
    label: () => '后端配置',
    inject: () => ({ panel, control, services }),
  }, ConfigSection))

  bridge.slots.inject('conversation.session.header.utilities', () => bridge.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'tianque-backend-badge',
    order: 60,
  }, BackendBadge))

  bridge.slots.inject('conversation.input.left', () => bridge.slots.register({
    name: 'conversation.input.left',
    id: 'tianque-backend-badge-input',
    order: 80,
  }, BackendBadge))

  const sessions = bridge.sessions
  if (sessions !== undefined) {
    bridge.slots.inject('sidebar.session.row.leading', () => bridge.slots.register({
      name: 'sidebar.session.row.leading',
      id: 'tianque-backend-session-mark',
      order: 20,
      inject: () => ({ sessions }),
    }, SessionBackendMark))
  }

  const modelDirectories = bridge.modelDirectories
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
      inject: (sessionId: string) => ({ sessionId }),
    }, BackendSidebarCard))
    child.slots.inject('sidebar.right.pane.tab.title', () => child.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: BACKEND_TAB_ID,
    }, BackendTabTitle))
  })
}
