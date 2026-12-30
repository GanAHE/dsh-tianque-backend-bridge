import { StringDecoder } from 'node:string_decoder'
import type { BackendEvent } from '../backend/types.js'

type Block = { type?: string; text?: string; content?: Block; terminalId?: string; path?: string; newText?: string; oldText?: string }
export interface AcpUpdate {
  sessionUpdate: string
  messageId?: string
  toolCallId?: string
  terminalId?: string
  command?: string
  cwd?: string
  name?: string
  title?: string
  kind?: string
  status?: string
  rawInput?: unknown
  rawOutput?: unknown
  content?: Block | Block[] | null
  data?: string
  output?: { data: string }
  exitStatus?: { exitCode?: number; signal?: string }
}
interface Call {
  name?: string
  title?: string
  kind?: string
  input?: unknown
  raw?: unknown
  text: string
  terminals: Set<string>
  opened: boolean
  done: boolean
  last?: unknown
}

const LIMIT = 4000

function bounded(text: string): string {
  return text.length > LIMIT ? text.slice(0, LIMIT - 6) + '…（已截断）' : text
}

function readable(block: Block): string {
  if (block.type === 'content' && block.content) return readable(block.content)
  if (block.type === 'diff') return [block.path, block.oldText, block.newText].filter(Boolean).join('\n')
  return block.type === 'text' ? block.text ?? '' : ''
}

function meaningful(value: unknown): boolean {
  return value != null && value !== '' && (typeof value !== 'object' || Object.keys(value).length > 0)
}

/** 每轮独立合并 ACP v1 声明、v2 增量及终端快照。只投影，不执行工具。 */
export class AcpProjection {
  private readonly calls = new Map<string, Call>()
  private readonly terminals = new Map<string, { decoder: StringDecoder; text: string; command?: string; cwd?: string; owner?: string; exit?: string }>()
  private readonly messages = new Map<string, string>()

  project(update: AcpUpdate): BackendEvent[] | undefined {
    const type = update.sessionUpdate
    if (type === 'agent_message' || type === 'agent_thought' || type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
      const kind = type.startsWith('agent_message') ? 'text-delta' : 'reasoning-delta'
      const text = Array.isArray(update.content) ? update.content.map(readable).join('') : readable(update.content ?? {})
      if (!text) return []
      const key = kind + ':' + update.messageId
      const previous = this.messages.get(key) ?? ''
      const chunk = type.endsWith('_chunk')
      if (update.messageId) this.messages.set(key, chunk ? previous + text : text)
      const delta = chunk ? text : text.startsWith(previous) ? text.slice(previous.length) : previous.startsWith(text) ? '' : '\n' + text
      return delta ? [{ type: kind, text: delta }] : []
    }
    if (type === 'terminal_output_chunk' || type === 'terminal_update') {
      if (!update.terminalId) return []
      const terminal = this.terminal(update.terminalId)
      terminal.command = update.command ?? terminal.command
      terminal.cwd = update.cwd ?? terminal.cwd
      if (update.output) {
        terminal.decoder = new StringDecoder('utf8')
        terminal.text = ''
      }
      const data = update.output?.data ?? update.data
      if (data && terminal.text.length < LIMIT) {
        const decoded = Buffer.from(data, 'base64')
        const bytes = decoded.toString('base64') === data ? decoded : Buffer.from(data)
        terminal.text = bounded(terminal.text + terminal.decoder.write(bytes))
      }
      if (update.exitStatus) {
        terminal.text += terminal.decoder.end()
        const code = update.exitStatus.exitCode ?? update.exitStatus.signal
        if (code != null) terminal.exit = '退出状态 ' + code
      }
      // 退出快照通常紧跟最终状态。在 tool-result 上首次写入，保留 DSH 的 isError。
      if (update.exitStatus) return []
      if (!terminal.owner) return type === 'terminal_output_chunk'
        ? [{ type: 'tool-update', callId: update.terminalId, result: terminal.text }] : []
      return this.emit(terminal.owner, this.calls.get(terminal.owner)!)
    }
    if (!['tool_call', 'tool_call_update', 'tool_call_content_chunk'].includes(type)) return undefined
    const id = update.toolCallId
    if (!id) return []
    let call = this.calls.get(id)
    if (!call) {
      call = { opened: false, done: false, text: '', terminals: new Set() }
      this.calls.set(id, call)
    }
    if (call.done) return []
    call.name = update.name ?? call.name
    call.title = update.title ?? call.title
    call.kind = update.kind ?? call.kind
    if (meaningful(update.rawInput)) call.input = update.rawInput
    if (meaningful(update.rawOutput)) call.raw = update.rawOutput
    if (update.content) {
      const blocks = Array.isArray(update.content) ? update.content : [update.content]
      for (const block of blocks) {
        if (block.terminalId) {
          call.terminals.add(block.terminalId)
          this.terminal(block.terminalId).owner = id
        }
      }
      const text = blocks.map(readable).join('')
      if (text) call.text = bounded((type === 'tool_call_content_chunk' ? call.text : '') + text)
    }
    return this.emit(id, call, update.status, type === 'tool_call')
  }

  private terminal(id: string) {
    if (!this.terminals.has(id)) this.terminals.set(id, { decoder: new StringDecoder('utf8'), text: '' })
    return this.terminals.get(id)!
  }

  private emit(callId: string, call: Call, status?: string, declared = false): BackendEvent[] {
    if (call.done) return []
    const events: BackendEvent[] = []
    const terminals = [...call.terminals].map(id => this.terminal(id))
    const terminal = terminals.find(value => value.command)
    const output = terminals.map(t => t.text).filter(Boolean).join('\n')
    const exit = terminals.map(t => t.exit).filter(Boolean).join('\n')
    const result = [call.text, output].filter(Boolean).join('\n') || call.raw || exit || undefined
    const done = status === 'completed' || status === 'failed' || status === 'cancelled'
    if (!call.opened && (declared || done || call.input != null || terminal || result != null || (call.title && status === 'in_progress'))) {
      events.push({
        type: 'tool-call', callId, name: call.name || call.kind || (terminal ? 'execute' : call.title || 'tool'),
        title: call.title,
        arguments: call.input ?? (terminal ? { command: terminal.command, cwd: terminal.cwd } : { title: call.title ?? call.name ?? call.kind ?? callId }),
      })
      call.opened = true
    }
    if (done) {
      call.done = true
      const isError = status !== 'completed'
      const label = status === 'cancelled' ? '已取消' : '执行失败'
      const final = isError && typeof result === 'string' ? label + '：' + result : result
      events.push({ type: 'tool-result', callId, result: final ?? (isError ? label : '执行完成，后端未返回正文'), isError })
    } else if (call.opened && result != null && result !== call.last) {
      call.last = result
      events.push({ type: 'tool-update', callId, result })
    }
    return events
  }
}
