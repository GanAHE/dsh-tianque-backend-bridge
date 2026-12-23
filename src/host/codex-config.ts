import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Codex 本机配置摘要（只取定位连接问题需要的字段，不读任何凭据）。 */
export interface CodexConfigSummary {
  homeDir: string
  model?: string
  provider?: string
  baseUrl?: string
  catalog?: string
  /** model_catalog_json 指向的文件不存在：Codex core 会在 session/new 直接报 Internal error。 */
  catalogMissing?: boolean
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * 读 `~/.codex/config.toml` 的顶层 model / model_provider / model_catalog_json 与
 * 对应 provider 的 base_url。不做完整 TOML 解析：只认顶层键与 `[model_providers.x]`
 * 段内的 base_url，足够把「连的是哪个上游 / catalog 是否缺失」讲清楚。
 */
export function readCodexConfigSummary(homeDir: string): CodexConfigSummary | undefined {
  let text: string
  try {
    text = readFileSync(join(homeDir, 'config.toml'), 'utf8')
  } catch {
    return undefined
  }
  const summary: CodexConfigSummary = { homeDir }
  let section = ''
  let providerSection = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header !== null) {
      section = header[1] ?? ''
      continue
    }
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    const value = unquote(line.slice(eq + 1))
    if (section === '') {
      if (key === 'model') summary.model = value
      else if (key === 'model_provider') summary.provider = value
      else if (key === 'model_catalog_json') summary.catalog = value
    } else if (section === `model_providers.${providerSection}` || (summary.provider !== undefined && section === `model_providers.${summary.provider}`)) {
      if (key === 'base_url') summary.baseUrl = value
    }
    if (section === '' && key === 'model_provider') providerSection = value
  }
  if (summary.catalog !== undefined && summary.catalog !== '') {
    const path = /^[a-zA-Z]:[\\/]/.test(summary.catalog) || summary.catalog.startsWith('/')
      ? summary.catalog
      : join(homeDir, summary.catalog)
    if (!existsSync(path)) summary.catalogMissing = true
  }
  return summary
}

/** 一行可读摘要，供连接自检失败提示与诊断包使用。 */
export function formatCodexConfigSummary(summary: CodexConfigSummary): string {
  const parts = [
    summary.provider === undefined ? undefined : `provider=${summary.provider}`,
    summary.baseUrl === undefined ? undefined : `base_url=${summary.baseUrl}`,
    summary.model === undefined ? undefined : `model=${summary.model}`,
    summary.catalogMissing === true ? `model_catalog_json 缺失（${summary.catalog}）` : undefined,
  ].filter(Boolean)
  return parts.length === 0 ? 'config.toml 无上游配置' : parts.join('，')
}
