import test from 'node:test'
import assert from 'node:assert/strict'
import { deltaUsage } from '../lib/types/host/backends/omp-provider.js'

test('turns cumulative OMP session stats into one-step usage', () => {
  const delta = deltaUsage(
    { inputTokens: 2_080_000, outputTokens: 38_000, totalTokens: 2_118_000, cacheReadTokens: 1_900_000 },
    { inputTokens: 2_100_000, outputTokens: 38_400, totalTokens: 2_138_400, cacheReadTokens: 1_918_000 },
  )
  assert.deepEqual(delta, {
    inputTokens: 20_000,
    outputTokens: 400,
    totalTokens: 20_400,
    cacheReadTokens: 18_000,
  })
})

test('skips usage when the baseline is missing instead of reporting totals', () => {
  assert.equal(deltaUsage(undefined, { inputTokens: 2_100_000, outputTokens: 38_400 }), undefined)
  assert.equal(deltaUsage({ inputTokens: 1, outputTokens: 1 }, undefined), undefined)
})

test('keeps a per-step cost delta and clamps regressions to zero', () => {
  const delta = deltaUsage(
    { inputTokens: 100, outputTokens: 10, cost: { amount: 0.5, currency: 'USD' } },
    { inputTokens: 90, outputTokens: 20, cost: { amount: 0.8, currency: 'USD' } },
  )
  assert.deepEqual(delta, {
    inputTokens: 0,
    outputTokens: 10,
    cost: { amount: 0.30000000000000004, currency: 'USD' },
  })
})
