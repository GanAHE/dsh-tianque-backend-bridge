import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BackendPermissionDecision, BackendPermissionRequest } from './types.js'

export interface PermissionPresetSpec {
  sandbox?: string
  approval?: string
}

interface PermissionPresetsLike {
  current?(session: unknown): unknown
  resolve?(name: string): unknown
}

export class PermissionBridge {
  /**
   * 会话内"始终允许"缓存：key → 记住时的权限预设签名（预设切换即失效）。
   *
   * DSH 审批只返回 allowed-once，没有"本会话不再询问"；用户对某个工具明确允许过
   * 一次、且外层 agent 提供 allow_always 选项时，同会话同名工具在**同一权限预设下**
   * 的后续请求不再弹窗（首次弹窗的理由里会说明这一点）。
   */
  private readonly approved = new Map<string, string>()

  constructor(private readonly ctx: Context) {}

  /** 读取会话当前的 DSH 权限预设（沙箱 + 审批策略）；缺失/自定义状态返回 undefined。 */
  private presetOf(agent: Agent): { signature: string; spec: PermissionPresetSpec } | undefined {
    try {
      const presets = this.ctx.get('permissionPresets') as PermissionPresetsLike | undefined
      if (presets === undefined || typeof presets.current !== 'function' || typeof presets.resolve !== 'function') return undefined
      const name = presets.current(agent.session)
      if (typeof name !== 'string' || name === '' || name === 'custom') return undefined
      const spec = presets.resolve(name) as PermissionPresetSpec | null | undefined
      if (spec === null || typeof spec !== 'object') return undefined
      return {
        signature: `${name}|${spec.sandbox ?? ''}|${spec.approval ?? ''}`,
        spec,
      }
    } catch {
      // 预设目录缺失或不兼容：交给 approval 服务按默认策略处理（fail closed）。
      return undefined
    }
  }

  /** 会话当前权限预设的沙箱/审批规格；供后端把 DSH 预设映射到自己的权限模式。 */
  specOf(agent: Agent): PermissionPresetSpec | undefined {
    return this.presetOf(agent)?.spec
  }

  async resolve(agent: Agent, request: BackendPermissionRequest, signal: AbortSignal): Promise<BackendPermissionDecision> {
    const key = `${String(agent.id)}:${request.toolName}`
    const preset = this.presetOf(agent)
    const signature = preset?.signature ?? 'default'
    if (this.approved.get(key) === signature) return { kind: 'allow', scope: 'always' }
    // 权限预设切换过：旧的"始终允许"不再作数，重新判定。
    if (this.approved.has(key)) this.approved.delete(key)

    const spec = preset?.spec
    if (spec?.sandbox === 'danger-full-access' && spec.approval === 'never') {
      return { kind: 'allow', scope: 'always' }
    }
    // 只读沙箱：后端在只读类工具上本就免审批，主动发起审批请求的都是写/执行类工具 → 直接拒绝。
    if (spec?.sandbox === 'read-only') {
      return { kind: 'reject', scope: 'once' }
    }

    const approval = this.ctx.get('approval') as
      | { request(req: { agent: Agent; toolName: string; reason: string; signal: AbortSignal }): Promise<string> }
      | undefined
    if (approval === undefined) return { kind: 'reject', scope: 'once' }

    const canAlways = request.options.some(option => option.kind === 'allow_always')
    const header = (agent.session as unknown as { header?: { cwd?: string } } | undefined)?.header
    const cwd = header?.cwd
    const outcome = await approval.request({
      agent,
      toolName: `backend:${request.toolName}`,
      reason: [
        request.title,
        request.description,
        cwd === undefined || cwd === '' ? '' : `工作目录：${cwd}`,
        canAlways ? '允许后本会话内该工具不再询问（切换权限预设后重新询问）。' : '',
      ]
        .filter(Boolean)
        .join('\n'),
      signal,
    })
    if (outcome === 'allowed-once') {
      if (canAlways) this.approved.set(key, signature)
      return { kind: 'allow', scope: canAlways ? 'always' : 'once' }
    }
    if (outcome === 'cancelled') return { kind: 'cancel' }
    // 'rejected' / 'unavailable' 都按拒绝处理（fail closed）。
    return { kind: 'reject', scope: 'once' }
  }
}
