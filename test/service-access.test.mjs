import test from 'node:test'
import assert from 'node:assert/strict'
import { rootAgentsOf, rootOf, serviceOf, unwrapService } from '../lib/types/host/service-access.js'

const CORDIS_ROOT = Symbol.for('cordis.root')
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

test('rootOf prefers the cordis.root symbol over the guarded string property', () => {
  const root = {}
  const ctx = {
    [CORDIS_ROOT]: root,
    get root() { throw new Error('cannot get property "root" without inject') },
  }
  assert.equal(rootOf(ctx), root)
})

test('rootOf falls back to the string property on older hosts', () => {
  const root = {}
  const ctx = { root }
  assert.equal(rootOf(ctx), root)
})

test('rootOf returns undefined when no root is exposed', () => {
  const ctx = {
    get root() { throw new Error('cannot get property "root" without inject') },
  }
  assert.equal(rootOf(ctx), undefined)
  assert.equal(rootOf(null), undefined)
})

test('serviceOf uses ctx.get and falls back to a property read', () => {
  const agents = { get() {} }
  assert.equal(serviceOf({ get: name => name === 'agents' ? agents : undefined }, 'agents'), agents)
  assert.equal(serviceOf({ agents }, 'agents'), agents)
  // disposed context whose get throws still resolves via property access.
  assert.equal(serviceOf({ get() { throw new Error('disposed') }, agents }, 'agents'), agents)
})

test('unwrapService strips the cordis tracking proxy', () => {
  const stable = { get() {} }
  const proxy = { [CORDIS_ORIGINAL]: stable }
  assert.equal(unwrapService(proxy), stable)
  assert.equal(unwrapService(stable), stable)
})

test('rootAgentsOf reads agents from the root and unwraps it', () => {
  const stable = { get: id => id === 'session-1' ? { id } : undefined }
  const proxy = { [CORDIS_ORIGINAL]: stable }
  const root = { get: name => name === 'agents' ? proxy : undefined }
  const ctx = { [CORDIS_ROOT]: root, get() { throw new Error('no inject') } }
  const agents = rootAgentsOf(ctx)
  assert.equal(agents, stable)
  assert.equal(agents.get('session-1').id, 'session-1')
  assert.equal(agents.get('session-2'), undefined)
})

test('rootAgentsOf falls back to the current ctx when no root is available', () => {
  const agents = { get: id => ({ id }) }
  const ctx = { get: name => name === 'agents' ? agents : undefined }
  assert.equal(rootAgentsOf(ctx), agents)
})
