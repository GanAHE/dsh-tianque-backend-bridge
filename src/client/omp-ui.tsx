import { type CSSProperties, type ReactNode } from 'react'
import type { ControlRequest } from '../shared/control.js'

/** 与 host 控制端点通信的最小面（与 index.tsx 的 ControlPanel 结构一致）。 */
export interface ControlPanel {
  request<T = unknown>(action: ControlRequest['action'], args?: ControlRequest['args'], timeoutMs?: number): Promise<T>
}

/**
 * 配色全部走 DSH 主题变量（--dsw-alias-*），随 DSH 的亮色 / 暗色主题自动切换。
 * 旧版这里写死了一套深色（#161719 一类），亮色主题下会显示成一块黑面板。
 */
export const PAL = {
  bg: 'var(--dsw-alias-bg-base)',
  panel: 'var(--dsw-alias-bg-layer-2)',
  card: 'var(--dsw-alias-bg-layer-1)',
  card2: 'var(--dsw-alias-bg-module-platform)',
  border: 'var(--dsw-alias-border-l2)',
  border2: 'var(--dsw-alias-border-l3)',
  text: 'var(--dsw-alias-label-primary)',
  text2: 'var(--dsw-alias-label-secondary)',
  text3: 'var(--dsw-alias-label-tertiary)',
  accent: 'var(--dsw-alias-state-business-primary)',
  accentStrong: 'var(--dsw-alias-button-info-fill)',
  accentSoft: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)',
  accentText: 'var(--dsw-alias-state-business-primary)',
  violet: 'var(--dsw-alias-state-done-primary)',
  green: 'var(--dsw-alias-state-success-primary)',
  amber: 'var(--dsw-alias-state-warn-primary)',
  red: 'var(--dsw-alias-state-error-primary)',
  greenSoft: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 15%, transparent)',
  amberSoft: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 15%, transparent)',
  redSoft: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 15%, transparent)',
} as const

function trimZero(value: number): string {
  return String(Math.round(value * 10) / 10)
}

/** 上下文窗口数值 → 紧凑显示（200000 → 200K）。 */
export function formatCtx(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  if (value >= 1_000_000) return `${trimZero(value / 1_000_000)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

/** 旋转加载圈的关键帧样式；由渲染控制台的组件注入一次。 */
export const SPINNER_CSS = '@keyframes tq-bridge-spin{to{transform:rotate(360deg)}}'

/**
 * 行内加载圈。
 *
 * 纯 CSS 动画（不依赖主题变量与第三方组件），跟随按钮文字使用；`aria-hidden`
 * 避免读屏把装饰元素读出来，状态由按钮文案（获取中… / 保存中…）承担。
 */
export function Spinner(props: { size?: number; color?: string }): ReactNode {
  const { size = 11, color = PAL.text3 } = props
  return (
    <span
      aria-hidden
      style={{
        display: 'inline-block',
        width: size,
        height: size,
        border: `1.5px solid ${color}`,
        borderTopColor: 'transparent',
        borderRadius: '50%',
        animation: 'tq-bridge-spin .8s linear infinite',
        flexShrink: 0,
        verticalAlign: '-1px',
      }}
    />
  )
}

/** 按钮里的「加载圈 + 文案」组合。 */
export function BusyLabel(props: { text: string; color?: string; size?: number }): ReactNode {
  const { text, color, size } = props
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <Spinner {...(color === undefined ? {} : { color })} {...(size === undefined ? {} : { size })} />
      {text}
    </span>
  )
}

/** 分段选项卡（页签 / 渠道共用）。 */
export function Segmented(props: {
  options: ReadonlyArray<{ value: string; label: string; count?: number }>
  value: string
  onChange: (value: string) => void
  style?: CSSProperties
}): ReactNode {
  const { options, value, onChange, style } = props
  return (
    <div
      role="tablist"
      style={{ display: 'inline-flex', gap: 2, background: PAL.card2, border: `1px solid ${PAL.border}`, borderRadius: 8, padding: 3, ...style }}
    >
      {options.map(option => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(option.value)}
            style={{
              border: 'none', borderRadius: 999, padding: '5px 13px', fontSize: 12, cursor: 'pointer',
              background: selected ? PAL.accentStrong : 'transparent',
              color: selected ? 'var(--dsw-alias-label-on-color)' : PAL.text2,
              fontWeight: selected ? 600 : 400, whiteSpace: 'nowrap',
              boxShadow: selected ? '0 1px 5px rgba(65,118,230,.45)' : 'none',
              transition: 'background .12s, color .12s, box-shadow .12s',
            }}
          >
            {option.count === undefined ? option.label : `${option.label} · ${option.count}`}
          </button>
        )
      })}
    </div>
  )
}

/** 开关。 */
export function Switch(props: { on: boolean; onChange?: (on: boolean) => void; disabled?: boolean }): ReactNode {
  const { on, onChange, disabled } = props
  return (
    <button
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={() => onChange?.(!on)}
      style={{
        width: 34, height: 20, borderRadius: 999, flexShrink: 0, padding: 0, position: 'relative',
        border: `1px solid ${on ? PAL.accent : PAL.border2}`, background: on ? PAL.accent : PAL.card2,
        cursor: disabled === true ? 'default' : 'pointer',
      }}
    >
      <span style={{ position: 'absolute', top: 2, left: on ? 16 : 2, width: 14, height: 14, borderRadius: '50%', background: on ? '#FFFFFF' : PAL.text3, transition: 'left .12s' }} />
    </button>
  )
}

/** 状态徽标（点击即启停）。 */
export function StatusPill(props: { enabled: boolean; onToggle: () => void }): ReactNode {
  const { enabled, onToggle } = props
  return (
    <button
      onClick={onToggle}
      title={enabled ? '点击停用' : '点击启用'}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer',
        border: `1px solid ${enabled ? PAL.green : PAL.border2}`, borderRadius: 999,
        background: enabled ? PAL.greenSoft : 'transparent', color: enabled ? PAL.green : PAL.text3,
        fontSize: 11, fontWeight: 600, padding: '3px 10px',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: enabled ? PAL.green : PAL.text3 }} />
      {enabled ? '已启用' : '已停用'}
    </button>
  )
}

/** 单选 chip 组。 */
export function ChipGroup(props: { options: ReadonlyArray<string>; value?: string; onChange: (value: string) => void }): ReactNode {
  const { options, value, onChange } = props
  return (
    <div style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
      {options.map(option => {
        const selected = option === value
        return (
          <button
            key={option}
            onClick={() => onChange(option)}
            style={{
              border: `1px solid ${selected ? PAL.accent : PAL.border}`, borderRadius: 7,
              background: selected ? PAL.accentSoft : 'transparent',
              color: selected ? PAL.accentText : PAL.text2,
              fontSize: 11.5, padding: '4px 10px', cursor: 'pointer', fontWeight: selected ? 600 : 400,
            }}
          >
            {option}
          </button>
        )
      })}
    </div>
  )
}

/** 设置行：说明在左、控件在右（能力 / 高级页共用）。 */
export function SetRow(props: { label: string; desc?: string; children: ReactNode }): ReactNode {
  const { label, desc, children } = props
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '10px 0', borderBottom: `1px solid ${PAL.border}` }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12.5, color: PAL.text, fontWeight: 500 }}>{label}</div>
        {desc === undefined ? null : <div style={{ fontSize: 11, color: PAL.text3, marginTop: 2 }}>{desc}</div>}
      </div>
      <div style={{ flexShrink: 0 }}>{children}</div>
    </div>
  )
}

/** 卡片头的品牌竖条（方案 B 用紫色，仅品牌位）。 */
export function AccentBar(props: { color?: string }): ReactNode {
  return <span style={{ width: 3, alignSelf: 'stretch', minHeight: 16, borderRadius: 2, background: props.color ?? PAL.violet }} />
}
