import { spawn } from 'node:child_process'
import type {
  ControlOmpConfigArgs,
  ControlOmpConfigEntry,
  ControlOmpConfigResult,
} from '../shared/control.js'

/** 配置键：点分段标识符，如 `compaction.thresholdPercent`、`modelRoles`。 */
const KEY_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/
/**
 * 值含密钥的键：读取时脱敏，写回时不回显。
 *
 * 只认「以敏感词结尾」的键，避免把 `compaction.keepRecentTokens`、`composer.tokenRate`
 * 这类 token 计数 / 速率配置当成密钥。非字符串类型（boolean/number/enum）也不是凭据：
 * `secrets.enabled`、`share.redactSecrets` 是开关，不能在高级页里被脱敏成「已配置」。
 */
const SECRET_KEY = /(token|secret|api[-_]?key|password|passwd|cookie|credential)s?$/i
function isSecretEntry(key: string, type: unknown): boolean {
  if (!SECRET_KEY.test(key)) return false
  return type !== 'boolean' && type !== 'number' && type !== 'enum'
}
const LIST_TTL_MS = 15_000
const LIST_TIMEOUT_MS = 25_000
const WRITE_TIMEOUT_MS = 15_000

interface RunResult {
  ok: boolean
  output: string
}

export type OmpConfigRun = (command: string, args: string[], timeoutMs: number) => Promise<RunResult>

export interface OmpConfigServiceOptions {
  /** OMP 可执行文件名（来自插件配置 `omp.command`）。 */
  command: () => string
  /** 测试注入：替换子进程执行。 */
  run?: OmpConfigRun
  listTtlMs?: number
  now?: () => number
}

/**
 * 跑一次子进程并收集合并输出。
 *
 * 默认 `shell: false` 直接传 argv：`omp config set` 的 JSON 值含双引号，
 * 经 cmd.exe 转发会被剥引号（实测 `["a","b"]` 变成 `[a,b]`）。若路径只有
 * `.cmd` shim（npm 全局装）导致 ENOENT，再回落 `shell: true`。
 */
export function runOmpProcess(command: string, args: string[], timeoutMs: number): Promise<RunResult> {
  const exec = (shell: boolean): Promise<RunResult & { enoent?: boolean }> => new Promise(resolve => {
    let output = ''
    let done = false
    const child = spawn(command, args, { windowsHide: true, shell })
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      resolve({ ok: false, output: `${output}\n[timeout ${timeoutMs}ms]`.trim() })
    }, timeoutMs)
    const settle = (result: RunResult & { enoent?: boolean }): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    child.stdout?.on('data', chunk => { output += String(chunk) })
    child.stderr?.on('data', chunk => { output += String(chunk) })
    child.on('error', (error: NodeJS.ErrnoException) => {
      settle({ ok: false, output: error.message, enoent: error.code === 'ENOENT' })
    })
    child.on('exit', code => settle({ ok: code === 0, output: output.trim() }))
  })
  return exec(false).then(result => {
    if (result.enoent === true && process.platform === 'win32') {
      return exec(true).then(({ enoent: _flag, ...rest }) => rest)
    }
    const { enoent: _flag, ...rest } = result
    return rest
  })
}

/** 序列化写入值：非字符串（布尔/数字/数组/对象）用 JSON 文本交给 omp config set。 */
export function serializeConfigValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

interface RawEntry {
  value?: unknown
  type?: string
  description?: string
}

/**
 * OMP 配置读写通道：包一层 `omp config list --json` / `set` / `reset`。
 *
 * 不直接改 `~/.omp/agent/config.yml`：交由 OMP CLI 做 schema 校验与合并，
 * 避免手写 YAML 破坏用户配置。列表结果短缓存；写入后失效缓存。
 */
export class OmpConfigService {
  private cached: { at: number; entries: Record<string, ControlOmpConfigEntry> } | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private readonly run: (args: string[], timeoutMs: number) => Promise<RunResult>
  private readonly ttl: number
  private readonly now: () => number

  constructor(private readonly options: OmpConfigServiceOptions) {
    const runner = options.run ?? runOmpProcess
    this.run = (args, timeoutMs) => runner(this.options.command(), ['config', ...args], timeoutMs)
    this.ttl = options.listTtlMs ?? LIST_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** 串行执行写操作，避免并发 set 互相覆盖。 */
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action, action)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async fetchEntries(force: boolean): Promise<Record<string, ControlOmpConfigEntry>> {
    if (!force && this.cached !== undefined && this.now() - this.cached.at < this.ttl) return this.cached.entries
    const result = await this.run(['list', '--json'], LIST_TIMEOUT_MS)
    if (!result.ok) throw new Error(`读取 OMP 配置失败：${result.output.split(/\r?\n/)[0] || '未知错误'}`)
    let parsed: Record<string, RawEntry>
    try {
      parsed = JSON.parse(result.output) as Record<string, RawEntry>
    } catch {
      throw new Error(`OMP 配置列表输出不是合法 JSON：${result.output.slice(0, 120)}`)
    }
    const entries: Record<string, ControlOmpConfigEntry> = {}
    for (const [key, item] of Object.entries(parsed)) {
      const entry: ControlOmpConfigEntry = {}
      if (typeof item?.type === 'string') entry.type = item.type
      if (typeof item?.description === 'string' && item.description !== '') entry.description = item.description
      if (item?.value !== undefined) {
        if (isSecretEntry(key, item?.type)) entry.redacted = true
        else entry.value = item.value
      }
      entries[key] = entry
    }
    this.cached = { at: this.now(), entries }
    return entries
  }

  private async requireKey(key: string | undefined): Promise<string> {
    if (typeof key !== 'string' || !KEY_PATTERN.test(key)) throw new Error('需要合法的 OMP 配置键（如 compaction.thresholdPercent）')
    const entries = await this.fetchEntries(false)
    if (entries[key] === undefined) throw new Error(`未知的 OMP 配置键：${key}`)
    return key
  }

  async handle(args: ControlOmpConfigArgs): Promise<ControlOmpConfigResult> {
    if (args.op === 'list') {
      const entries = await this.fetchEntries(args.force === true)
      return { op: 'list', entries }
    }
    if (args.op === 'set') {
      return await this.serial(async () => {
        const key = await this.requireKey(args.key)
        const serialized = serializeConfigValue(args.value)
        if (serialized === undefined) throw new Error(`配置 ${key} 的值不能为空`)
        const result = await this.run(['set', key, serialized], WRITE_TIMEOUT_MS)
        if (!result.ok) throw new Error(`写入 OMP 配置 ${key} 失败：${result.output.split(/\r?\n/)[0] || '未知错误'}`)
        // 成功写入后同步更新内存缓存（而不是丢掉）：控制台连续添加多个模型时，
        // 下一次启用读 enabledModels 不必再起一个 `omp config list` 子进程。
        const previous = this.cached?.entries[key]
        const secret = isSecretEntry(key, previous?.type)
        if (this.cached !== undefined) {
          const entry: ControlOmpConfigEntry = secret
            ? { ...(previous ?? {}), redacted: true }
            : { ...(previous ?? {}), value: args.value }
          if (entry.redacted === true) delete entry.value
          this.cached = { at: this.now(), entries: { ...this.cached.entries, [key]: entry } }
        }
        return {
          op: 'set',
          key,
          ...(secret ? {} : { value: args.value }),
          output: result.output,
        }
      })
    }
    if (args.op === 'reset') {
      return await this.serial(async () => {
        const key = await this.requireKey(args.key)
        const result = await this.run(['reset', key], WRITE_TIMEOUT_MS)
        if (!result.ok) throw new Error(`重置 OMP 配置 ${key} 失败：${result.output.split(/\r?\n/)[0] || '未知错误'}`)
        this.cached = undefined
        return { op: 'reset', key, output: result.output }
      })
    }
    throw new Error(`未知的 ompConfig 操作：${String((args as { op?: unknown }).op)}`)
  }
}
