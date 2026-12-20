import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type {
  ControlOmpConfigEntry,
  ControlOmpModelInfo,
  ControlOmpProviderInfo,
  ControlOmpProvidersArgs,
} from '../shared/control.js'
import { ChipGroup, type ControlPanel, formatCtx, PAL, SetRow, Switch } from './omp-ui.js'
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
  border: 'none', background: PAL.accentStrong, color: '#FFFFFF',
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

export function RolesTab(props: {
  models: ControlOmpModelInfo[]
  roles: Record<string, string>
  efforts: Record<string, string>
  onSet: (key: string, value: unknown) => Promise<boolean>
  busy: boolean
}): ReactNode {
  const { models, roles, efforts, onSet, busy } = props
  const [roleDraft, setRoleDraft] = useState<Record<string, string>>(roles)
  const [effortDraft, setEffortDraft] = useState<Record<string, string>>(efforts)
  useEffect(() => { setRoleDraft(roles) }, [roles])
  useEffect(() => { setEffortDraft(efforts) }, [efforts])
  const roleDirty = ROLE_DEFS.some(role => (roleDraft[role.key] ?? '') !== (roles[role.key] ?? ''))
  const effortDirty = ROLE_DEFS.some(role => (effortDraft[role.key] ?? '') !== (efforts[role.key] ?? ''))
  const dirty = roleDirty || effortDirty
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
    if (roleDirty) await onSet('modelRoles', roleDraft)
    if (effortDirty) await onSet('modelRoleEfforts', effortDraft)
  }
  return (
    <div>
      <p style={hintStyle}>为常用角色指定默认模型与思考档位；保存后对新会话生效。</p>
      {ROLE_DEFS.map(role => (
        <SetRow key={role.key} label={role.label} desc={`modelRoles.${role.key}`}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <select
              value={roleDraft[role.key] ?? ''}
              onChange={event => setRoleDraft({ ...roleDraft, [role.key]: event.target.value })}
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
              value={effortDraft[role.key]}
              onChange={value => setEffortDraft({ ...effortDraft, [role.key]: value })}
            />
          </div>
        </SetRow>
      ))}
      <SaveBar dirty={dirty} busy={busy} onSave={() => void save()} onDiscard={() => { setRoleDraft(roles); setEffortDraft(efforts) }} />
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
  'defaultThinkingLevel': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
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
      const next = Number(event.target.value)
      if (Number.isFinite(next)) void onSet(entryKey, next)
    }} style={{ ...inputStyle, width: 90 }} />
  }
  const enumOptions = ENUM_OPTIONS[entryKey]
  if (enumOptions !== undefined) {
    return <ChipGroup options={[...enumOptions]} value={typeof entry.value === 'string' ? entry.value : undefined} onChange={value => void onSet(entryKey, value)} />
  }
  return <input type="text" defaultValue={typeof entry.value === 'string' ? entry.value : ''} onBlur={event => {
    const next = event.target.value
    if (next !== '') void onSet(entryKey, next)
  }} style={{ ...inputStyle, width: 200 }} />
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
  if (providers.length === 0) {
    return <p style={hintStyle}>未读到 models.yml，或其中没有 provider。</p>
  }
  return (
    <div>
      <p style={hintStyle}>models.yml 的 provider 目录：baseUrl / api / apiKey 与模型增删。密钥只留在主机侧，不回显。</p>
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
              disabled={busy}
              onClick={() => void fetchUpstream(provider.id)}
              style={{ ...ghostBtnStyle, padding: '4px 11px', fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 5, opacity: busy ? 0.6 : 1, borderColor: PAL.border2 }}
              title={`拉取「${provider.id}」的上游模型清单，差异审阅后可加入 models.yml`}
            >获取上游模型</button>
          </div>
          <div style={{ fontSize: 12, fontWeight: 600, color: PAL.text2, margin: '2px 0 0' }}>连接方式</div>
          <SetRow label="baseUrl" desc="上游 API 地址">
            <input defaultValue={provider.baseUrl ?? ''} onBlur={event => {
              const value = event.target.value.trim()
              if (value !== '' && value !== (provider.baseUrl ?? '')) void onProvider({ op: 'setField', providerId: provider.id, field: 'baseUrl', value })
            }} style={{ ...inputStyle, width: 240 }} />
          </SetRow>
          <SetRow label="api" desc="API 协议标识">
            <input defaultValue={provider.api ?? ''} onBlur={event => {
              const value = event.target.value.trim()
              if (value !== '' && value !== (provider.api ?? '')) void onProvider({ op: 'setField', providerId: provider.id, field: 'api', value })
            }} style={{ ...inputStyle, width: 160 }} />
          </SetRow>
          <SetRow label="apiKey" desc="密钥（不回显）">
            <input
              value={apiKeyDraft[provider.id] ?? ''}
              onChange={event => setApiKeyDraft({ ...apiKeyDraft, [provider.id]: event.target.value })}
              placeholder={provider.hasApiKey ? '更换密钥…' : '输入密钥…'}
              style={{ ...inputStyle, width: 200 }}
            />
            <button
              disabled={busy || (apiKeyDraft[provider.id] ?? '').trim() === ''}
              onClick={() => void onProvider({ op: 'setField', providerId: provider.id, field: 'apiKey', value: (apiKeyDraft[provider.id] ?? '').trim() }).then(() => setApiKeyDraft({ ...apiKeyDraft, [provider.id]: '' }))}
              style={{ ...primaryBtnStyle, opacity: busy ? 0.6 : 1 }}
            >保存</button>
          </SetRow>
          <div style={{ marginTop: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 7 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: PAL.text2 }}>模型</span>
              <span style={{ fontSize: 10.5, color: PAL.text3, background: PAL.card2, border: `1px solid ${PAL.border}`, borderRadius: 999, padding: '1px 8px', whiteSpace: 'nowrap' }}>{provider.models.length}</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {provider.models.map(model => (
                <span key={model.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, border: `1px solid ${PAL.border2}`, borderRadius: 999, padding: '3px 4px 3px 11px', fontSize: 11.5, color: PAL.text, background: PAL.card2, whiteSpace: 'nowrap' }}>
                  {model.id}
                  <button
                    onClick={() => void onProvider({ op: 'removeModel', providerId: provider.id, modelId: model.id })}
                    style={{ border: 'none', background: PAL.border, color: PAL.text3, cursor: 'pointer', fontSize: 11, width: 16, height: 16, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, lineHeight: 1, flexShrink: 0 }}
                    title="移除"
                  >×</button>
                </span>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input
                value={newModel[provider.id] ?? ''}
                onChange={event => setNewModel({ ...newModel, [provider.id]: event.target.value })}
                placeholder="新增模型 id…"
                style={{ ...inputStyle, width: 200 }}
              />
              <button
                disabled={busy || (newModel[provider.id] ?? '').trim() === ''}
                onClick={() => void onProvider({ op: 'addModel', providerId: provider.id, model: { id: (newModel[provider.id] ?? '').trim() } }).then(() => setNewModel({ ...newModel, [provider.id]: '' }))}
                style={{ ...ghostBtnStyle, opacity: busy ? 0.6 : 1 }}
              >添加</button>
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

// 供模型页复用的上下文格式化再导出，避免重复 import。
export { formatCtx }
