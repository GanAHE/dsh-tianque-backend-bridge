import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type {
  ControlOmpConfigEntry,
  ControlOmpModelInfo,
  ControlOmpProviderInfo,
  ControlOmpProvidersArgs,
} from '../shared/control.js'
import { applyRoleDrafts, joinRoleSelector, splitRoleSelector } from '../shared/omp-roles.js'
import { BusyLabel, ChipGroup, type ControlPanel, formatCtx, PAL, SetRow, Spinner, Switch } from './omp-ui.js'
import { MemoryStoragePanel } from './omp-memory-panel.js'
import { zhDesc } from './omp-i18n.js'

const inputStyle: CSSProperties = {
  background: PAL.card2, border: `1px solid ${PAL.border}`, borderRadius: 7,
  color: PAL.text, fontSize: 12, padding: '5px 8px', outline: 'none', minWidth: 0,
}
const selectStyle: CSSProperties = {
  background: PAL.card2, border: `1px solid ${PAL.border}`, borderRadius: 7,
  color: PAL.text, fontSize: 12, padding: '5px 8px', outline: 'none', maxWidth: 260,
}
const hintStyle: CSSProperties = { margin: '0 0 10px', fontSize: 11.5, color: PAL.text3, lineHeight: 1.5 }
const ghostBtnStyle: CSSProperties = {
  border: `1px solid ${PAL.border2}`, background: 'transparent', color: PAL.text2,
  borderRadius: 7, padding: '5px 12px', fontSize: 12, cursor: 'pointer',
}
const primaryBtnStyle: CSSProperties = {
  border: 'none', background: PAL.accentStrong, color: 'var(--dsw-alias-label-on-color)',
  borderRadius: 7, padding: '5px 14px', fontSize: 12, cursor: 'pointer', fontWeight: 600,
}

/** 未保存更改时出现的保存条。 */
export function SaveBar(props: { dirty: boolean; busy: boolean; onSave: () => void; onDiscard?: () => void }): ReactNode {
  const { dirty, busy, onSave, onDiscard } = props
  if (!dirty) return null
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, padding: '10px 12px', background: PAL.accentSoft, border: `1px solid ${PAL.accent}`, borderRadius: 8 }}>
      <span style={{ width: 7, height: 7, borderRadius: '50%', background: PAL.amber, flexShrink: 0 }} />
      <span style={{ fontSize: 12, color: PAL.text }}>有未保存的更改</span>
      <span style={{ flex: 1 }} />
      {onDiscard === undefined ? null : <button onClick={onDiscard} style={ghostBtnStyle}>放弃</button>}
      <button onClick={onSave} disabled={busy} style={{ ...primaryBtnStyle, opacity: busy ? 0.6 : 1 }}>{busy ? '保存中…' : '保存'}</button>
    </div>
  )
}

// —— 角色 ——
const ROLE_DEFS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'default', label: '默认' },
  { key: 'reasoning', label: '推理' },
  { key: 'vision', label: '视觉' },
  { key: 'fast', label: '快速' },
]
const EFFORT_OPTIONS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function roleDraftsOf(
  roles: Record<string, string>,
  knownSelectors: ReadonlySet<string>,
): { models: Record<string, string>; efforts: Record<string, string> } {
  const models: Record<string, string> = {}
  const efforts: Record<string, string> = {}
  for (const role of ROLE_DEFS) {
    const { model, effort } = splitRoleSelector(roles[role.key] ?? '', knownSelectors)
    models[role.key] = model
    efforts[role.key] = effort ?? ''
  }
  return { models, efforts }
}

export function RolesTab(props: {
  models: ControlOmpModelInfo[]
  roles: Record<string, string>
  onSet: (key: string, value: unknown) => Promise<boolean>
  busy: boolean
}): ReactNode {
  const { models, roles, onSet, busy } = props
  const knownSelectors = new Set(models.map(model => model.id))
  const initial = roleDraftsOf(roles, knownSelectors)
  const [roleDraft, setRoleDraft] = useState<Record<string, string>>(initial.models)
  const [effortDraft, setEffortDraft] = useState<Record<string, string>>(initial.efforts)
  useEffect(() => {
    const next = roleDraftsOf(roles, new Set(models.map(model => model.id)))
    setRoleDraft(next.models)
    setEffortDraft(next.efforts)
  }, [roles, models])
  // 档位是 modelRoles 选择器值的一部分（`:max` 后缀），不是独立配置键。
  const dirty = ROLE_DEFS.some(role => joinRoleSelector(roleDraft[role.key] ?? '', effortDraft[role.key]) !== (roles[role.key] ?? '').trim())
  // 按 provider（渠道）分组，便于直接定位想要的渠道。
  const modelGroups = (() => {
    const byProvider = new Map<string, Array<{ value: string; label: string }>>()
    for (const model of models) {
      const provider = model.provider ?? model.id.split('/')[0] ?? 'other'
      const list = byProvider.get(provider) ?? []
      list.push({ value: model.id, label: model.name ?? model.id })
      byProvider.set(provider, list)
    }
    return [...byProvider.entries()].map(([provider, options]) => ({ provider, options }))
  })()
  const save = async (): Promise<void> => {
    if (!dirty) return
    // 保留 judge/advisor/... 等页面外的角色，只替换这四个角色的选择器值。
    const next = applyRoleDrafts(roles, roleDraft, effortDraft, ROLE_DEFS.map(role => role.key))
    await onSet('modelRoles', next)
  }
  return (
    <div>
      <p style={hintStyle}>为常用角色指定默认模型与思考档位；档位写成模型选择器的 <code>:档位</code> 后缀（OMP 没有独立的 modelRoleEfforts 配置键），保存后对新会话生效。</p>
      {ROLE_DEFS.map(role => (
        <SetRow key={role.key} label={role.label} desc={`modelRoles.${role.key}`}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <select
              value={roleDraft[role.key] ?? ''}
              onChange={event => {
                const model = event.target.value
                setRoleDraft({ ...roleDraft, [role.key]: model })
                if (model === '') setEffortDraft({ ...effortDraft, [role.key]: '' })
              }}
              style={selectStyle}
            >
              <option value="">（未设置）</option>
              {modelGroups.map(group => (
                <optgroup key={group.provider} label={group.provider}>
                  {group.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </optgroup>
              ))}
            </select>
            <ChipGroup
              options={EFFORT_OPTIONS}
              value={(effortDraft[role.key] ?? '') === '' ? undefined : effortDraft[role.key]}
              onChange={value => setEffortDraft({ ...effortDraft, [role.key]: value })}
            />
          </div>
        </SetRow>
      ))}
      <SaveBar
        dirty={dirty}
        busy={busy}
        onSave={() => void save()}
        onDiscard={() => {
          const next = roleDraftsOf(roles, knownSelectors)
          setRoleDraft(next.models)
          setEffortDraft(next.efforts)
        }}
      />
    </div>
  )
}

// —— 能力 ——
const CAPABILITY_ITEMS: ReadonlyArray<{ key: string; label: string; desc: string }> = [
  { key: 'computer.enabled', label: 'Computer Use', desc: '允许代理操控桌面（截屏 / 鼠标 / 键盘）' },
  { key: 'web_search.enabled', label: 'Web 搜索', desc: '允许代理联网搜索' },
  { key: 'github.enabled', label: 'GitHub 工具', desc: '允许代理调用 GitHub' },
  { key: 'fetch.enabled', label: 'Fetch 抓取', desc: '允许代理抓取网页内容' },
  { key: 'todo.enabled', label: 'Todo 提醒', desc: '任务清单与提醒' },
]

export function CapabilityTab(props: {
  entries: Record<string, ControlOmpConfigEntry>
  onSet: (key: string, value: unknown) => Promise<boolean>
  busy: boolean
}): ReactNode {
  const { entries, onSet, busy } = props
  return (
    <div>
      <p style={hintStyle}>影响代理可用能力的开关；写入经 omp CLI 校验，保存后对新会话生效。</p>
      {CAPABILITY_ITEMS.map(item => {
        const entry = entries[item.key]
        const on = entry?.value === true
        return (
          <SetRow key={item.key} label={item.label} desc={item.desc}>
            <Switch on={on} disabled={busy} onChange={value => void onSet(item.key, value)} />
          </SetRow>
        )
      })}
    </div>
  )
}

// —— 高级（按 OMP 配置分组，排除终端 TUI 死配置） ——
const ADV_GROUPS: ReadonlyArray<{ label: string; prefixes: ReadonlyArray<string> }> = [
  { label: '记忆', prefixes: ['memory', 'memories', 'autolearn', 'mnemopi', 'hindsight'] },
  { label: '上下文与压缩', prefixes: ['context', 'compaction', 'images', 'extendedContext'] },
  { label: '文件与编辑', prefixes: ['files', 'edit', 'lsp', 'read'] },
  { label: 'Shell 执行', prefixes: ['shell', 'bash', 'eval', 'python'] },
  { label: '任务与隔离', prefixes: ['tasks', 'worktree', 'task'] },
  { label: '工具', prefixes: ['tools', 'todo', 'web_search', 'github', 'fetch', 'checkpoint', 'security'] },
  { label: '推理与重试', prefixes: ['model', 'retry', 'advisor', 'personality', 'temperature', 'topP', 'topK', 'defaultThinkingLevel', 'textVerbosity'] },
  { label: '提供商', prefixes: ['providers', 'usage', 'secrets'] },
  { label: '交互', prefixes: ['interaction', 'autoResume'] },
]
const EXCLUDED_HEADS = new Set(['appearance', 'tui', 'display', 'title', 'statusLine', 'composer', 'symbolPreset', 'colorBlindMode', 'internal'])
const ENUM_OPTIONS: Record<string, ReadonlyArray<string>> = {
  'memory.backend': ['off', 'local', 'hindsight', 'mnemopi', 'sharpshooter'],
  'edit.mode': ['apply_patch', 'hashline', 'patch', 'replace', 'sloppy', 'magic'],
  'defaultThinkingLevel': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'],
  'secrets.enabled': ['auto', 'on', 'off'],
}

function groupOf(key: string): string | undefined {
  const head = key.split('.')[0] ?? key
  if (EXCLUDED_HEADS.has(head)) return undefined
  for (const group of ADV_GROUPS) {
    if (group.prefixes.includes(head)) return group.label
  }
  return undefined
}

function ConfigControl(props: {
  entryKey: string
  entry: ControlOmpConfigEntry
  onSet: (key: string, value: unknown) => Promise<boolean>
  busy: boolean
}): ReactNode {
  const { entryKey, entry, onSet, busy } = props
  const type = entry.type ?? 'string'
  if (entry.redacted === true) {
    return <span style={{ fontSize: 11, color: PAL.text3 }}>已配置（不回显）</span>
  }
  if (type === 'boolean') {
    return <Switch on={entry.value === true} disabled={busy} onChange={value => void onSet(entryKey, value)} />
  }
  if (type === 'number') {
    return <input type="number" defaultValue={typeof entry.value === 'number' ? entry.value : ''} onBlur={event => {
      if (event.target.value.trim() === '') return
      const next = Number(event.target.value)
      if (Number.isFinite(next) && next !== entry.value) void onSet(entryKey, next)
    }} style={{ ...inputStyle, width: 90 }} />
  }
  const enumOptions = ENUM_OPTIONS[entryKey]
  if (enumOptions !== undefined) {
    // 兼容宿主里已有的、尚未收录进预设表的枚举值：把它显示出来，而不是让当前值隐身。
    const options = [...enumOptions]
    if (typeof entry.value === 'string' && entry.value !== '' && !options.includes(entry.value)) options.push(entry.value)
    return <ChipGroup options={options} value={typeof entry.value === 'string' ? entry.value : undefined} onChange={value => void onSet(entryKey, value)} />
  }
  if (type === 'array' || type === 'record') {
    return <JsonConfigControl entryKey={entryKey} entry={entry} valueType={type} onSet={onSet} busy={busy} />
  }
  return <input type="text" defaultValue={typeof entry.value === 'string' ? entry.value : ''} onBlur={event => {
    const next = event.target.value
    if (next !== '' && next !== entry.value) void onSet(entryKey, next)
  }} style={{ ...inputStyle, width: 200 }} />
}

/**
 * 数组 / record 配置的 JSON 编辑器。
 *
 * OMP 的 config list 里带 type=array/record（enabledModels、modelRoles、modelPresets…）。
 * 旧实现把它们也渲染成普通文本框：默认值不是字符串 → 输入框是空的，失焦还会把字符串
 * 写回数组/对象类型的键，导致 `omp config set` 校验失败。这里用 JSON 文本框，应用前
 * 先 parse 并校验类型，失败只显示本地错误、不调用宿主写配置。
 */
function JsonConfigControl(props: {
  entryKey: string
  entry: ControlOmpConfigEntry
  valueType: 'array' | 'record'
  onSet: (key: string, value: unknown) => Promise<boolean>
  busy: boolean
}): ReactNode {
  const { entryKey, entry, valueType, onSet, busy } = props
  const fallback = valueType === 'array' ? '[]' : '{}'
  const pretty = (value: unknown): string => {
    if (value === undefined) return fallback
    try {
      return JSON.stringify(value, null, 2) ?? fallback
    } catch {
      return fallback
    }
  }
  const current = pretty(entry.value)
  const [draft, setDraft] = useState(current)
  const [error, setError] = useState('')
  useEffect(() => {
    setDraft(current)
    setError('')
  }, [current])
  const apply = async (): Promise<void> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(draft)
    } catch (reason) {
      setError(`JSON 解析失败：${reason instanceof Error ? reason.message : String(reason)}`)
      return
    }
    if (valueType === 'array' ? !Array.isArray(parsed) : parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError(valueType === 'array' ? '需要一个 JSON 数组' : '需要一个 JSON 对象')
      return
    }
    setError('')
    const ok = await onSet(entryKey, parsed)
    if (ok) setDraft(JSON.stringify(parsed, null, 2))
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end', width: '100%' }}>
      <textarea
        value={draft}
        onChange={event => setDraft(event.target.value)}
        disabled={busy}
        spellCheck={false}
        rows={Math.min(10, Math.max(3, draft.split('\n').length))}
        aria-label={`${entryKey} JSON`}
        style={{ ...inputStyle, width: 'min(420px, 100%)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5, lineHeight: 1.5, resize: 'vertical' }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
        {error === '' ? null : <span role="alert" style={{ fontSize: 11, color: PAL.red }}>{error}</span>}
        <button
          onClick={() => void apply()}
          disabled={busy || draft === current}
          style={{ ...primaryBtnStyle, opacity: busy || draft === current ? 0.55 : 1 }}
        >应用 JSON</button>
      </div>
    </div>
  )
}

export function AdvancedTab(props: {
  entries: Record<string, ControlOmpConfigEntry>
  onSet: (key: string, value: unknown) => Promise<boolean>
  busy: boolean
  control?: ControlPanel
}): ReactNode {
  const { entries, onSet, busy, control } = props
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const grouped = new Map<string, Array<[string, ControlOmpConfigEntry]>>()
  let matched = 0
  for (const [key, entry] of Object.entries(entries)) {
    const group = groupOf(key)
    if (group === undefined) continue
    if (needle !== '' && !key.toLowerCase().includes(needle) && !(entry.description ?? '').toLowerCase().includes(needle)) continue
    matched += 1
    const list = grouped.get(group) ?? []
    list.push([key, entry])
    grouped.set(group, list)
  }
  return (
    <div>
      <p style={hintStyle}>按 OMP 配置分组呈现，只收录「改动后立即影响 DSH 内这个后端」的项；终端 TUI 外观等死配置已排除。</p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索配置键或说明" style={{ ...inputStyle, flex: 1 }} />
        <span style={{ fontSize: 11.5, color: PAL.text3 }}>匹配 {matched} 项</span>
      </div>
      {ADV_GROUPS.map(group => {
        const list = grouped.get(group.label)
        if (list === undefined || list.length === 0) return null
        return (
          <div key={group.label} style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: PAL.accentText, padding: '6px 0', borderBottom: `1px solid ${PAL.border2}`, marginBottom: 4 }}>{group.label}</div>
            {group.label === '记忆' ? (
              <MemoryStoragePanel control={control} backend={entries['memory.backend']?.value} busy={busy} />
            ) : null}
            {list.map(([key, entry]) => (
              <SetRow key={key} label={key} desc={zhDesc(key, entry.description)}>
                <ConfigControl entryKey={key} entry={entry} onSet={onSet} busy={busy} />
              </SetRow>
            ))}
          </div>
        )
      })}
    </div>
  )
}

// —— 渠道（models.yml provider 目录） ——
export function BackendTab(props: {
  providers: ControlOmpProviderInfo[]
  onProvider: (args: ControlOmpProvidersArgs) => Promise<boolean>
  fetchUpstream: (providerId?: string) => Promise<void>
  busy: boolean
}): ReactNode {
  const { providers, onProvider, fetchUpstream, busy } = props
  const [apiKeyDraft, setApiKeyDraft] = useState<Record<string, string>>({})
  const [newModel, setNewModel] = useState<Record<string, string>>({})
  // 每个动作单独记录进行中的 provider / 模型，避免一个全局 busy 让所有按钮一起转。
  const [fetchingId, setFetchingId] = useState<string | null>(null)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [removingKey, setRemovingKey] = useState<string | null>(null)
  const [addingId, setAddingId] = useState<string | null>(null)
  const [savingField, setSavingField] = useState<string | null>(null)
  if (providers.length === 0) {
    return <p style={hintStyle}>未读到 models.yml，或其中没有 provider。</p>
  }
  const runFetch = async (providerId: string): Promise<void> => {
    setFetchingId(providerId)
    try {
      await fetchUpstream(providerId)
    } finally {
      setFetchingId(null)
    }
  }
  const saveApiKey = async (providerId: string): Promise<void> => {
    const value = (apiKeyDraft[providerId] ?? '').trim()
    if (value === '') return
    setSavingKey(providerId)
    try {
      const ok = await onProvider({ op: 'setField', providerId, field: 'apiKey', value })
      if (ok) setApiKeyDraft({ ...apiKeyDraft, [providerId]: '' })
    } finally {
      setSavingKey(null)
    }
  }
  const removeModel = async (providerId: string, modelId: string): Promise<void> => {
    setRemovingKey(`${providerId}/${modelId}`)
    try {
      await onProvider({ op: 'removeModel', providerId, modelId })
    } finally {
      setRemovingKey(null)
    }
  }
  const saveField = async (providerId: string, field: 'baseUrl' | 'api', value: string): Promise<void> => {
    setSavingField(`${providerId}/${field}`)
    try {
      await onProvider({ op: 'setField', providerId, field, value })
    } finally {
      setSavingField(null)
    }
  }
  const addModel = async (providerId: string): Promise<void> => {
    const id = (newModel[providerId] ?? '').trim()
    if (id === '') return
    setAddingId(providerId)
    try {
      const ok = await onProvider({ op: 'addModel', providerId, model: { id } })
      if (ok) setNewModel({ ...newModel, [providerId]: '' })
    } finally {
      setAddingId(null)
    }
  }
  return (
    <div>
      <p style={hintStyle}>models.yml 的 provider 目录：baseUrl / api / apiKey 与模型增删。密钥只留在主机侧，不回显；上游提供上下文窗口时会随「获取上游模型」一并写入。</p>
      {providers.map(provider => (
        <div key={provider.id} style={{ border: `1px solid ${PAL.border}`, borderRadius: 10, padding: '12px 14px', marginBottom: 12, background: PAL.panel }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: PAL.text }}>{provider.id}</span>
            <span style={{ fontSize: 11, color: PAL.text2, background: PAL.card2, border: `1px solid ${PAL.border}`, borderRadius: 999, padding: '2px 9px', whiteSpace: 'nowrap' }}>{provider.models.length} 个模型</span>
            {provider.hasApiKey
              ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: PAL.green, background: PAL.greenSoft, border: `1px solid ${PAL.green}`, borderRadius: 999, padding: '2px 9px', whiteSpace: 'nowrap' }}><span style={{ width: 6, height: 6, borderRadius: '50%', background: PAL.green }} />密钥已配置</span>
              : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: PAL.amber, background: PAL.amberSoft, border: `1px solid ${PAL.amber}`, borderRadius: 999, padding: '2px 9px', whiteSpace: 'nowrap' }}><span style={{ width: 6, height: 6, borderRadius: '50%', background: PAL.amber }} />未配置密钥</span>}
            <span style={{ flex: 1 }} />
            <button
              disabled={busy || fetchingId !== null}
              onClick={() => void runFetch(provider.id)}
              style={{ ...ghostBtnStyle, padding: '4px 11px', fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 5, opacity: busy || fetchingId !== null ? 0.6 : 1, borderColor: PAL.border2 }}
              title={`拉取「${provider.id}」的上游模型清单，差异审阅后可加入 models.yml`}
            >{fetchingId === provider.id ? <BusyLabel text="拉取中…" /> : '获取上游模型'}</button>
          </div>
          <div style={{ fontSize: 12, fontWeight: 600, color: PAL.text2, margin: '2px 0 0' }}>连接方式</div>
          <SetRow label="baseUrl" desc="上游 API 地址">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input defaultValue={provider.baseUrl ?? ''} disabled={savingField !== null} onBlur={event => {
                const value = event.target.value.trim()
                if (value !== '' && value !== (provider.baseUrl ?? '')) void saveField(provider.id, 'baseUrl', value)
              }} style={{ ...inputStyle, width: 240 }} />
              {savingField === `${provider.id}/baseUrl` ? <Spinner /> : null}
            </span>
          </SetRow>
          <SetRow label="api" desc="API 协议标识">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input defaultValue={provider.api ?? ''} disabled={savingField !== null} onBlur={event => {
                const value = event.target.value.trim()
                if (value !== '' && value !== (provider.api ?? '')) void saveField(provider.id, 'api', value)
              }} style={{ ...inputStyle, width: 160 }} />
              {savingField === `${provider.id}/api` ? <Spinner /> : null}
            </span>
          </SetRow>
          <SetRow label="apiKey" desc="密钥（不回显）">
            <input
              value={apiKeyDraft[provider.id] ?? ''}
              onChange={event => setApiKeyDraft({ ...apiKeyDraft, [provider.id]: event.target.value })}
              placeholder={provider.hasApiKey ? '更换密钥…' : '输入密钥…'}
              style={{ ...inputStyle, width: 200 }}
            />
            <button
              disabled={busy || savingKey !== null || (apiKeyDraft[provider.id] ?? '').trim() === ''}
              onClick={() => void saveApiKey(provider.id)}
              style={{ ...primaryBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: busy || savingKey !== null ? 0.6 : 1 }}
            >{savingKey === provider.id ? <BusyLabel text="保存中…" color="var(--dsw-alias-label-on-color)" /> : '保存'}</button>
          </SetRow>
          <div style={{ marginTop: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 7 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: PAL.text2 }}>模型</span>
              <span style={{ fontSize: 10.5, color: PAL.text3, background: PAL.card2, border: `1px solid ${PAL.border}`, borderRadius: 999, padding: '1px 8px', whiteSpace: 'nowrap' }}>{provider.models.length}</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {provider.models.map(model => {
                const rowKey = `${provider.id}/${model.id}`
                const removing = removingKey === rowKey
                const ctx = model.contextWindow === undefined ? '' : ` · ${formatCtx(model.contextWindow)}`
                const levels = model.thinking?.levels ?? []
                return (
                  <span key={model.id} title={[model.name, model.contextWindow === undefined ? '' : `上下文 ${model.contextWindow}`, levels.length ? `档位 ${levels.join('/')}` : ''].filter(Boolean).join('，')} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, border: `1px solid ${PAL.border2}`, borderRadius: 999, padding: '3px 4px 3px 11px', fontSize: 11.5, color: PAL.text, background: PAL.card2, whiteSpace: 'nowrap' }}>
                    {model.id}{ctx}
                    <button
                      onClick={() => void removeModel(provider.id, model.id)}
                      disabled={removingKey !== null}
                      style={{ border: 'none', background: PAL.border, color: PAL.text3, cursor: removingKey !== null ? 'default' : 'pointer', fontSize: 11, width: 16, height: 16, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, lineHeight: 1, flexShrink: 0, opacity: removingKey !== null && !removing ? 0.5 : 1 }}
                      title="移除"
                    >{removing ? <Spinner size={9} color={PAL.text3} /> : '×'}</button>
                  </span>
                )
              })}
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input
                value={newModel[provider.id] ?? ''}
                onChange={event => setNewModel({ ...newModel, [provider.id]: event.target.value })}
                placeholder="新增模型 id…"
                style={{ ...inputStyle, width: 200 }}
              />
              <button
                disabled={busy || addingId !== null || (newModel[provider.id] ?? '').trim() === ''}
                onClick={() => void addModel(provider.id)}
                style={{ ...ghostBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: busy || addingId !== null ? 0.6 : 1 }}
              >{addingId === provider.id ? <BusyLabel text="添加中…" /> : '添加'}</button>
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

// 供模型页复用的上下文格式化再导出，避免重复 import。
export { formatCtx }
