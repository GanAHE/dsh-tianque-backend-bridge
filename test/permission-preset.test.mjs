import test from 'node:test'
import assert from 'node:assert/strict'
import { PermissionBridge } from '../lib/types/host/backend/permission-bridge.js'

const agent = (id = 'session-1', cwd = '/work') => ({ id, session: { header: { cwd } } })

const request = (overrides = {}) => ({
  id: 'r1',
  sessionId: 'session-1',
  toolName: 'bash',
  title: 'Allow tool: bash',
  description: 'echo hi',
  options: [
    { id: '0', name: 'Allow once', kind: 'allow_once' },
    { id: '1', name: 'Always allow', kind: 'allow_always' },
    { id: '2', name: 'Reject', kind: 'reject_once' },
  ],
  ...overrides,
})

const SPECS = {
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  'read-only': { sandbox: 'read-only', approval: 'ask' },
}

function makeBridge({ presetName = 'workspace-write', outcome = 'allowed-once', approvalAvailable = true } = {}) {
  let current = presetName
  const calls = { asks: 0, lastReason: '' }
  const ctx = {
    get(name) {
      if (name === 'permissionPresets') return { current: () => current, resolve: n => SPECS[n] }
      if (name === 'approval') {
        return approvalAvailable
          ? { request: async req => { calls.asks += 1; calls.lastReason = req.reason; return outcome } }
          : undefined
      }
      return undefined
    },
  }
  return { bridge: new PermissionBridge(ctx), calls, setPreset: next => { current = next } }
}

const signal = new AbortController().signal

test('danger-full-access + never auto-allows without asking', async () => {
  const { bridge, calls } = makeBridge({ presetName: 'danger-full-access' })
  const decision = await bridge.resolve(agent(), request(), signal)
  assert.deepEqual(decision, { kind: 'allow', scope: 'always' })
  assert.equal(calls.asks, 0)
})

test('read-only sandbox rejects backend approval requests', async () => {
  const { bridge, calls } = makeBridge({ presetName: 'read-only' })
  const decision = await bridge.resolve(agent(), request(), signal)
  assert.deepEqual(decision, { kind: 'reject', scope: 'once' })
  assert.equal(calls.asks, 0)
})

test('workspace-write asks through DSH approval and includes tool info + cwd in the reason', async () => {
  const { bridge, calls } = makeBridge()
  const decision = await bridge.resolve(agent('session-1', 'D:/Code/AIPlugins'), request(), signal)
  assert.deepEqual(decision, { kind: 'allow', scope: 'once' })
  assert.equal(calls.asks, 1)
  assert.ok(calls.lastReason.includes('Allow tool: bash'))
  assert.ok(calls.lastReason.includes('echo hi'))
  assert.ok(calls.lastReason.includes('D:/Code/AIPlugins'))
})

test('allow once never authorizes another command and read-only denies immediately', async () => {
  const { bridge, calls, setPreset } = makeBridge()
  await bridge.resolve(agent(), request(), signal)
  assert.equal(calls.asks, 1)
  await bridge.resolve(agent(), request({ description: 'different command' }), signal)
  assert.equal(calls.asks, 2)
  setPreset('read-only')
  const rejected = await bridge.resolve(agent(), request(), signal)
  assert.deepEqual(rejected, { kind: 'reject', scope: 'once' })
  assert.equal(calls.asks, 2)
})

test('cancel maps to cancel and reject/unavailable map to reject', async () => {
  const cancelled = makeBridge({ outcome: 'cancelled' })
  assert.deepEqual(await cancelled.bridge.resolve(agent(), request(), signal), { kind: 'cancel' })

  const rejected = makeBridge({ outcome: 'rejected' })
  assert.deepEqual(await rejected.bridge.resolve(agent(), request(), signal), { kind: 'reject', scope: 'once' })

  const unavailable = makeBridge({ outcome: 'unavailable' })
  assert.deepEqual(await unavailable.bridge.resolve(agent(), request(), signal), { kind: 'reject', scope: 'once' })

  const noApproval = makeBridge({ approvalAvailable: false })
  assert.deepEqual(await noApproval.bridge.resolve(agent(), request(), signal), { kind: 'reject', scope: 'once' })
})

test('specOf exposes the active preset spec and hides custom presets', () => {
  const { bridge, setPreset } = makeBridge({ presetName: 'read-only' })
  assert.deepEqual(bridge.specOf(agent()), { sandbox: 'read-only', approval: 'ask' })
  setPreset('custom')
  assert.equal(bridge.specOf(agent()), undefined)
})

test('aborting an approval releases the turn even if the approval service never replies', async () => {
  const bridge = new PermissionBridge({ get: name => name === 'approval' ? { request: () => new Promise(() => {}) } : undefined })
  const controller = new AbortController()
  const pending = bridge.resolve(agent(), request(), controller.signal)
  controller.abort()
  assert.deepEqual(await pending, { kind: 'cancel' })
})
