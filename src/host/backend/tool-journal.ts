import { createAssistantMessage, createToolResultMessage, type ContentBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { BackendEvent } from './types.js'

/**
 * 后端工具调用的只读投影。
 *
 * 工具由后端（OMP / OpenCode）自己执行，DSH 不参与调度；但适配器如果只把文本
 * 增量交出去，界面上整轮都是空白，长任务看起来就像卡死了。
 *
 * 这里把后端的 `tool-call` / `tool-result` 追加成会话事件（`tool/call`、
 * `tool/result`），界面按原生工具卡片渲染，但不会进入 DSH 的工具执行管线，
 * 因此不会出现「后端执行一次、DSH 再执行一次」。
 *
 * 纯展示用途：任何失败都静默降级，绝不影响整轮生成。
 */

interface SessionEventLike {
  type?: string
  data?: Record<string, unknown>
}

interface AppendableSession {
  append(type: string, data: unknown, opts?: { surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs?: readonly number[] }): unknown
  log?: readonly SessionEventLike[]
}

interface SessionsService {
  get?(sessionId: string): AppendableSession | undefined
}

/** 单个工具结果正文上限：卡片只用于看进度，长篇输出截断以免撑大会话文件。 */
const MAX_TEXT = 4_000

/** 声明工具调用时写进 assistant 消息的来源信息。 */
export interface ToolJournalContext {
  provider: string
  model: string
}

export class BackendToolJournal {
  /** 会话和 callId → 已追加的 tool/call 事件序号，供 tool/result 关联。 */
  private readonly calls = new Map<string, { sessionId: string; callId: string; seq: number | undefined; turn: number; step: number; resultSeq?: number; resultMessage?: unknown }>()
  /** 已声明的子代理卡片：spawn/running 更新只声明一次，idle 时收尾。 */
  private readonly subagents = new Set<string>()

  constructor(private readonly ctx: Context) {}

  record(sessionId: string, event: BackendEvent, context: ToolJournalContext): void {
    if (event.type === 'subagent') {
      this.recordSubagent(sessionId, event.subagent, context)
      return
    }
    if (event.type !== 'tool-call' && event.type !== 'tool-result' && event.type !== 'tool-update') return
    try {
      const session = this.sessionOf(sessionId)
      if (session === undefined) return
      const boundary = this.boundaryOf(session)
      const key = JSON.stringify([sessionId, event.callId])
      if (event.type === 'tool-call') {
        if (this.calls.has(key)) return
        const argsText = argumentsText(event.arguments)
        // 会话格式要求 tool/call 之前必须有一条 assistant/message 用 tool-call 内容块声明它，
        // 且 name / arguments 与声明逐字节一致；声明失败就整条不写，绝不能留下无主的 tool/call。
        if (!this.advertise(session, boundary, event, argsText, context)) return
        const appended = session.append('tool/call', {
          turn: boundary.turn,
          step: boundary.step,
          callId: event.callId,
          name: event.name,
          arguments: argsText,
        })
        const seq = typeof appended === 'object' && appended !== null && typeof (appended as { seq?: unknown }).seq === 'number'
          ? (appended as { seq: number }).seq
          : undefined
        this.calls.set(key, { sessionId, callId: event.callId, seq, turn: boundary.turn, step: boundary.step })
        return
      }
      if (event.type === 'tool-update') {
        // 流式增量：只给已声明的工具卡写部分结果；无主增量直接忽略，不造孤儿卡片。
        const partial = this.calls.get(key)
        if (partial === undefined) return
        if (event.result == null || event.result === '') return
        this.writeResult(session, partial, {
          turn: partial.turn,
          step: partial.step,
          message: createToolResultMessage({
            callId: event.callId as ToolCallId,
            content: contentOf(event.result, false),
            isError: false,
          }),
        })
        return
      }
      let known = this.calls.get(key)
      if (known === undefined) {
        // 无主结果（宿主重载丢失映射等）：先补声明+tool/call，绝不写孤儿 result——
        // 会话格式校验会以「no advertised tool lifecycle」拒绝整份历史。
        this.record(sessionId, {
          type: 'tool-call',
          callId: event.callId,
          name: 'backend-tool',
          arguments: {},
        }, context)
        known = this.calls.get(key)
        if (known === undefined) return
      }
      this.calls.delete(key)
      if (known.resultSeq !== undefined && !event.isError && (event.result == null || event.result === '')) return
      this.writeResult(session, known, {
        turn: known.turn,
        step: known.step,
        message: createToolResultMessage({
          callId: event.callId as ToolCallId,
          content: contentOf(event.result, event.isError === true),
          isError: event.isError === true,
        }),
      })
    } catch {
      // 纯展示，失败就算了。
    }
  }

  /**
   * 一轮结束时收尾仍然打开的工具调用（后端中断 / 崩溃 / 取消 / 插件卸载）。
   *
   * 会话校验在 step/end 与 turn/end 处要求所有已声明的 tool-call 都已闭合；留下
   * 未闭合的调用会让 step/end 被 SessionFormatError 拒绝，整份历史随后无法加载。
   * 所以必须在 DSH 写 step/end 之前补一条 error 结果。
   */
  settlePending(sessionId: string): void {
    const pending = [...this.calls.entries()].filter(([, entry]) => entry.sessionId === sessionId)
    if (pending.length === 0) return
    const session = this.sessionOf(sessionId)
    for (const [key, entry] of pending) {
      const { callId } = entry
      this.calls.delete(key)
      this.subagents.delete(key)
      if (session === undefined) continue
      this.writeResult(session, entry, {
        turn: entry.turn,
        step: entry.step,
        message: createToolResultMessage({
          callId: callId as ToolCallId,
          content: contentOf({ interrupted: true, note: '工具未返回结果，回合已结束或中断' }, true),
          isError: true,
        }),
      })
    }
  }

  /**
   * 写工具结果：首条用 append（会话校验里 append 的 result 会关闭该 call 的生命周期），
   * 之后的部分/最终结果一律用 replace 覆盖上一条结果表面节点——再 append 第二条会被
   * 校验判为「no advertised tool lifecycle」，整份会话历史拒绝加载。
   */
  private writeResult(
    session: NonNullable<ReturnType<BackendToolJournal['sessionOf']>>,
    known: { seq: number | undefined; turn: number; step: number; resultSeq?: number; resultMessage?: unknown },
    data: { turn: number; step: number; message: ReturnType<typeof createToolResultMessage> },
  ): void {
    try {
      // replace 只允许改 content：message 的 id/role/source/toolCallId/isError 必须沿用上一条结果。
      const payload = known.resultSeq === undefined
        ? data
        : {
            ...data,
            message: {
              ...(known.resultMessage as Record<string, unknown>),
              content: (data.message as { content?: unknown }).content,
            } as ReturnType<typeof createToolResultMessage>,
          }
      const appended = known.resultSeq === undefined
        ? session.append('tool/result', payload, known.seq === undefined
          ? { surfaceOp: 'append' }
          : { surfaceOp: 'append', sourceEventSeqs: [known.seq] })
        : session.append('tool/result', payload, {
          surfaceOp: { op: 'replace', startSeq: known.resultSeq, endSeq: known.resultSeq },
          sourceEventSeqs: [known.resultSeq],
        })
      const seq = typeof appended === 'object' && appended !== null && typeof (appended as { seq?: unknown }).seq === 'number'
        ? (appended as { seq: number }).seq
        : undefined
      if (seq !== undefined) {
        known.resultSeq = seq
        known.resultMessage = payload.message
      }
    } catch {
      // 表面约束不满足时宁可不写，也不能退化成第二条 append 把历史写坏。
    }
  }

  /**
   * 子代理投影成工具卡：spawn/running 声明一张「subagent」卡（任务作参数），
   * idle/completed 用最终状态收尾。DSH 没有原生子代理事件，工具卡是最贴近的可见载体。
   */
  private recordSubagent(sessionId: string, subagent: unknown, context: ToolJournalContext): void {
    try {
      const info = subagent as { subagentSessionId?: string; sessionId?: string; name?: string; title?: string; task?: string; description?: string; state?: { state?: string; stopReason?: string } }
      const id = info.subagentSessionId ?? info.sessionId
      if (id === undefined) return
      const key = JSON.stringify([sessionId, id])
      const session = this.sessionOf(sessionId)
      if (session === undefined) return
      const boundary = this.boundaryOf(session)
      const state = info.state?.state
      if (state === 'idle' || state === 'completed' || state === 'failed') {
        if (!this.subagents.has(key)) return
        this.subagents.delete(key)
        let known = this.calls.get(key)
        if (known === undefined) {
          this.record(sessionId, { type: 'tool-call', callId: id, name: `subagent:${info.name ?? info.title ?? 'agent'}`, arguments: { task: info.task ?? '' } }, context)
          known = this.calls.get(key)
          if (known === undefined) return
        }
        this.calls.delete(key)
        this.writeResult(session, known, {
          turn: known.turn,
          step: known.step,
          message: createToolResultMessage({
            callId: id as ToolCallId,
            content: contentOf({ state, stopReason: info.state?.stopReason, title: info.title ?? info.name }, state === 'failed'),
            isError: state === 'failed',
          }),
        })
        return
      }
      if (this.subagents.has(key)) return
      this.subagents.add(key)
      this.record(sessionId, {
        type: 'tool-call',
        callId: id,
        name: `subagent:${info.name ?? info.title ?? 'agent'}`,
        arguments: { task: info.task ?? info.description ?? '' },
        title: info.title ?? info.name,
      }, context)
    } catch {
      // 纯展示，失败就算了。
    }
  }

  /** 追加声明消息：会话格式里 tool/call 必须由 assistant/message 的 tool-call 块先行声明。 */
  private advertise(
    session: AppendableSession,
    boundary: { turn: number; step: number },
    event: Extract<BackendEvent, { type: 'tool-call' }>,
    argumentsText: string,
    context: ToolJournalContext,
  ): boolean {
    try {
      session.append('assistant/message', {
        turn: boundary.turn,
        step: boundary.step,
        message: createAssistantMessage({
          content: [{
            type: 'tool-call',
            id: event.callId as ToolCallId,
            name: event.name,
            arguments: argumentsText,
          }],
          source: { provider: context.provider, model: context.model },
        }),
        stream: [],
      }, { surfaceOp: 'append' })
      return true
    } catch {
      return false
    }
  }

  private sessionOf(sessionId: string): AppendableSession | undefined {
    try {
      const sessions = this.ctx.get('sessions') as SessionsService | undefined
      return sessions?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  /** 当前 turn/step：宿主刚写过 turn/start、step/start，从日志尾部取即可。 */
  private boundaryOf(session: AppendableSession): { turn: number; step: number } {
    let turn: number | undefined
    let step: number | undefined
    const log = session.log ?? []
    for (let index = log.length - 1; index >= 0 && (turn === undefined || step === undefined); index--) {
      const event = log[index]
      const value = event?.data
      if (event?.type === 'step/start' && step === undefined && typeof value?.step === 'number') step = value.step
      if (event?.type === 'turn/start' && turn === undefined && typeof value?.turn === 'number') turn = value.turn
    }
    return { turn: turn ?? 1, step: step ?? 1 }
  }
}

/** 工具参数原文：已是字符串就照用，否则序列化（界面按 JSON 文本解析）。 */
function argumentsText(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return '{}'
  }
}

function contentOf(result: unknown, isError: boolean): ContentBlock[] {
  const blocks = normalize(result)
  if (blocks.length > 0) return blocks
  return [{ type: 'text', text: isError ? '工具执行失败（无输出）' : '（无输出）' }]
}

function normalize(result: unknown): ContentBlock[] {
  if (result === undefined || result === null) return []
  if (typeof result === 'string') return [{ type: 'text', text: clip(result) }]
  if (Array.isArray(result)) return result.flatMap(item => normalizeBlock(item))
  if (typeof result === 'object') {
    const value = result as Record<string, unknown>
    if (Array.isArray(value.content)) return value.content.flatMap(item => normalizeBlock(item))
    if (typeof value.text === 'string') return [{ type: 'text', text: clip(value.text) }]
    return [{ type: 'text', text: clip(JSON.stringify(result)) }]
  }
  return [{ type: 'text', text: String(result) }]
}

function normalizeBlock(item: unknown): ContentBlock[] {
  if (typeof item === 'string') return [{ type: 'text', text: clip(item) }]
  if (item === null || typeof item !== 'object') return []
  const block = item as Record<string, unknown>
  if (block.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: clip(block.text) }]
  // 图片、二进制不进卡片：体积大且界面不渲染。
  if (block.type === 'image' || block.type === 'binary') return []
  return [{ type: 'text', text: clip(JSON.stringify(item)) }]
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…（已截断）` : text
}
