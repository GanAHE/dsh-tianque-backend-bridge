import test from 'node:test'
import assert from 'node:assert/strict'
import { AcpBackendProvider } from '../lib/types/host/backends/acp-provider.js'

const provider = () => new AcpBackendProvider({ cwd: process.cwd() })

test('disposing while a prompt runs ends it with a readable BRIDGE_CLOSED failure', async () => {
  const acp = provider()
  const pushed = []
  const queue = { pushed, closed: false, push: value => pushed.push(value), close () { this.closed = true } }
  acp.queue = queue

  await acp.dispose()

  assert.equal(queue.closed, true)
  const complete = pushed.at(-1)
  assert.equal(complete.type, 'complete')
  assert.equal(complete.stopReason, 'error')
  assert.equal(complete.failure.code, 'BRIDGE_CLOSED')
  assert.match(complete.failure.message, /本轮已中断/)
})

test('disposing an idle provider leaves no queue behind', async () => {
  const acp = provider()
  await acp.dispose()
  assert.equal(acp.queue, undefined)
  assert.equal(acp.session, undefined)
})