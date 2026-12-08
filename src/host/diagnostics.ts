/**
 * 诊断信息收集：给用户一个「导出日志」入口，把定位问题需要的东西打成一个 JSON。
 *
 * 设计约束：
 * - 不依赖 `TIANQUE_BRIDGE_DEBUG`：内存里始终保留最近若干条关键事件，导出即用；
 * - 只收关键事件（会话建立/模型切换/档位被拒/卸载中断/控制端点操作），不收流式增量；
 * - 导出前统一脱敏（api key、token、cookie 之类一律替换成 ***）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { arch, homedir, platform, release } from 'node:os'
import { join } from 'node:path'
import type { ControlDiagnosticsResult } from '../shared/control.js'

/** 内存环形日志上限：只保留最近的关键事件。 */
const RING_LIMIT = 400
const ring: string[] = []

/** 记录一条关键事件（会自动进导出文件）。 */
export function recordEvent(scope: string, message: string): void {
  const line = `${new Date().toISOString()} [${scope}] ${message}`
  ring.push(line)
  if (ring.length > RING_LIMIT) ring.splice(0, ring.length - RING_LIMIT)
}

/** 导出时用的日志快照。 */
export function recentEvents(limit = RING_LIMIT): string[] {
  return ring.slice(-limit)
}

/** 测试用：清空环形日志。 */
export function resetEvents(): void {
  ring.length = 0
}

const SECRET_KEY = /(api[-_]?key|token|secret|password|passwd|authorization|cookie|credential)/i

/** 递归脱敏：键名命中敏感词的字段整体替换。 */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets)
  if (value === null || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    result[key] = SECRET_KEY.test(key) ? '***' : redactSecrets(entry)
  }
  return result
}

export interface DiagnosticsModelEntry {
  backend: string
  id: string
  contextWindow?: number
  efforts?: string[]
}

export interface DiagnosticsSessionEntry {
  dshSessionId: string
  backend: string
  backendSessionId: string
  model?: string
  thinking?: string
  createdAt?: string
}

export interface DiagnosticsInput {
  version: string
  conflicts: string[]
  activeSessions: number
  settings: unknown
  backends: Array<{ id: string; enabled: boolean; command: string }>
  models: DiagnosticsModelEntry[]
  sessions: DiagnosticsSessionEntry[]
  /** 显式打开调试时的日志文件尾部（可选）。 */
  debugLogTail?: string
  extra?: Record<string, unknown>
}

const DEBUG_LOG_MAX = 64 * 1024

/** 读 `~/.dsh/tianque-backend-bridge/debug.log` 的尾部；没开调试就是 undefined。 */
export function readDebugLogTail(): string | undefined {
  const path = join(homedir(), '.dsh', 'tianque-backend-bridge', 'debug.log')
  try {
    if (!existsSync(path)) return undefined
    const size = statSync(path).size
    if (size === 0) return undefined
    if (size <= DEBUG_LOG_MAX) return readFileSync(path, 'utf8')
    // 大文件只读尾部：诊断够用，避免把几百 MB 日志读进内存。
    const fd = readFileSync(path)
    return fd.subarray(fd.length - DEBUG_LOG_MAX).toString('utf8')
  } catch {
    return undefined
  }
}

export function diagnosticsFilename(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  return `dsh-tianque-backend-bridge-diagnostics-${stamp}.json`
}

/** 组装导出文件。返回可直接下载的 JSON 文本。 */
export function buildDiagnostics(input: DiagnosticsInput, now = new Date()): ControlDiagnosticsResult {
  const payload = {
    schema: 'dsh-tianque-backend-bridge/diagnostics@1',
    generatedAt: now.toISOString(),
    plugin: { name: 'dsh-tianque-backend-bridge', version: input.version },
    runtime: {
      platform: platform(),
      arch: arch(),
      release: release(),
      node: process.version,
      dshHome: join(homedir(), '.dsh'),
    },
    conflicts: input.conflicts,
    activeSessions: input.activeSessions,
    settings: redactSecrets(input.settings),
    backends: input.backends,
    models: input.models,
    sessions: input.sessions,
    events: recentEvents(),
    ...(input.debugLogTail === undefined ? {} : { debugLogTail: input.debugLogTail }),
    ...(input.extra === undefined ? {} : { extra: redactSecrets(input.extra) }),
  }
  return { filename: diagnosticsFilename(now), json: JSON.stringify(payload, null, 2) }
}
