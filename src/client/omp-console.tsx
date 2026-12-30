import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type {
  ControlOmpConfigEntry,
  ControlOmpConfigResult,
  ControlOmpModelInfo,
  ControlOmpProviderInfo,
  ControlOmpProvidersArgs,
  ControlOmpProvidersResult,
  ControlOmpUpstreamProvider,
} from '../shared/control.js'
import { mergeConsoleModels } from '../shared/console-models.js'
import { AccentBar, BusyLabel, ControlPanel, formatCtx, PAL, Segmented, SPINNER_CSS, StatusPill, Switch } from './omp-ui.js'
import { AdvancedTab, BackendTab, CapabilityTab, RolesTab, SaveBar } from './omp-tabs.js'
import { PLUGIN_VERSION } from './version.js'

type ConsoleTab = 'models' | 'roles' | 'capability' | 'advanced' | 'backend'

const TABS: ReadonlyArray<{ value: ConsoleTab; label: string }> = [
  { value: 'models', label: '模型' },
  { value: 'roles', label: '角色' },
  { value: 'capability', label: '能力' },
  { value: 'advanced', label: '高级' },
  { value: 'backend', label: '渠道' },
]

interface Channel { id: string; label: string; count: number }

/** 思考档位候选（与 OMP `thinking.levels` 取值一致）。 */
const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const inputStyle: CSSProperties = {
  background: PAL.card2, border: `1px solid ${PAL.border}`, borderRadius: 7,
  color: PAL.text, fontSize: 12, padding: '5px 8px', outline: 'none', minWidth: 0,
}
const ghostBtnStyle: CSSProperties = {
  border: `1px solid ${PAL.border2}`, background: 'transparent', color: PAL.text2,
  borderRadius: 7, padding: '5px 12px', fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
}
const primaryBtnStyle: CSSProperties = {
  border: 'none', background: PAL.accentStrong, color: 'var(--dsw-alias-label-on-color)',
  borderRadius: 7, padding: '5px 14px', fontSize: 12, cursor: 'pointer', fontWeight: 600, whiteSpace: 'nowrap',
}
const hintStyle: CSSProperties = { margin: '0 0 10px', fontSize: 11.5, color: PAL.text3, lineHeight: 1.5 }
const fieldLabelStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: PAL.text3 }
const thStyle: CSSProperties = {
  position: 'sticky', top: 0, background: PAL.panel, color: PAL.text3, fontSize: 11, fontWeight: 600,
  textAlign: 'left', padding: '8px 10px', borderBottom: `1px solid ${PAL.border2}`, whiteSpace: 'nowrap', zIndex: 1,
}
const tdStyle: CSSProperties = { padding: '8px 10px', fontSize: 12, color: PAL.text, borderBottom: `1px solid ${PAL.border}` }

function sameSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false
  const set = new Set(b)
  return a.every(v => set.has(v))
}

function demoChannels(mode: 'few' | 'many'): Channel[] {
  const count = mode === 'few' ? 4 : 14
  return Array.from({ length: count }, (_, i) => ({ id: `demo-${i}`, label: `渠道 ${i + 1}`, count: 2 + (i % 6) }))
}

// —— 渠道自适应控件 ——
function ChannelFilter(props: {
  channels: ReadonlyArray<Channel>
  value: string
  onChange: (value: string) => void
}): ReactNode {
  const { channels, value, onChange } = props
  const containerRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)

  const options = useMemo<{ value: string; label: string; count?: number }[]>(
    () => [{ value: 'all', label: '全部', count: channels.reduce((sum, c) => sum + c.count, 0) }, ...channels.map(c => ({ value: c.id, label: c.label, count: c.count }))],
    [channels],
  )

  useLayoutEffect(() => {
    const container = containerRef.current
    const measure = measureRef.current
    if (container === null || measure === null) return
    setOverflow(measure.scrollWidth > container.clientWidth + 1)
  }, [channels, value])

  const current = value === 'all' ? options[0] : options.find(o => o.value === value)

  return (
    <div ref={containerRef} style={{ position: 'relative', minWidth: 0, flex: 1 }}>
      {/* 隐藏测量层：渲染完整内联分段以测宽 */}
      <div ref={measureRef} aria-hidden style={{ position: 'absolute', visibility: 'hidden', pointerEvents: 'none', left: 0, top: 0 }}>
        <Segmented options={options} value={value} onChange={() => undefined} />
      </div>
      {overflow
        ? (
          <>
            <button
              onClick={() => setMenuOpen(open => !open)}
              style={{ ...ghostBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: PAL.accent }} />
              {current?.label ?? '全部'}{current?.count === undefined ? '' : ` · ${current.count}`}
              <span style={{ fontSize: 9, color: PAL.text3 }}>▾</span>
            </button>
            {menuOpen
              ? (
                <div style={{ position: 'absolute', top: '110%', left: 0, zIndex: 20, minWidth: 200, background: PAL.card, border: `1px solid ${PAL.border2}`, borderRadius: 8, padding: 4, boxShadow: '0 8px 24px rgba(0,0,0,.4)' }}>
                  {options.map(option => (
                    <button
                      key={option.value}
                      onClick={() => { onChange(option.value); setMenuOpen(false) }}
                      style={{
                        display: 'flex', width: '100%', justifyContent: 'space-between', gap: 12, border: 'none', borderRadius: 6,
                        background: option.value === value ? PAL.accentSoft : 'transparent', color: option.value === value ? PAL.accentText : PAL.text2,
                        fontSize: 12, padding: '6px 10px', cursor: 'pointer', textAlign: 'left',
                      }}
                    >
                      <span>{option.label}</span>
                      {option.count === undefined ? null : <span style={{ color: PAL.text3 }}>{option.count}</span>}
                    </button>
                  ))}
                </div>
              )
              : null}
          </>
        )
        : <Segmented options={options} value={value} onChange={onChange} />}
    </div>
  )
}

// —— 差异审阅弹窗 ——
interface DiffItem { kind: 'new' | 'missing' | 'match'; providerId: string; modelId: string; keep: boolean }

/** 应用差异时真正写进 models.yml 的模型。 */
export interface DiffApplyModel {
  providerId: string
  modelId: string
  contextWindow?: number
  maxTokens?: number
  input?: string[]
}

function DiffModal(props: {
  upstream: Record<string, ControlOmpUpstreamProvider>
  providers: ControlOmpProviderInfo[]
  onClose: () => void
  onApply: (applyNew: DiffApplyModel[], removeMissing: DiffApplyModel[]) => Promise<void>
  busy: boolean
}): ReactNode {
  const { upstream, providers, onClose, onApply, busy } = props
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [keep, setKeep] = useState<Record<string, boolean>>({})
  const [contextDraft, setContextDraft] = useState<Record<string, string>>({})
  const [applying, setApplying] = useState(false)

  const catalogIds = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const provider of providers) map.set(provider.id, new Set(provider.models.map(m => m.id)))
    return map
  }, [providers])

  const items = useMemo<DiffItem[]>(() => {
    const list: DiffItem[] = []
    for (const [providerId, info] of Object.entries(upstream)) {
      const catalog = catalogIds.get(providerId) ?? new Set<string>()
      const upstreamSet = new Set(info.models)
      for (const id of info.models) if (!catalog.has(id)) list.push({ kind: 'new', providerId, modelId: id, keep: true })
      for (const id of catalog) if (!upstreamSet.has(id)) list.push({ kind: 'missing', providerId, modelId: id, keep: true })
    }
    return list
  }, [upstream, catalogIds])

  const newItems = items.filter(i => i.kind === 'new')
  const missingItems = items.filter(i => i.kind === 'missing')
  const matchedCount = useMemo(() => {
    let count = 0
    for (const [providerId, info] of Object.entries(upstream)) {
      const catalog = catalogIds.get(providerId) ?? new Set<string>()
      for (const id of info.models) if (catalog.has(id)) count += 1
    }
    return count
  }, [upstream, catalogIds])

  const key = (item: DiffItem) => `${item.providerId}/${item.modelId}:${item.kind}`
  const metaKey = (item: DiffItem) => `${item.providerId}/${item.modelId}`
  const applyNew = newItems.filter(i => checked[key(i)] !== false).map((item): DiffApplyModel => {
    const meta = upstream[item.providerId]?.meta?.[item.modelId]
    const raw = contextDraft[metaKey(item)]
    const typed = raw === undefined || raw.trim() === '' ? undefined : Number(raw)
    const contextWindow = typed !== undefined && Number.isFinite(typed) && typed > 0 ? typed : meta?.contextWindow
    return {
      providerId: item.providerId,
      modelId: item.modelId,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(meta?.maxTokens === undefined ? {} : { maxTokens: meta.maxTokens }),
      ...(meta?.input === undefined ? {} : { input: meta.input }),
    }
  })
  const removeMissing = missingItems.filter(i => keep[key(i)] === false)
    .map((item): DiffApplyModel => ({ providerId: item.providerId, modelId: item.modelId }))
  const pending = applyNew.length + removeMissing.length
  const apply = async (): Promise<void> => {
    setApplying(true)
    try {
      await onApply(applyNew, removeMissing)
    } finally {
      setApplying(false)
    }
  }

  const groups: Array<{ label: string; items: DiffItem[] }> = [
    { label: `新增（${newItems.length}）`, items: newItems },
    { label: `上游缺失（${missingItems.length}）`, items: missingItems },
  ]

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div onClick={event => event.stopPropagation()} style={{ width: 'min(640px, 100%)', maxHeight: '80vh', overflow: 'auto', background: PAL.card, border: `1px solid ${PAL.border2}`, borderRadius: 12, display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 16px', borderBottom: `1px solid ${PAL.border}` }}>
          <AccentBar />
          <span style={{ fontSize: 14, fontWeight: 600, color: PAL.text }}>上游模型差异审阅</span>
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: 11.5, color: PAL.text3 }}>一致 {matchedCount} 项 · 新增 {newItems.length} · 上游缺失 {missingItems.length}</span>
          <button onClick={onClose} style={{ ...ghostBtnStyle, padding: '3px 8px' }}>关闭</button>
        </div>
        <div style={{ padding: '8px 16px', flex: 1 }}>
          {groups.map(group => group.items.length === 0 ? null : (
            <div key={group.label} style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: PAL.accentText, marginBottom: 6 }}>{group.label}</div>
              {group.items.map(item => {
                const k = key(item)
                if (item.kind === 'new') {
                  const meta = upstream[item.providerId]?.meta?.[item.modelId]
                  const draft = contextDraft[metaKey(item)]
                  const effective = draft !== undefined ? draft : meta?.contextWindow === undefined ? '' : String(meta.contextWindow)
                  return (
                    <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderBottom: `1px solid ${PAL.border}`, cursor: 'pointer', flexWrap: 'wrap' }}>
                      <input type="checkbox" checked={checked[k] !== false} onChange={event => setChecked({ ...checked, [k]: event.target.checked })} />
                      <span style={{ fontSize: 12, color: PAL.text }}>{item.modelId}</span>
                      <span style={{ fontSize: 11, color: PAL.text3 }}>{item.providerId}</span>
                      {meta?.maxTokens === undefined ? null : <span style={{ fontSize: 10.5, color: PAL.text3 }}>输出 {formatCtx(meta.maxTokens)}</span>}
                      {meta?.input === undefined ? null : <span style={{ fontSize: 10.5, color: PAL.text3 }}>{meta.input.join('/')}</span>}
                      <span style={{ flex: 1 }} />
                      <input
                        value={effective}
                        onChange={event => setContextDraft({ ...contextDraft, [metaKey(item)]: event.target.value })}
                        onClick={event => event.stopPropagation()}
                        placeholder={meta?.contextWindow === undefined ? '上下文（上游未提供）' : '上下文'}
                        inputMode="numeric"
                        style={{ ...inputStyle, width: 132, fontSize: 11 }}
                        aria-label={`${item.modelId} 上下文窗口`}
                      />
                      <span style={{ fontSize: 11, color: PAL.green }}>将添加</span>
                    </label>
                  )
                }
                const removing = keep[k] === false
                return (
                  <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderBottom: `1px solid ${PAL.border}` }}>
                    <span style={{ fontSize: 12, color: PAL.text }}>{item.modelId}</span>
                    <span style={{ fontSize: 11, color: PAL.text3 }}>{item.providerId}</span>
                    <span style={{ flex: 1 }} />
                    <Segmented
                      options={[{ value: 'keep', label: '保留' }, { value: 'remove', label: '移除' }]}
                      value={removing ? 'remove' : 'keep'}
                      onChange={v => setKeep({ ...keep, [k]: v === 'remove' })}
                    />
                  </div>
                )
              })}
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', borderTop: `1px solid ${PAL.border}` }}>
          <span style={{ fontSize: 12, color: PAL.text2 }}>待应用 {pending} 项</span>
          <span style={{ flex: 1 }} />
          <button onClick={onClose} style={ghostBtnStyle}>取消</button>
          <button disabled={busy || applying || pending === 0} onClick={() => void apply()} style={{ ...primaryBtnStyle, opacity: busy || applying || pending === 0 ? 0.6 : 1 }}>
            {applying ? <BusyLabel text="应用中…" color="var(--dsw-alias-label-on-color)" /> : '确认应用'}
          </button>
        </div>
      </div>
    </div>
  )
}

// —— 模型页 ——
function ModelsTab(props: {
  models: ControlOmpModelInfo[]
  providers: ControlOmpProviderInfo[]
  enabledModels: string[]
  setConfig: (key: string, value: unknown) => Promise<boolean>
  providerCall: (args: ControlOmpProvidersArgs) => Promise<boolean>
  fetchUpstream: () => Promise<void>
  onGoBackend: () => void
  busy: boolean
}): ReactNode {
  const { models, providers, enabledModels, setConfig, providerCall, fetchUpstream, onGoBackend, busy } = props
  const [channel, setChannel] = useState('all')
  const [demo, setDemo] = useState<'few' | 'many' | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [enabledDraft, setEnabledDraft] = useState<string[]>(enabledModels)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [addingOpen, setAddingOpen] = useState(false)
  const [addProvider, setAddProvider] = useState('')
  const [addModelId, setAddModelId] = useState('')
  // 每个动作各自的进行中状态：获取模型 / 添加 / 保存启用。共享一个 busy 会让
  // 「删除某个模型」也把「获取模型」按钮转起来，看不出到底在等哪一个。
  const [fetching, setFetching] = useState(false)
  const [adding, setAdding] = useState(false)
  const [savingEnabled, setSavingEnabled] = useState(false)
  const headRef = useRef<HTMLInputElement>(null)

  useEffect(() => { setEnabledDraft(enabledModels) }, [enabledModels])

  const realChannels = useMemo<Channel[]>(() => {
    const counts = new Map<string, number>()
    for (const model of models) {
      const provider = model.provider ?? model.id.split('/')[0] ?? 'other'
      counts.set(provider, (counts.get(provider) ?? 0) + 1)
    }
    return [...counts.entries()].map(([id, count]) => ({ id, label: id, count })).sort((a, b) => b.count - a.count)
  }, [models])
  const channels = demo === null ? realChannels : demoChannels(demo)

  const catalogByProvider = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const provider of providers) map.set(provider.id, new Set(provider.models.map(model => model.id)))
    return map
  }, [providers])

  const needle = query.trim().toLowerCase()
  const visible = useMemo(() => models.filter(model => {
    const provider = model.provider ?? model.id.split('/')[0] ?? 'other'
    if (channel !== 'all' && provider !== channel) return false
    if (needle !== '' && !model.id.toLowerCase().includes(needle) && !(model.name ?? '').toLowerCase().includes(needle)) return false
    return true
  }), [models, channel, needle])

  const allModelIds = useMemo(() => models.map(model => model.id), [models])
  const enabledSet = useMemo(() => new Set(enabledDraft), [enabledDraft])
  const dirty = !sameSet(enabledDraft, enabledModels)

  const allSelected = visible.length > 0 && visible.every(m => selected.has(m.id))
  const someSelected = visible.some(m => selected.has(m.id))

  useEffect(() => {
    if (headRef.current !== null) headRef.current.indeterminate = someSelected && !allSelected
  }, [someSelected, allSelected])

  const toggleEnabled = (modelId: string): void => {
    setEnabledDraft(prev => {
      // OMP 语义：enabledModels 为空 = 不做白名单过滤 = 全部模型可用。
      // 因而首次停用某个模型时必须把「全部」展开成显式白名单，不能从空数组开始追加。
      const base = prev.length === 0 ? allModelIds : prev
      if (!base.includes(modelId)) return [...base, modelId]
      // 不含任何条目的白名单反而会启用全部；至少留一个，避免「停用最后一个」变成「全部启用」。
      if (base.length <= 1) return prev
      return base.filter(id => id !== modelId)
    })
  }
  const bulkSet = (enable: boolean): void => {
    setEnabledDraft(prev => {
      const next = new Set(prev.length === 0 ? allModelIds : prev)
      for (const id of selected) { if (enable) next.add(id); else next.delete(id) }
      if (next.size === 0) return prev
      return [...next]
    })
  }
  const saveEnabled = async (): Promise<void> => {
    setSavingEnabled(true)
    try {
      await setConfig('enabledModels', enabledDraft)
    } finally {
      setSavingEnabled(false)
    }
  }

  const toggleSelect = (modelId: string): void => {
    setSelected(prev => { const next = new Set(prev); if (next.has(modelId)) next.delete(modelId); else next.add(modelId); return next })
  }
  const selectAll = (): void => { setSelected(new Set(visible.map(m => m.id))) }
  const clearSelect = (): void => { setSelected(new Set()) }

  const addModel = async (): Promise<void> => {
    if (addProvider === '' || addModelId.trim() === '') return
    setAdding(true)
    try {
      const ok = await providerCall({ op: 'addModel', providerId: addProvider, model: { id: addModelId.trim() } })
      if (ok) {
        setAddModelId(''); setAddingOpen(false)
      }
    } finally {
      setAdding(false)
    }
  }

  const runFetch = async (): Promise<void> => {
    setFetching(true)
    try {
      await fetchUpstream()
    } finally {
      setFetching(false)
    }
  }

  if (models.length === 0) {
    return (
      <div style={{ padding: 24, textAlign: 'center', color: PAL.text3, fontSize: 12.5 }}>
        未读取到可用模型。请先在「渠道」页配置 provider，或点击「获取模型」拉取上游。
      </div>
    )
  }

  return (
    <div>
      <p style={hintStyle}>「已启用」表示模型会出现在 OMP TUI 与 DSH 的模型选择器里。白名单为空时 OMP 默认启用全部模型；停用任一模型会写成显式白名单。在「渠道」或下方添加模型会自动启用。</p>
      {/* 工具条 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        <input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索模型" style={{ ...inputStyle, width: 180 }} />
        <ChannelFilter channels={channels} value={channel} onChange={setChannel} />
        <span style={{ flex: 1 }} />
        <button onClick={() => void runFetch()} disabled={busy || fetching} style={{ ...ghostBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: busy || fetching ? 0.6 : 1 }}>
          {fetching ? <BusyLabel text="获取中…" /> : '获取模型'}
        </button>
        <button onClick={() => setAddingOpen(open => !open)} style={ghostBtnStyle}>添加模型</button>
        <button onClick={onGoBackend} style={ghostBtnStyle}>Provider 管理</button>
        <Segmented
          options={[{ value: 'real', label: '真实' }, { value: 'few', label: '少' }, { value: 'many', label: '多' }]}
          value={demo ?? 'real'}
          onChange={v => setDemo(v === 'real' ? null : (v as 'few' | 'many'))}
          style={{ marginLeft: 4 }}
        />
      </div>

      {addingOpen
        ? (
          <div style={{ display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <select value={addProvider} onChange={event => setAddProvider(event.target.value)} style={inputStyle}>
              <option value="">选择 provider…</option>
              {providers.map(p => <option key={p.id} value={p.id}>{p.id}</option>)}
            </select>
            <input value={addModelId} onChange={event => setAddModelId(event.target.value)} placeholder="模型 id" style={{ ...inputStyle, width: 200 }} />
            <button onClick={() => void addModel()} disabled={busy || adding || addProvider === '' || addModelId.trim() === ''} style={{ ...primaryBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: busy || adding ? 0.6 : 1 }}>
              {adding ? <BusyLabel text="添加中…" color="var(--dsw-alias-label-on-color)" /> : '添加'}
            </button>
            <button onClick={() => setAddingOpen(false)} style={ghostBtnStyle}>取消</button>
          </div>
        )
        : null}

      {/* 批量条 */}
      {selected.size > 0
        ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, padding: '8px 12px', background: PAL.accentSoft, border: `1px solid ${PAL.accent}`, borderRadius: 8 }}>
            <span style={{ fontSize: 12, color: PAL.text }}>已选 {selected.size} 个模型</span>
            <span style={{ flex: 1 }} />
            <button onClick={() => bulkSet(true)} style={ghostBtnStyle}>启用</button>
            <button onClick={() => bulkSet(false)} style={ghostBtnStyle}>停用</button>
            <button onClick={clearSelect} style={ghostBtnStyle}>取消选择</button>
          </div>
        )
        : null}

      {/* 表格 */}
      <div style={{ border: `1px solid ${PAL.border}`, borderRadius: 10, overflow: 'auto', maxHeight: 420 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={{ ...thStyle, width: 32 }}><input ref={headRef} type="checkbox" checked={allSelected} onChange={() => (allSelected ? clearSelect() : selectAll())} /></th>
              <th style={thStyle}>模型</th>
              <th style={thStyle}>Provider</th>
              <th style={thStyle}>显示名</th>
              <th style={thStyle}>上下文</th>
              <th style={thStyle}>思考档位</th>
              <th style={thStyle}>状态</th>
              <th style={{ ...thStyle, width: 40 }} />
            </tr>
          </thead>
          <tbody>
            {visible.map(model => {
              const provider = model.provider ?? model.id.split('/')[0] ?? 'other'
              const shortId = model.id.includes('/') ? model.id.split('/').slice(1).join('/') : model.id
              const expanded = expandedId === model.id
              const inCatalog = (catalogByProvider.get(provider) ?? new Set<string>()).has(shortId)
              return (
                <FragmentRow
                  key={model.id}
                  model={model}
                  provider={provider}
                  shortId={shortId}
                  inCatalog={inCatalog}
                  selected={selected.has(model.id)}
                  onSelect={() => toggleSelect(model.id)}
                  expanded={expanded}
                  onToggleExpand={() => setExpandedId(expanded ? null : model.id)}
                  enabled={enabledDraft.length === 0 || enabledSet.has(model.id)}
                  onToggleEnabled={() => toggleEnabled(model.id)}
                  busy={busy}
                  providerCall={providerCall}
                />
              )
            })}
          </tbody>
        </table>
      </div>

      <SaveBar dirty={dirty} busy={busy || savingEnabled} onSave={() => void saveEnabled()} onDiscard={() => setEnabledDraft(enabledModels)} />
    </div>
  )
}

function FragmentRow(props: {
  model: ControlOmpModelInfo
  provider: string
  shortId: string
  selected: boolean
  onSelect: () => void
  expanded: boolean
  onToggleExpand: () => void
  enabled: boolean
  onToggleEnabled: () => void
  busy: boolean
  providerCall: (args: ControlOmpProvidersArgs) => Promise<boolean>
  inCatalog: boolean
}): ReactNode {
  const { model, provider, shortId, selected, onSelect, expanded, onToggleExpand, enabled, onToggleEnabled, busy, providerCall, inCatalog } = props
  return (
    <>
      <tr onClick={onToggleExpand} style={{ cursor: 'pointer' }}>
        <td style={tdStyle} onClick={event => event.stopPropagation()}><input type="checkbox" checked={selected} onChange={onSelect} /></td>
        <td style={tdStyle}>{shortId}</td>
        <td style={{ ...tdStyle, color: PAL.text2 }}>{provider}</td>
        <td style={{ ...tdStyle, color: PAL.text2 }}>{model.name ?? '—'}</td>
        <td style={{ ...tdStyle, color: PAL.text2 }}>{formatCtx(model.contextWindow)}</td>
        <td style={{ ...tdStyle, color: PAL.text2 }}>{formatLevels(model)}</td>
        <td style={tdStyle} onClick={event => event.stopPropagation()}><StatusPill enabled={enabled} onToggle={onToggleEnabled} /></td>
        <td style={tdStyle}>{expanded ? '▾' : '▸'}</td>
      </tr>
      {expanded
        ? (
          <tr>
            <td colSpan={8} style={{ padding: 0, borderBottom: `1px solid ${PAL.border}` }}>
              <ModelDetail model={model} provider={provider} busy={busy} providerCall={providerCall} inCatalog={inCatalog} />
            </td>
          </tr>
        )
        : null}
    </>
  )
}

/** 表格里的思考档位摘要：优先 models.yml 声明，其次 OMP 实测档位。 */
function formatLevels(model: ControlOmpModelInfo): string {
  const declared = model.thinking?.levels ?? []
  if (declared.length > 0) {
    const defaultLevel = model.thinking?.defaultLevel
    return declared.map(level => level === defaultLevel ? `${level}*` : level).join(' / ')
  }
  return (model.efforts ?? []).join(' / ') || '—'
}

function ModelDetail(props: {
  model: ControlOmpModelInfo
  provider: string
  busy: boolean
  providerCall: (args: ControlOmpProvidersArgs) => Promise<boolean>
  inCatalog: boolean
}): ReactNode {
  const { model, provider, busy, providerCall, inCatalog } = props
  const shortId = model.id.includes('/') ? model.id.split('/').slice(1).join('/') : model.id
  const [name, setName] = useState(model.name ?? '')
  const [contextWindow, setContextWindow] = useState(model.contextWindow === undefined ? '' : String(model.contextWindow))
  const [maxTokens, setMaxTokens] = useState(model.maxTokens === undefined ? '' : String(model.maxTokens))
  const [reasoning, setReasoning] = useState(model.reasoning === true)
  const [levels, setLevels] = useState<string[]>(model.thinking?.levels ?? [])
  const [defaultLevel, setDefaultLevel] = useState(model.thinking?.defaultLevel ?? '')
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [localError, setLocalError] = useState('')
  // 目录里的值变了（保存后宿主重拉）才重置草稿，避免输入过程中被覆盖。
  useEffect(() => {
    setName(model.name ?? '')
    setContextWindow(model.contextWindow === undefined ? '' : String(model.contextWindow))
    setMaxTokens(model.maxTokens === undefined ? '' : String(model.maxTokens))
    setReasoning(model.reasoning === true)
    setLevels(model.thinking?.levels ?? [])
    setDefaultLevel(model.thinking?.defaultLevel ?? '')
  }, [model])

  const parseCount = (raw: string, label: string): number | null => {
    if (raw.trim() === '') return null
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label}必须是正整数`)
    return value
  }

  const save = async (): Promise<void> => {
    setLocalError('')
    let cw: number | null
    let mt: number | null
    try {
      cw = parseCount(contextWindow, '上下文窗口')
      mt = parseCount(maxTokens, '最大输出 token')
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error))
      return
    }
    setSaving(true)
    try {
      const ok = await providerCall({
        op: 'updateModel',
        providerId: provider,
        modelId: shortId,
        model: {
          name: name.trim() === '' ? null : name.trim(),
          contextWindow: cw,
          maxTokens: mt,
          reasoning,
          thinkingLevels: levels.length === 0 ? null : levels,
          defaultThinkingLevel: levels.length === 0 ? null : (defaultLevel === '' ? null : defaultLevel),
        },
      })
      if (ok) setLocalError('')
    } finally {
      setSaving(false)
    }
  }

  const remove = async (): Promise<void> => {
    const confirm = typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm(`从 models.yml 删除模型 ${shortId}？DSH 里已启用的选择器会随之消失。`)
      : true
    if (!confirm) return
    setLocalError('')
    setRemoving(true)
    try {
      await providerCall({ op: 'removeModel', providerId: provider, modelId: shortId })
    } finally {
      setRemoving(false)
    }
  }

  const toggleLevel = (level: string): void => {
    const next = levels.includes(level) ? levels.filter(entry => entry !== level) : [...levels, level]
    setLevels(next)
    if (defaultLevel !== '' && !next.includes(defaultLevel)) setDefaultLevel(next[0] ?? '')
  }

  const measured = model.efforts ?? []
  const busyHere = busy || saving || removing

  return (
    <div style={{ padding: '12px 16px', background: PAL.panel, display: 'grid', gap: 10 }}>
      <div style={{ fontSize: 12, color: PAL.text2 }}>
        选择器 <code style={{ color: PAL.accentText }}>{model.id}</code>
        {measured.length > 0 ? <span style={{ marginLeft: 10 }}>OMP 实测档位：{measured.join(' / ')}</span> : null}
        {model.input === undefined ? null : <span style={{ marginLeft: 10 }}>输入：{model.input.join(' / ')}</span>}
        {inCatalog ? null : <span style={{ marginLeft: 10, color: PAL.amber }}>未在 models.yml 目录中，仅可启停</span>}
      </div>
      {inCatalog
        ? (
          <>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <label style={fieldLabelStyle}>显示名
                <input value={name} onChange={event => setName(event.target.value)} placeholder="留空使用模型 id" style={{ ...inputStyle, width: 180 }} />
              </label>
              <label style={fieldLabelStyle}>上下文窗口
                <input value={contextWindow} onChange={event => setContextWindow(event.target.value)} placeholder="如 262144" inputMode="numeric" style={{ ...inputStyle, width: 110 }} />
              </label>
              <label style={fieldLabelStyle}>最大输出
                <input value={maxTokens} onChange={event => setMaxTokens(event.target.value)} placeholder="如 65536" inputMode="numeric" style={{ ...inputStyle, width: 100 }} />
              </label>
              <label style={{ ...fieldLabelStyle, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                推理模型
                <Switch on={reasoning} onChange={setReasoning} disabled={busyHere} />
              </label>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: PAL.text3, minWidth: 56 }}>思考档位</span>
              <div style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
                {THINKING_LEVELS.map(level => {
                  const on = levels.includes(level)
                  return (
                    <button
                      key={level}
                      onClick={() => toggleLevel(level)}
                      disabled={busyHere}
                      style={{
                        border: `1px solid ${on ? PAL.accent : PAL.border2}`, borderRadius: 999,
                        background: on ? PAL.accentSoft : 'transparent', color: on ? PAL.accentText : PAL.text2,
                        fontSize: 11, padding: '3px 10px', cursor: busyHere ? 'default' : 'pointer',
                        opacity: busyHere ? 0.6 : 1,
                      }}
                    >{level}</button>
                  )
                })}
              </div>
              {measured.length > 0 && levels.length === 0
                ? (
                  <button onClick={() => { setLevels([...measured]); setDefaultLevel(measured[0] ?? '') }} disabled={busyHere} style={{ ...ghostBtnStyle, padding: '3px 9px', fontSize: 11 }}>
                    使用实测档位
                  </button>
                )
                : null}
              {levels.length === 0
                ? <span style={{ fontSize: 11, color: PAL.text3 }}>未声明档位（可选）</span>
                : (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: PAL.text3 }}>
                    默认
                    <select value={defaultLevel} onChange={event => setDefaultLevel(event.target.value)} disabled={busyHere} style={{ ...inputStyle, width: 100 }}>
                      <option value="">不指定</option>
                      {levels.map(level => <option key={level} value={level}>{level}</option>)}
                    </select>
                  </label>
                )}
            </div>
            {localError === '' ? null : <div role="alert" style={{ fontSize: 11.5, color: PAL.red }}>{localError}</div>}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button onClick={() => void save()} disabled={busyHere} style={{ ...primaryBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: busyHere ? 0.6 : 1 }}>
                {saving ? <BusyLabel text="保存中…" color="var(--dsw-alias-label-on-color)" /> : '保存字段'}
              </button>
              <button onClick={() => void remove()} disabled={busyHere} style={{ ...ghostBtnStyle, borderColor: PAL.red, color: PAL.red, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: busyHere ? 0.6 : 1 }}>
                {removing ? <BusyLabel text="删除中…" color={PAL.red} /> : '删除模型'}
              </button>
              <span style={{ fontSize: 11, color: PAL.text3 }}>上下文窗口交给 DSH 计算压缩预算；档位写入 models.yml 的 thinking.levels。</span>
            </div>
          </>
        )
        : null}
    </div>
  )
}

// —— 编排器 ——
export function OmpConsole({ control }: { control: ControlPanel }): ReactNode {
  const [entries, setEntries] = useState<Record<string, ControlOmpConfigEntry>>({})
  const [models, setModels] = useState<ControlOmpModelInfo[]>([])
  const [providers, setProviders] = useState<ControlOmpProviderInfo[]>([])
  const [upstream, setUpstream] = useState<Record<string, ControlOmpUpstreamProvider>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<ConsoleTab>('models')
  const [diffOpen, setDiffOpen] = useState(false)

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true)
    setError('')
    try {
      const [configResult, modelResult, providerResult] = await Promise.all([
        control.request<ControlOmpConfigResult>('ompConfig', { ompConfig: { op: 'list' } }, 30_000),
        control.request<ControlOmpConfigResult>('ompConfig', { ompConfig: { op: 'models' } }, 30_000).catch(() => undefined as ControlOmpConfigResult | undefined),
        control.request<ControlOmpProvidersResult>('ompProviders', { ompProviders: { op: 'list' } }, 30_000).catch(() => undefined as ControlOmpProvidersResult | undefined),
      ])
      setEntries(configResult.entries ?? {})
      setModels(modelResult?.models ?? [])
      setProviders(providerResult?.providers ?? [])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [control])

  useEffect(() => { void load() }, [load])

  const setConfig = useCallback(async (key: string, value: unknown): Promise<boolean> => {
    setBusy(true); setError(''); setNotice('')
    try {
      // enabledModels 写入后宿主还要重新发现 OMP 可用模型（最多一个 15s 发现超时）。
      await control.request('ompConfig', { ompConfig: { op: 'set', key, value } }, key === 'enabledModels' ? 60_000 : 30_000)
      setEntries(prev => ({ ...prev, [key]: { ...prev[key], value } }))
      // enabledModels 影响可用模型清单（DSH 的 tianque-omp 选择器也吃这份目录），
      // 宿主已强制刷新；这里同步重拉模型与配置，避免页面仍按旧白名单渲染。
      if (key === 'enabledModels') await load(true)
      setNotice(`已保存 ${key}`)
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally { setBusy(false) }
  }, [control, load])

  const providerCall = useCallback(async (args: ControlOmpProvidersArgs): Promise<boolean> => {
    setBusy(true); setError(''); setNotice('')
    try {
      // addModel 会连带写 enabledModels 并重新发现 OMP 模型目录，给足超时。
      await control.request<ControlOmpProvidersResult>('ompProviders', { ompProviders: args }, 60_000)
      // 宿主在 addModel 时会自动把模型加进 enabledModels 并刷新可用目录；
      // 重拉配置 + 模型 + provider，三个视图一起对齐。
      await load(true)
      setNotice('已保存 models.yml')
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally { setBusy(false) }
  }, [control, load])

  const fetchUpstream = useCallback(async (providerId?: string): Promise<void> => {
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await control.request<ControlOmpProvidersResult>('ompProviders', { ompProviders: { op: 'upstream', providerId } }, 60_000)
      const map: Record<string, ControlOmpUpstreamProvider> = {}
      for (const item of result.upstream ?? []) map[item.id] = item
      setUpstream(map)
      setDiffOpen(true)
      setNotice(providerId === undefined || providerId === ''
        ? '已拉取上游模型列表，请在差异审阅中确认'
        : `已拉取「${providerId}」的上游模型，请在差异审阅中确认`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally { setBusy(false) }
  }, [control])

  const applyDiff = useCallback(async (applyNew: DiffApplyModel[], removeMissing: DiffApplyModel[]): Promise<void> => {
    setBusy(true); setError('')
    try {
      for (const item of applyNew) {
        // 上游给了上下文 / 最大输出 / 模态就一并写进 models.yml，加进来就能直接用于
        // 压缩预算与 CUA 能力判断；上游没给的字段不写（避免伪造）。
        await control.request('ompProviders', {
          ompProviders: {
            op: 'addModel',
            providerId: item.providerId,
            model: {
              id: item.modelId,
              ...(item.contextWindow === undefined ? {} : { contextWindow: item.contextWindow }),
              ...(item.maxTokens === undefined ? {} : { maxTokens: item.maxTokens }),
              ...(item.input === undefined ? {} : { input: item.input }),
            },
          },
        }, 60_000)
      }
      for (const item of removeMissing) {
        await control.request('ompProviders', { ompProviders: { op: 'removeModel', providerId: item.providerId, modelId: item.modelId } }, 60_000)
      }
      await load(true)
      setDiffOpen(false)
      setNotice(`已应用 ${applyNew.length + removeMissing.length} 项变更`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally { setBusy(false) }
  }, [control, load])

  const enabledModels = useMemo(() => {
    const raw = entries.enabledModels?.value
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
  }, [entries])
  // 模型页必须展示 models.yml 里已配置但未启用的模型：OMP 的 get_available_models
  // 被 enabledModels 白名单过滤过，只拿它会把这类模型整批藏掉，用户无从启用。
  const consoleModels = useMemo(() => mergeConsoleModels(models, providers), [models, providers])
  const modelRoles = useMemo<Record<string, string>>(() => {
    const raw = entries.modelRoles?.value
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    }
    return {}
  }, [entries])

  return (
    <section style={{ background: PAL.card, border: `1px solid ${PAL.border}`, borderRadius: 12, overflow: 'hidden' }}>
      <style>{SPINNER_CSS}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', borderBottom: `1px solid ${PAL.border}`, background: PAL.panel }}>
        <AccentBar />
        <h3 style={{ margin: 0, fontSize: 14, color: PAL.text, fontWeight: 600 }}>OMP 设置</h3>
        <span title="dsh-tianque-backend-bridge 版本" style={{ padding: '1px 7px', borderRadius: 8, background: PAL.accentSoft, color: PAL.accentText, fontSize: 10.5, fontWeight: 600 }}>v{PLUGIN_VERSION}</span>
        <span style={{ flex: 1 }} />
        <Segmented options={TABS.map(t => ({ value: t.value, label: t.label }))} value={tab} onChange={v => setTab(v as ConsoleTab)} />
      </div>

      <div style={{ padding: 16 }}>
        {error === '' ? null : (
          <div role="alert" style={{ marginBottom: 12, padding: '9px 12px', background: PAL.redSoft, border: `1px solid ${PAL.red}`, borderRadius: 8, fontSize: 12, color: PAL.red }}>{error}</div>
        )}
        {notice === '' ? null : (
          <div role="status" style={{ marginBottom: 12, padding: '9px 12px', background: PAL.greenSoft, border: `1px solid ${PAL.green}`, borderRadius: 8, fontSize: 12, color: PAL.green }}>{notice}</div>
        )}

        {loading
          ? <div style={{ padding: 24, color: PAL.text3, fontSize: 12.5 }}>加载 OMP 配置…</div>
          : tab === 'models'
            ? (
              <ModelsTab
                models={consoleModels}
                providers={providers}
                enabledModels={enabledModels}
                setConfig={setConfig}
                providerCall={providerCall}
                fetchUpstream={fetchUpstream}
                onGoBackend={() => setTab('backend')}
                busy={busy}
              />
            )
            : tab === 'roles'
              ? <RolesTab models={models} roles={modelRoles} onSet={setConfig} busy={busy} />
              : tab === 'capability'
                ? <CapabilityTab entries={entries} onSet={setConfig} busy={busy} />
                : tab === 'advanced'
                  ? <AdvancedTab entries={entries} onSet={setConfig} busy={busy} control={control} />
                  : <BackendTab providers={providers} onProvider={providerCall} fetchUpstream={fetchUpstream} busy={busy} />}
      </div>

      {diffOpen
        ? <DiffModal upstream={upstream} providers={providers} onClose={() => setDiffOpen(false)} onApply={applyDiff} busy={busy} />
        : null}
    </section>
  )
}

function CapabilityTabBody(props: {
  entries: Record<string, ControlOmpConfigEntry>
  onSet: (key: string, value: unknown) => Promise<boolean>
  busy: boolean
}): ReactNode {
  return <CapabilityTab {...props} />
}
