/**
 * OMP `modelRoles` 的角色值是模型选择器字符串，思考档位直接编码在末尾：
 * `provider/model` 或 `provider/model:max`。OMP 19.8 没有独立的
 * `modelRoleEfforts` 配置键（`omp config set modelRoleEfforts ...` 会报
 * 「未知的 OMP 配置键」）；控制台角色页必须读写这个后缀。
 */

/** OMP 的思考档位取值（含关闭/继承/自动；自动仅作为后缀语义）。 */
const EFFORT_TOKENS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'off', 'inherit', 'auto'] as const

/** OMP `parseThinkingLevel` 接受无歧义缩写（≥2 字符），这里复用同样的规则。 */
function isEffortToken(value: string): boolean {
  if ((EFFORT_TOKENS as readonly string[]).includes(value)) return true
  if (value.length < 2) return false
  return EFFORT_TOKENS.filter(token => token.startsWith(value)).length === 1
}

export interface SplitRoleSelector {
  /** 不带思考档位后缀的模型选择器（`provider/model`）。 */
  model: string
  /** 已有的 `:<level>` 后缀；没有则为 undefined。 */
  effort?: string
}

/**
 * 把 `modelRoles` 的一个值拆成模型与档位后缀。
 *
 * `knownSelectors` 是本会话可选的模型 id 集合：`provider/glm-4.7:max` 这种
 * 真实模型 id 本身以 `:max` 结尾时，整串在集合里就直接按字面模型处理，
 * 不误拆成档位（与 OMP 自身的字面 id 优先规则一致）。
 */
export function splitRoleSelector(value: string, knownSelectors?: ReadonlySet<string>): SplitRoleSelector {
  const trimmed = value.trim()
  if (trimmed === '') return { model: '' }
  if (knownSelectors?.has(trimmed) === true) return { model: trimmed }
  const colon = trimmed.lastIndexOf(':')
  if (colon <= 0) return { model: trimmed }
  const suffix = trimmed.slice(colon + 1)
  if (!isEffortToken(suffix)) return { model: trimmed }
  return { model: trimmed.slice(0, colon), effort: suffix }
}

/** 把模型与档位后缀合成 `modelRoles` 的值；模型为空表示该角色未设置。 */
export function joinRoleSelector(model: string, effort: string | undefined): string {
  const trimmed = model.trim()
  if (trimmed === '') return ''
  const suffix = effort?.trim() ?? ''
  return suffix === '' ? trimmed : `${trimmed}:${suffix}`
}

/**
 * 用角色页的草稿更新 `modelRoles`，其余未在页面里的角色（judge/advisor/…）
 * 原样保留。模型被清空的角色会从对象里删除，避免留下空字符串配置。
 */
export function applyRoleDrafts(
  roles: Record<string, string>,
  modelDrafts: Record<string, string>,
  effortDrafts: Record<string, string>,
  keys: readonly string[],
): Record<string, string> {
  const next: Record<string, string> = { ...roles }
  for (const key of keys) {
    const value = joinRoleSelector(modelDrafts[key] ?? '', effortDrafts[key])
    if (value === '') delete next[key]
    else next[key] = value
  }
  return next
}
