import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { OmpBackendProvider } from '../lib/types/host/backends/omp-provider.js'

/**
 * 进程内 OMP RPC 桩：按 `omp --mode rpc-ui` 的 ndjson 协议扮演后端，
 * 覆盖模型列表、档位被拒、prompt 流和运行中关闭。
 */
function createStubOmp ({
  models = [{ provider: 'laptop', id: 'qwen', name: 'qwen', contextWindow: 200000, input: ['text', 'image'], reasoning: true, thinking: { efforts: ['low', 'high'] } }],
  promptDelayMs = 0,
  /** 后端会话的初始模型；与 DSH 请求的模型不同，用来验证模型真的下发。 */
  initialModel,
  /** 与真实 omp 一致：set_model 只接受目录里的 provider/id，其余回 Model not found。 */
  rejectUnknownModel = false,
  /** 会话里保存的模型（可能已从 models.yml 改名/删除，switch_session 不带覆盖时会恢复失败）。 */
  savedModel,
  /** get_state.contextUsage.tokens：实测 OMP 回报累计处理量，可能远超窗口。 */
  contextTokens,
} = {}) {
  const state = { model: initialModel ?? `${models[0].provider}/${models[0].id}`, savedModel: savedModel ?? initialModel ?? `${models[0].provider}/${models[0].id}`, thinking: 'low', sessionId: 'omp_stub', prompts: 0, setModelCalls: 0, inputCum: 0 }

  const send = write => message => write(`${JSON.stringify(message)}\n`)

  const handle = async (frame, write) => {
    const respond = data => send(write)({ type: 'response', id: frame.id, success: true, data })
    const fail = error => send(write)({ type: 'response', id: frame.id, success: false, error })
    switch (frame.type) {
      case 'negotiate_protocol':
      case 'set_subagent_subscription':
        return respond({})
      case 'get_available_models':
        return respond({ models })
      case 'set_model':
        state.setModelCalls += 1
        if (rejectUnknownModel && !models.some(model => model.provider === frame.provider && model.id === frame.modelId)) {
          return fail(`Model not found: ${frame.provider}/${frame.modelId}`)
        }
        state.model = `${frame.provider}/${frame.modelId}`
        return respond({})
      case 'set_thinking_level':
        if (!models[0].thinking.efforts.includes(frame.level)) return fail(`thinking level not supported: ${frame.level}`)
        state.thinking = frame.level
        return respond({})
      case 'get_state': {
        // 与真实 omp 一致：回报会话当前真实的模型；未设置时不回报 model 字段。
        const slash = state.model.indexOf('/')
        return respond({
          sessionId: state.sessionId,
          sessionFile: `/tmp/${state.sessionId}.json`,
          ...(slash > 0 ? { model: { provider: state.model.slice(0, slash), id: state.model.slice(slash + 1) } } : {}),
          thinkingLevel: state.thinking,
          ...(contextTokens === undefined ? {} : { contextUsage: { tokens: contextTokens, contextWindow: 262144, percent: 100 } }),
        })
      }
      case 'get_session_stats':
        return respond({ tokens: { input: state.inputCum, output: 100, cacheRead: 0, cacheWrite: 0 } })
      case 'prompt': {
        state.prompts += 1
        state.inputCum += 50000
        send(write)({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } })
        if (promptDelayMs > 0) await new Promise(resolve => setTimeout(resolve, promptDelayMs))
        send(write)({ type: 'agent_end', isTerminal: true })
        return respond({ agentInvoked: true })
      }
      case 'abort':
        return respond({})
      case 'switch_session': {
        if (typeof frame.provider === 'string' && typeof frame.modelId === 'string') {
          state.model = `${frame.provider}/${frame.modelId}`
          return respond({})
        }
        // 真实 omp：不带 provider/modelId 时按会话里保存的模型恢复，模型已不在目录就失败。
        if (!models.some(model => `${model.provider}/${model.id}` === state.savedModel)) return fail(`Could not restore model ${state.savedModel}`)
        state.model = state.savedModel
        return respond({})
      }
      default:
        return fail(`unknown command ${frame.type}`)
    }
  }

  const spawn = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = new EventEmitter()
    Object.assign(child, { stdin, stdout, stderr, pid: 2468, exitCode: null, kill: () => { finish(); return true } })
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
    // agent 就绪帧：客户端 await readyPromise
    stdout.write(`${JSON.stringify({ type: 'ready' })}\n`)
    return child
  }

  return { spawn, state }
}

const provider = agent => new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn })

test('OMP model discovery keeps per-model thinking efforts and context window', async () => {
  const agent = createStubOmp()
  const models = await provider(agent).listModels()
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'laptop/qwen')
  assert.equal(models[0].contextWindow, 200000)
  assert.deepEqual(models[0].inputModalities, ['text', 'image'], 'OMP input modalities drive DSH image-route checks (CUA screenshots)')
  assert.deepEqual(models[0].reasoning.efforts.map(entry => entry.id), ['low', 'high'])
})

test('a thinking level the backend refuses keeps the backend level instead of failing', async () => {
  const agent = createStubOmp()
  const omp = provider(agent)
  const session = await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen', thinking: 'max' })
  assert.equal(agent.state.thinking, 'low')
  assert.equal(session.thinking, 'low')
  await omp.dispose()
})

test('createSession delivers the requested model when the backend starts on another model', async () => {
  // 回归：session.model 预置成 options.model 会让 setModel 相等短路，
  // set_model 一次都不下发，后端继续跑自己的默认模型，界面却显示所选模型。
  const agent = createStubOmp({ initialModel: 'laptop/qwen' })
  const omp = provider(agent)
  const session = await omp.createSession({ cwd: process.cwd(), model: 'desktop/sonnet-x' })
  assert.equal(agent.state.setModelCalls, 1)
  assert.equal(agent.state.model, 'desktop/sonnet-x')
  assert.equal(session.model, 'desktop/sonnet-x')
  await omp.dispose()
})

test('createSession skips set_model when the backend is already on the requested model', async () => {
  const agent = createStubOmp({ initialModel: 'laptop/qwen' })
  const omp = provider(agent)
  const session = await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen' })
  assert.equal(agent.state.setModelCalls, 0)
  assert.equal(session.model, 'laptop/qwen')
  await omp.dispose()
})

test('resumeSession delivers the requested model onto the resumed backend session', async () => {
  const agent = createStubOmp({ initialModel: 'laptop/qwen' })
  const omp = provider(agent)
  const session = await omp.resumeSession({ cwd: process.cwd(), backendSessionId: 'omp_stub', model: 'desktop/sonnet-x' })
  assert.equal(agent.state.model, 'desktop/sonnet-x')
  assert.equal(session.model, 'desktop/sonnet-x')
  await omp.dispose()
})

test('resumeSession overrides a saved model that is no longer in models.yml', async () => {
  // 回归：models.yml 改名后，旧的 aiFramware/<old> 保存模型让 switch_session 报
  // 「Could not restore model <旧名>」，换模型也救不回来。resume 要把 DSH 当前选的
  // 模型带进 switch_session（provider+modelId）覆盖保存值。
  const agent = createStubOmp({ initialModel: 'AIFramware/gone-old-model', savedModel: 'AIFramware/gone-old-model' })
  const omp = provider(agent)
  const session = await omp.resumeSession({ cwd: process.cwd(), backendSessionId: 'omp_stub', model: 'laptop/qwen' })
  assert.equal(agent.state.model, 'laptop/qwen')
  assert.equal(session.model, 'laptop/qwen')
  await omp.dispose()
})

test('an OMP prompt streams text and completes', async () => {
  const agent = createStubOmp()
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen', thinking: 'low' })
  const events = []
  for await (const event of omp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  assert.deepEqual(events.map(event => event.type), ['text-delta', 'complete', 'usage'])
  assert.equal(events.find(event => event.type === 'complete').stopReason, 'completed')
  await omp.dispose()
})

test('disposing during an OMP prompt ends it with BRIDGE_CLOSED', async () => {
  const agent = createStubOmp({ promptDelayMs: 50 })
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'laptop/qwen', thinking: 'low' })
  const events = []
  const drain = (async () => {
    for await (const event of omp.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  })()
  await new Promise(resolve => setTimeout(resolve, 10))
  await omp.dispose()
  await drain
  const complete = events.filter(event => event.type === 'complete').at(-1)
  assert.equal(complete.failure.code, 'BRIDGE_CLOSED')
})

// —— provider 改名后的旧选择器（AIFramware → tianque-local-ai） ——

const RENAMED_MODELS = [{
  provider: 'tianque-local-ai',
  id: 'qwen4-35b-a3b-abliterated-df2-256k',
  name: 'Qwen4',
  contextWindow: 262144,
  reasoning: true,
  thinking: { efforts: ['low', 'high'] },
}]

test('set_model heals a selector whose provider was renamed and reports the effective model', async () => {
  const agent = createStubOmp({ models: RENAMED_MODELS, rejectUnknownModel: true })
  const warnings = []
  const omp = new OmpBackendProvider({
    command: 'stub-omp',
    cwd: process.cwd(),
    spawn: agent.spawn,
    onStderr: line => warnings.push(line),
  })
  const session = await omp.createSession({ cwd: process.cwd(), model: 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k' })
  assert.equal(session.model, 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k')

  await omp.setModel('AIFramware/qwen4-35b-a3b-abliterated-df2-256k')

  assert.equal(agent.state.setModelCalls, 2, 'the stale selector is rejected once, then retried with the renamed provider')
  assert.equal(agent.state.model, 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k')
  assert.equal(omp.session?.model ?? session.model, 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k')
  assert.ok(warnings.some(line => line.includes('model selector remapped')), 'the remap is logged for diagnostics')
  await omp.dispose()
})

test('an unhealable selector still fails the main session setModel instead of silently switching', async () => {
  const agent = createStubOmp({ models: RENAMED_MODELS, rejectUnknownModel: true })
  const omp = provider(agent)
  await omp.createSession({ cwd: process.cwd(), model: 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k' })
  await assert.rejects(omp.setModel('gone-provider/missing-model'), /Model not found: gone-provider\/missing-model/)
  await omp.dispose()
})

test('promptOnce (compaction / title) falls back to the backend model when the selector is dead', async () => {
  const agent = createStubOmp({ models: RENAMED_MODELS, rejectUnknownModel: true })
  const warnings = []
  const omp = new OmpBackendProvider({
    command: 'stub-omp',
    cwd: process.cwd(),
    spawn: agent.spawn,
    onStderr: line => warnings.push(line),
  })
  const chunks = []
  for await (const event of omp.promptOnce({
    text: 'summarize',
    model: 'gone-provider/missing-model',
    cwd: process.cwd(),
    signal: new AbortController().signal,
  })) chunks.push(event)

  assert.equal(agent.state.prompts, 1, 'the auxiliary prompt still runs')
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta'))
  assert.ok(warnings.some(line => line.includes('auxiliary model gone-provider/missing-model rejected')))
  await omp.dispose()
})

test('models with reasoning:false but declared thinking.levels still publish efforts', async () => {
  const agent = createStubOmp({
    models: [{
      provider: 'tianque-local-ai',
      id: 'qwen4-35b-a3b-abliterated-df2-256k',
      name: 'qwen4-35b',
      contextWindow: 262144,
      reasoning: false,
      thinking: { mode: 'effort', levels: ['low', 'minimal', 'high', 'xhigh', 'medium'], defaultLevel: 'xhigh' },
    }],
  })
  const provider = new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn })
  const models = await provider.listModels()
  assert.deepEqual(models[0].reasoning, {
    efforts: ['low', 'minimal', 'high', 'xhigh', 'medium'].map(id => ({ id, name: id })),
    defaultEffort: 'xhigh',
  })
  await provider.dispose()
})

test('non-reasoning models without thinking declaration publish no reasoning block', async () => {
  const agent = createStubOmp({
    models: [{ provider: 'laptop', id: 'plain', name: 'plain', contextWindow: 1000, reasoning: false }],
  })
  const provider = new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn })
  const models = await provider.listModels()
  assert.equal(models[0].reasoning, undefined)
  await provider.dispose()
})

test('models.yml thinking.levels fill the catalog when OMP omits thinking', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'omp-yml-efforts-'))
  const file = join(dir, 'models.yml')
  await writeFile(file, [
    'providers:',
    '  tianque-local-ai:',
    '    models:',
    '      - id: qwen4-35b',
    '        reasoning: false',
    '        thinking:',
    '          mode: effort',
    '          levels: [low, medium, high, xhigh]',
    '          defaultLevel: xhigh',
    '',
  ].join('\n'))
  try {
    const agent = createStubOmp({
      models: [{ provider: 'tianque-local-ai', id: 'qwen4-35b', name: 'qwen4-35b', contextWindow: 262144, reasoning: false }],
    })
    const provider = new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn, modelsPath: () => file })
    const models = await provider.listModels()
    assert.deepEqual(models[0].reasoning, {
      efforts: ['low', 'medium', 'high', 'xhigh'].map(id => ({ id, name: id })),
      defaultEffort: 'xhigh',
    })
    await provider.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cumulative OMP contextUsage is clamped to the last request slice pressure', async () => {
  const agent = createStubOmp({ contextTokens: 666000 })
  const provider = new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn })
  await provider.createSession({ cwd: process.cwd(), model: 'laptop/qwen' })
  const events = []
  for await (const event of provider.prompt({ text: 'hi', signal: new AbortController().signal })) events.push(event)
  const context = events.find(event => event.type === 'context')
  assert.ok(context !== undefined)
  assert.equal(context.usage.size, 262144)
  assert.equal(context.usage.used, 50000)
  assert.ok(context.usage.percent < 100)
  await provider.dispose()
})

test('OMP skips aborted prompts and fails bounded silent turns', async t => {
  const agent = createStubOmp({ promptDelayMs: 100 })
  const omp = new OmpBackendProvider({ command: 'stub-omp', cwd: process.cwd(), spawn: agent.spawn, stallTimeoutMs: 20 })
  t.after(() => omp.dispose())
  await omp.createSession({ cwd: process.cwd() })
  const run = async signal => { for await (const _ of omp.prompt({ text: 'hi', signal })) {} }
  await assert.rejects(run(AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(agent.state.prompts, 0)
  await assert.rejects(run(new AbortController().signal), /没有响应/)
  assert.equal(agent.state.prompts, 1)
})
