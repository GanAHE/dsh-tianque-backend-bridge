import type { Context } from '@deepseek-ai/cordis'

/**
 * 跨 Cordis 隔离域访问宿主服务。
 *
 * DSH 0.3.x / Cordis 4.x 里，agent 由会话宿主注册在 application root，
 * 而插件拿到的 `ctx` 位于自己的 isolate。直接读 `ctx.agents`（插件 isolate
 * 里的代理服务）查不到注册在 root 的 agent，表现为 `agents.get(id)` 返回
 * undefined。ds-bot 等核心插件都用 root + unwrap 的方式规避这一点，这里
 * 采用同一套兼容写法。
 *
 * 同时兼容旧宿主（Cordis <= 4.1 只有字符串 `ctx.root`）与测试替身。
 */

const CORDIS_ROOT = Symbol.for('cordis.root')
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** 读服务：优先 `ctx.get(name)`（避开严格 inject 守卫），失败回退属性访问。 */
export function serviceOf<T = unknown>(ctx: Context, name: string): T | undefined {
  try {
    const found = ctx.get?.(name)
    if (found !== undefined) return found as T
  } catch {
    // 已释放的 ctx 或严格 inject 守卫：回退属性读取。
  }
  try {
    return (ctx as unknown as Record<string, T>)[name]
  } catch {
    return undefined
  }
}

/**
 * 取 application root。
 *
 * Cordis 4.2+ 用公开符号 `Symbol.for('cordis.root')`；直接读字符串 `ctx.root`
 * 会在 DSH 0.2.3+ 的严格 inject 下抛 `cannot get property "root" without inject`。
 * 所以先试符号键，再兜底字符串属性（旧宿主 / 测试替身）。
 */
export function rootOf(ctx: Context): Context | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  try {
    const symRoot = (ctx as unknown as Record<symbol, unknown>)[CORDIS_ROOT]
    if (symRoot !== null && typeof symRoot === 'object') return symRoot as Context
  } catch {
    // 落到字符串属性。
  }
  try {
    const root = (ctx as unknown as { root?: unknown }).root
    return root !== null && typeof root === 'object' ? (root as Context) : undefined
  } catch {
    return undefined
  }
}

/**
 * 去掉 Cordis 每次读取时新建的追踪 Proxy，取稳定的底层服务对象。
 * 不引入对 `@deepseek-ai/cordis` 的运行时依赖。
 */
export function unwrapService<T>(service: T): T {
  if (service === null || typeof service !== 'object') return service
  try {
    return (service as unknown as Record<symbol, T>)[CORDIS_ORIGINAL] ?? service
  } catch {
    return service
  }
}

/**
 * 从 application root 取 agents 服务（agent 注册表所在的作用域）。
 * 插件 isolate 内的 `ctx.agents` 看不到 here 注册的 agent。
 */
export function rootAgentsOf<T>(ctx: Context): T | undefined {
  const root = rootOf(ctx) ?? ctx
  return unwrapService(serviceOf<T>(root, 'agents'))
}
