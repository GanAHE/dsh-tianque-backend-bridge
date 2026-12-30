import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import type { BackendId } from '../shared/routes.js'
import { parseVersionOutput } from './tooling.js'
import { resolveWindowsCommand } from './windows-command.js'
import { readCodexConfigSummary, type CodexConfigSummary } from './codex-config.js'

/**
 * Windows 下 DSH 用不带 shell 的 spawn 启动后端：裸 npx / bunx / *.cmd 会直接 ENOENT，
 * 并以未捕获异常打断整个 Harness。这里提前展开成真实 .exe 与脚本参数再写入配置。
 */
function suggestedCommand(command: string, args: string[] = []): { command: string; args?: string[] } {
  const resolved = resolveWindowsCommand(command, args)
  return { command: resolved.command, ...(resolved.args.length === 0 ? {} : { args: resolved.args }) }
}

/** 一个后端的本机安装识别结果：装没装、是桌面还是 CLI、能不能直接用。 */
export interface BackendDetection {
  id: Extract<BackendId, 'omp' | 'opencode' | 'codex'>
  installed: boolean
  kind?: 'cli' | 'desktop' | 'both'
  cliPath?: string
  desktopPath?: string
  version?: string
  /** Codex：~/.codex/auth.json 是否存在（桌面与 CLI 共用同一份登录）。 */
  authConfigured?: boolean
  config?: CodexConfigSummary
  /** 已识别且没有已知阻塞项，可以一键启用。 */
  usable: boolean
  blockers: string[]
  suggested?: { command: string; args?: string[]; homeDir?: string }
}

export interface DetectionReport {
  scannedAt: string
  backends: BackendDetection[]
}

export interface DetectOptions {
  codexHomeDir?: string
  ompCommand?: string
  opencodeCommand?: string
  /** 版本探测注入点（测试用）；默认 spawn `<command> --version`。 */
  probe?: (command: string) => Promise<{ version?: string; path?: string; error?: string }>
  /** 桌面安装目录扫描注入点（测试用）。 */
  desktopRoots?: () => string[]
  /** 是否扫 npm 全局 shim 与已知 exe 路径（测试里关掉，避免被本机真实安装污染）。 */
  scanNpmGlobal?: boolean
}

function defaultProbe(command: string): Promise<{ version?: string; path?: string; error?: string }> {
  return new Promise(resolve => {
    const child = spawn(command, ['--version'], { windowsHide: true, shell: process.platform === 'win32' })
    let output = ''
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      resolve({ error: 'version probe timeout' })
    }, 8_000)
    child.stdout?.on('data', chunk => { output += String(chunk) })
    child.stderr?.on('data', chunk => { output += String(chunk) })
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not-found' : error.message })
    })
    child.on('exit', code => {
      clearTimeout(timer)
      if (code !== 0) return resolve({ error: output.split(/\r?\n/)[0] || 'version probe failed' })
      resolve({ version: parseVersionOutput(output), path: command })
    })
  })
}

/** Windows 上 npm 全局 bin 目录里的 shim（PATH 缺失时也能识别）。 */
function npmGlobalShim(command: string): string | undefined {
  if (process.platform !== 'win32' || process.env.APPDATA === undefined) return undefined
  for (const suffix of ['.cmd', '.exe', '.ps1', '']) {
    const path = join(process.env.APPDATA, 'npm', `${command}${suffix}`)
    if (existsSync(path)) return path
  }
  return undefined
}

/** OpenCode 在 Windows 上优先用 npm 全局的真实 exe，避免 PATH 里的 shim 失效。 */
export function resolveOpenCodeCommand(command: string): string {
  if (process.platform !== 'win32' || command !== 'opencode' || process.env.APPDATA === undefined) return command
  return join(process.env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
}

/** Codex 桌面安装根目录：Windows Store 包 / macOS .app；读不到目录时返回空。 */
function defaultDesktopRoots(): string[] {
  const roots: string[] = []
  if (process.platform === 'win32') {
    const base = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WindowsApps')
    try {
      for (const name of readdirSync(base)) {
        if (/^OpenAI\.Codex_/.test(name)) roots.push(join(base, name, 'app'))
      }
    } catch {
      // WindowsApps 常拒绝列目录：退回 Appx 包查询拿安装位置。
    }
    if (roots.length === 0) {
      const location = appxInstallLocation()
      if (location !== undefined) roots.push(existsSync(join(location, 'app')) ? join(location, 'app') : location)
    }
  } else if (process.platform === 'darwin') {
    if (existsSync('/Applications/Codex.app')) roots.push('/Applications/Codex.app/Contents')
  }
  return roots.sort().reverse()
}

/** Windows Store 包安装位置（WindowsApps 拒绝列目录时的退路）。 */
function appxInstallLocation(): string | undefined {
  try {
    const output = spawnSync('powershell', ['-NoProfile', '-Command', "Get-AppxPackage -Name '*OpenAI.Codex*' | Select-Object -ExpandProperty InstallLocation"], {
      windowsHide: true, timeout: 8_000, encoding: 'utf8',
    })
    const line = (output.stdout ?? '').split(/\r?\n/).map(value => value.trim()).find(value => value !== '')
    return line === undefined || line === '' ? undefined : line
  } catch {
    return undefined
  }
}

function desktopVersion(root: string): string | undefined {
  const match = /OpenAI\.Codex_[\d.]+_([\d.]+)_/.exec(root)
  if (match?.[1] !== undefined) return match[1]
  try {
    const plist = readFileSync(join(root, 'Info.plist'), 'utf8')
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)</.exec(plist)?.[1]
  } catch {
    return undefined
  }
}

/**
 * 自动识别三个后端的本机安装（Orca 式「先识别、再兼容到可用」）：
 * 不要求用户手填命令/路径；识别结果带阻塞项与一键可用建议。
 */
export async function detectBackends(options: DetectOptions = {}): Promise<DetectionReport> {
  const probe = options.probe ?? defaultProbe
  const scanNpmGlobal = options.scanNpmGlobal !== false
  const codexHome = options.codexHomeDir ?? join(homedir(), '.codex')
  const backends: BackendDetection[] = []

  const ompCommand = options.ompCommand ?? 'omp'
  const ompProbe = await probe(ompCommand)
  const ompShim = scanNpmGlobal ? npmGlobalShim('omp') : undefined
  const ompInstalled = ompProbe.version !== undefined || ompShim !== undefined
  backends.push({
    id: 'omp',
    installed: ompInstalled,
    ...(ompInstalled ? { kind: 'cli' as const } : {}),
    ...(ompProbe.path !== undefined ? { cliPath: ompProbe.path } : ompShim !== undefined ? { cliPath: ompShim } : {}),
    ...(ompProbe.version !== undefined ? { version: ompProbe.version } : {}),
    usable: ompInstalled,
    blockers: ompInstalled ? [] : ['未找到 omp 可执行文件（PATH 与 npm 全局均未识别）'],
    ...(ompInstalled ? { suggested: suggestedCommand(ompProbe.path ?? ompShim ?? ompCommand) } : {}),
  })

  const ocCommand = resolveOpenCodeCommand(options.opencodeCommand ?? 'opencode')
  const ocProbe = await probe(ocCommand)
  const ocShim = scanNpmGlobal ? npmGlobalShim('opencode') : undefined
  const ocInstalled = ocProbe.version !== undefined || ocShim !== undefined || (scanNpmGlobal && existsSync(ocCommand))
  backends.push({
    id: 'opencode',
    installed: ocInstalled,
    ...(ocInstalled ? { kind: 'cli' as const } : {}),
    ...(ocProbe.path !== undefined ? { cliPath: ocProbe.path } : ocShim !== undefined ? { cliPath: ocShim } : {}),
    ...(ocProbe.version !== undefined ? { version: ocProbe.version } : {}),
    usable: ocInstalled,
    blockers: ocInstalled ? [] : ['未找到 opencode 可执行文件'],
    ...(ocInstalled ? { suggested: suggestedCommand(ocCommand) } : {}),
  })

  // Codex：CLI 与桌面分别识别；两者共用 ~/.codex 登录与 config.toml。
  const cliProbe = await probe('codex')
  const cliShim = scanNpmGlobal ? npmGlobalShim('codex') : undefined
  const roots = (options.desktopRoots ?? defaultDesktopRoots)()
  const desktopPath = roots[0]
  const hasCli = cliProbe.version !== undefined || cliShim !== undefined
  const hasDesktop = desktopPath !== undefined
  const authConfigured = existsSync(join(codexHome, 'auth.json'))
  const config = readCodexConfigSummary(codexHome)
  const blockers: string[] = []
  if (!hasCli && !hasDesktop) blockers.push('未识别到 Codex CLI 或桌面安装')
  if ((hasCli || hasDesktop) && !authConfigured) blockers.push('未登录：~/.codex/auth.json 不存在（桌面或 CLI 登录一次即可）')
  if (config?.catalogMissing === true) blockers.push(`config.toml 的 model_catalog_json 缺失（${config.catalog}），新建会话会报 Internal error`)
  const kind = hasCli && hasDesktop ? 'both' : hasDesktop ? 'desktop' : hasCli ? 'cli' : undefined
  backends.push({
    id: 'codex',
    installed: hasCli || hasDesktop,
    ...(kind === undefined ? {} : { kind }),
    ...(cliProbe.path !== undefined ? { cliPath: cliProbe.path } : cliShim !== undefined ? { cliPath: cliShim } : {}),
    ...(desktopPath === undefined ? {} : { desktopPath }),
    version: cliProbe.version ?? (desktopPath === undefined ? undefined : desktopVersion(desktopPath)),
    authConfigured,
    ...(config === undefined ? {} : { config }),
    usable: (hasCli || hasDesktop) && blockers.length === 0,
    blockers,
    // 适配器自带 codex core，桌面/CLI 任一安装 + 登录即可用；默认走已验证的 codex-acp。
    ...((hasCli || hasDesktop) ? { suggested: { ...suggestedCommand('npx', ['-y', '@agentclientprotocol/codex-acp@2.16.1']), homeDir: codexHome } } : {}),
  })

  return { scannedAt: new Date().toISOString(), backends }
}
