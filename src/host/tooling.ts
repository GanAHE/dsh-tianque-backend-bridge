import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ControlUpdateResult } from '../shared/control.js'

/** 包名白名单校验：更新命令由包名拼装，禁止注入。 */
const PACKAGE_PATTERN = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i

export function isValidPackageName(pkg: string): boolean {
  return PACKAGE_PATTERN.test(pkg)
}

/** npx / bunx / pnpx 这类启动器：`--version` 报的是包管理器自己的版本，不是后端版本。 */
export function isLauncherCommand(command: string): boolean {
  const base = command.replace(/\\/g, '/').split('/').pop()?.toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, '') ?? ''
  return base === 'npx' || base === 'bunx' || base === 'pnpx' || base === 'pnpm'
}

/**
 * 从启动器参数里取固定版本：`npx -y @scope/pkg@2.5.0` → `2.5.0`。
 *
 * Codex 默认就是这么起的，固定版本才是「当前实际使用的后端版本」；
 * 写成 `@latest` 或没有版本号时返回 undefined，由 registry 查询补。
 */
export function pinnedPackageVersion(args: readonly string[], packageName: string): string | undefined {
  if (packageName === '') return undefined
  for (const arg of args) {
    if (!arg.startsWith(`${packageName}@`)) continue
    const version = arg.slice(packageName.length + 1)
    if (version === '' || version === 'latest') continue
    if (/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) return version
  }
  return undefined
}

/** 解析 `--version` 输出里的首个语义化版本。 */
export function parseVersionOutput(output: string): string | undefined {
  const match = output.trim().split(/\r?\n/).map(line => line.match(/(\d+\.\d+\.\d+[\w.+-]*)/)).find(Boolean)
  return match?.[1]
}

/** 固定白名单的更新命令：包管理器 + 包名 + @latest，不做任何用户输入拼接。 */
export function updateCommandFor(manager: 'npm' | 'bun', packageName: string): string[] | undefined {
  if (!isValidPackageName(packageName)) return undefined
  return manager === 'bun'
    ? ['bun', 'add', '-g', `${packageName}@latest`]
    : ['npm', 'install', '-g', `${packageName}@latest`]
}

function run(command: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => {
    let output = ''
    const child = spawn(command, args, { windowsHide: true, shell: process.platform === 'win32' })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      resolve({ ok: false, output: `${output}\n[timeout ${timeoutMs}ms]`.trim() })
    }, timeoutMs)
    child.stdout?.on('data', chunk => { output += String(chunk) })
    child.stderr?.on('data', chunk => { output += String(chunk) })
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ ok: false, output: error.message })
    })
    child.on('exit', code => {
      clearTimeout(timer)
      resolve({ ok: code === 0, output: output.trim() })
    })
  })
}

/** 探测 `<command> --version` 并解析版本号。 */
export async function probeVersion(command: string, args: string[] = ['--version']): Promise<{ version?: string; error?: string }> {
  const result = await run(command, args, 10_000)
  if (!result.ok) return { error: result.output.split(/\r?\n/)[0] || 'version probe failed' }
  const version = parseVersionOutput(result.output)
  return version === undefined ? { error: `无法从输出解析版本：${result.output.slice(0, 80)}` } : { version }
}

/**
 * 检查 registry 最新版本（`npm view` 遵循用户 .npmrc，npm / bun 安装的包都适用）。
 */
export async function checkLatest(packageName: string): Promise<{ latest?: string; error?: string }> {
  const result = await run('npm', ['view', packageName, 'version'], 15_000)
  if (!result.ok) return { error: result.output.split(/\r?\n/)[0] || 'registry query failed' }
  const version = parseVersionOutput(result.output)
  return version === undefined ? { error: `无法解析 registry 版本：${result.output.slice(0, 80)}` } : { latest: version }
}

/**
 * 查询已装包版本：npm 走 `npm outdated -g`（current / wanted / latest 一次给出）；
 * bun 走全局 manifest（`~/.bun/install/global/package.json` 的依赖表）。
 */
export async function installedVersion(
  manager: 'npm' | 'bun',
  packageName: string,
): Promise<{ current?: string; latest?: string; error?: string }> {
  if (manager === 'bun') {
    try {
      const manifestPath = join(homedir(), '.bun', 'install', 'global', 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dependencies?: Record<string, string> }
      const version = manifest.dependencies?.[packageName]
      return version === undefined ? { error: `bun 全局未安装 ${packageName}` } : { current: version }
    } catch (error) {
      return { error: `无法读取 bun 全局清单：${error instanceof Error ? error.message : String(error)}` }
    }
  }
  const result = await run('npm', ['outdated', '-g', packageName, '--json'], 20_000)
  const raw = result.output === '' ? '{}' : result.output
  try {
    const parsed = JSON.parse(raw) as Record<string, { current?: string; latest?: string }>
    const entry = parsed[packageName]
    if (entry === undefined) return { error: `npm 全局未安装 ${packageName}` }
    return {
      ...(entry.current === undefined ? {} : { current: entry.current }),
      ...(entry.latest === undefined ? {} : { latest: entry.latest }),
    }
  } catch {
    return { error: raw.split(/\r?\n/)[0] || 'outdated query failed' }
  }
}

/** 语义化版本比较（按点分段逐位比较；预发布后缀视为小于正式版）。 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] | string[] => {
    const segments = value.split(/[.-]/)
    return segments.every(part => /^\d+$/.test(part)) ? segments.map(Number) : segments
  }
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const sa = pa[i]
    const sb = pb[i]
    if (sa === undefined) return /^\d+$/.test(String(sb)) ? -1 : 1 // 缺段方是正式版，大于预发布
    if (sb === undefined) return /^\d+$/.test(String(sa)) ? 1 : -1
    const na = Number.parseInt(String(sa), 10)
    const nb = Number.parseInt(String(sb), 10)
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      // 含非数字段（预发布标记）：两边都非数字按字典序，数字大于非数字。
      if (Number.isNaN(na) && Number.isNaN(nb)) {
        const diff = String(sa).localeCompare(String(sb))
        if (diff !== 0) return diff > 0 ? 1 : -1
        continue
      }
      return Number.isNaN(na) ? -1 : 1
    }
    if (na !== nb) return na > nb ? 1 : -1
  }
  return 0
}

export interface UpdateCheck {
  /** CLI `--version` 报告的版本（展示用）。 */
  cliVersion?: string
  /** 包管理器视角的已装版本（npm 全局可见时）。 */
  packageCurrent?: string
  /** registry 最新版本。 */
  latest?: string
  updateAvailable?: boolean
  error?: string
}

/**
 * 综合更新检查：CLI 版本用于展示；可更新判定优先用包管理器视角
 * （CLI 版本与包版本可能不同源），退回 CLI 版本与 latest 的比较。
 */
export async function checkUpdate(
  manager: 'npm' | 'bun',
  command: string,
  packageName: string,
  pinnedVersion?: string,
): Promise<UpdateCheck> {
  // 启动器（npx 等）的 --version 是包管理器版本，探它只会显示一个假的后端版本。
  const probed = isLauncherCommand(command) ? {} : await probeVersion(command)
  const installed = await installedVersion(manager, packageName)
  const latest = installed.latest ?? (await checkLatest(packageName)).latest
  const shown = probed.version ?? pinnedVersion
  const check: UpdateCheck = { ...(shown === undefined ? {} : { cliVersion: shown }) }
  if (installed.current !== undefined) check.packageCurrent = installed.current
  if (latest !== undefined) check.latest = latest
  const base = installed.current ?? shown
  if (latest !== undefined && base !== undefined) {
    check.updateAvailable = compareVersions(latest, base) > 0
  }
  const error = probed.error ?? installed.error
  if (error !== undefined) check.error = error
  return check
}

/**
 * 执行更新（固定白名单命令）。命令行输出截断保留尾部，
 * 供配置页完整回显；不做静默重试。
 */
export async function runUpdate(manager: 'npm' | 'bun', packageName: string): Promise<ControlUpdateResult> {
  const command = updateCommandFor(manager, packageName)
  if (command === undefined) return { ok: false, output: `非法包名：${packageName}` }
  const result = await run(command[0]!, command.slice(1), 300_000)
  return { ok: result.ok, output: result.output.slice(-4000) }
}

/**
 * 解析 `omp update --check` 输出。
 *
 * 新版本时输出两行：`Current version: 19.8.2` / `New version available: 19.8.4`；
 * 已是最新时只有 `Current version` 行（或没有任何版本行→按错误处理）。
 */
export function parseOmpSelfUpdateCheck(output: string): { current?: string; latest?: string; error?: string } {
  const current = /^Current version:\s*(\S+)/mi.exec(output)?.[1]
  const latest = /^New version available:\s*(\S+)/mi.exec(output)?.[1]
  if (current === undefined && latest === undefined) {
    return { error: output.split(/\r?\n/).find(line => line.trim() !== '') || 'omp update --check 无输出' }
  }
  return {
    ...(current === undefined ? {} : { current }),
    ...(latest === undefined ? {} : { latest }),
  }
}

/**
 * OMP 自更新检查：走 `omp update --check`（OMP 官方通道，不依赖 npm/bun 包）。
 *
 * 旧版 OMP 没有 `update` 子命令时返回 error，由调用方回退到包管理器逻辑。
 */
export async function checkOmpSelfUpdate(command: string): Promise<{ current?: string; latest?: string; error?: string }> {
  const result = await run(command, ['update', '--check'], 30_000)
  const parsed = parseOmpSelfUpdateCheck(result.output)
  if (!result.ok) {
    return { error: parsed.error ?? result.output.split(/\r?\n/)[0] ?? 'omp update --check 失败' }
  }
  if (parsed.error !== undefined) return parsed
  // 已是最新：没有 New version available 行 → latest 即 current。
  if (parsed.current !== undefined && parsed.latest === undefined) return { current: parsed.current, latest: parsed.current }
  return parsed
}

/** 执行 OMP 自更新（`omp update`）。超时保护复用 run；输出保留尾部。 */
export async function runOmpSelfUpdate(command: string): Promise<ControlUpdateResult> {
  const result = await run(command, ['update'], 300_000)
  return { ok: result.ok, output: result.output.slice(-4000) }
}
