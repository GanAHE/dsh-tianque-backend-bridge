import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeConsoleModels } from '../lib/types/shared/console-models.js'

test('configured-but-not-enabled models stay visible in the OMP console model list', () => {
  const available = [{ id: 'laptop/enabled', name: 'Enabled', provider: 'laptop', contextWindow: 1000, efforts: ['high'] }]
  const providers = [
    {
      id: 'laptop',
      hasApiKey: true,
      models: [
        { id: 'enabled', name: 'Enabled in models.yml', contextWindow: 2000 },
        { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214' },
      ],
    },
    { id: 'cloud', hasApiKey: true, models: [{ id: 'no-name' }] },
  ]

  const merged = mergeConsoleModels(available, providers)
  assert.deepEqual(merged.map(model => model.id), ['laptop/enabled', 'laptop/deepseek-v4.1-flash-1214', 'cloud/no-name'])
  assert.deepEqual(merged[0], {
    id: 'laptop/enabled',
    name: 'Enabled in models.yml',
    provider: 'laptop',
    contextWindow: 2000,
    efforts: ['high'],
  })
  assert.equal(merged[1].provider, 'laptop')
  assert.equal(merged[1].name, 'DeepSeek V4.1 Flash 1214')
  assert.equal(merged[1].contextWindow, undefined)
  assert.equal('name' in merged[2], false)
})

test('the union works when OMP reports no available models at all', () => {
  const merged = mergeConsoleModels([], [{ id: 'p', hasApiKey: false, models: [{ id: 'a' }, { id: 'b' }] }])
  assert.deepEqual(merged.map(model => model.id), ['p/a', 'p/b'])
})

test('no duplicate ids even if available and configured lists overlap', () => {
  const available = [{ id: 'p/a', provider: 'p' }, { id: 'p/a', provider: 'p' }]
  const providers = [{ id: 'p', hasApiKey: true, models: [{ id: 'a' }, { id: 'a' }] }]
  assert.deepEqual(mergeConsoleModels(available, providers).map(model => model.id), ['p/a'])
})
