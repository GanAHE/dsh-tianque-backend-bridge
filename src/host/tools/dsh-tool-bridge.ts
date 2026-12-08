import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { Server } from '@modelcontextprotocol/server'

export interface DshToolBridgeOptions {
  readonly ctx: Context
  readonly sessionId: string
  readonly allow: readonly string[]
  readonly extensionDir?: string
  readonly onDebug?: (line: string) => void
}

interface ExposedTool {
  readonly schema: ToolSchema
  readonly definition: unknown
}

interface BridgeContent {
  type: 'text'
  text: string
}

const DEFAULT_INSTRUCTIONS = [
  'These tools are DSH native tools for the current DSH session.',
  'DSH permissions and sandbox policy apply to every call.',
  'Use the exact tool names and schemas from tools/list.',
  'Skills discovered in the DSH context must be loaded through the DSH skill tool; do not use a private skill directory.',
]

export class DshToolBridge {
  private http: HttpServer | undefined
  private url: string | undefined
  private extensionPath: string | undefined
  private readonly lifetime = new AbortController()
  private readonly tools = new Map<string, ExposedTool>()
  private readonly transports = new Map<string, { server: Server; transport: NodeStreamableHTTPServerTransport }>()

  constructor(private readonly options: DshToolBridgeOptions) {}

  get endpoint(): string | undefined {
    return this.url
  }

  get active(): boolean {
    return this.url !== undefined && !this.lifetime.signal.aborted
  }

  hasTool(name: string): boolean {
    return this.tools.has(name)
  }

  updateSchemas(agent: Agent, schemas: readonly ToolSchema[] | undefined): void {
    this.tools.clear()
    if (schemas === undefined) return
    const tools = this.options.ctx.get('tools', false) as
      | { executable(name: string, scope?: unknown): unknown }
      | undefined
    if (tools === undefined) return
    const seen = new Set<string>()
    for (const schema of schemas) {
      if (!this.options.allow.includes(schema.name) || seen.has(schema.name)) continue
      const definition = tools.executable(schema.name, agent)
      if (definition === undefined) continue
      seen.add(schema.name)
      this.tools.set(schema.name, { schema, definition })
    }
    this.options.onDebug?.(`tool bridge schemas=${[...this.tools.keys()].join(',')}`)
  }

  private async executeTool(name: string, args: unknown, signal: AbortSignal): Promise<{ content: BridgeContent[]; isError: boolean }> {
    const exposed = this.tools.get(name)
    const agents = this.options.ctx.get('agents', false) as
      | { get(id: string): Agent | undefined; withInitiator<T>(agent: Agent, operation: () => T): T }
      | undefined
    const tools = this.options.ctx.get('tools', false) as
      | { execute(input: Record<string, unknown>): Promise<{ results: Array<{ result: unknown }> }> }
      | undefined
    const agent = agents?.get(this.options.sessionId)
    if (exposed === undefined || agents === undefined || tools === undefined || agent === undefined) {
      return { isError: true, content: [{ type: 'text', text: 'DSH tool is unavailable for this session.' }] }
    }
    const call: ToolCallBlock = {
      type: 'tool-call',
      id: `dsh-bridge-${randomUUID()}` as never,
      name,
      arguments: JSON.stringify(args ?? {}),
    }
    try {
      const batch = await agents.withInitiator(agent, () =>
        tools.execute({
          calls: [call],
          agent,
          signal,
        }),
      )
      const result = batch.results[0]?.result as
        | { isError?: boolean; content?: Array<{ type: string; text?: string }>; error?: { message?: string } }
        | undefined
      const content = (result?.content ?? [])
        .flatMap(block => (block.type === 'text' && typeof block.text === 'string'
          ? [{ type: 'text' as const, text: block.text }]
          : []))
      if (content.length === 0) {
        content.push({
          type: 'text',
          text: result?.error?.message ?? 'DSH tool returned no text content.',
        })
      }
      return { content, isError: result?.isError === true }
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      }
    }
  }

  private newServer(): Server {
    const server = new Server(
      { name: 'dsh-tools', version: '1.0.0' },
      { capabilities: { tools: {} }, instructions: DEFAULT_INSTRUCTIONS.join(' ') },
    )
    server.setRequestHandler('tools/list', async () => ({
      tools: [...this.tools.values()].map(({ schema }) => ({
        name: schema.name,
        description: schema.description,
        inputSchema: { ...schema.parameters, type: 'object' as const },
      })),
    }))
    server.setRequestHandler('tools/call', async (request, context) => {
      return this.executeTool(
        request.params.name,
        request.params.arguments ?? {},
        context.mcpReq.signal ?? this.lifetime.signal,
      )
    })
    return server
  }

  private readBody(request: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      request.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 1_048_576) {
          reject(new Error('DSH tool bridge request body too large'))
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      request.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          reject(error)
        }
      })
      request.on('error', reject)
    })
  }

  async start(): Promise<string> {
    if (this.url !== undefined) return this.url
    const path = `/${randomBytes(24).toString('hex')}`
    const callPath = `${path}/call`
    const http = createServer((request, response) => {
      this.options.onDebug?.(`mcp http ${request.method ?? ''} sid=${String(request.headers['mcp-session-id'] ?? '')} accept=${String(request.headers.accept ?? '')}`)
      if (this.lifetime.signal.aborted || request.url !== path || request.headers.origin !== undefined) {
        if (request.url === callPath && request.method === 'POST') {
          void this.readBody(request).then(body => {
            const value = body as { tool?: unknown; args?: unknown }
            if (typeof value.tool !== 'string') {
              response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'tool is required' }] }))
              return
            }
            return this.executeTool(value.tool, value.args, this.lifetime.signal).then(result => {
              response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
            })
          }).catch(error => {
            response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }))
          })
          return
        }
        response.writeHead(403).end()
        return
      }
      if (request.method === 'GET') {
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        response.write(': dsh tool bridge\n\n')
        return
      }
      if (request.method !== 'POST' && request.method !== 'DELETE') {
        response.writeHead(405, { allow: 'POST, GET, DELETE' }).end()
        return
      }
      const header = request.headers['mcp-session-id']
      const requested = typeof header === 'string' ? header : undefined
      let entry = requested === undefined ? undefined : this.transports.get(requested)
      if (entry === undefined) {
        const server = this.newServer()
        const transport = new NodeStreamableHTTPServerTransport({
          enableJsonResponse: true,
          sessionIdGenerator: () => randomUUID(),
        })
        let assigned: string | undefined
        transport.onclose = () => {
          if (assigned !== undefined) this.transports.delete(assigned)
          void server.close().catch(() => undefined)
        }
        entry = { server, transport }
        void server.connect(transport).then(() => {
          void transport.handleRequest(request, response).then(() => {
            assigned = transport.sessionId
            if (assigned !== undefined) this.transports.set(assigned, entry!)
          }).catch(() => {
            if (!response.headersSent) response.writeHead(500).end()
            else response.end()
          })
        }).catch(() => {
          if (!response.headersSent) response.writeHead(500).end()
          else response.end()
        })
        return
      }
      void entry.transport.handleRequest(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500).end()
        else response.end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(0, '127.0.0.1', () => {
        http.off('error', reject)
        resolve()
      })
    })
    const address = http.address()
    if (address === null || typeof address === 'string') {
      http.close()
      throw new Error('DSH tool bridge could not bind a local port')
    }
    this.http = http
    this.url = `http://127.0.0.1:${address.port}${path}`
    return this.url
  }

  async ompExtension(): Promise<string | undefined> {
    if (this.options.extensionDir === undefined || this.url === undefined || this.tools.size === 0) return undefined
    const directory = this.options.extensionDir
    await mkdir(directory, { recursive: true })
    const digest = createHash('sha256').update(this.options.sessionId).digest('hex').slice(0, 20)
    const file = join(directory, `omp-dsh-tools-${digest}.mjs`)
    const endpoint = `${this.url}/call`
    const tools = [...this.tools.values()].map(({ schema }) => ({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
    }))
    const script = `const TOOLS = ${JSON.stringify(tools)}
const ENDPOINT = ${JSON.stringify(endpoint)}
function schemaFrom(pi, node) {
  const z = pi.zod
  const convert = (value) => {
    if (value === null || typeof value !== 'object') return z.any()
    if (Array.isArray(value.enum)) return z.enum(value.enum)
    if (value.type === 'object') {
      const shape = {}
      const required = new Set(Array.isArray(value.required) ? value.required : [])
      for (const [key, child] of Object.entries(value.properties ?? {})) {
        let field = convert(child)
        if (!required.has(key) && typeof field.optional === 'function') field = field.optional()
        shape[key] = field
      }
      return z.object(shape)
    }
    if (value.type === 'array') return z.array(convert(value.items ?? {}))
    if (value.type === 'integer' || value.type === 'number') return z.number()
    if (value.type === 'boolean') return z.boolean()
    if (value.type === 'string') return z.string()
    return z.any()
  }
  return convert(node)
}
export default function (pi) {
  for (const tool of TOOLS) {
    let parameters
    try { parameters = schemaFrom(pi, tool.parameters) } catch { parameters = pi.zod.object({}) }
    pi.registerTool({
      name: 'dsh_' + tool.name,
      label: 'DSH ' + tool.name,
      description: 'DSH native tool "' + tool.name + '". ' + (tool.description ?? ''),
      parameters,
      async execute(_id, params, signal) {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tool: tool.name, args: params }),
          signal,
        })
        if (!response.ok) {
          return { content: [{ type: 'text', text: 'DSH tool bridge HTTP ' + response.status }], details: {} }
        }
        const result = await response.json()
        return {
          content: Array.isArray(result.content) ? result.content : [{ type: 'text', text: String(result) }],
          details: {},
        }
      },
    })
  }
}
`
    await writeFile(file, script, 'utf8')
    this.extensionPath = file
    return file
  }

  async dispose(): Promise<void> {
    this.lifetime.abort(new Error('DSH tool bridge closed'))
    this.url = undefined
    const transports = [...this.transports.values()]
    this.transports.clear()
    await Promise.allSettled(transports.map(async entry => {
      await entry.transport.close().catch(() => undefined)
      await entry.server.close().catch(() => undefined)
    }))
    await new Promise<void>(resolve => {
      if (this.http === undefined) return resolve()
      this.http.close(() => resolve())
    })
    this.http = undefined
    const extension = this.extensionPath
    this.extensionPath = undefined
    if (extension !== undefined) await unlink(extension).catch(() => undefined)
  }
}

/**
 * 清理历史进程遗留的 OMP extension 文件。
 * 每个文件只在其会话存活时有意义（内嵌的回调端口随进程消亡），
 * dispose 无法覆盖崩溃 / 强退路径，启动时统一回收（P2-13）。
 */
export async function sweepStaleExtensions(directory: string): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(directory)
  } catch {
    return
  }
  await Promise.all(entries
    .filter(name => name.startsWith('omp-dsh-tools-') && name.endsWith('.mjs'))
    .map(name => unlink(join(directory, name)).catch(() => undefined)))
}

export function bridgeInstructions(allow: readonly string[]): string {
  return [
    ...DEFAULT_INSTRUCTIONS,
    allow.includes('skill')
      ? 'The DSH skill catalog is present in the current DSH context. Load it with the DSH skill tool.'
      : 'No DSH skill entry point is exposed on this connection.',
  ].join(' ')
}
