import type { ContentBlock, FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { BackendEvent, BackendEventFailure, BackendUsage } from './types.js'
import { linkifyFilePaths } from './linkify.js'

export class BackendStreamTranslator {
  private index = 0
  private current: { type: 'text' | 'reasoning'; text: string; index: number } | undefined
  private usage: TokenUsage | undefined
  private stopReason = 'completed'
  private failure: BackendEventFailure | undefined

  push(event: BackendEvent): StreamChunk[] {
    if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
      const type = event.type === 'text-delta' ? 'text' : 'reasoning'
      const chunks: StreamChunk[] = []
      if (this.current?.type !== type) {
        chunks.push(...this.closeCurrent())
        this.current = { type, text: '', index: this.index++ }
        chunks.push({ type: 'block-start', index: this.current.index, blockType: type })
      }
      this.current.text += event.text
      chunks.push({ type: type === 'text' ? 'text-delta' : 'reasoning-delta', index: this.current.index, text: event.text })
      return chunks
    }
    if (event.type === 'usage') {
      const usage = toTokenUsage(event.usage)
      if (usage !== undefined) this.usage = usage
      return []
    }
    if (event.type === 'error') this.failure = { code: event.code ?? 'BACKEND_ERROR', message: event.message }
    if (event.type === 'complete') {
      this.stopReason = event.stopReason
      this.failure = event.failure ?? this.failure
      return []
    }
    return []
  }

  finalize(): StreamChunk[] {
    const chunks = this.closeCurrent()
    if (this.usage !== undefined) chunks.push({ type: 'usage', usage: this.usage })
    chunks.push({ type: 'finish', reason: finishReason(this.stopReason, this.failure) })
    return chunks
  }

  private closeCurrent(): StreamChunk[] {
    if (this.current === undefined) return []
    // block-end 是权威文本：客户端在 block-end 用它整体替换流式累积的块，
    // 宿主 assembler 也按它持久化消息。在这里把正文里的绝对文件路径改写成
    // DSH 原生可点击链接（[路径](</路径>)），最终消息与会话历史都会带上链接。
    // 只处理 text 块；reasoning 块保持原样。
    const block: ContentBlock = this.current.type === 'text'
      ? { type: 'text', text: linkifyFilePaths(this.current.text) }
      : { type: 'reasoning', text: this.current.text }
    const chunks: StreamChunk[] = [{ type: 'block-end', index: this.current.index, block }]
    this.current = undefined
    return chunks
  }
}

function toTokenUsage(usage: BackendUsage): TokenUsage | undefined {
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return undefined
  const result: TokenUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  }
  if (usage.cacheReadTokens !== undefined) result.cacheReadTokens = usage.cacheReadTokens
  if (usage.cacheWriteTokens !== undefined) result.cacheWriteTokens = usage.cacheWriteTokens
  if (usage.reasoningTokens !== undefined) result.reasoningTokens = usage.reasoningTokens
  // 后端自报的 total 往往是「会话累计」而不是「本次请求」（opencode / OMP 都是这样），
  // 直接透传会把 DSH 的上下文压力算成几百万 token。DSH 的契约是 total = 输入 + 缓存读 + 缓存写 + 输出，
  // 这里按分量重算，绝不透传后端 total。
  result.totalTokens = usage.inputTokens + usage.outputTokens
    + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return result
}

function finishReason(stopReason: string, failure?: BackendEventFailure): FinishReason {
  // 宿主主动断开（插件重载/卸载）时后端只会回 cancelled；用自带失败替换，避免误导成「后端取消」。
  if (failure !== undefined) return { kind: 'error', failure }
  if (stopReason === 'cancelled' || stopReason === 'aborted') {
    return { kind: 'aborted', failure: { message: 'Backend turn cancelled', code: 'ABORTED' } }
  }
  if (stopReason === 'max_tokens' || stopReason === 'max-tokens' || stopReason === 'length') {
    return { kind: 'max-tokens' }
  }
  if (stopReason === 'error' || stopReason === 'failed') {
    return { kind: 'error', failure: { message: 'Backend turn failed', code: 'BACKEND_ERROR' } }
  }
  return { kind: 'stop' }
}
