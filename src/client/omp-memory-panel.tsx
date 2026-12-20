import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type { ControlOmpMemoryResult } from '../shared/control.js'
import { type ControlPanel, PAL } from './omp-ui.js'

const ghostBtnStyle: CSSProperties = {
  border: `1px solid ${PAL.border2}`, background: 'transparent', color: PAL.text2,
  borderRadius: 7, padding: '4px 10px', fontSize: 11.5, cursor: 'pointer',
}
const deleteBtnStyle: CSSProperties = {
  border: `1px solid ${PAL.red}`, background: 'transparent', color: PAL.red,
  borderRadius: 7, padding: '3px 10px', fontSize: 11.5, cursor: 'pointer', flexShrink: 0,
}

const BACKEND_LABELS: Record<string, string> = {
  off: '关闭',
  local: '本地摘要',
  hindsight: 'Hindsight 远程',
  mnemopi: 'Mnemopi SQLite',
  sharpshooter: 'Sharpshooter',
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function formatTime(value: string | undefined): string {
  if (value === undefined || value === '') return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

/**
 * 记忆存储管理面板：读取并删除 mnemopi 记忆库（episodic_memory）。
 *
 * 嵌在高级页「记忆」组顶部。control 缺省时显示不可用提示（测试 / 老宿主兼容）。
 */
export function MemoryStoragePanel(props: {
  control?: ControlPanel
  backend?: unknown
  busy?: boolean
}): ReactNode {
  const { control, backend, busy } = props
  const backendKey = typeof backend === 'string' ? backend : ''
  const backendLabel = backendKey === '' ? '未知' : (BACKEND_LABELS[backendKey] ?? backendKey)
  const [result, setResult] = useState<ControlOmpMemoryResult | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const disabled = loading || busy === true

  const load = useCallback(async (): Promise<void> => {
    if (control === undefined) return
    setLoading(true)
    setError('')
    try {
      const res = await control.request<ControlOmpMemoryResult>('ompMemory', { ompMemory: { op: 'list' } }, 30_000)
      setResult(res)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [control])

  useEffect(() => { void load() }, [load])

  const remove = useCallback(async (id: string): Promise<void> => {
    if (control === undefined) return
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('删除这条记忆？')) return
    setLoading(true)
    setError('')
    try {
      await control.request<ControlOmpMemoryResult>('ompMemory', { ompMemory: { op: 'delete', id } }, 30_000)
      await load()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [control, load])

  const memories = result?.memories ?? []
  const dbExists = result?.dbExists === true

  return (
    <div style={{ marginBottom: 14, border: `1px solid ${PAL.border}`, borderRadius: 10, background: PAL.panel, padding: '12px 14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: PAL.text }}>记忆存储</span>
        <span style={{ fontSize: 11, color: PAL.text3 }}>后端：{backendLabel}</span>
        <span style={{ flex: 1 }} />
        <button onClick={() => void load()} disabled={disabled} style={{ ...ghostBtnStyle, opacity: disabled ? 0.6 : 1 }}>
          {loading ? '加载中…' : '刷新'}
        </button>
      </div>
      {control === undefined ? (
        <div style={{ fontSize: 11.5, color: PAL.text3 }}>控制通道不可用，无法读取记忆存储。</div>
      ) : error !== '' ? (
        <div style={{ fontSize: 11.5, color: PAL.red }}>{error}</div>
      ) : result === undefined ? (
        <div style={{ fontSize: 11.5, color: PAL.text3 }}>读取记忆库…</div>
      ) : !dbExists ? (
        <div style={{ fontSize: 11.5, color: PAL.text3 }}>
          未找到记忆库{result.dbPath === undefined ? '' : `（${result.dbPath}）`}。启用记忆后端并产生记忆后，这里会列出存储内容。
        </div>
      ) : memories.length === 0 ? (
        <div style={{ fontSize: 11.5, color: PAL.text3 }}>记忆库为空。</div>
      ) : (
        <div>
          <div style={{ fontSize: 11, color: PAL.text3, marginBottom: 6 }}>
            共 {result.count ?? memories.length} 条{result.dbPath === undefined ? '' : ` · ${result.dbPath}`}
          </div>
          {memories.map(memory => (
            <div key={memory.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '8px 0', borderTop: `1px solid ${PAL.border}` }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12, color: PAL.text, lineHeight: 1.5, wordBreak: 'break-word' }} title={memory.content}>
                  {truncate(memory.content, 160)}
                </div>
                <div style={{ fontSize: 10.5, color: PAL.text3, marginTop: 3, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {memory.memoryType === undefined ? null : <span>类型 {memory.memoryType}</span>}
                  {memory.source === undefined ? null : <span>来源 {memory.source}</span>}
                  {memory.importance === undefined ? null : <span>重要度 {memory.importance}</span>}
                  {formatTime(memory.createdAt) === '' ? null : <span>{formatTime(memory.createdAt)}</span>}
                </div>
              </div>
              <button onClick={() => void remove(memory.id)} disabled={disabled} style={{ ...deleteBtnStyle, opacity: disabled ? 0.6 : 1 }}>删除</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}