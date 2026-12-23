/**
 * 用插件自己的 AcpBackendProvider 对真实 Codex 适配器做端到端自检（开发用）。
 *
 * 用法：node scripts/selftest-codex-backend.mjs
 * 覆盖：模型发现 / 思考档位 / Plan(collaboration_mode) / 真实一轮 prompt /
 *       辅助 promptOnce / resume / dispose。会消耗极少量 Codex 额度（一条「只回复 OK」）。
 */
import { AcpBackendProvider } from '../lib/types/host/backends/acp-provider.js'

const command = process.env.CODEX_ACP_COMMAND ?? 'npx'
const args = (process.env.CODEX_ACP_ARGS ?? '-y @agentclientprotocol/codex-acp@2.16.1').split(' ').filter(Boolean)
const cwd = process.cwd()
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  ${detail}`}`)
}

const provider = new AcpBackendProvider({
  id: 'codex',
  command,
  args,
  cwd,
  configIds: { model: 'model', effort: 'reasoning_effort', mode: 'mode' },
  planOption: { id: 'collaboration_mode', plan: 'plan', build: 'default' },
  stallTimeoutMs: Number(process.env.CODEX_ACP_STALL_MS ?? 120_000),
  onStderr: line => console.error(`[codex stderr] ${line}`),
})

let sessionId = ''
try {
  const models = await provider.listModels()
  check('listModels', models.length > 0, `${models.length} models: ${models.slice(0, 4).map(m => m.id).join(', ')}`)
  const withEfforts = models.filter(model => (model.reasoning?.efforts ?? []).length > 0)
  check('model reasoning efforts', withEfforts.length > 0, `${withEfforts.length} models advertise efforts`)

  const model = process.env.CODEX_SELFTEST_MODEL ?? models[0]?.id ?? ''
  const session = await provider.createSession({ cwd, model, thinking: 'low' })
  sessionId = session.id
  check('createSession', session.id !== '' && session.model === model, `model=${session.model} thinking=${session.thinking}`)

  await provider.setPlanMode(true)
  check('setPlanMode(true)', provider.session?.planMode === true)
  await provider.setPlanMode(false)
  check('setPlanMode(false)', provider.session?.planMode === false)

  // 每个阶段独立捕获：上游网关报错时也要把其余链路测完，并验证错误是「立即失败」而不是挂起。
  const stage = async (name, run) => {
    const started = Date.now()
    try {
      await run()
    } catch (error) {
      check(name, false, `${error.message}（${Date.now() - started}ms 内失败，未挂起）`)
    }
  }

  await stage('prompt round-trip', async () => {
    const events = []
    for await (const event of provider.prompt({ text: '只回复两个字符：OK', signal: new AbortController().signal })) events.push(event)
    const text = events.filter(e => e.type === 'text-delta').map(e => e.text).join('')
    const usage = events.find(e => e.type === 'usage')?.usage
    const complete = events.at(-1)
    check('prompt streams text', text.trim() !== '', JSON.stringify(text.slice(0, 40)))
    check('prompt usage', usage !== undefined && (usage.inputTokens ?? 0) > 0, JSON.stringify(usage))
    check('prompt complete', complete?.type === 'complete' && complete.stopReason === 'end_turn', String(complete?.stopReason))
  })

  await stage('promptOnce round-trip', async () => {
    const aux = []
    for await (const event of provider.promptOnce({
      text: '把这句话压缩成五个字以内：今天天气很好', signal: new AbortController().signal, model, cwd,
    })) aux.push(event)
    const auxText = aux.filter(e => e.type === 'text-delta').map(e => e.text).join('')
    check('promptOnce streams text', auxText.trim() !== '', JSON.stringify(auxText.slice(0, 40)))
    check('promptOnce completes', aux.at(-1)?.type === 'complete', String(aux.at(-1)?.stopReason))
  })

  await stage('resumeSession', async () => {
    const resumed = await provider.resumeSession({ backendSessionId: sessionId, cwd })
    check('resumeSession', resumed.id === sessionId, `model=${resumed.model}`)
  })
} catch (error) {
  check('unexpected error', false, error.message)
} finally {
  await provider.dispose().catch(() => undefined)
}

const failed = results.filter(entry => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length === 0 ? 0 : 1)
