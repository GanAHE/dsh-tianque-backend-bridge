import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

const proc = spawn('omp', ['acp'], { cwd: process.cwd(), stdio: ['pipe','pipe','pipe'], windowsHide: true })
proc.stderr.on('data', chunk => process.stderr.write(String(chunk)))
const app = client({ name: 'omp-direct-test' })
const connection = app.connect(ndJsonStream(Writable.toWeb(proc.stdin), Readable.toWeb(proc.stdout)))
try {
  const init = await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  console.log('init', JSON.stringify(init))
  const created = await connection.agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] })
  console.log('session', JSON.stringify(created))
  await connection.agent.request(methods.agent.session.close, { sessionId: created.sessionId }).catch(() => {})
} catch (error) {
  console.error('ERROR', error instanceof Error ? error.stack : error)
} finally {
  connection.close()
  proc.stdin.end()
  setTimeout(() => proc.kill(), 1000)
}
