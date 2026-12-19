import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCacheSessionId } from '../lib/types/host/backend/adapter.js'

// 实测向量：ds-bot chatgpt.js 的 cacheAffinitySession 用
// stableCacheKey('session', session-822b3ccc-...) 改写出的 sessionId（2026-12-19 现场抓取）。
const REAL_ID = 'session-822b3ccc-2401-4386-8621-e6433531157c'
const CACHE_KEY = 'h:session:d74e36a5725570e2be67e76235c04c2572dfa422a8f2d55e4cfaf7'

test('restores the real session id from the ds-bot cache affinity key', () => {
  assert.equal(resolveCacheSessionId(CACHE_KEY, [REAL_ID]), REAL_ID)
})

test('restores when the real id is not the first candidate', () => {
  assert.equal(resolveCacheSessionId(CACHE_KEY, ['session-add8dadd-539c-40fe-aa69-249e6f314127', REAL_ID]), REAL_ID)
})

test('returns undefined for ids that are not cache-affinity keys', () => {
  assert.equal(resolveCacheSessionId(REAL_ID, [REAL_ID]), undefined)
  assert.equal(resolveCacheSessionId('session-1234', [REAL_ID]), undefined)
})

test('returns undefined when no candidate matches the digest', () => {
  assert.equal(resolveCacheSessionId(CACHE_KEY, ['session-00000000-0000-0000-0000-000000000000']), undefined)
  assert.equal(resolveCacheSessionId(CACHE_KEY, []), undefined)
})
