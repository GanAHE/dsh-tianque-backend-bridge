import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendStreamTranslator } from '../lib/types/host/backend/event-translator.js'

test('translates backend text and usage into native stream order', () => {
  const translator = new BackendStreamTranslator()
  const chunks = [
    ...translator.push({ type: 'text-delta', text: 'hello' }),
    ...translator.push({ type: 'text-delta', text: ' world' }),
    ...translator.push({ type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }),
    ...translator.push({ type: 'complete', stopReason: 'completed' }),
    ...translator.finalize(),
  ]
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish'])
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
})

test('keeps reasoning and text in separate native blocks', () => {
  const translator = new BackendStreamTranslator()
  const chunks = [
    ...translator.push({ type: 'reasoning-delta', text: 'think' }),
    ...translator.push({ type: 'text-delta', text: 'answer' }),
    ...translator.finalize(),
  ]
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'reasoning-delta', 'block-end', 'block-start', 'text-delta', 'block-end', 'finish'])
})

test('omits absent usage counters instead of serializing undefined keys', () => {
  const translator = new BackendStreamTranslator()
  translator.push({ type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } })
  translator.push({ type: 'complete', stopReason: 'completed' })
  const usage = translator.finalize().find(chunk => chunk.type === 'usage')
  // total 由 DSH 契约（输入 + 缓存读 + 缓存写 + 输出）重算，不回落后端自报值。
  assert.deepEqual(usage, { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } })
  assert.equal(JSON.parse(JSON.stringify(usage)).usage.cacheReadTokens, undefined)
})

test('backend cancellation stays an aborted finish', () => {
  const translator = new BackendStreamTranslator()
  translator.push({ type: 'text-delta', text: 'partial' })
  translator.push({ type: 'complete', stopReason: 'cancelled' })
  const finish = translator.finalize().at(-1)
  assert.equal(finish?.type, 'finish')
  assert.equal(finish?.reason.kind, 'aborted')
  assert.equal(finish?.reason.failure.code, 'ABORTED')
})

test('host teardown failure replaces the misleading backend cancelled', () => {
  const translator = new BackendStreamTranslator()
  translator.push({ type: 'reasoning-delta', text: 'still thinking' })
  translator.push({
    type: 'complete',
    stopReason: 'error',
    failure: { code: 'BRIDGE_CLOSED', message: 'bridge closed' },
  })
  const finish = translator.finalize().at(-1)
  assert.equal(finish?.reason.kind, 'error')
  assert.deepEqual(finish?.reason.failure, { code: 'BRIDGE_CLOSED', message: 'bridge closed' })
})
