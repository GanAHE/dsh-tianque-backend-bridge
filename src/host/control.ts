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
  type ControlOmpProvidersResult,
  type ControlOmpMemoryArgs,
  type ControlDetectResult,
  type ControlProbeResult,
  type ControlStatus,
  type ControlUpdateResult,
} from '../shared/control.js'
import type { OmpMemoryService } from './omp-memory.js'
import { BACKEND_LABELS, type BackendId } from '../shared/routes.js'
import type { BackendSessionStore } from './backend/registry.js'
import type { BackendSessionCatalog } from './session-catalog.js'
import { applySessionTitle, importBackendHistory, type HistoryImportOptions } from './history.js'
import { checkOmpSelfUpdate, checkUpdate, compareVersions, isLauncherCommand, pinnedPackageVersion, probeVersion, runOmpSelfUpdate, runUpdate } from './tooling.js'

export interface ControlBackendEntry {
  id: BackendId
  enabled: boolean
  command: string
  /** 启动器参数（`npx -y pkg@1.2.3`）；固定版本即当前后端版本。 */
  args?: string[]
  updateManager?: 'npm' | 'bun'
  updatePackage?: string
}

/** 控制端点依赖的 OMP 配置面；index.ts 传入带联动刷新的 OmpConsoleService。 */
export interface OmpConfigControl {
  handle(args: ControlOmpConfigArgs): Promise<ControlOmpConfigResult>
}

/** 控制端点依赖的 models.yml 读写面；index.ts 传入带联动启用的 OmpConsoleService。 */
export interface OmpProvidersControl {
  handle(args: ControlOmpProvidersArgs): Promise<ControlOmpProvidersResult>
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
  /** 连接自检：拉起后端读一次模型目录（不写会话、不改配置）。 */
  /** 传草稿配置时用它构造临时 provider（尚未保存的 UI 修改也能自检）。 */
  probe?: (backend: BackendId, draft?: unknown) => Promise<ControlProbeResult>
  /** 本机安装自动识别（只读扫描，不拉起后端会话）。 */
  detect?: () => Promise<ControlDetectResult>
  /** OMP 配置读写（列表 / 写入 / 重置）。 */
  ompConfig: OmpConfigControl
  /** OMP 可用模型清单（供模型/角色配置 UI 用；缺省为空）。 */
  ompModels?: () => Promise<ControlOmpModelInfo[]>
  /** OMP models.yml provider 目录读写。 */
  ompProviders: OmpProvidersControl
  /** OMP 记忆存储查看/删除（mnemopi SQLite）。 */
  ompMemory: OmpMemoryService
  /**
   * DSH 自己的页面来源（如 web host 的 origin）。
   *
   * 拿到它就能把控制端点的允许来源收敛到 DSH 页面本身，
   * 而不是「任意 loopback 端口」——那等于把端点开放给用户机器上任何一个本地网页。
   * 拿不到时退回宽松白名单，保持对老版本宿主的兼容。
   */
  hostOrigins?: () => string[]
}

/** 桌面壳（Tauri）页面的来源：固定值，与宿主监听地址无关。 */
const DESKTOP_ORIGINS = ['tauri://localhost', 'http://tauri.localhost']

/**
 * 宿主来源不可知时的兜底白名单：任意 loopback 端口。
 *
 * 只在拿不到 DSH 自己的 web host origin 时启用（老版本宿主、测试替身）。
 */
const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|tauri\.localhost)(:\d+)?$/

/**
 * 客户端必须带的头。
 *
 * 自定义头不是 CORS「简单头」，浏览器会先发预检；预检失败就意味着跨站请求
 * 在浏览器层就被拦下，不会真正打到端点。缺这个头等于把端点暴露给任意网页的
 * 简单 POST（`text/plain` 这类不触发预检的请求）。
 */
const CLIENT_HEADER = 'x-dsh-bridge'

/**
 * 判断页面来源是否可信。
 *
 * - 桌面壳来源恒定可信；
 * - 宿主能给出自己的 web host origin 时，只信这一个（外加同端口的 loopback 写法）；
 * - 宿主来源不可知时退回 loopback 白名单，保持对老版本宿主的兼容。
 */
export function isAllowedOrigin(origin: string | undefined, hostOrigins: readonly string[]): boolean {
  if (origin === undefined) return true
  if (DESKTOP_ORIGINS.includes(origin)) return true
  if (hostOrigins.length === 0) return LOOPBACK_ORIGIN.test(origin)
  for (const candidate of hostOrigins) {
    if (origin === candidate) return true
    // 同一台机器的两种 loopback 写法：DSH 页面可能用 localhost，绑定地址却是 127.0.0.1。
    if (origin === candidate.replace('127.0.0.1', 'localhost')) return true
    if (origin === candidate.replace('localhost', '127.0.0.1')) return true
  }
  return false
}

/**
 * 控制服务：host 在 127.0.0.1 起一个本地 HTTP 端点，client 直接 fetch 同步拿结果。
 * 不写插件配置、不轮询，避免配置写入触发的插件重载与宿主配置视图不同步问题。
 */
export class ControlService {
  private server: Server | undefined
  private port = 0

  constructor(private readonly options: ControlServiceOptions) {}

  /** 实际监听的端口（未启动时为 0）。 */
  get boundPort(): number {
    return this.port
  }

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
    const hostOrigins = this.options.hostOrigins?.() ?? []
    const originAllowed = isAllowedOrigin(origin, hostOrigins)
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Vary: 'Origin' }
    // 只对通过校验的来源回显 CORS 许可；未通过的一律不带该头，浏览器读不到响应体。
    if (originAllowed && origin !== undefined) headers['Access-Control-Allow-Origin'] = origin
    if (origin !== undefined && !originAllowed) {
      this.options.ctx.logger.warn(
        `[tianque-backend-bridge] 控制端点拒绝了来源 ${origin} 的请求`,
      )
      res.writeHead(403, headers)
      res.end(JSON.stringify({ ok: false, error: 'origin not allowed' }))
      return
    }
    if (req.method === 'OPTIONS') {
      // 预检：浏览器不会带客户端自定义头，靠 Access-Control-Request-Headers 判断。
      headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
      headers['Access-Control-Allow-Headers'] = `Content-Type, ${CLIENT_HEADER}`
      headers['Access-Control-Max-Age'] = '600'
      res.writeHead(204, headers)
      res.end()
      return
    }
    if (req.method !== 'POST' || (req.url ?? '').startsWith('/control') === false) {
      res.writeHead(404, headers)
      res.end(JSON.stringify({ ok: false, error: 'not found' }))
      return
    }
    // Host 头必须指向本端点的监听端口：挡住 DNS rebinding（域名解析到 127.0.0.1）。
    if (!this.hostAllowed(req.headers.host)) {
      this.options.ctx.logger.warn(
        `[tianque-backend-bridge] 控制端点拒绝了 Host ${String(req.headers.host)} 的请求`,
      )
      res.writeHead(403, headers)
      res.end(JSON.stringify({ ok: false, error: 'host not allowed' }))
      return
    }
    // 必须带客户端自定义头：没有它，任意网页都能用简单 POST 打到这里。
    const clientHeader = req.headers[CLIENT_HEADER]
    if (typeof clientHeader !== 'string' || clientHeader === '') {
      res.writeHead(403, headers)
      res.end(JSON.stringify({ ok: false, error: 'client header missing' }))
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
      if (isMutatingRequest(request)) {
        // 端点无凭据（见 README 的信任边界说明），写操作留一条可追溯的日志。
        this.options.ctx.logger.info(
          `[tianque-backend-bridge] 控制端点执行写操作 ${request.action}（来源 ${origin ?? '无 Origin'}）`,
        )
      }
      response = await this.execute(request)
    } catch (error) {
      response = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    res.writeHead(200, headers)
    res.end(JSON.stringify(response))
  }

  /** Host 头必须等于本端点的监听地址。 */
  private hostAllowed(host: string | undefined): boolean {
    if (host === undefined) return false
    const port = String(this.port)
    const normalized = host.trim().toLowerCase()
    return normalized === `127.0.0.1:${port}`
      || normalized === `localhost:${port}`
      || normalized === `[::1]:${port}`
  }

  private async execute(request: ControlRequest): Promise<ControlResponse> {
    switch (request.action) {
      case 'status':
        return { id: request.id, ok: true, data: await this.status(request.args?.backend) }
      case 'diagnostics':
        return { id: request.id, ok: true, data: await this.options.diagnostics() }
      case 'detect': {
        if (this.options.detect === undefined) throw new Error('当前宿主不支持安装识别')
        return { id: request.id, ok: true, data: await this.options.detect() }
      }
      case 'probe': {
        const backend = request.args?.backend
        if (backend === undefined) throw new Error('probe 需要 backend 参数')
        if (this.options.probe === undefined) throw new Error('当前宿主不支持连接自检')
        return { id: request.id, ok: true, data: await this.options.probe(backend as BackendId, request.args?.draft) }
      }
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
      case 'ompMemory': {
        const args: ControlOmpMemoryArgs | undefined = request.args?.ompMemory
        if (args === undefined) throw new Error('ompMemory 需要 ompMemory 参数')
        return { id: request.id, ok: true, data: await this.options.ompMemory.handle(args) }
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
      const pinned = pinnedPackageVersion(entry.args ?? [], entry.updatePackage ?? '')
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
        const checked = await checkUpdate(entry.updateManager ?? 'npm', entry.command, entry.updatePackage, pinned)
        info.packageName = entry.updatePackage
        info.manager = entry.updateManager ?? 'npm'
        if (checked.cliVersion !== undefined) info.version = checked.cliVersion
        if (checked.packageCurrent !== undefined) info.packageCurrent = checked.packageCurrent
        if (checked.latest !== undefined) info.latest = checked.latest
        if (checked.updateAvailable !== undefined) info.updateAvailable = checked.updateAvailable
        if (checked.error !== undefined) info.error = checked.error
      } else {
        // npx 启动且没配包名时无法探版本：报包管理器版本会误导，直接说明原因。
        if (isLauncherCommand(entry.command)) {
          if (pinned !== undefined) info.version = pinned
          else info.error = '启动器命令无法探测版本，请填写更新包名'
        } else {
          const probed = await probeVersion(entry.command)
          if (probed.version !== undefined) info.version = probed.version
          if (probed.error !== undefined) info.error = probed.error
        }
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

/** 会改动宿主状态或用户文件的控制操作（其余都是只读查询）。 */
export function isMutatingRequest(request: ControlRequest): boolean {
  switch (request.action) {
    case 'update':
    case 'delete':
    case 'prebind':
      return true
    case 'ompConfig':
      return request.args?.ompConfig?.op === 'set' || request.args?.ompConfig?.op === 'reset'
    case 'ompProviders': {
      const op = request.args?.ompProviders?.op
      return op === 'setField' || op === 'addModel' || op === 'updateModel' || op === 'removeModel'
    }
    case 'ompMemory':
      return request.args?.ompMemory?.op === 'delete'
    default:
      return false
  }
}

function readBody(req: IncomingMessage): Promise<string> {  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
