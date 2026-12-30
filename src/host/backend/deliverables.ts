import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { createAssistantMessage, createToolResultMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'

/**
 * 后端产物文件 → DSH 原生交付卡片（deliverables/presented）。
 *
 * DSH 的文件卡片不是 action-card（那只用于插件安装卡），而是会话事件
 * `deliverables/presented`：客户端 ui-deliverables 在轮尾渲染 PresentedFileCard，
 * 带侧边栏预览与主机原生打开动作。宿主 present 工具就是写这条事件；桥接照同一
 * 契约补一条合成的 `present` 工具生命周期（声明 → tool/call → presented → result），
 * 让后端产出的文件获得与宿主完全相同的卡片访问体验。
 *
 * 纯展示：任何失败静默降级，绝不影响整轮生成，也绝不写坏会话格式。
 */

export interface PresentedFile {
  path: string
  description?: string
}

export interface PresentContext {
  provider: string
  model: string
}

interface AppendableSession {
  append(type: string, data: unknown, opts?: { surfaceOp?: 'append'; sourceEventSeqs?: readonly number[] }): unknown
}

/** 与 linkify 同源的绝对路径候选（盘符 / POSIX），句尾标点剔除。 */
const ANY_PATH = /(?:(?<![A-Za-z0-9/])[A-Za-z]:[\\/][A-Za-z0-9._~\\/-]+|(?<![A-Za-z0-9:/])\/[A-Za-z0-9._~\\/-]+)/g

export function collectFilePaths(text: string): string[] {
  // 正则会把根目录（`/`、`//`、`C:\\`）或 `C:/a/` 这类目录当候选；只有真实存在的
  // 普通文件才是交付物。之前实测出现过 `/\\` 这种垃圾卡片路径。
  const found = new Map<string, string>()
  for (const match of text.matchAll(ANY_PATH)) {
    const raw = match[0].replace(/[.,;:!?]+$/, '')
    if (raw === '' || /[\\/]$/.test(raw)) continue
    try {
      if (!statSync(raw).isFile()) continue
    } catch {
      continue
    }
    const normalized = raw.replace(/\\/g, '/')
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (!found.has(key)) found.set(key, normalized)
  }
  return [...found.values()]
}

/** 工具参数里的产物路径（write/edit 一类）：遍历字符串叶子，兼容各家参数命名。 */
export function pathsFromArguments(args: unknown): string[] {
  const found = new Set<string>()
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || found.size >= 32) return
    if (typeof value === 'string') {
      for (const path of collectFilePaths(value)) found.add(path)
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1)
      return
    }
    if (typeof value === 'object' && value !== null) {
      for (const entry of Object.values(value)) visit(entry, depth + 1)
    }
  }
  visit(args, 0)
  return [...found]
}

const seqOf = (appended: unknown): number | undefined =>
  typeof appended === 'object' && appended !== null && typeof (appended as { seq?: unknown }).seq === 'number'
    ? (appended as { seq: number }).seq
    : undefined

/**
 * 写一条原生交付卡片生命周期。files 需为磁盘上真实存在的绝对路径。
 * 返回是否写入成功；调用方负责去重与限流。
 */
export function presentFiles(
  session: AppendableSession,
  boundary: { turn: number; step: number },
  files: readonly PresentedFile[],
  context: PresentContext,
): boolean {
  if (files.length === 0 || boundary.turn < 1) return false
  const callId = `present_${randomUUID()}`
  const argumentsText = JSON.stringify({ files })
  try {
    session.append('assistant/message', {
      turn: boundary.turn,
      step: boundary.step,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId as ToolCallId, name: 'present', arguments: argumentsText }],
        source: { provider: context.provider, model: context.model },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    const callSeq = seqOf(session.append('tool/call', {
      turn: boundary.turn,
      step: boundary.step,
      callId,
      name: 'present',
      arguments: argumentsText,
    }))
    // 与宿主 present 工具一致：presented 为日志事件，不带 surfaceOp。
    // 即使交付事件被拒，也要把 tool/call 的结果写上——否则未闭合的调用会让 step/end 校验失败。
    try {
      session.append('deliverables/presented', { turn: boundary.turn, callId, files })
    } catch {
      // 没有卡片也比写坏会话好；tool/result 仍然必须写。
    }
    session.append('tool/result', {
      turn: boundary.turn,
      step: boundary.step,
      message: createToolResultMessage({
        callId: callId as ToolCallId,
        content: [{ type: 'text', text: `已交付 ${files.length} 个文件：${files.map(file => file.path).join('、')}` }],
        isError: false,
      }),
    }, callSeq === undefined ? { surfaceOp: 'append' } : { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
    return true
  } catch {
    return false
  }
}
