import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BackendAdapter } from './host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from './host/backend/registry.js'
import { decideBackend, hasCommittedTurn } from './host/backend/guard.js'
import { bridgeNotice } from './host/backend/notice.js'
import type { BackendId } from './shared/routes.js'
import type { BackendProvider } from './host/backend/types.js'
import { BACKEND_LABELS, backendOfProvider, designRouteOf, LEGACY_ALIASES } from './shared/routes.js'
import { ControlService } from './host/control.js'
import { OmpConfigService } from './host/omp-config.js'
import { defaultModelsPath, OmpModelsService } from './host/omp-models.js'
import { OmpConsoleService } from './host/omp-console.js'
import { OmpMemoryService } from './host/omp-memory.js'
import { OmpBackendProvider } from './host/backends/omp-provider.js'
import { readOpenCodeContextWindows } from './host/backends/opencode-context.js'
import { formatCodexConfigSummary, readCodexConfigSummary } from './host/codex-config.js'
import { detectBackends, resolveOpenCodeCommand } from './host/detect.js'
import { BackendSessionCatalog } from './host/session-catalog.js'
import { buildDiagnostics, readDebugLogTail, recordEvent } from './host/diagnostics.js'
import { serviceOf } from './host/service-access.js'
import { sweepStaleExtensions } from './host/tools/dsh-tool-bridge.js'
import type { ControlOmpConfigArgs, ControlOmpProvidersArgs } from './shared/control.js'

export const name = 'tianque-backend-bridge'
export const inject = ['llm', 'agents'] as const

/** 文件 mtime（毫秒）；不存在或不可读时回退 0，仅用于模型缓存指纹。 */
function mtimeOf(path: string | undefined): number {
  if (path === undefined || path === '') return 0
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

export interface UpdateMapping {
  manager: 'npm' | 'bun'
  package: string
}

export interface Config {
  omp: {
    enabled: boolean
    command: string
    cwd: string
    stallTimeoutMs?: number
    overlayPath: string
    sessionsDir: string
    update: UpdateMapping
  }
  opencode: {
    enabled: boolean
    command: string
    cwd: string
    stallTimeoutMs?: number
    dataDir: string
    /** 模型 id → 上下文窗口；优先于 opencode 配置/models.dev 缓存。 */
    contextWindows: Record<string, number>
    update: UpdateMapping
  }
  codex: {
    enabled: boolean
    command: string
    args: string[]
    cwd: string
    stallTimeoutMs?: number
    homeDir: string
    /** Codex model id → context window override, used when ACP does not expose a window. */
    contextWindows: Record<string, number>
    update: UpdateMapping
  }
  tools: {
    enabled: boolean
    allow: string[]
  }
  /** 控制通道：client 写 request（JSON），host 执行后写回 response（JSON）。 */
  control: {
    request: string
    response: string
  }
}

interface ConfigRef<T> {
  get(): T
  /** 部分宿主实现支持直接写回；不可用时控制通道回落 settingsController。 */
  set?(value: T): unknown
}

interface ConfigInput {
  omp: ConfigRef<Config['omp']>
  opencode: ConfigRef<Config['opencode']>
  codex: ConfigRef<Config['codex']>
  tools: ConfigRef<Config['tools']>
  control: ConfigRef<Config['control']>
}

// 注意：volatile 字段不能嵌套在外层 volatile 对象内（cordis 校验规则），
// update 映射作为 omp/opencode 的普通字段即可继承外层的热更新语义。
const updateMapping = z.object({
  manager: z.string().default('npm'),
  package: z.string().default(''),
}).default({ manager: 'npm', package: '' })

/**
 * `.volatile()` 由较新的 schemastery 提供（宿主共享目录里可能存在旧核心的
 * 3.18.x，没有该方法）。目标环境要求 dsh >= 0.2.2-rc.1，这里做能力探测：
 * 不支持时退回普通 schema，避免旧核心上直接抛 "volatile is not a function"
 * 导致整个插件无法加载（配置热更新会退化为需重启生效）。
 */
const volatile = <T>(schema: T): T =>
  typeof (schema as { volatile?: () => T }).volatile === 'function'
    ? (schema as { volatile: () => T }).volatile()
    : schema

/**
 * 默认透传给外部后端的 DSH 工具。
 *
 * 除基础读写/技能外，还包括 DSH 的 goal（get/create/update_goal）与
 * Computer Use（cua_run_code / 原始 cua）——它们只是 DSH 原生工具的
 * host-tool 转发，权限/沙箱/应用授权仍由 DSH 自己执行与裁决。
 */
const DEFAULT_TOOL_ALLOW = [
  'skill', 'read', 'grep', 'glob',
  'get_goal', 'create_goal', 'update_goal',
  'cua_run_code', 'cua',
] as const

export const Config = z.object({
  omp: volatile(z.object({
    enabled: z.boolean().default(true),
    command: z.string().default('omp'),
    cwd: z.string().default(process.cwd()),
    stallTimeoutMs: z.number().default(120000),
    overlayPath: z.string().default(''),
    sessionsDir: z.string().default(''),
    update: updateMapping,
  }).default({
    enabled: true,
    command: 'omp',
    cwd: process.cwd(),
    stallTimeoutMs: 120000,
    overlayPath: '',
    sessionsDir: '',
    update: { manager: 'npm', package: '' },
  })),
  opencode: volatile(z.object({
    enabled: z.boolean().default(true),
    command: z.string().default('opencode'),
    cwd: z.string().default(process.cwd()),
    stallTimeoutMs: z.number().default(120000),
    dataDir: z.string().default(''),
    contextWindows: z.dict(z.number()).default({}),
    update: updateMapping,
  }).default({
    enabled: true,
    command: 'opencode',
    cwd: process.cwd(),
    stallTimeoutMs: 120000,
    dataDir: '',
    contextWindows: {},
    update: { manager: 'npm', package: '' },
  })),
  codex: volatile(z.object({
    enabled: z.boolean().default(false),
    command: z.string().default('npx'),
    args: z.array(z.string()).default(['-y', '@agentclientprotocol/codex-acp@2.16.1']),
    cwd: z.string().default(process.cwd()),
    stallTimeoutMs: z.number().default(120000),
    homeDir: z.string().default(''),
    contextWindows: z.dict(z.number()).default({}),
    update: updateMapping,
  }).default({
    enabled: false,
    command: 'npx',
    args: ['-y', '@agentclientprotocol/codex-acp@2.16.1'],
    cwd: process.cwd(),
    stallTimeoutMs: 120000,
    homeDir: '',
    contextWindows: {},
    update: { manager: 'npm', package: '@agentclientprotocol/codex-acp' },
  })),
  tools: volatile(z.object({
    enabled: z.boolean().default(true),
    allow: z.array(z.string()).default([...DEFAULT_TOOL_ALLOW]),
  }).default({
    enabled: true,
    allow: [...DEFAULT_TOOL_ALLOW],
  })),
  control: volatile(z.object({
    request: z.string().default(''),
    response: z.string().default(''),
  }).default({ request: '', response: '' })),
})

/** CCGUI 时代的 ACP agent 命令行；只做迁移承接，命令按需随版本更新。 */
const LEGACY_AGENT_COMMANDS: Record<Exclude<BackendId, 'dsh' | 'omp' | 'opencode' | 'codex'>, { command: string; args: string[] }> = {
  claude: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.101.0'] },
  kimi: { command: 'npx', args: ['-y', '@moonshot-ai/kimi-code@2.5.2', 'acp'] },
  pi: { command: 'npx', args: ['-y', 'pi-acp@0.0.34'] },
  codebuddy: { command: 'codebuddy', args: ['--acp'] },
}

function snapshot<T>(value: ConfigRef<T> | T): T {
  return value !== null && typeof value === 'object' && typeof (value as ConfigRef<T>).get === 'function'
    ? (value as ConfigRef<T>).get()
    : value as T
}

function settingsOf(config: ConfigInput): Config {
  return {
    omp: snapshot(config.omp),
    opencode: snapshot(config.opencode),
    codex: snapshot(config.codex),
    tools: snapshot(config.tools),
    control: snapshot(config.control),
  }
}

/** link: 安装不做依赖解析；定位插件根目录，缺失依赖时给出可执行的修复命令（P1-11）。 */
function findPluginRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 4; depth++) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        if ((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name === 'dsh-tianque-backend-bridge') return dir
      } catch {
        // A broken manifest must not block the search.
      }
    }
    dir = dirname(dir)
  }
  return dirname(fileURLToPath(import.meta.url))
}

export async function apply(ctx: Context, config: ConfigInput): Promise<void> {
  const home = ctx.get('dshHomePath') ?? ((...parts: string[]) => join(homedir(), '.dsh', ...parts))
  const current = () => settingsOf(config)
  const store = new BackendSessionStore(home('tianque-backend-bridge', 'sessions.json'))
  await store.load()

  let AcpProvider: typeof import('./host/backends/acp-provider.js').AcpBackendProvider | undefined
  try {
    createRequire(import.meta.url).resolve('@agentclientprotocol/sdk')
    AcpProvider = (await import('./host/backends/acp-provider.js')).AcpBackendProvider
  } catch {
    ctx.logger.warn(
      `[tianque-backend-bridge] 缺少运行时依赖，ACP 后端不可用（OMP 不受影响）。请在插件目录执行：`
      + ` cd "${findPluginRoot()}" && npm install --omit=dev --legacy-peer-deps --ignore-scripts`,
    )
  }
  const Acp = AcpProvider

  void sweepStaleExtensions(home('tianque-backend-bridge', 'omp-extensions'))

  const notified = new Set<string>()
  recordEvent('plugin', `loaded version=${pluginVersion()}`)
  ctx.on('agent/disposed', ({ agent }) => notified.delete(String(agent.id)))
  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    const dshSessionId = String(agent.id)
    const decision = decideBackend(store, dshSessionId, backendOfProvider(modelSelection.provider), hasCommittedTurn(agent))
    if (decision.reset) await store.remove(dshSessionId)
    const result = await next()
    if (result.kind === 'reject' || decision.notice === undefined) {
      notified.delete(dshSessionId)
      return result
    }
    // 一次性警告：切换请求被忽略时随消息流提示"继续使用已绑定后端"（P0-4）。
    if (notified.has(dshSessionId)) return result
    notified.add(dshSessionId)
    return { ...result, messages: [...result.messages, bridgeNotice(decision.notice)] }
  })
  const registry = new BackendRegistry({
    cachePath: home('tianque-backend-bridge', 'models.json'),
    onModelsUpdated: backend => {
      const route = designRouteOf(backend)
      if (route !== undefined) ctx.emit('llm/models-updated', route)
    },
  })
  const routes: string[] = []
  // cli-* 迁移别名默认接管（旧会话兼容无开关）；已被其他插件占用时不抢注，仅提示冲突。
  const conflicts: string[] = []
  const occupied = (route: string): boolean => ctx.llm.listProviders().some(provider => provider.id === route)
  const aliasesFree = !Object.keys(LEGACY_ALIASES).some(route => occupied(route))
  if (!aliasesFree) {
    for (const route of Object.keys(LEGACY_ALIASES)) {
      if (occupied(route)) conflicts.push(route)
    }
    ctx.logger.warn(`[tianque-backend-bridge] cli-* 路由已被其他插件接管，旧会话迁移入口未注册：${conflicts.join(', ')}`)
  }

  /**
   * 自检可以带上 UI 里尚未保存的草稿配置：只对这一次 provider 构造生效，不写回持久配置。
   * 「测试连接」若只读已保存配置，用户改了字段还没点保存时会看到上一个（常是坏的）配置的报错。
   */
  const settingsWithDraft = (id: BackendId, draft: unknown): ReturnType<typeof current> => {
    const base = current()
    if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) return base
    const baseEntry = (base as unknown as Record<string, unknown>)[id]
    if (baseEntry === null || typeof baseEntry !== 'object' || Array.isArray(baseEntry)) return base
    const merged: Record<string, unknown> = { ...(baseEntry as Record<string, unknown>) }
    for (const [key, value] of Object.entries(draft as Record<string, unknown>)) {
      if (value !== undefined && value !== null) merged[key] = value
    }
    return { ...base, [id]: merged } as ReturnType<typeof current>
  }

  /** 按当前配置构造 provider；路由注册与「测试连接」共用，后者不要求后端已启用。 */
  const makeProvider = (id: BackendId, draft?: unknown): BackendProvider => {
    const view = draft === undefined ? current() : settingsWithDraft(id, draft)
    if (id === 'omp') {
      const options = view.omp
      return new OmpBackendProvider({
        command: options.command,
        cwd: options.cwd,
        stallTimeoutMs: options.stallTimeoutMs,
        overlayPath: options.overlayPath === '' ? undefined : options.overlayPath,
        onStderr: line => {
          recordEvent('omp', line)
          ctx.logger.warn(`[omp] ${line}`)
        },
      })
    }
    if (id === 'opencode' && Acp !== undefined) {
      const options = view.opencode
      let discovered: Record<string, number> | undefined
      return new Acp({
        id: 'opencode',
        command: resolveOpenCodeCommand(options.command),
        ...(options.dataDir ? { env: { ...process.env, OPENCODE_DB: join(options.dataDir, 'opencode.db') } } : {}),
        cwd: options.cwd,
        stallTimeoutMs: options.stallTimeoutMs,
        onStderr: line => {
          recordEvent('opencode', line)
          ctx.logger.warn(`[opencode] ${line}`)
        },
        contextWindow: model => {
          const explicit = options.contextWindows?.[model]
          if (explicit !== undefined) return explicit
          discovered ??= readOpenCodeContextWindows()
          return discovered[model]
        },
      })
    }
    if (id === 'codex' && Acp !== undefined) {
      const options = view.codex
      return new Acp({
        id: 'codex',
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        stallTimeoutMs: options.stallTimeoutMs,
        contextWindow: model => options.contextWindows?.[model],
        // Codex 数据目录：codex-acp 通过 CODEX_HOME 找 Codex 官方的会话/登录；不传的话
        // 设置页填了自定义目录，实际仍读写 ~/.codex（官方会话记录/会话目录对不上）。
        ...(options.homeDir === '' ? {} : { env: { ...process.env, CODEX_HOME: options.homeDir } }),
        configIds: { model: 'model', effort: 'reasoning_effort', mode: 'mode' },
        planOption: { id: 'collaboration_mode', plan: 'plan', build: 'default' },
        protocol: 'v2',
        sandboxModes: {
          'read-only': 'read-only',
          'workspace-write': 'workspace-write',
          'danger-full-access': 'agent-full-access',
        },
        onStderr: line => {
          recordEvent('codex', line)
          ctx.logger.warn(`[codex] ${line}`)
        },
      })
    }
    const spec = LEGACY_AGENT_COMMANDS[id as Exclude<BackendId, 'dsh' | 'omp' | 'opencode' | 'codex'>]
    if (spec === undefined || Acp === undefined) throw new Error(`backend provider is not registered: ${id}`)
    return new Acp({
      id,
      command: spec.command,
      args: spec.args,
      cwd: view.opencode.cwd,
      noModelDiscovery: true,
      onStderr: line => ctx.logger.warn(`[${id}] ${line}`),
    })
  }

  if (current().omp.enabled) {
    registry.register({
      id: 'omp',
      cacheKey: () => {
        const options = current().omp
        // OMP 的可用模型由 models.yml + config.yml 的 enabledModels 共同决定；
        // 把它们的 mtime 并入缓存指纹，外部（TUI / omp config）改配置后下次读取即失效。
        const modelsPath = defaultModelsPath()
        const configPath = join(dirname(modelsPath), 'config.yml')
        return JSON.stringify([
          options.command,
          options.cwd,
          options.overlayPath,
          mtimeOf(modelsPath),
          mtimeOf(configPath),
          mtimeOf(options.overlayPath),
        ])
      },
      create: () => makeProvider('omp'),
    })
    routes.push('tianque-omp')
    if (aliasesFree) routes.push('cli-omp')
  }

  if (current().opencode.enabled && Acp !== undefined) {
    registry.register({
      id: 'opencode',
      cacheKey: () => {
        const options = current().opencode
        return JSON.stringify([resolveOpenCodeCommand(options.command), options.cwd, options.dataDir])
      },
      create: () => makeProvider('opencode'),
    })
    routes.push('tianque-opencode')
    if (aliasesFree) routes.push('cli-opencode')
  }

  // Codex 是第一个一等 ACP 后端：配置、命令参数、工作目录、版本更新都不再藏在
  // CCGUI legacy loop 里；默认仍通过官方兼容的 codex-acp 包启动，用户可在 UI 中替换。
  if (current().codex.enabled && Acp !== undefined) {
    registry.register({
      id: 'codex',
      cacheKey: () => {
        const options = current().codex
        return JSON.stringify([options.command, options.args, options.cwd, options.homeDir])
      },
      create: () => makeProvider('codex'),
    })
    routes.push('tianque-codex')
    if (aliasesFree) routes.push('cli-codex')
  }

  if (Acp !== undefined) {
    for (const [id, spec] of Object.entries(LEGACY_AGENT_COMMANDS)) {
      const backend = id as Exclude<BackendId, 'dsh' | 'omp' | 'opencode'>
      registry.register({
        id: backend,
        cacheKey: () => JSON.stringify([spec.command, ...spec.args]),
        create: () => makeProvider(backend),
      })
      // 设计标识与迁移别名共用同一 backend；backend key 永远不带 cli- 前缀（P1-9）。
      routes.push(`tianque-${id}`)
      if (aliasesFree) routes.push(`cli-${id}`)
    }
  }

  const adapter = new BackendAdapter(ctx, registry, store, {
    tools: current().tools,
  })
  ctx.effect(() => {
    const dispose = ctx.llm.registerAdapter(routes, adapter)
    return () => {
      dispose()
      void adapter.dispose().catch(() => undefined)
    }
  }, 'tianque-backend-bridge adapters')

  const catalog = new BackendSessionCatalog(store, {
    ...(current().omp.sessionsDir === '' ? {} : { ompSessionsDir: current().omp.sessionsDir }),
    ...(current().opencode.dataDir === '' ? {} : { opencodeDataDir: current().opencode.dataDir }),
    ...(current().codex.homeDir === undefined || current().codex.homeDir === '' ? {} : { codexHomeDir: current().codex.homeDir }),
    // ctx.sessions 是内存态：已 released 的会话查不到，前端据此不再给会失败的「跳转」。
    isLiveDshSession: (id) => {
      const sessions = ctx.get('sessions') as { get?(sessionId: string): unknown } | undefined
      if (sessions === undefined || typeof sessions.get !== 'function') return true
      return sessions.get(id) !== undefined
    },
  })
  const ompConfigService = new OmpConfigService({ command: () => current().omp.command })
  const ompProvidersService = new OmpModelsService()
  const ompConsole = new OmpConsoleService({
    config: ompConfigService,
    providers: ompProvidersService,
    // 控制台改了 models.yml / enabledModels 后，DSH 的模型选择器不能继续吃旧缓存。
    refreshModels: async () => { await registry.invalidateModels('omp') },
  })
  const ompConfig = { handle: (args: ControlOmpConfigArgs) => ompConsole.handleConfig(args) }
  const ompProviders = { handle: (args: ControlOmpProvidersArgs) => ompConsole.handleProviders(args) }
  // 记忆存储：显式路径优先取 mnemopi.dbPath 配置，缺省回退候选路径探测。
  const ompMemory = new OmpMemoryService({
    dbPath: async () => {
      try {
        const result = await ompConfigService.handle({ op: 'list' })
        const value = result.entries?.['mnemopi.dbPath']?.value
        return typeof value === 'string' ? value : undefined
      } catch {
        return undefined
      }
    },
  })
  const control = new ControlService({
    ctx,
    store,
    catalog,
    ompConfig,
    ompProviders,
    ompMemory,
    ompModels: async () => (await registry.listModels('omp')).map(model => ({
      id: model.id,
      name: model.name,
      provider: model.provider,
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.reasoning === undefined ? {} : { efforts: model.reasoning.efforts.map(effort => effort.id) }),
    })),
    backends: () => [
      {
        id: 'omp',
        enabled: current().omp.enabled,
        command: current().omp.command,
        updateManager: current().omp.update.manager === 'bun' ? 'bun' : 'npm',
        updatePackage: current().omp.update.package,
      },
      {
        id: 'opencode',
        enabled: current().opencode.enabled,
        command: resolveOpenCodeCommand(current().opencode.command),
        updateManager: current().opencode.update.manager === 'bun' ? 'bun' : 'npm',
        updatePackage: current().opencode.update.package,
      },
      {
        id: 'codex',
        enabled: current().codex.enabled,
        command: current().codex.command,
        args: current().codex.args,
        updateManager: current().codex.update.manager === 'bun' ? 'bun' : 'npm',
        updatePackage: current().codex.update.package,
      },
    ],
    conflicts: () => conflicts,
    activeSessions: () => adapter.activeSessionCount(),
    // 控制端点只信 DSH 自己的页面来源：拿到 web host 的 origin 后，
    // 「任意 loopback 端口」这条口子就关掉了。
    hostOrigins: () => {
      const server = serviceOf<{ getOrigin?: () => string }>(ctx, 'webserver')
      if (server === undefined || typeof server.getOrigin !== 'function') return []
      try {
        return [server.getOrigin()]
      } catch {
        // 监听还没起来时读不到 origin。
        return []
      }
    },
    history: {
      ...(current().omp.sessionsDir === '' ? {} : { ompSessionsDir: current().omp.sessionsDir }),
      ...(current().opencode.dataDir === '' ? {} : { opencodeDataDir: current().opencode.dataDir }),
      ...(current().codex.homeDir === undefined || current().codex.homeDir === '' ? {} : { codexHomeDir: current().codex.homeDir }),
    },
    // 安装自动识别：只读扫描 PATH / npm 全局 / 桌面安装目录与登录状态。
    detect: async () => await detectBackends({
      ...(current().codex.homeDir === '' ? {} : { codexHomeDir: current().codex.homeDir }),
      ompCommand: current().omp.command,
      opencodeCommand: current().opencode.command,
    }),
    // 连接自检：真的拉起一次后端读模型目录。Codex 未登录 / npx 拉包失败时，
    // 用户在这里就能看到原因，而不是发一条消息才发现后端不可用。
    probe: async (backend, draft) => {
      const started = Date.now()
      let provider: ReturnType<typeof registry.create> | undefined
      const draftHome = draft !== null && typeof draft === 'object' && typeof (draft as { homeDir?: unknown }).homeDir === 'string'
        ? (draft as { homeDir: string }).homeDir
        : undefined
      try {
        provider = makeProvider(backend, draft)
        // 自检只做握手（initialize），不建会话、不发 prompt——避免在用户的
        // Codex/OMP 会话列表里留下测试会话。握手与模型目录一样限 20 秒：
        // ACP 的 startTimeoutMs 默认 120 秒，不包一层的话客户端早已超时（30 秒）。
        const withinProbeTimeout = <T>(work: Promise<T>): Promise<T> => Promise.race([
          work,
          new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('连接自检超时（20 秒）')), 20_000).unref()
          }),
        ])
        const handshake = typeof provider.probeConnection === 'function' ? await withinProbeTimeout(provider.probeConnection()) : undefined
        if (handshake !== undefined) {
          recordEvent('probe', `backend=${backend} handshake ok protocol=${handshake.protocol}`)
          return { backend, ok: true, models: 0, detail: handshake.detail, elapsedMs: Date.now() - started }
        }
        const models = await withinProbeTimeout(provider.listModels())
        recordEvent('probe', `backend=${backend} ok models=${models.length}`)
        return { backend, ok: true, models: models.length, elapsedMs: Date.now() - started }
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        let message = raw.includes('not registered')
          ? `${BACKEND_LABELS[backend]} 未注册：请先启用并保存，然后重载插件 / 重启 DSH（${raw}）`
          : raw
        if (backend === 'codex') {
          // Codex 的 Internal error 常常来自本机配置（自定义上游 / 缺失 catalog），
          // 把配置摘要附在失败原因里，用户不用翻 config.toml 就能定位。
          const summary = readCodexConfigSummary(draftHome || current().codex.homeDir || join(homedir(), '.codex'))
          if (summary !== undefined) message = `${message}（Codex 配置：${formatCodexConfigSummary(summary)}）`
        }
        recordEvent('probe', `backend=${backend} failed: ${message}`)
        return { backend, ok: false, models: 0, error: message, elapsedMs: Date.now() - started }
      } finally {
        await provider?.dispose().catch(() => undefined)
      }
    },
    // 诊断导出：会话执行出问题时，用户可以直接下载这份 JSON 贴进 issue。
    diagnostics: async () => {
      const cataloged = await registry.listModels().catch(() => [])
      return buildDiagnostics({
        version: pluginVersion(),
        conflicts,
        activeSessions: adapter.activeSessionCount(),
        settings: current(),
        backends: [
          { id: 'omp', enabled: current().omp.enabled, command: current().omp.command },
          { id: 'opencode', enabled: current().opencode.enabled, command: current().opencode.command },
          { id: 'codex', enabled: current().codex.enabled, command: current().codex.command },
        ],
        models: cataloged.map(model => ({
          backend: model.backend,
          id: model.id,
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(model.reasoning === undefined ? {} : { efforts: model.reasoning.efforts.map(effort => effort.id) }),
        })),
        sessions: store.list().map(record => ({
          dshSessionId: record.dshSessionId,
          backend: record.backend,
          backendSessionId: record.backendSessionId,
          ...(record.model === '' ? {} : { model: record.model }),
          ...(record.thinking === undefined ? {} : { thinking: record.thinking }),
          ...(record.createdAt === '' ? {} : { createdAt: record.createdAt }),
        })),
        debugLogTail: readDebugLogTail(),
        extra: {
          agentRegistry: adapter.diagnoseAgents(),
          modelDiscoveryErrors: registry.modelDiscoveryErrors(),
          codex: {
            config: readCodexConfigSummary(current().codex.homeDir || join(homedir(), '.codex')),
            enabled: current().codex.enabled,
            command: current().codex.command,
            args: current().codex.args,
            cwd: current().codex.cwd,
            homeDir: current().codex.homeDir,
            contextWindows: current().codex.contextWindows,
          },
        },
      })
    },
  })
  await control.start()
  ctx.effect(() => () => control.dispose(), 'tianque-backend-bridge control')
}

/** 读取插件自身版本（诊断包里要能对上发布的版本）。 */
let cachedVersion: string | undefined
function pluginVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion
  try {
    const manifest = JSON.parse(readFileSync(join(findPluginRoot(), 'package.json'), 'utf8')) as { version?: string }
    cachedVersion = manifest.version ?? 'unknown'
  } catch {
    cachedVersion = 'unknown'
  }
  return cachedVersion
}


