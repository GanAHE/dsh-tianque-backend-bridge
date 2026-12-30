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
    if (signal.aborted) return { kind: 'cancel' }
    const preset = this.presetOf(agent)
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

    const header = (agent.session as unknown as { header?: { cwd?: string } } | undefined)?.header
    const cwd = header?.cwd
    // 部分宿主实现只关闭弹窗而不结束审批 Promise，不能让取消后的会话一直占用队列。
    let cancel!: () => void
    const aborted = new Promise<string>(resolve => { cancel = () => resolve('cancelled') })
    signal.addEventListener('abort', cancel, { once: true })
    let outcome: string
    try {
      outcome = await Promise.race([aborted, approval.request({
        agent,
        toolName: `backend:${request.toolName}`,
        reason: [
          request.title,
          request.description,
          cwd === undefined || cwd === '' ? '' : `工作目录：${cwd}`,
        ]
          .filter(Boolean)
          .join('\n'),
        signal,
      })])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    if (signal.aborted || this.presetOf(agent)?.signature !== preset?.signature) return { kind: 'cancel' }
    if (outcome === 'allowed-once') return { kind: 'allow', scope: 'once' }
    if (outcome === 'cancelled') return { kind: 'cancel' }
    // 'rejected' / 'unavailable' 都按拒绝处理（fail closed）。
    return { kind: 'reject', scope: 'once' }
  }
}
