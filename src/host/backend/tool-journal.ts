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
  append(type: string, data: unknown, opts?: { surfaceOp?: 'append'; sourceEventSeqs?: readonly number[] }): unknown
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
  /** callId → 已追加的 tool/call 事件序号，供 tool/result 关联。 */
  private readonly calls = new Map<string, { seq: number | undefined; turn: number; step: number }>()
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
      if (event.type === 'tool-call') {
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
        if (this.calls.size > 200) this.calls.clear()
        this.calls.set(event.callId, { seq, turn: boundary.turn, step: boundary.step })
        return
      }
      if (event.type === 'tool-update') {
        // 流式增量：只给已声明的工具卡追加部分结果，保留映射等最终结果；
        // 无主增量（terminalId 与 toolCallId 不同源等）直接忽略，不造孤儿卡片。
        const partial = this.calls.get(event.callId)
        if (partial === undefined) return
        const partialMessage = createToolResultMessage({
          callId: event.callId as ToolCallId,
          content: contentOf(event.result, false),
          isError: false,
        })
        session.append('tool/result', {
          turn: partial.turn,
          step: partial.step,
          message: partialMessage,
        }, partial.seq === undefined
          ? { surfaceOp: 'append' }
          : { surfaceOp: 'append', sourceEventSeqs: [partial.seq] })
        return
      }
      const known = this.calls.get(event.callId)
      this.calls.delete(event.callId)
      const message = createToolResultMessage({
        callId: event.callId as ToolCallId,
        content: contentOf(event.result, event.isError === true),
        isError: event.isError === true,
      })
      const data = {
        turn: known?.turn ?? boundary.turn,
        step: known?.step ?? boundary.step,
        message,
      }
      try {
        session.append('tool/result', data, known?.seq === undefined
          ? { surfaceOp: 'append' }
          : { surfaceOp: 'append', sourceEventSeqs: [known.seq] })
      } catch {
        // 表面约束不满足时退化成普通追加，宁可卡片样式差一点也不要中断。
        session.append('tool/result', data, { surfaceOp: 'append' })
      }
    } catch {
      // 纯展示，失败就算了。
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
      const session = this.sessionOf(sessionId)
      if (session === undefined) return
      const boundary = this.boundaryOf(session)
      const state = info.state?.state
      if (state === 'idle' || state === 'completed' || state === 'failed') {
        if (!this.subagents.has(id)) return
        this.subagents.delete(id)
        const known = this.calls.get(id)
        this.calls.delete(id)
        const message = createToolResultMessage({
          callId: id as ToolCallId,
          content: contentOf({ state, stopReason: info.state?.stopReason, title: info.title ?? info.name }, state === 'failed'),
          isError: state === 'failed',
        })
        session.append('tool/result', { turn: known?.turn ?? boundary.turn, step: known?.step ?? boundary.step, message }, known?.seq === undefined
          ? { surfaceOp: 'append' }
          : { surfaceOp: 'append', sourceEventSeqs: [known.seq] })
        return
      }
      if (this.subagents.has(id)) return
      this.subagents.add(id)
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
