import type {
  ControlOmpConfigArgs,
  ControlOmpConfigEntry,
  ControlOmpConfigResult,
  ControlOmpProvidersArgs,
  ControlOmpProvidersResult,
} from '../shared/control.js'

/** 控制台依赖的 OMP 配置读写面（真实实现是 OmpConfigService，测试可替换）。 */
export interface OmpConfigHandle {
  handle(args: ControlOmpConfigArgs): Promise<ControlOmpConfigResult>
}

/** 控制台依赖的 models.yml 读写面（真实实现是 OmpModelsService，测试可替换）。 */
export interface OmpModelsHandle {
  handle(args: ControlOmpProvidersArgs): Promise<ControlOmpProvidersResult>
}

export interface OmpConsoleServiceOptions {
  config: OmpConfigHandle
  providers: OmpModelsHandle
  /** 模型目录变更后立即让 DSH 侧缓存失效并重新发现。 */
  refreshModels?: () => Promise<void>
}

/** 读出 `enabledModels` 白名单。空数组 / 未设置表示 OMP 不做过滤（全部可用）。 */
export function enabledModelsOf(entries: Record<string, ControlOmpConfigEntry> | undefined): string[] {
  const raw = entries?.enabledModels?.value
  return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string' && value !== '') : []
}

/**
 * OMP 设置控制台的宿主侧编排。
 *
 * OmpModelsService 只改 models.yml，OmpConfigService 只通过 `omp config` 改 config.yml。
 * OMP 19.8 把 `enabledModels` 当模型选择器白名单：白名单非空时，仅把模型写进
 * models.yml 不会让它出现在 TUI / RPC 的可用模型里。所以控制台「添加模型」后
 * 还要把 `provider/model` 追加进 `enabledModels`（白名单为空时默认全启用，无需写），
 * 并在模型来源变化后立即刷新 DSH 的模型目录缓存。
 */
export class OmpConsoleService {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: OmpConsoleServiceOptions) {}

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action, action)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async refresh(): Promise<void> {
    if (this.options.refreshModels !== undefined) await this.options.refreshModels()
  }

  async handleConfig(args: ControlOmpConfigArgs): Promise<ControlOmpConfigResult> {
    if (args.op !== 'set' && args.op !== 'reset') return await this.options.config.handle(args)
    return await this.serial(async () => {
      const result = await this.options.config.handle(args)
      // enabledModels 直接决定 OMP 可用模型清单；其它键（角色、阈值等）不影响模型目录。
      if (args.key === 'enabledModels') await this.refresh()
      return result
    })
  }

  async handleProviders(args: ControlOmpProvidersArgs): Promise<ControlOmpProvidersResult> {
    const mutating = args.op === 'setField' || args.op === 'addModel' || args.op === 'updateModel' || args.op === 'removeModel'
    if (!mutating) return await this.options.providers.handle(args)
    return await this.serial(async () => {
      const result = await this.options.providers.handle(args)
      if (args.op === 'addModel') {
        const selector = `${args.providerId ?? ''}/${args.model?.id ?? ''}`
        try {
          await this.enableIfWhitelisted(selector)
        } catch (error) {
          throw new Error(
            `模型 ${selector} 已写入 models.yml，但写入 enabledModels 失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      await this.refresh()
      return result
    })
  }

  /** 只在已有 enabledModels 白名单时追加：空白名单本身就是「全部启用」。 */
  private async enableIfWhitelisted(selector: string): Promise<void> {
    const listed = await this.options.config.handle({ op: 'list' })
    const current = enabledModelsOf(listed.entries)
    if (current.length === 0 || current.includes(selector)) return
    await this.options.config.handle({ op: 'set', key: 'enabledModels', value: [...current, selector] })
  }
}
