import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BackendPermissionDecision, BackendPermissionRequest } from './types.js'

export class PermissionBridge {
  /**
   * 会话内"始终允许"缓存：DSH 审批只返回 allowed-once，没有"本会话不再询问"。
   * 用户对某个工具明确允许过一次、且外层 agent 提供 allow_always 选项时，
   * 同会话同名工具的后续请求不再弹窗（首次弹窗的理由里会说明这一点）。
   */
  private readonly approved = new Set<string>()

  constructor(private readonly ctx: Context) {}

  async resolve(agent: Agent, request: BackendPermissionRequest, signal: AbortSignal): Promise<BackendPermissionDecision> {
    const key = `${String(agent.id)}:${request.toolName}`
    if (this.approved.has(key)) return { kind: 'allow', scope: 'always' }

    const approval = this.ctx.get('approval')
    if (approval === undefined) return { kind: 'reject', scope: 'once' }

    const presets = this.ctx.get('permissionPresets')
    if (presets !== undefined) {
      try {
        const name = presets.current(agent.session)
        if (typeof name === 'string' && name !== 'custom') {
          const spec = presets.resolve(name) as { sandbox?: string; approval?: string }
          if (spec.sandbox === 'danger-full-access' && spec.approval === 'never') {
            return { kind: 'allow', scope: 'always' }
          }
        }
      } catch {
        // A missing or incompatible preset catalog must fail closed through approval.
      }
    }

    const canAlways = request.options.some(option => option.kind === 'allow_always')
    const outcome = await approval.request({
      agent,
      toolName: `backend:${request.toolName}`,
      reason: [request.title, request.description, canAlways ? '允许后本会话内该工具不再询问。' : '']
        .filter(Boolean)
        .join('\n'),
      signal,
    })
    if (outcome === 'allowed-once') {
      if (canAlways) this.approved.add(key)
      return { kind: 'allow', scope: canAlways ? 'always' : 'once' }
    }
    if (outcome === 'cancelled') return { kind: 'cancel' }
    // 'rejected' / 'unavailable' 都按拒绝处理（fail closed）。
    return { kind: 'reject', scope: 'once' }
  }
}
