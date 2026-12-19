import type { Context } from '@deepseek-ai/cordis'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  CONTROL_PORT_BASE,
  CONTROL_PORT_COUNT,
  type ControlDeleteRequest,
  type ControlDeleteResult,
  type ControlDiagnosticsResult,
  type ControlRequest,
  type ControlResponse,
  type ControlOmpConfigArgs,
  type ControlOmpConfigResult,
  type ControlOmpModelInfo,
  type ControlOmpProvidersArgs,
  type ControlStatus,
  type ControlUpdateResult,
} from '../shared/control.js'
import type { OmpConfigService } from './omp-config.js'
import type { OmpModelsService } from './omp-models.js'
import { BACKEND_LABELS, type BackendId } from '../shared/routes.js'
import type { BackendSessionStore } from './backend/registry.js'
import type { BackendSessionCatalog } from './session-catalog.js'
import { applySessionTitle, importBackendHistory, type HistoryImportOptions } from './history.js'
import { checkOmpSelfUpdate, checkUpdate, compareVersions, probeVersion, runOmpSelfUpdate, runUpdate } from './tooling.js'

export interface ControlBackendEntry {
  id: BackendId
  enabled: boolean
  command: string
  updateManager?: 'npm' | 'bun'
  updatePackage?: string
}

export interface ControlServiceOptions {
  ctx: Context
  store: BackendSessionStore
  catalog: BackendSessionCatalog
  /** 当前后端配置快照。 */
  backends: () => ControlBackendEntry[]
  /** 路由冲突（cli-* 被其他插件占用）时的说明。 */
  conflicts: () => string[]
  /** 活动后端会话数；更新执行前的守卫。 */
  activeSessions: () => number
  /** 后端会话目录覆盖（历史导入用）。 */
  history?: HistoryImportOptions
  /** 导出诊断包（用户问题定位）。 */
  diagnostics: () => Promise<ControlDiagnosticsResult>
  /** OMP 配置读写（列表 / 写入 / 重置）。 */
  ompConfig: OmpConfigService
  /** OMP 可用模型清单（供模型/角色配置 UI 用；缺省为空）。 */
  ompModels?: () => Promise<ControlOmpModelInfo[]>
  /** OMP models.yml provider 目录读写。 */
  ompProviders: OmpModelsService
}

/** 只接受 DSH 自身页面来源，挡住其他站点的跨站调用。 */
const ALLOWED_ORIGIN = /^(https?:\/\/(127\.0\.0\.1|localhost|tauri\.localhost)(:\d+)?|tauri:\/\/localhost)$/

/**
 * 控制服务：host 在 127.0.0.1 起一个本地 HTTP 端点，client 直接 fetch 同步拿结果。
 * 不写插件配置、不轮询，避免配置写入触发的插件重载与宿主配置视图不同步问题。
 */
export class ControlService {
  private server: Server | undefined
  private port = 0

  constructor(private readonly options: ControlServiceOptions) {}

  async start(): Promise<void> {
    if (this.server !== undefined) return
    for (let offset = 0; offset < CONTROL_PORT_COUNT; offset++) {
      const port = CONTROL_PORT_BASE + offset
      const server = createServer((req, res) => { void this.handle(req, res) })
      const bound = await new Promise<boolean>(resolve => {
        server.once('error', () => resolve(false))
        server.listen(port, '127.0.0.1', () => resolve(true))
      })
      if (bound) {
        this.server = server
        this.port = port
        this.options.ctx.logger.info(`[tianque-backend-bridge] control endpoint ready on 127.0.0.1:${port}`)
        return
      }
      server.close()
    }
    this.options.ctx.logger.warn(
      `[tianque-backend-bridge] 控制端点未能监听（端口 ${CONTROL_PORT_BASE}~${CONTROL_PORT_BASE + CONTROL_PORT_COUNT - 1} 均被占用），配置页的会话/版本功能不可用`,
    )
  }

  dispose(): void {
    this.server?.close()
    this.server = undefined
    this.port = 0
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin
    const headers = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': origin ?? '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    }
    if (origin !== undefined && !ALLOWED_ORIGIN.test(origin)) {
      res.writeHead(403, headers)
      res.end(JSON.stringify({ ok: false, error: 'origin not allowed' }))
      return
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers)
      res.end()
      return
    }
    if (req.method !== 'POST' || (req.url ?? '').startsWith('/control') === false) {
      res.writeHead(404, headers)
      res.end(JSON.stringify({ ok: false, error: 'not found' }))
      return
    }
    let request: ControlRequest
    try {
      request = JSON.parse(await readBody(req)) as ControlRequest
    } catch {
      res.writeHead(400, headers)
      res.end(JSON.stringify({ ok: false, error: 'bad request body' }))
      return
    }
    let response: ControlResponse
    try {
      response = await this.execute(request)
    } catch (error) {
      response = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    res.writeHead(200, headers)
    res.end(JSON.stringify(response))
  }

  private async execute(request: ControlRequest): Promise<ControlResponse> {
    switch (request.action) {
      case 'status':
        return { id: request.id, ok: true, data: await this.status(request.args?.backend) }
      case 'diagnostics':
        return { id: request.id, ok: true, data: await this.options.diagnostics() }
      case 'conflicts':
        // 轻量探测：只回报路由冲突，不触发任何版本探测。
        return {
          id: request.id,
          ok: true,
          data: { conflicts: this.options.conflicts(), activeSessions: this.options.activeSessions(), backends: {} } satisfies ControlStatus,
        }
      case 'update': {
        const backend = request.args?.backend
        if (backend === undefined) throw new Error('update 需要 backend 参数')
        return { id: request.id, ok: true, data: await this.update(backend) }
      }
      case 'ompConfig': {
        const args: ControlOmpConfigArgs | undefined = request.args?.ompConfig
        if (args === undefined) throw new Error('ompConfig 需要 ompConfig 参数')
        if (args.op === 'models') {
          const models = this.options.ompModels === undefined ? [] : await this.options.ompModels()
          return { id: request.id, ok: true, data: { op: 'models', models } satisfies ControlOmpConfigResult }
        }
        return { id: request.id, ok: true, data: await this.options.ompConfig.handle(args) }
      }
      case 'ompProviders': {
        const args: ControlOmpProvidersArgs | undefined = request.args?.ompProviders
        if (args === undefined) throw new Error('ompProviders 需要 ompProviders 参数')
        return { id: request.id, ok: true, data: await this.options.ompProviders.handle(args) }
      }
      case 'sessions': {
        const backend = request.args?.backend as BackendId | undefined
        if (backend === undefined) throw new Error('sessions 需要 backend 参数')
        return { id: request.id, ok: true, data: await this.options.catalog.list(backend) }
      }
      case 'delete': {
        const target = request.args?.delete
        if (target === undefined) throw new Error('delete 需要 delete 参数')
        return { id: request.id, ok: true, data: await this.delete(target) }
      }
      case 'prebind': {
        const args = request.args?.prebind
        if (args === undefined) throw new Error('prebind 需要 prebind 参数')
        // 重复预绑定（同一 DSH 会话重开）不重复导入历史。
        const alreadyBound = this.options.store.get(args.dshSessionId) !== undefined
        await this.options.store.prebind({
          dshSessionId: args.dshSessionId,
          backend: args.backend as BackendId,
          backendSessionId: args.backendSessionId,
          cwd: args.cwd ?? '',
          model: args.model ?? '',
          planMode: false,
          ...(args.file === undefined ? {} : { backendSessionFile: args.file }),
        })
        const imported = alreadyBound
          ? { messages: 0 }
          : await importBackendHistory(
            this.options.ctx,
            {
              dshSessionId: args.dshSessionId,
              backend: args.backend as BackendId,
              backendSessionId: args.backendSessionId,
              ...(args.file === undefined ? {} : { file: args.file }),
              ...(args.title === undefined ? {} : { title: args.title }),
            },
            this.options.history,
          )
        // 导入的历史按「一问一答」重排过，标题必须回填成后端标题，否则侧边栏只剩半句话。
        applySessionTitle(this.options.ctx, args.dshSessionId, args.title)
        return {
          id: request.id,
          ok: true,
          data: {
            bound: true,
            imported: imported.messages,
            ...(imported.note === undefined ? {} : { note: imported.note }),
          },
        }
      }
      default:
        throw new Error(`未知操作：${String((request as ControlRequest).action)}`)
    }
  }

  private async status(only?: string): Promise<ControlStatus> {
    const backends: ControlStatus['backends'] = {}
    for (const entry of this.options.backends()) {
      if (!entry.enabled) continue
      if (only !== undefined && entry.id !== only) continue
      const info: ControlStatus['backends'][string] = {}
      // OMP 自带更新通道（`omp update --check` / `omp update`），不依赖 npm/bun 包名；
      // 旧版 OMP 没有 update 子命令时回退到原来的包管理器逻辑或只探版本。
      let ompSelfChecked = false
      if (entry.id === 'omp') {
        const self = await checkOmpSelfUpdate(entry.command)
        if (self.error === undefined) {
          ompSelfChecked = true
          if (self.current !== undefined) info.version = self.current
          if (self.latest !== undefined) info.latest = self.latest
          if (self.current !== undefined && self.latest !== undefined) {
            info.updateAvailable = compareVersions(self.latest, self.current) > 0
          }
        }
      }
      if (ompSelfChecked) {
        // 已由 OMP 自更新通道给出结果。
      } else if (entry.updatePackage !== undefined && entry.updatePackage !== '') {
        const checked = await checkUpdate(entry.updateManager ?? 'npm', entry.command, entry.updatePackage)
        info.packageName = entry.updatePackage
        info.manager = entry.updateManager ?? 'npm'
        if (checked.cliVersion !== undefined) info.version = checked.cliVersion
        if (checked.packageCurrent !== undefined) info.packageCurrent = checked.packageCurrent
        if (checked.latest !== undefined) info.latest = checked.latest
        if (checked.updateAvailable !== undefined) info.updateAvailable = checked.updateAvailable
        if (checked.error !== undefined) info.error = checked.error
      } else {
        const probed = await probeVersion(entry.command)
        if (probed.version !== undefined) info.version = probed.version
        if (probed.error !== undefined) info.error = probed.error
      }
      backends[entry.id] = info
    }
    return { conflicts: this.options.conflicts(), activeSessions: this.options.activeSessions(), backends }
  }

  private async update(backend: string): Promise<ControlUpdateResult> {
    if (this.options.activeSessions() > 0) {
      return { ok: false, output: '存在活动后端会话，已禁用更新。请结束后端会话后重试。' }
    }
    const entry = this.options.backends().find(candidate => candidate.id === backend)
    if (entry === undefined) return { ok: false, output: `未知后端：${backend}` }
    if (entry.id === 'omp') {
      this.options.ctx.logger.info(`[tianque-backend-bridge] updating ${BACKEND_LABELS[entry.id]} via omp self-update`)
      return await runOmpSelfUpdate(entry.command)
    }
    const manager = entry.updateManager ?? 'npm'
    const pkg = entry.updatePackage
    if (pkg === undefined || pkg === '') return { ok: false, output: '未配置更新包名，无法执行更新。' }
    this.options.ctx.logger.info(`[tianque-backend-bridge] updating ${BACKEND_LABELS[entry.id]} via ${manager} ${pkg}`)
    return await runUpdate(manager, pkg)
  }

  private async delete(target: ControlDeleteRequest): Promise<ControlDeleteResult> {
    return await this.options.catalog.deleteBackendSession(target.backend as BackendId, target.backendSessionId)
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
