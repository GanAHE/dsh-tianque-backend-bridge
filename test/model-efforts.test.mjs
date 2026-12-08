import test from 'node:test'
import assert from 'node:assert/strict'
import { AcpBackendProvider } from '../lib/types/host/backends/acp-provider.js'

const select = (id, currentValue, values) => ({
  id,
  type: 'select',
  currentValue,
  options: values.map(value => ({ value, name: value })),
})

const configOptions = (model, efforts) => [
  select('model', model, ['laptop/a', 'laptop/b']),
  select('effort', efforts[0], efforts),
  select('mode', 'build', ['build', 'plan']),
]

const provider = () => new AcpBackendProvider({ cwd: process.cwd() })

const fakeConnection = responses => ({
  agent: {
    request: async (_method, params) => {
      const entry = responses[params.value]
      if (entry === undefined) throw new Error(`unexpected model ${params.value}`)
      return { configOptions: configOptions(params.value, entry) }
    },
  },
})

test('effort levels are discovered per model instead of reusing one session level', async () => {
  const acp = provider()
  acp.configOptions = configOptions('laptop/a', ['max', 'default'])
  const connection = fakeConnection({ 'laptop/a': ['max', 'default'], 'laptop/b': ['default'] })

  await acp.discoverModelEfforts(connection, 'ses_test', ['laptop/a', 'laptop/b'])

  assert.deepEqual(acp.modelEfforts.get('laptop/a').efforts.map(entry => entry.id), ['max', 'default'])
  assert.deepEqual(acp.modelEfforts.get('laptop/b').efforts.map(entry => entry.id), ['default'])
  assert.equal(acp.modelEfforts.get('laptop/b').current, 'default')
})

test('effortsFor prefers the discovered levels and keeps the session level as fallback', () => {
  const acp = provider()
  acp.modelEfforts.set('laptop/b', { efforts: [{ id: 'default', name: 'Default' }], current: 'default' })

  const discovered = acp.effortsFor('laptop/b', [{ id: 'max', name: 'Max' }, { id: 'default', name: 'Default' }], 'max')
  assert.deepEqual(discovered, { efforts: [{ id: 'default', name: 'Default' }], defaultEffort: 'default' })

  const unknown = acp.effortsFor('laptop/c', [{ id: 'max', name: 'Max' }], 'max')
  assert.deepEqual(unknown, { efforts: [{ id: 'max', name: 'Max' }], defaultEffort: 'max' })

  assert.equal(acp.effortsFor('laptop/c', [], ''), undefined)
})

test('a failed probe is skipped instead of breaking model discovery', async () => {
  const acp = provider()
  const connection = { agent: { request: async () => { throw new Error('Invalid params') } } }

  await acp.discoverModelEfforts(connection, 'ses_test', ['laptop/a'])

  assert.equal(acp.modelEfforts.size, 0)
  assert.deepEqual(acp.effortsFor('laptop/a', [{ id: 'max', name: 'Max' }], 'max'), {
    efforts: [{ id: 'max', name: 'Max' }],
    defaultEffort: 'max',
  })
})

test('an oversized model list is not probed', async () => {
  const acp = provider()
  let calls = 0
  const connection = { agent: { request: async () => { calls += 1; return { configOptions: configOptions('laptop/a', ['default']) } } } }

  await acp.discoverModelEfforts(connection, 'ses_test', Array.from({ length: 61 }, (_, index) => `laptop/m${index}`))

  assert.equal(calls, 0)
  assert.equal(acp.modelEfforts.size, 0)
})