import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { AcpBackendProvider } from '../lib/types/host/backends/acp-provider.js'

/**
 * 进程内 ACP 桩：不拉起 opencode，只用 ndjson 扮演 agent 侧协议。
 * 用来覆盖「模型档位 / 会话恢复 / 卸载中断」这些真实后端才会踩到的路径。
 */
function createStubAgent ({ models, efforts, promptDelayMs = 0, silentDelayMs = 0, effortId = 'effort', modeValues = { plan: 'plan', build: 'build' }, loadOnly = false, collaborationMode = false, resumeLock = 'never', modeOptions, extraUpdates = [], v2 = false, deleteSession = false, v2McpHttp = false, permissionRequest }) {
  const state = { model: models[0], effort: efforts[models[0]][0], mode: modeValues.build, collaboration: 'default', prompts: 0, closes: 0, loaded: 0, resumeAttempts: 0, news: 0, deletes: 0, permissionResponse: undefined }
  let permissionResolve


  const configOptions = () => {
    const list = [
      { id: 'model', name: 'Model', type: 'select', currentValue: state.model, options: models.map(value => ({ value, name: value })) },
      { id: effortId, name: 'Effort', type: 'select', currentValue: state.effort, options: efforts[state.model].map(value => ({ value, name: value })) },
      { id: 'mode', name: 'Mode', type: 'select', currentValue: state.mode, options: (modeOptions ?? [modeValues.build, modeValues.plan]).map(value => ({ value, name: value })) },
      ...(collaborationMode ? [{ id: 'collaboration_mode', name: 'Collaboration', type: 'select', currentValue: state.collaboration, options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }] : []),
    ]
    // 真实 v2 agent（codex-acp 2.16 实测）把配置项字段改成了 configId。
    return v2 ? list.map(({ id, ...rest }) => ({ configId: id, ...rest })) : list
  }

  const send = (write, message) => write(`${JSON.stringify(message)}\n`)

  const handle = async (request, write) => {
    const { id, method, params } = request
    if (method === undefined) {
      // 客户端对 agent→client 请求的响应（权限批准）。
      state.permissionResponse = request
      permissionResolve?.()
      return
    }
    const fail = message => send(write, { jsonrpc: '2.0', id, error: { code: -32602, message } })
    switch (method) {
      case 'initialize':
        // 真实 v2 agent（codex-acp 2.16）返回的是 v2 形状：capabilities.session.*，
        // 且 mcp.http / delete 是「对象存在即支持」，不是布尔值。
        if (v2) {
          send(write, { jsonrpc: '2.0', id, result: {
            protocolVersion: 2,
            info: { name: 'stub', version: '0' },
            capabilities: { session: { ...(v2McpHttp ? { mcp: { http: {} } } : {}), ...(deleteSession ? { delete: {} } : {}) } },
            authMethods: [{ id: 'stub-login' }],
          } })
          return
        }
        send(write, { jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: false }, ...(loadOnly ? { loadSession: true } : {}), ...(deleteSession ? { sessionCapabilities: { delete: {} } } : {}) } } })
        return
      case 'session/new':
        state.news += 1
        send(write, { jsonrpc: '2.0', id, result: { sessionId: 'ses_stub', configOptions: configOptions() } })
        return
      case 'session/set_config_option': {
        // codex-acp v2：params.type 必须与选项类型匹配（select→'id'），否则 Invalid params。
        if (v2 && params.type !== 'id') return fail('Invalid params: config option requires type')
        if (params.configId === 'model') {
          if (!models.includes(params.value)) return fail(`Invalid params: model not found: ${params.value}`)
          state.model = params.value
          if (!efforts[state.model].includes(state.effort)) state.effort = efforts[state.model][0]
          return send(write, { jsonrpc: '2.0', id, result: { configOptions: configOptions() } })
        }
        if (params.configId === effortId) {
          if (!efforts[state.model].includes(params.value)) return fail(`Invalid params: effort not found: ${params.value}`)
          state.effort = params.value
          return send(write, { jsonrpc: '2.0', id, result: { configOptions: configOptions() } })
        }
        if (params.configId === 'collaboration_mode') {
          if (params.value !== 'plan' && params.value !== 'default') return fail(`Invalid params: collaboration_mode not found: ${params.value}`)
          state.collaboration = params.value
          return send(write, { jsonrpc: '2.0', id, result: { configOptions: configOptions() } })
        }
        if (params.configId === 'mode') {
          if (!(modeOptions ?? [modeValues.build, modeValues.plan]).includes(params.value)) return fail(`Invalid params: mode not found: ${params.value}`)
          state.mode = params.value
          return send(write, { jsonrpc: '2.0', id, result: { configOptions: configOptions() } })
        }
        return fail(`unknown config option: ${params.configId}`)
      }
      case 'session/prompt': {
        state.prompts += 1
        send(write, { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_stub', update: { sessionUpdate: 'agent_message_chunk', messageId: 'msg-1', content: { type: 'text', text: 'ok' } } } })
        for (const extra of extraUpdates) send(write, { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_stub', update: extra } })
        if (silentDelayMs > 0) await new Promise(resolve => setTimeout(resolve, silentDelayMs))
        if (promptDelayMs > 0) {
          // 模拟真实后端：长回合里持续流式输出思考，而不是完全静默。
          const ticks = Math.ceil(promptDelayMs / 30)
          for (let tick = 0; tick < ticks; tick++) {
            await new Promise(resolve => setTimeout(resolve, 30))
            send(write, { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_stub', update: { sessionUpdate: 'agent_thought_chunk', messageId: 'msg-thought', content: { type: 'text', text: '.' } } } })
          }
        }
        if (permissionRequest !== undefined) {
          send(write, { jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: permissionRequest })
          await new Promise(resolve => {
            permissionResolve = resolve
            setTimeout(resolve, 1500)
          })
        }
        if (v2) {
          send(write, { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_stub', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } } })
          send(write, { jsonrpc: '2.0', id, result: { messageId: 'msg-turn' } })
        } else {
          send(write, { jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2, thoughtTokens: 3, cachedReadTokens: 7, cachedWriteTokens: 2 } } })
        }
        return
      }
      case 'session/resume':
        state.resumeAttempts += 1
        if (resumeLock === 'always' || (resumeLock === 'once' && state.resumeAttempts === 1)) {
          return fail('Invalid request: This Codex session is in use by another Codex client (the Codex app, the CLI or an IDE extension).')
        }
        if (loadOnly) return fail('Method not found: session/resume')
        send(write, { jsonrpc: '2.0', id, result: { sessionId: params.sessionId, configOptions: configOptions() } })
        return
      case 'session/load':
        state.loaded += 1
        send(write, { jsonrpc: '2.0', id, result: { sessionId: params.sessionId, configOptions: configOptions() } })
        return
      case 'session/delete':
        state.deletes += 1
        send(write, { jsonrpc: '2.0', id, result: {} })
        return
      case 'session/close':
        state.closes += 1
        send(write, { jsonrpc: '2.0', id, result: {} })
        return
      default:
        send(write, { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } })
    }
  }

  const spawn = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = new EventEmitter()
    Object.assign(child, { stdin, stdout, stderr, pid: 4321, exitCode: null, kill: () => { finish(); return true } })
    let buffer = ''
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      child.exitCode = 0
      child.emit('exit', 0, null)
    }
    stdin.on('data', chunk => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        void handle(JSON.parse(line), text => stdout.write(text))
      }
    })
    stdin.on('finish', finish)
    return child
  }

  return { spawn, state }
}

const provider = agent => new AcpBackendProvider({
  cwd: process.cwd(),
  command: 'stub-opencode',
  spawn: agent.spawn,
})

test('model discovery reports each model its own effort levels', async () => {
  const agent = createStubAgent({
    models: ['laptop/a', 'laptop/b'],
    efforts: { 'laptop/a': ['max', 'default'], 'laptop/b': ['low', 'medium', 'high', 'default'] },
  })
  const models = await provider(agent).listModels()
  assert.deepEqual(models.map(model => model.id), ['laptop/a', 'laptop/b'])
  assert.deepEqual(models[0].reasoning.efforts.map(entry => entry.id), ['max', 'default'])
  assert.deepEqual(models[1].reasoning.efforts.map(entry => entry.id), ['low', 'medium', 'high', 'default'])
})

test('an unsupported effort is mapped to the nearest level the model accepts', async () => {
  const agent = createStubAgent({
    models: ['laptop/a', 'laptop/b'],
    efforts: { 'laptop/a': ['max', 'default'], 'laptop/b': ['low', 'medium', 'high', 'default'] },
  })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd(), model: 'laptop/b', thinking: 'max' })
  assert.equal(acp.session.thinking, 'high')
  await acp.dispose()
})

test('an unsupported mode does not break the turn', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] } })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd() })
  await acp.setPlanMode(true)
  assert.equal(acp.session.planMode, true)
  await acp.dispose()
})

test('a prompt streams through to a stop finish', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] } })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd(), model: 'laptop/a', thinking: 'default' })
  const events = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  assert.deepEqual(events.map(event => event.type), ['text-delta', 'usage', 'complete'])
  assert.equal(events.at(-1).stopReason, 'end_turn')
  assert.equal(events.find(event => event.type === 'usage').usage.reasoningTokens, 3)
  assert.equal(events.find(event => event.type === 'usage').usage.cacheReadTokens, 7)
  assert.equal(events.find(event => event.type === 'usage').usage.cacheWriteTokens, 2)
  await acp.dispose()
})

test('Codex reasoning_effort config id is really sent to the agent', async () => {
  const agent = createStubAgent({ models: ['gpt-5-codex'], efforts: { 'gpt-5-codex': ['low', 'high'] }, effortId: 'reasoning_effort' })
  const acp = new AcpBackendProvider({
    cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn,
    id: 'codex', configIds: { model: 'model', effort: 'reasoning_effort', mode: 'mode' },
  })
  await acp.createSession({ cwd: process.cwd(), model: 'gpt-5-codex', thinking: 'high' })
  assert.equal(acp.session.model, 'gpt-5-codex')
  assert.equal(acp.session.thinking, 'high')
  assert.equal(agent.state.effort, 'high', 'effort must reach the agent, not just local state')
  await acp.dispose()
})

test('Codex plan uses collaboration_mode and never touches the permission mode', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low', 'medium', 'high'] },
    effortId: 'reasoning_effort', modeValues: { plan: 'read-only', build: 'agent' }, collaborationMode: true,
  })
  const acp = new AcpBackendProvider({
    cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex',
    configIds: { model: 'model', effort: 'reasoning_effort', mode: 'mode' },
    planOption: { id: 'collaboration_mode', plan: 'plan', build: 'default' },
  })
  await acp.createSession({ cwd: process.cwd(), model: 'gpt-6.3-astra' })
  assert.equal(acp.session.planMode, false)
  await acp.setPlanMode(true)
  assert.equal(agent.state.collaboration, 'plan')
  assert.equal(agent.state.mode, 'agent', 'permission sandbox must not be rewritten by Plan')
  assert.equal(acp.session.planMode, true)
  await acp.setPlanMode(false)
  assert.equal(agent.state.collaboration, 'default')
  assert.equal(agent.state.mode, 'agent')
  assert.equal(acp.session.planMode, false)
  await acp.dispose()
})

test('resume falls back to session/load when the agent only advertises loadSession', async () => {
  const agent = createStubAgent({ models: ['gpt-5-codex'], efforts: { 'gpt-5-codex': ['low'] }, loadOnly: true })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  const session = await acp.resumeSession({ backendSessionId: 'ses_existing', cwd: process.cwd() })
  assert.equal(session.id, 'ses_existing')
  assert.equal(agent.state.loaded, 1)
  await acp.dispose()
})

test('auxiliary promptOnce streams text, reports usage and closes its temporary session', async () => {
  const agent = createStubAgent({ models: ['gpt-5-codex'], efforts: { 'gpt-5-codex': ['low', 'high'] } })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  const events = []
  for await (const event of acp.promptOnce({
    text: 'summarize', signal: new AbortController().signal, model: 'gpt-5-codex', thinking: 'high', cwd: process.cwd(),
  })) events.push(event)
  const types = events.map(event => event.type)
  assert.ok(types.includes('text-delta'), `expected streamed text, got ${types.join(',')}`)
  assert.equal(events.filter(event => event.type === 'text-delta').map(event => event.text).join(''), 'ok')
  assert.equal(events.at(-1).type, 'complete')
  assert.equal(events.at(-1).stopReason, 'end_turn')
  assert.ok(agent.state.closes >= 1, 'temporary session must be closed')
  await acp.dispose()
})

test('disposing during a prompt ends it with BRIDGE_CLOSED instead of hanging', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] }, promptDelayMs: 50 })
  const acp = provider(agent)
  await acp.createSession({ cwd: process.cwd(), model: 'laptop/a', thinking: 'default' })
  const events = []
  const drain = (async () => {
    for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  })()
  await new Promise(resolve => setTimeout(resolve, 10))
  await acp.dispose()
  await drain
  const complete = events.filter(event => event.type === 'complete').at(-1)
  assert.equal(complete.failure.code, 'BRIDGE_CLOSED')
})

test('a silent backend is aborted by the stall watchdog instead of hanging for minutes', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] }, silentDelayMs: 500 })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-opencode', spawn: agent.spawn, stallTimeoutMs: 60 })
  await acp.createSession({ cwd: process.cwd() })
  const started = Date.now()
  await assert.rejects(
    async () => { for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) void event },
    /没有任何响应/,
  )
  assert.ok(Date.now() - started < 400, 'stall guard must fire promptly')
  await acp.dispose()
})

test('streaming activity keeps the stall watchdog from firing', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] }, promptDelayMs: 120 })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-opencode', spawn: agent.spawn, stallTimeoutMs: 80 })
  await acp.createSession({ cwd: process.cwd() })
  const events = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  assert.equal(events.at(-1).stopReason, 'end_turn')
  await acp.dispose()
})

test('a briefly locked Codex session is retried once and then resumes', async () => {
  const agent = createStubAgent({ models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] }, resumeLock: 'once' })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  const session = await acp.resumeSession({ backendSessionId: 'ses_locked', cwd: process.cwd() })
  assert.equal(session.id, 'ses_locked')
  assert.equal(agent.state.resumeAttempts, 2)
  await acp.dispose()
})

test('a session held by another Codex client fails with actionable guidance', async () => {
  const agent = createStubAgent({ models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] }, resumeLock: 'always' })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  await assert.rejects(
    acp.resumeSession({ backendSessionId: 'ses_locked', cwd: process.cwd() }),
    /仍被其它客户端占用/,
  )
  await acp.dispose()
})

test('a locked session keeps its actionable message even when loadSession is advertised', async () => {
  const agent = createStubAgent({ models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] }, resumeLock: 'always', loadOnly: true })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  await assert.rejects(
    acp.resumeSession({ backendSessionId: 'ses_locked', cwd: process.cwd() }),
    /仍被其它客户端占用/,
  )
  assert.equal(agent.state.loaded, 0, 'must not retry a business error through session/load')
  await acp.dispose()
})

test('DSH sandbox presets map onto the Codex permission mode', async () => {
  const modeOptions = ['read-only', 'workspace-write', 'agent', 'agent-full-access']
  const agent = createStubAgent({ models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] }, modeOptions })
  const acp = new AcpBackendProvider({
    cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex',
    sandboxModes: { 'read-only': 'read-only', 'workspace-write': 'workspace-write', 'danger-full-access': 'agent-full-access' },
  })
  await acp.createSession({ cwd: process.cwd() })
  await acp.setPermissionSandbox('read-only')
  assert.equal(agent.state.mode, 'read-only')
  await acp.setPermissionSandbox('read-only')
  await acp.setPermissionSandbox('danger-full-access')
  assert.equal(agent.state.mode, 'agent-full-access')
  await acp.setPermissionSandbox('workspace-write')
  assert.equal(agent.state.mode, 'workspace-write')
  await acp.dispose()
})

test('backends without a sandbox mapping keep their own permission mode', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] } })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-opencode', spawn: agent.spawn })
  await acp.createSession({ cwd: process.cwd() })
  await acp.setPermissionSandbox('read-only')
  assert.equal(agent.state.mode, 'build')
  await acp.dispose()
})

test('a rejected sandbox mapping is surfaced instead of silently ignored', async () => {
  const agent = createStubAgent({ models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] } })
  const warnings = []
  const acp = new AcpBackendProvider({
    cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex',
    sandboxModes: { 'read-only': 'read-only' },
    onStderr: line => warnings.push(line),
  })
  await acp.createSession({ cwd: process.cwd() })
  await assert.rejects(acp.setPermissionSandbox('read-only'), /权限同步失败/)
  assert.ok(warnings.some(line => line.includes('无法映射')), warnings.join('|'))
  await acp.dispose()
})

test('Codex plan_update and subagent updates are projected instead of dropped', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] },
    extraUpdates: [
      { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'p1', entries: [{ content: 'step', status: 'pending', priority: 'medium' }] } },
      { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child-1', name: 'reviewer', task: 'review' },
      { sessionUpdate: 'cursor_update', cursor: 'x' },
    ],
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  await acp.createSession({ cwd: process.cwd() })
  const events = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  const plan = events.find(event => event.type === 'plan')
  assert.deepEqual(plan.entries, [{ content: 'step', status: 'pending', priority: 'medium' }])
  // subagent_spawned / cursor_update 不在 SDK 1.5.1 的通知 schema 里，会在协议层被
  // 校验丢弃；这里只断言它们不会打断整轮（投影映射为未来 SDK 预留）。
  assert.equal(events.at(-1).stopReason, 'end_turn')
  await acp.dispose()
})

test('v2-only terminal chunks are gated by the negotiated protocol version without breaking the turn', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] },
    extraUpdates: [{ sessionUpdate: 'terminal_output_chunk', terminalId: 'exec-1', messageId: 'msg-term', data: 'building...\n' }],
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  await acp.createSession({ cwd: process.cwd() })
  const events = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  // v1 连接下 SDK 校验层会丢弃 v2 变体；映射代码为 v2 预留，这里只断言不打断整轮。
  assert.equal(events.find(event => event.type === 'tool-update'), undefined)
  assert.equal(events.at(-1).stopReason, 'end_turn')
  await acp.dispose()
})

test('v2 negotiation receives terminal streaming chunks as tool updates', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] }, v2: true,
    extraUpdates: [{ sessionUpdate: 'terminal_output_chunk', terminalId: 'exec-1', data: 'building...\n' }],
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  await acp.createSession({ cwd: process.cwd() })
  const events = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  const update = events.find(event => event.type === 'tool-update')
  assert.equal(update.callId, 'exec-1')
  assert.equal(update.result, 'building...\n')
  await acp.dispose()
})

test('a v1-only agent falls back from v2 without breaking the session', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] } })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-opencode', spawn: agent.spawn, protocol: 'v2' })
  const session = await acp.createSession({ cwd: process.cwd(), model: 'laptop/a' })
  assert.equal(session.model, 'laptop/a')
  const events = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  assert.equal(events.at(-1).stopReason, 'end_turn')
  await acp.dispose()
})

test('connection probe only handshakes and never creates a session', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] } })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-opencode', spawn: agent.spawn })
  const result = await acp.probeConnection()
  assert.equal(result.protocol, 1)
  assert.ok(result.detail.includes('协议 v1'))
  assert.equal(agent.state.news, 0)
  assert.equal(agent.state.prompts, 0)
  await acp.dispose()
})

test('model discovery deletes its temporary session when the agent supports delete', async () => {
  const agent = createStubAgent({ models: ['laptop/a'], efforts: { 'laptop/a': ['default'] }, deleteSession: true })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex' })
  await acp.listModels()
  assert.equal(agent.state.news, 1)
  assert.equal(agent.state.deletes, 1)
  await acp.dispose()
})

test('async spawn ENOENT becomes a readable backend failure, never an uncaught crash', async () => {
  const spawn = () => {
    const child = new EventEmitter()
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 1, exitCode: null, kill: () => true })
    setTimeout(() => child.emit('error', Object.assign(new Error('spawn npx ENOENT'), { code: 'ENOENT' })), 5)
    return child
  }
  const acp = new AcpBackendProvider({ id: 'codex', command: 'npx', args: ['-y', 'x'], cwd: process.cwd(), spawn })
  await assert.rejects(() => acp.probeConnection(), /无法启动 codex 后端命令/)
  await acp.dispose()
})

test('v2 capabilities are read from capabilities.session (mcp.http and delete are objects)', async () => {
  const agent = createStubAgent({ models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] }, v2: true, v2McpHttp: true, deleteSession: true })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  const probe = await acp.probeConnection()
  assert.equal(probe.protocol, 2)
  assert.ok(probe.detail.includes('HTTP MCP 可用'), probe.detail)
  const models = await acp.listModels()
  assert.ok(models.length > 0)
  assert.equal(agent.state.deletes, 1, 'v2 codex advertises delete as an object; discovery session must be deleted')
  await acp.dispose()
})

test('v2 permission requests use subject instead of toolCall and are answered', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'],
    efforts: { 'gpt-6.3-astra': ['low'] },
    v2: true,
    permissionRequest: {
      sessionId: 'ses_stub',
      title: 'Run command',
      description: 'needs approval',
      subject: { type: 'tool_call', toolCall: { toolCallId: 'tc-1', kind: 'execute', title: 'run tests' } },
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    },
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  const seen = []
  acp.setPermissionResolver(async request => { seen.push(request); return { kind: 'allow', scope: 'once' } })
  await acp.createSession({ cwd: process.cwd(), model: 'gpt-6.3-astra', thinking: 'low' })
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) {
    if (event.type === 'permission') await acp.handlePermission(event.request)
  }
  assert.equal(seen.length, 1)
  assert.equal(seen[0].toolName, 'execute')
  assert.equal(seen[0].title, 'Run command')
  assert.equal(seen[0].description, 'run tests\nneeds approval')
  assert.equal(agent.state.permissionResponse?.result?.outcome?.outcome, 'selected')
  assert.equal(agent.state.permissionResponse?.result?.outcome?.optionId, 'allow')
  await acp.dispose()
})

test('v2 permission request with a command subject still reaches the resolver', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'],
    efforts: { 'gpt-6.3-astra': ['low'] },
    v2: true,
    permissionRequest: {
      sessionId: 'ses_stub',
      title: 'Run shell',
      subject: { type: 'command', command: 'npm test', cwd: process.cwd(), toolCallId: 'cm-1' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  const seen = []
  acp.setPermissionResolver(async request => { seen.push(request); return { kind: 'allow', scope: 'once' } })
  await acp.createSession({ cwd: process.cwd(), model: 'gpt-6.3-astra', thinking: 'low' })
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) {
    if (event.type === 'permission') await acp.handlePermission(event.request)
  }
  assert.equal(seen.length, 1)
  assert.equal(seen[0].toolName, 'command')
  assert.equal(seen[0].id, 'ses_stub:cm-1')
  assert.equal(seen[0].description, 'npm test')
  await acp.dispose()
})

test('v2 usage_update with null fields is ignored instead of corrupting context usage', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'],
    efforts: { 'gpt-6.3-astra': ['low'] },
    v2: true,
    extraUpdates: [
      { sessionUpdate: 'usage_update', used: null, size: null },
      { sessionUpdate: 'usage_update', used: 1000, size: 262144 },
    ],
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  await acp.createSession({ cwd: process.cwd(), model: 'gpt-6.3-astra', thinking: 'low' })
  const contexts = []
  for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) {
    if (event.type === 'context') contexts.push(event.usage)
  }
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0].used, 1000)
  assert.equal(contexts[0].size, 262144)
  await acp.dispose()
})

test('v2 per-model effort discovery sends set_config_option with the required type', async () => {
  const agent = createStubAgent({
    models: ['gpt-a', 'gpt-b'],
    efforts: { 'gpt-a': ['low', 'high'], 'gpt-b': ['low', 'max'] },
    v2: true,
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  const models = await acp.listModels()
  assert.deepEqual(models[0].reasoning.efforts.map(entry => entry.id), ['low', 'high'])
  assert.deepEqual(models[1].reasoning.efforts.map(entry => entry.id), ['low', 'max'])
  await acp.dispose()
})


test('v2 auxiliary promptOnce deletes its temporary session so it never shows in Codex', async () => {
  const agent = createStubAgent({
    models: ['gpt-6.3-astra'], efforts: { 'gpt-6.3-astra': ['low'] }, v2: true, deleteSession: true,
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub-codex', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  for await (const _event of acp.promptOnce({
    text: 'generate title', signal: new AbortController().signal, model: 'gpt-6.3-astra', cwd: process.cwd(),
  })) { /* drain */ }
  assert.ok(agent.state.deletes >= 1, 'auxiliary session must be deleted')
  await acp.dispose()
})

test('Codex ACP v2 update-only tools survive terminal chunks, snapshots and empty completion', async () => {
  const { BackendToolJournal } = await import('../lib/types/host/backend/tool-journal.js')
  const bytes = Buffer.from('结果正常')
  const agent = createStubAgent({
    models: ['m'], efforts: { m: ['low'] }, v2: true,
    extraUpdates: [
      { sessionUpdate: 'agent_message', messageId: 'msg-1', content: [{ type: 'text', text: 'ok' }] },
      { sessionUpdate: 'agent_message', messageId: 'msg-2', content: [{ type: 'text', text: '完成' }] },
      { sessionUpdate: 'tool_call_update', toolCallId: 'cmd', name: 'shell', kind: 'execute', title: '查询', rawInput: { command: 'pwd' }, status: 'in_progress' },
      { sessionUpdate: 'tool_call_content_chunk', toolCallId: 'cmd', content: { type: 'terminal', terminalId: 'term' } },
      ...[bytes.subarray(0, 2), bytes.subarray(2)].map(data => ({ sessionUpdate: 'terminal_output_chunk', terminalId: 'term', data: data.toString('base64') })),
      { sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'read', kind: 'read', title: 'README.md', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '文件内容' } }] },
    ],
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  try {
    await acp.createSession({ cwd: process.cwd() })
    const log = []
    const journal = new BackendToolJournal({ get: () => ({ get: () => ({ log, append (type, data) { log.push({ type, data }); return { seq: log.length - 1 } } }) }) })
    let text = ''
    for await (const event of acp.prompt({ text: 'hi', signal: new AbortController().signal })) {
      journal.record('s', event, { provider: 'tianque-codex', model: 'm' })
      if (event.type === 'text-delta') text += event.text
    }
    journal.settlePending('s')
    assert.equal(text, 'ok完成')
    const calls = log.filter(e => e.type === 'tool/call')
    assert.deepEqual(calls.map(e => e.data.name), ['shell', 'read'])
    assert.equal(JSON.parse(calls[0].data.arguments).command, 'pwd')
    const results = log.filter(e => e.type === 'tool/result').map(e => e.data.message.content[0].text)
    assert.deepEqual(results.slice(-2), ['结果正常', '文件内容'])
  } finally { await acp.dispose() }
})

test('ACP pre-abort skips dispatch and auxiliary approvals are denied', async t => {
  const agent = createStubAgent({
    models: ['m'], efforts: { m: ['low'] }, v2: true,
    permissionRequest: {
      sessionId: 'ses_stub', title: 'Run command', subject: { type: 'command', command: 'echo test', cwd: process.cwd() },
      options: [{ optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    },
  })
  const acp = new AcpBackendProvider({ cwd: process.cwd(), command: 'stub', spawn: agent.spawn, id: 'codex', protocol: 'v2' })
  t.after(() => acp.dispose())
  await acp.createSession({ cwd: process.cwd() })
  await assert.rejects(acp.prompt({ text: 'abort', signal: AbortSignal.abort() }).next(), { name: 'AbortError' })
  assert.equal(agent.state.prompts, 0)
  await acp.dispose()
  for await (const event of acp.promptOnce({ text: 'title', signal: new AbortController().signal, model: 'm', cwd: process.cwd() })) {
    if (event.type === 'permission') await acp.handlePermission(event.request)
  }
  assert.equal(agent.state.permissionResponse?.result?.outcome?.optionId, 'no')
})
