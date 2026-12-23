import type { BackendModel } from './types.js'

type ModelLike = Pick<BackendModel, 'id' | 'provider'>

/**
 * 修复已失效的模型选择器。
 *
 * 场景：OMP 的 provider 被改名或删除后（例如 `AIFramware` → `tianque-local-ai`），
 * DSH 会话头与桥接绑定里仍记着旧选择器 `AIFramware/qwen4-...`。OMP 的
 * `set_model` 会回 `Model not found`，连带把切换模型时的上下文压缩、辅助请求
 * 全部打断——用户看到的就是「Cannot switch to ...: context compaction failed」。
 *
 * 规则（保守，宁可不改）：
 * - 命中当前目录原样返回；
 * - provider 段仍在目录里（只是模型确实不存在）→ 原样返回，让后端给出准确错误；
 * - provider 段已消失，且 `provider/id` 的 id 段在目录里唯一对应一个模型 → 映射到它；
 * - 其它情况（无目录、多个候选、选择器无 provider 段）→ 原样返回。
 *
 * @param model - 记录下来的 `provider/id` 选择器。
 * @param catalog - 当前后端可用模型目录（来自 `listModels`）。
 * @returns 仍可用的选择器；无法唯一判定时返回入参。
 */
export function healModelSelector(model: string, catalog: ReadonlyArray<ModelLike>): string {
  if (model === '' || catalog.length === 0) return model
  if (catalog.some(candidate => candidate.id === model)) return model
  const slash = model.indexOf('/')
  if (slash <= 0) return model
  const provider = model.slice(0, slash)
  const bare = model.slice(slash + 1)
  if (bare === '') return model
  // provider 仍存在：这是真的缺模型，不要猜测成同名 id 的另一个渠道。
  if (catalog.some(candidate => candidate.provider === provider)) return model
  const bareOf = (id: string): string => {
    const index = id.indexOf('/')
    return index < 0 ? id : id.slice(index + 1)
  }
  const matches = catalog.filter(candidate => candidate.id === bare || bareOf(candidate.id) === bare)
  const unique = [...new Set(matches.map(candidate => candidate.id))]
  return unique.length === 1 ? unique[0]! : model
}

/** 选择器是否已在目录里；目录为空时视为未知（无法判定）。 */
export function isKnownModelSelector(model: string, catalog: ReadonlyArray<ModelLike>): boolean {
  if (model === '' || catalog.length === 0) return false
  return catalog.some(candidate => candidate.id === model)
}
