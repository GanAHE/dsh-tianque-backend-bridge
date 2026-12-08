import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

const ctx = {
  on () { return () => undefined },
  get () { return undefined },
  logger: { warn () {}, info () {}, error () {} },
  emit () {},
}

const adapter = () => new BackendAdapter(ctx, new BackendRegistry({}), new BackendSessionStore(undefined), {})

test('bridge routes retry a plugin reload instead of failing the turn', () => {
  const policy = adapter().providerRetryPolicy('tianque-opencode')
  assert.equal(policy.mode, 'normal')
  assert.ok(policy.retryableCodes.includes('BRIDGE_CLOSED'))
  assert.ok(policy.maxRetries >= 1)
  assert.ok(policy.initialDelayMs >= 500)
})

test('non-bridge routes keep the no-retry policy', () => {
  const policy = adapter().providerRetryPolicy('deepseek')
  assert.equal(policy.maxRetries, 0)
  assert.ok(!policy.retryableCodes.includes('BRIDGE_CLOSED'))
})