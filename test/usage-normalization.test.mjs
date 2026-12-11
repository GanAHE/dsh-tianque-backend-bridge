import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendStreamTranslator } from '../lib/types/host/backend/event-translator.js'
import { correctedUsage, usageFitsContext } from '../lib/types/host/backend/adapter.js'
import { requestDeltaUsage } from '../lib/types/host/backends/acp-provider.js'

test('translator derives total from disjoint counters and ignores backend total', () => {
  const translator = new BackendStreamTranslator()
  translator.push({
    type: 'usage',
    usage: { inputTokens: 8_113, outputTokens: 44_964, cacheReadTokens: 856_704, cacheWriteTokens: 0, totalTokens: 4_266_846 },
  })
  translator.push({ type: 'complete', stopReason: 'completed' })
  const usage = translator.finalize().find(chunk => chunk.type === 'usage').usage
  assert.equal(usage.totalTokens, 8_113 + 44_964 + 856_704 + 0)
  assert.notEqual(usage.totalTokens, 4_266_846, 'cumulative backend total must not leak through')
})

test('aggregate usage above the model window is not used as context pressure', () => {
  assert.equal(usageFitsContext({ inputTokens: 8_113, cacheReadTokens: 856_704 }, 262_144), false)
  assert.equal(usageFitsContext({ inputTokens: 20_000, cacheReadTokens: 100_000 }, 262_144), true)
  assert.equal(usageFitsContext({ inputTokens: 10_000_000 }, undefined), true, 'no window → keep usage')
})

test('ACP cumulative usage is folded into per-request deltas', () => {
  const first = requestDeltaUsage(undefined, { inputTokens: 4_000, outputTokens: 300, cacheReadTokens: 100_000 })
  assert.deepEqual(first, { inputTokens: 4_000, outputTokens: 300, cacheReadTokens: 100_000 })

  const second = requestDeltaUsage(
    { inputTokens: 4_000, outputTokens: 300, cacheReadTokens: 100_000 },
    { inputTokens: 9_000, outputTokens: 800, cacheReadTokens: 240_000 },
  )
  assert.deepEqual(second, { inputTokens: 5_000, outputTokens: 500, cacheReadTokens: 140_000 })

  const reset = requestDeltaUsage(
    { inputTokens: 9_000, outputTokens: 800 },
    { inputTokens: 120, outputTokens: 40 },
  )
  assert.deepEqual(reset, { inputTokens: 120, outputTokens: 40 }, 'counter regression means a new backend session')
})

test('aggregate usage is replaced by the backend context occupancy', () => {
  const corrected = correctedUsage({ outputTokens: 44_964 }, 131_072)
  assert.deepEqual(corrected, { inputTokens: 131_072, outputTokens: 44_964, totalTokens: 176_036 })
  assert.equal(correctedUsage({ outputTokens: 1 }, undefined), undefined)
  assert.equal(correctedUsage({ outputTokens: 1 }, 0), undefined)
})
