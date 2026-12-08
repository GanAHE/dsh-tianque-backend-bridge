import test from 'node:test'
import assert from 'node:assert/strict'
import { decideBackend, hasCommittedTurn, legacyReplayId } from '../lib/types/host/backend/guard.js'

const binding = (backend, model = 'provider/model') => ({
  dshSessionId: 's',
  backend,
  backendSessionId: 'b',
  cwd: '/work',
  model,
  planMode: false,
  createdAt: 'x',
  updatedAt: 'x',
})

test('uncommitted sessions may switch backends and drop provisional bindings', () => {
  const store = { get: () => binding('omp') }
  const decision = decideBackend(store, 's', 'opencode', false)
  assert.equal(decision.backend, 'opencode')
  assert.equal(decision.reset, true)
  assert.equal(decision.fallback, false)
  assert.equal(decision.notice, undefined)
})

test('prebound open-existing bindings survive until the first send', () => {
  const store = { get: () => ({ ...binding('omp'), prebound: true }) }
  const keep = decideBackend(store, 's', 'omp', false)
  assert.equal(keep.reset, false)
  assert.equal(keep.backend, 'omp')
  // 用户改选其他后端时，预绑定按用户意图丢弃。
  const drop = decideBackend(store, 's', 'opencode', false)
  assert.equal(drop.reset, true)
})

test('unknown providers resolve to undefined, not to a dsh pin', () => {
  const store = { get: () => undefined }
  const decision = decideBackend(store, 's', undefined, true)
  assert.equal(decision.backend, undefined)
  assert.equal(decision.fallback, false)
  assert.equal(decision.notice, undefined)
})

test('committed sessions fall back to the bound backend instead of throwing', () => {
  const store = { get: () => binding('omp', 'model-a') }
  const decision = decideBackend(store, 's', 'opencode', true)
  assert.equal(decision.backend, 'omp')
  assert.equal(decision.fallback, true)
  assert.equal(decision.reset, false)
  assert.match(decision.notice, /已忽略后端切换请求/)
})

test('committed sessions without a binding are not pinned', () => {
  const store = { get: () => undefined }
  const decision = decideBackend(store, 's', 'omp', true)
  assert.equal(decision.backend, 'omp')
  assert.equal(decision.fallback, false)
})

test('native requests on bound sessions produce a notice, not a crash', () => {
  const store = { get: () => binding('omp') }
  const decision = decideBackend(store, 's', undefined, true)
  assert.equal(decision.backend, undefined)
  assert.equal(decision.fallback, false)
  assert.match(decision.notice, /DSH 原生后端/)
})

test('hasCommittedTurn requires a completed assistant reply', () => {
  const agent = messages => ({ session: { deriveMessages: () => messages } })
  assert.equal(hasCommittedTurn(agent([{ role: 'user' }])), false)
  assert.equal(hasCommittedTurn(agent([{ role: 'user' }, { role: 'assistant' }])), true)
})

test('legacyReplayId normalizes cli-* aliases against design routes', () => {
  const messages = [{
    role: 'assistant',
    source: { provider: 'cli-pi', replayState: { response: { acpSessionId: 'pi-1', dshSessionId: 's' } } },
  }]
  assert.equal(legacyReplayId(messages, 'tianque-pi', 's'), 'pi-1')
  assert.equal(legacyReplayId(messages, 'cli-pi', 's'), 'pi-1')
  assert.equal(legacyReplayId(messages, 'tianque-omp', 's'), undefined)
})
