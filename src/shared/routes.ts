/**
 * 唯一的 provider → backend 映射表，host 与 client 共用。
 *
 * 三层命名（禁止混层）：
 * 1. 设计标识（对外 route）：`tianque-<name>`，本插件所有新入口；
 * 2. 内部规范 key：`omp` / `opencode` / `claude`…，用于 registry、sessions.json 与一切内部判断；
 * 3. 迁移别名：`cli-<name>`，CCGUI 历史 provider id，仅存在于 LEGACY_ALIASES 与 alias route。
 * sessions.json 中不得出现 `cli-` 前缀（加载时由 BackendSessionStore 归一化）。
 */

export type BackendId = 'dsh' | 'omp' | 'opencode' | 'claude' | 'kimi' | 'codex' | 'pi' | 'codebuddy'

/** 设计标识 route → 规范 key。 */
export const DESIGN_ROUTES: Readonly<Record<string, BackendId>> = {
  'tianque-omp': 'omp',
  'tianque-opencode': 'opencode',
  'tianque-claude': 'claude',
  'tianque-kimi': 'kimi',
  'tianque-codex': 'codex',
  'tianque-pi': 'pi',
  'tianque-codebuddy': 'codebuddy',
}

/** CCGUI 迁移别名 → 规范 key。CCGUI 彻底退出后删除本表即可，不动设计标识。 */
export const LEGACY_ALIASES: Readonly<Record<string, BackendId>> = {
  'cli-omp': 'omp',
  'cli-opencode': 'opencode',
  'cli-claude': 'claude',
  'cli-kimi': 'kimi',
  'cli-codex': 'codex',
  'cli-pi': 'pi',
  'cli-codebuddy': 'codebuddy',
}

/**
 * provider id（设计标识或迁移别名）→ 规范 backend key。
 * 未知 provider 返回 undefined，由调用方分派；不要把"认不出来"默认成 DSH Native。
 */
export function backendOfProvider(provider: string | undefined): BackendId | undefined {
  if (provider === undefined) return undefined
  return DESIGN_ROUTES[provider] ?? LEGACY_ALIASES[provider]
}

const CANONICAL_KEYS = new Set<string>(['dsh', ...Object.values(DESIGN_ROUTES)])

/**
 * 把任意历史取值（规范 key、设计标识或迁移别名）归一化成规范 backend key。
 * 用于 sessions.json 等持久化数据的加载迁移；认不出的返回 undefined。
 */
export function canonicalBackendId(value: string | undefined): BackendId | undefined {
  if (value === undefined) return undefined
  if (CANONICAL_KEYS.has(value)) return value as BackendId
  return backendOfProvider(value)
}

/** 规范 key → 设计标识 route；dsh 无 route。 */
export function designRouteOf(backend: BackendId): string | undefined {
  for (const [route, key] of Object.entries(DESIGN_ROUTES)) {
    if (key === backend) return route
  }
  return undefined
}

export const BACKEND_LABELS: Readonly<Record<BackendId, string>> = {
  dsh: 'DSH Native',
  omp: 'OMP',
  opencode: 'OpenCode',
  claude: 'Claude Code',
  kimi: 'Kimi Code',
  codex: 'Codex',
  pi: 'Pi',
  codebuddy: 'CodeBuddy',
}
