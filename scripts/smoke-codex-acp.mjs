/**
 * Codex ACP 真实握手自检（开发用，不在 npm run check 里跑）。
 *
 * 用法：node scripts/smoke-codex-acp.mjs [cwd]
 * 需要本机已登录 Codex（~/.codex/auth.json）与可用的 npx。
 * 只做 initialize / session/new / set_config_option / session/close，不发送任何对话。
 */
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

const cwd = process.argv[2] ?? process.cwd()
const command = process.env.CODEX_ACP_COMMAND ?? 'npx'
const args = (process.env.CODEX_ACP_ARGS ?? '-y @agentclientprotocol/codex-acp@2.5.0').split(' ').filter(Boolean)

const proc = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32' })
proc.stderr.setEncoding('utf8')
proc.stderr.on('data', chunk => process.stderr.write(`[codex-acp] ${chunk}`))

const app = client({ name: process.env.ACP_CLIENT_NAME ?? 'dsh-tianque-backend-bridge-smoke' })
  .onRequest(methods.client.session.requestPermission, () => ({ outcome: { outcome: 'cancelled' } }))
  .onNotification(methods.client.session.update, () => {})
const connection = app.connect(ndJsonStream(
  Writable.toWeb(proc.stdin),
  Readable.toWeb(proc.stdout),
))

const timeout = setTimeout(() => {
  console.error('smoke timed out after 120s')
  proc.kill('SIGTERM')
  process.exit(1)
}, 120_000)

try {
  const initialized = await connection.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: { session: { compaction: true } },
  })
  console.log('protocolVersion:', initialized.protocolVersion)
  console.log('agentCapabilities:', JSON.stringify(initialized.agentCapabilities))
  console.log('authMethods:', JSON.stringify(initialized.authMethods ?? []))

  const session = await connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
  console.log('sessionId:', session.sessionId)
  const options = session.configOptions ?? []
  console.log('configOptions:', JSON.stringify(options.map(option => ({
    id: option.id,
    currentValue: option.currentValue,
    values: (option.options ?? []).map(entry => entry.value ?? entry),
  }))))

  const effort = options.find(option => option.id === 'reasoning_effort')
  if (effort !== undefined) {
    const values = (effort.options ?? []).map(entry => entry.value).filter(Boolean)
    const target = values.includes('high') ? 'high' : values[0]
    if (target !== undefined) {
      const updated = await connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId: session.sessionId, configId: 'reasoning_effort', value: target,
      })
      console.log('reasoning_effort ->', target, 'now', JSON.stringify((updated.configOptions ?? []).find(option => option.id === 'reasoning_effort')?.currentValue))
    }
  } else {
    console.log('reasoning_effort option NOT advertised')
  }

  const mode = options.find(option => option.id === 'mode')
  if (mode !== undefined) {
    console.log('mode values:', JSON.stringify((mode.options ?? []).map(entry => entry.value)))
    for (const value of ['read-only', 'workspace-write']) {
      try {
        await connection.agent.request(methods.agent.session.setConfigOption, { sessionId: session.sessionId, configId: 'mode', value })
        console.log(`mode ${value}: accepted`)
      } catch (error) {
        console.log(`mode ${value}: rejected (${error.message})`)
      }
    }
  } else {
    console.log('mode option NOT advertised')
  }

  await connection.agent.request(methods.agent.session.close, { sessionId: session.sessionId }).catch(() => undefined)
  console.log('smoke ok')
} catch (error) {
  console.error('smoke failed:', error.message)
  process.exitCode = 1
} finally {
  clearTimeout(timeout)
  connection.close()
  proc.stdin.end()
  proc.kill('SIGTERM')
}
