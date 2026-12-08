import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

/**
 * 从 opencode 的配置（`provider.<id>.models.<id>.limit.context`）或
 * models.dev 缓存（顶层即 provider 表）收集模型上下文窗口。
 */
export function collectOpenCodeContextWindows(document: unknown, target: Record<string, number>): void {
  if (!isObject(document)) return
  for (const [provider, entry] of Object.entries(document)) {
    if (!isObject(entry) || !isObject(entry.models)) continue
    for (const [model, info] of Object.entries(entry.models)) {
      if (!isObject(info) || !isObject(info.limit)) continue
      const context = info.limit.context
      if (typeof context === 'number' && Number.isFinite(context) && context > 0) {
        target[`${provider}/${model}`] = context
      }
    }
  }
}

function configHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ''
    ? env.XDG_CONFIG_HOME
    : join(homedir(), '.config')
}

function cacheHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_CACHE_HOME !== undefined && env.XDG_CACHE_HOME !== ''
    ? env.XDG_CACHE_HOME
    : join(homedir(), '.cache')
}

/**
 * 读取 opencode 侧真实的模型窗口：ACP 的 configOptions 只给 id/name，
 * 不读这里的话 DSH 的模型切换压缩会因缺少 contextWindow 直接失败。
 * 显式配置后读，覆盖 models.dev 缓存里的同名条目。
 */
export function readOpenCodeContextWindows(env: NodeJS.ProcessEnv = process.env): Record<string, number> {
  const windows: Record<string, number> = {}
  collectOpenCodeContextWindows(readJson(join(cacheHome(env), 'opencode', 'models.json')), windows)
  const configPaths = [
    ...(env.OPENCODE_CONFIG === undefined || env.OPENCODE_CONFIG === '' ? [] : [env.OPENCODE_CONFIG]),
    join(configHome(env), 'opencode', 'opencode.json'),
    join(configHome(env), 'opencode', 'opencode.jsonc'),
  ]
  for (const path of configPaths) {
    const document = readJson(path)
    if (isObject(document)) collectOpenCodeContextWindows(document.provider, windows)
  }
  return windows
}
