import type { ControlOmpModelInfo, ControlOmpProviderInfo } from './control.js'

/**
 * 合成 OMP 设置控制台「模型」页看到的完整模型清单。
 *
 * - `available` 来自 OMP `get_available_models`：只包含当前 `enabledModels`
 *   白名单内的模型，带档位等运行时元数据；TUI 的模型选择器用的也是它。
 * - `providers` 来自 models.yml：包含已经配置、但尚未启用（不在白名单里）的模型。
 *
 * 只拿 available 当列表时，刚添加到 models.yml 的模型在控制台里根本看不见，
 * 用户也就无法在模型页把它启用。这里把两个来源取并集：同名项以 available
 * 的元数据为准，缺的名字 / 上下文窗口再从 models.yml 补。
 */
export function mergeConsoleModels(
  available: ReadonlyArray<ControlOmpModelInfo>,
  providers: ReadonlyArray<ControlOmpProviderInfo>,
): ControlOmpModelInfo[] {
  const merged = new Map<string, ControlOmpModelInfo>()
  for (const model of available) merged.set(model.id, model)
  for (const provider of providers) {
    for (const model of provider.models) {
      const id = `${provider.id}/${model.id}`
      const existing = merged.get(id)
      if (existing === undefined) {
        merged.set(id, {
          id,
          provider: provider.id,
          ...(model.name === undefined || model.name === '' ? {} : { name: model.name }),
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
          ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
          ...(model.input === undefined ? {} : { input: model.input }),
          ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
        })
        continue
      }
      merged.set(id, {
        ...existing,
        provider: existing.provider ?? provider.id,
        ...(model.name === undefined || model.name === '' ? {} : { name: model.name }),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
        ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
        ...(model.input === undefined ? {} : { input: model.input }),
        ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
      })
    }
  }
  return [...merged.values()]
}
