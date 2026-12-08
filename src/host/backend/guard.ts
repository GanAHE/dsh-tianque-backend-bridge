import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { BackendId } from '../../shared/routes.js'
import { BACKEND_LABELS, backendOfProvider } from '../../shared/routes.js'
import type { BackendSessionRecord } from './registry.js'

export interface BackendDecision {
  /** 本轮实际使用的后端；undefined 表示请求不经过本桥（DSH 原生 / 未知 provider）。 */
  backend: BackendId | undefined
  /** 请求方 provider 解析出的后端；undefined 表示认不出来（不再是危险的 "dsh" 默认值）。 */
  requested: BackendId | undefined
  /** 已存在的绑定记录。 */
  binding: BackendSessionRecord | undefined
  /** 请求后端被重定向到已绑定后端（切换请求被忽略）。 */
  fallback: boolean
  /** 未提交轮次留下的临时绑定需要清除。 */
  reset: boolean
  /** 一次性用户可见警告。 */
  notice: string | undefined
}

/**
 * 后端归属的唯一判定，`agent/pre-step` 与 `providerFor` 共用。
 *
 * 语义：
 * - 未提交（无任何 assistant 回复）的会话可以自由换后端，临时绑定直接丢弃（P2-14）；
 * - 已提交的会话钉在绑定后端上，切换请求降级为警告并继续使用已绑定后端（P0-4），
 *   绝不抛 BACKEND_IMMUTABLE 把会话锁死；
 * - 没有绑定的已提交会话（DSH 原生历史）不受钉定约束，但也不再写入 dsh 绑定（P1-5）。
 */
export function decideBackend(
  store: { get(dshSessionId: string): BackendSessionRecord | undefined },
  dshSessionId: string,
  requested: BackendId | undefined,
  committed: boolean,
): BackendDecision {
  const binding = store.get(dshSessionId)
  const pinned = committed && binding !== undefined ? binding.backend : undefined
  if (!committed) {
    // 预绑定（打开既有后端会话）在用户未改选其他后端时保留；其余未提交绑定按临时处理（P2-14）。
    const provisional = binding !== undefined && (binding.prebound !== true || requested !== binding.backend)
    return { backend: requested, requested, binding, fallback: false, reset: provisional, notice: undefined }
  }
  if (requested === undefined) {
    return {
      backend: undefined,
      requested,
      binding,
      fallback: false,
      reset: false,
      notice: pinned === undefined ? undefined : `（本轮由 DSH 原生后端处理，不进入已绑定的 ${BACKEND_LABELS[pinned]} 后端会话。）`,
    }
  }
  if (pinned !== undefined && pinned !== requested) {
    return {
      backend: pinned,
      requested,
      binding,
      fallback: true,
      reset: false,
      notice: `（已忽略后端切换请求：本会话已绑定 ${BACKEND_LABELS[pinned]} 后端，本轮继续使用 ${BACKEND_LABELS[pinned]} / ${binding?.model ?? ''}。需要切换后端请新建会话。）`,
    }
  }
  return { backend: requested, requested, binding, fallback: false, reset: false, notice: undefined }
}

/**
 * 会话是否已有"已完成的轮次"（至少一条 assistant 回复）。
 * 只发了一轮但立刻失败的会话不算已提交，允许重置绑定重新选后端。
 */
export function hasCommittedTurn(agent: { session: { deriveMessages(): readonly unknown[] } }): boolean {
  try {
    return agent.session.deriveMessages().some(message => (message as { role?: unknown }).role === 'assistant')
  } catch {
    return true
  }
}

/**
 * 从历史 assistant 消息的 replayState 取 CCGUI 时代的后端会话 id。
 * source.provider 与当前请求 provider 做归一化比较（两侧都过 backendOfProvider），
 * 否则历史记 `cli-pi`、当前请求 `tianque-pi` 会匹配不上，上下文无法恢复（P1-9）。
 */
export function legacyReplayId(messages: readonly RequestMessage[], provider: string, dshSessionId: string): string | undefined {
  const requested = backendOfProvider(provider)
  if (requested === undefined) return undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'assistant' || !('source' in message) || message.source === undefined) continue
    const source = message.source as { provider?: unknown; replayState?: unknown }
    if (backendOfProvider(typeof source.provider === 'string' ? source.provider : undefined) !== requested) continue
    const replay = source.replayState as { response?: { acpSessionId?: unknown; dshSessionId?: unknown } } | undefined
    const response = replay?.response
    if (typeof response?.acpSessionId === 'string' && response.dshSessionId === dshSessionId) return response.acpSessionId
  }
  return undefined
}
