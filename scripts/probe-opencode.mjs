/**
 * 用插件自己的 ACP provider 对真实 OpenCode 做链路自检（开发用）。
 * 用法：node scripts/probe-opencode.mjs
 * 覆盖：模型发现 / 建会话 / 一轮极短 prompt / usage / dispose。走本机 OpenCode 配置的上游。
 */
import { AcpBackendProvider } from '../lib/types/host/backends/acp-provider.js'
import { resolveOpenCodeCommand } from '../lib/types/host/detect.js'

const provider = new AcpBackendProvider({
  id: 'opencode',
  command: resolveOpenCodeCommand('opencode'),
  cwd: process.cwd(),
  onStderr: line => console.error(`[opencode] ${line}`),
})

try {
  const models = await provider.listModels()
  console.log('models:', models.length, models.slice(0, 3).map(m => m.id).join(', '))
  const model = process.env.PROBE_MODEL ?? models.find(m => /laptop|local/i.test(m.id))?.id ?? models[0]?.id ?? ''
  const session = await provider.createSession({ cwd: process.cwd(), model })
  console.log('session:', session.id, 'model=', session.model, 'thinking=', session.thinking)
  const events = []
  for await (const event of provider.prompt({ text: '只回复两个字符：OK', signal: new AbortController().signal })) events.push(event)
  const text = events.filter(e => e.type === 'text-delta').map(e => e.text).join('')
  console.log('text:', JSON.stringify(text.slice(0, 60)))
  console.log('usage:', JSON.stringify(events.find(e => e.type === 'usage')?.usage))
  console.log('stop:', events.at(-1)?.stopReason)
  console.log(text.trim() === '' ? 'PROBE FAIL' : 'PROBE OK')
} catch (error) {
  console.error('PROBE FAIL:', error.message)
  process.exitCode = 1
} finally {
  await provider.dispose().catch(() => undefined)
}
