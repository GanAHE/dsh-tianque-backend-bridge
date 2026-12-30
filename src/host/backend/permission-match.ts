import type { BackendPermissionDecision, BackendPermissionRequest } from './types.js'

/**
 * 把 DSH 审批决定映射到 ACP / OMP 返回的候选项。
 *
 * 严格 kind 匹配找不到时回退到"任意同类选项"（allow / reject 家族），
 * 避免"拒绝"因为选项措辞差异退化成"取消本轮"；同类都找不到才返回 undefined（调用方按 cancelled 处理）。
 */
export function matchPermissionOption(
  options: BackendPermissionRequest['options'],
  decision: BackendPermissionDecision,
): BackendPermissionRequest['options'][number] | undefined {
  if (decision.kind === 'cancel') return undefined
  if (decision.kind === 'allow' && decision.scope === 'once') return options.find(option => option.kind === 'allow_once')
  const preferred = decision.kind === 'allow'
    ? ['allow_always', 'allow_once']
    : decision.scope === 'always' ? ['reject_always', 'reject_once'] : ['reject_once', 'reject_always']
  for (const kind of preferred) {
    const exact = options.find(option => option.kind === kind)
    if (exact !== undefined) return exact
  }
  const family = decision.kind === 'allow' ? /^allow_/ : /^reject_/
  return options.find(option => family.test(option.kind))
}
