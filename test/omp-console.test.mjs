import test from 'node:test'
import assert from 'node:assert/strict'
import { OmpConsoleService, enabledModelsOf } from '../lib/types/host/omp-console.js'

function makeConsole (options = {}) {
  const state = {
    enabledModels: options.enabledModels ?? ['laptop/existing'],
    entries: options.entries ?? {},
    calls: [],
    refreshes: 0,
    failSet: options.failSet === true,
  }
  const entries = () => ({
    enabledModels: { type: 'array', value: [...state.enabledModels] },
    ...state.entries,
  })
  const config = {
    handle: async args => {
      state.calls.push(['config', args.op, args.key])
      if (args.op === 'list') return { op: 'list', entries: entries() }
      if (args.op === 'set') {
        if (state.failSet) throw new Error('omp config set failed')
        if (args.key === 'enabledModels') state.enabledModels = [...args.value]
        return { op: 'set', key: args.key, value: args.value }
      }
      if (args.op === 'reset') {
        if (args.key === 'enabledModels') state.enabledModels = []
        return { op: 'reset', key: args.key }
      }
      throw new Error(`unexpected config op ${args.op}`)
    },
  }
  const providers = {
    handle: async args => {
      state.calls.push(['providers', args.op, args.providerId, args.model?.id])
      return { op: args.op, providerId: args.providerId }
    },
  }
  const service = new OmpConsoleService({
    config,
    providers,
    refreshModels: async () => { state.refreshes += 1 },
  })
  return { service, state }
}

test('enabledModelsOf only keeps non-empty strings; missing/empty means the whitelist is off', () => {
  assert.deepEqual(enabledModelsOf(undefined), [])
  assert.deepEqual(enabledModelsOf({ enabledModels: {} }), [])
  assert.deepEqual(enabledModelsOf({ enabledModels: { value: 'a/b' } }), [])
  assert.deepEqual(enabledModelsOf({ enabledModels: { value: ['a/b', '', 3, null, 'c/d'] } }), ['a/b', 'c/d'])
})

test('adding a model appends it to a non-empty enabledModels whitelist and refreshes the catalog', async () => {
  const { service, state } = makeConsole({ enabledModels: ['laptop/existing'] })
  await service.handleProviders({ op: 'addModel', providerId: 'laptop', model: { id: 'deepseek-v4.1-flash-1214' } })

  assert.deepEqual(state.enabledModels, ['laptop/existing', 'laptop/deepseek-v4.1-flash-1214'])
  assert.equal(state.refreshes, 1)
  assert.deepEqual(state.calls.map(call => `${call[0]}:${call[1]}`), ['providers:addModel', 'config:list', 'config:set'])
})

test('adding a model leaves an empty whitelist empty: no whitelist already means all models are enabled', async () => {
  const { service, state } = makeConsole({ enabledModels: [] })
  await service.handleProviders({ op: 'addModel', providerId: 'laptop', model: { id: 'deepseek-v4.1-flash-1214' } })

  assert.deepEqual(state.enabledModels, [])
  assert.equal(state.calls.some(call => call[0] === 'config' && call[1] === 'set'), false)
  assert.equal(state.refreshes, 1)
})

test('adding an already whitelisted model does not duplicate its enabledModels entry', async () => {
  const { service, state } = makeConsole({ enabledModels: ['laptop/glm-5.4'] })
  await service.handleProviders({ op: 'addModel', providerId: 'laptop', model: { id: 'glm-5.4' } })

  assert.deepEqual(state.enabledModels, ['laptop/glm-5.4'])
  assert.equal(state.calls.some(call => call[0] === 'config' && call[1] === 'set'), false)
  assert.equal(state.refreshes, 1)
})

test('a failed enabledModels write reports that the model already reached models.yml', async () => {
  const { service, state } = makeConsole({ enabledModels: ['laptop/existing'], failSet: true })
  await assert.rejects(
    service.handleProviders({ op: 'addModel', providerId: 'laptop', model: { id: 'glm-5.4' } }),
    /已写入 models\.yml，但写入 enabledModels 失败：omp config set failed/,
  )
  assert.equal(state.calls[0][0], 'providers')
  assert.equal(state.calls[0][1], 'addModel')
  assert.equal(state.refreshes, 0, 'refresh waits for both changes to succeed')
})

test('only enabledModels config writes trigger a catalog refresh', async () => {
  const { service, state } = makeConsole({ enabledModels: ['laptop/existing'] })
  await service.handleConfig({ op: 'list' })
  await service.handleConfig({ op: 'set', key: 'defaultThinkingLevel', value: 'high' })
  assert.equal(state.refreshes, 0)

  await service.handleConfig({ op: 'set', key: 'enabledModels', value: ['laptop/existing', 'laptop/glm-5.4'] })
  assert.equal(state.refreshes, 1)
  await service.handleConfig({ op: 'reset', key: 'enabledModels' })
  assert.equal(state.refreshes, 2)
  await service.handleConfig({ op: 'set', key: 'modelRoles', value: { default: 'laptop/glm-5.4' } })
  assert.equal(state.refreshes, 2)
})

test('provider mutations refresh the catalog; reads do not', async () => {
  const { service, state } = makeConsole()
  await service.handleProviders({ op: 'list' })
  await service.handleProviders({ op: 'upstream', providerId: 'laptop' })
  assert.equal(state.refreshes, 0)

  await service.handleProviders({ op: 'setField', providerId: 'laptop', field: 'baseUrl', value: 'https://example.test/v1' })
  assert.equal(state.refreshes, 1)
  await service.handleProviders({ op: 'removeModel', providerId: 'laptop', modelId: 'glm-5.4' })
  assert.equal(state.refreshes, 2)
})
