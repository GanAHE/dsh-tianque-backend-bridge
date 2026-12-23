import test from 'node:test'
import assert from 'node:assert/strict'
import { OmpConfigService, serializeConfigValue } from '../lib/types/host/omp-config.js'

const LIST_JSON = {
  enabledModels: { value: ['a/b'], type: 'array', description: '' },
  'compaction.thresholdPercent': { value: 70, type: 'number', description: 'Percent threshold' },
  'auth.broker.token': { value: 'test-token-value', type: 'string', description: '' },
  'secrets.enabled': { value: 'auto', type: 'enum', description: '' },
  'share.redactSecrets': { value: true, type: 'boolean', description: '' },
  'composer.tokenRate': { value: true, type: 'boolean', description: '' },
  'compaction.keepRecentTokens': { value: 12000, type: 'number', description: '' },
  'images.urls.credentials': { value: { u: 'p' }, type: 'record', description: '' },
  'set.only.schema': { type: 'string', description: 'no value yet' },
}

function stubRun () {
  const calls = []
  let listCalls = 0
  const run = async (command, args) => {
    calls.push([command, ...args])
    if (args[1] === 'list') {
      listCalls += 1
      return { ok: true, output: JSON.stringify(LIST_JSON) }
    }
    if (args[1] === 'set' || args[1] === 'reset') return { ok: true, output: '✓ done' }
    return { ok: false, output: `unexpected ${args.join(' ')}` }
  }
  return { run, calls, listCalls: () => listCalls }
}

test('list() parses schema + values, redacts secret keys and caches', async () => {
  const stub = stubRun()
  const service = new OmpConfigService({ command: () => 'omp', run: stub.run })
  const entries = await service.handle({ op: 'list' })
  assert.equal(entries.op, 'list')
  assert.deepEqual(entries.entries.enabledModels.value, ['a/b'])
  assert.equal(entries.entries['compaction.thresholdPercent'].type, 'number')
  assert.equal(entries.entries['compaction.thresholdPercent'].description, 'Percent threshold')
  // 密钥键：只标 redacted，不带 value
  assert.equal(entries.entries['auth.broker.token'].redacted, true)
  assert.equal('value' in entries.entries['auth.broker.token'], false)
  // 未赋值的 schema 键
  assert.equal(entries.entries['set.only.schema'].type, 'string')
  assert.equal('value' in entries.entries['set.only.schema'], false)
  // 命中缓存
  await service.handle({ op: 'list' })
  assert.equal(stub.listCalls(), 1)
  // force 刷新
  await service.handle({ op: 'list', force: true })
  assert.equal(stub.listCalls(), 2)
})

test('set() serializes non-string values as JSON and validates keys', async () => {
  const stub = stubRun()
  const service = new OmpConfigService({ command: () => 'omp', run: stub.run })
  const result = await service.handle({ op: 'set', key: 'enabledModels', value: ['a/b', 'c/d'] })
  assert.equal(result.op, 'set')
  assert.deepEqual(result.value, ['a/b', 'c/d'])
  assert.deepEqual(stub.calls.at(-1), ['omp', 'config', 'set', 'enabledModels', '["a/b","c/d"]'])

  const record = await service.handle({ op: 'set', key: 'compaction.thresholdPercent', value: 85 })
  assert.equal(record.value, 85)
  assert.deepEqual(stub.calls.at(-1), ['omp', 'config', 'set', 'compaction.thresholdPercent', '85'])

  await assert.rejects(service.handle({ op: 'set', key: 'not.a.real.key', value: 1 }), /未知的 OMP 配置键/)
  await assert.rejects(service.handle({ op: 'set', key: 'bad key; rm', value: 1 }), /合法的 OMP 配置键/)
  await assert.rejects(service.handle({ op: 'set', key: 'enabledModels', value: undefined }), /值不能为空/)
  await assert.rejects(service.handle({ op: 'bogus' }), /未知的 ompConfig 操作/)
})

test('set() on a secret key does not echo the value back', async () => {
  const stub = stubRun()
  const service = new OmpConfigService({ command: () => 'omp', run: stub.run })
  const result = await service.handle({ op: 'set', key: 'auth.broker.token', value: 'test-token-new' })
  assert.equal(result.key, 'auth.broker.token')
  assert.equal('value' in result, false)
})

test('non-credential token/secret settings stay visible and editable', async () => {
  const stub = stubRun()
  const service = new OmpConfigService({ command: () => 'omp', run: stub.run })
  const listed = await service.handle({ op: 'list' })
  for (const key of ['secrets.enabled', 'share.redactSecrets', 'composer.tokenRate', 'compaction.keepRecentTokens']) {
    assert.equal(listed.entries[key].redacted, undefined, `${key} is a setting, not a credential`)
    assert.ok('value' in listed.entries[key])
  }
  assert.equal(listed.entries['secrets.enabled'].value, 'auto')
  assert.equal(listed.entries['compaction.keepRecentTokens'].value, 12000)
  // 真正可能装凭据的字段仍脱敏。
  assert.equal(listed.entries['auth.broker.token'].redacted, true)
  assert.equal(listed.entries['images.urls.credentials'].redacted, true)
  assert.equal('value' in listed.entries['images.urls.credentials'], false)

  const result = await service.handle({ op: 'set', key: 'secrets.enabled', value: 'on' })
  assert.equal(result.value, 'on')
  assert.equal((await service.handle({ op: 'list' })).entries['secrets.enabled'].value, 'on')
})

test('set() keeps the list cache in sync without spawning another list', async () => {
  const stub = stubRun()
  const service = new OmpConfigService({ command: () => 'omp', run: stub.run })
  await service.handle({ op: 'list' })
  assert.equal(stub.listCalls(), 1)

  await service.handle({ op: 'set', key: 'enabledModels', value: ['a/b', 'c/d'] })
  const listed = await service.handle({ op: 'list' })
  assert.deepEqual(listed.entries.enabledModels.value, ['a/b', 'c/d'])
  assert.equal(stub.listCalls(), 1, 'the write updates the cached entry instead of invalidating it')

  await service.handle({ op: 'set', key: 'auth.broker.token', value: 'test-token-new' })
  const afterSecret = await service.handle({ op: 'list' })
  assert.equal(afterSecret.entries['auth.broker.token'].redacted, true)
  assert.equal('value' in afterSecret.entries['auth.broker.token'], false)
  assert.equal(stub.listCalls(), 1)
})

test('reset() invokes omp config reset with the key', async () => {
  const stub = stubRun()
  const service = new OmpConfigService({ command: () => 'omp', run: stub.run })
  const result = await service.handle({ op: 'reset', key: 'compaction.thresholdPercent' })
  assert.equal(result.op, 'reset')
  assert.deepEqual(stub.calls.at(-1), ['omp', 'config', 'reset', 'compaction.thresholdPercent'])
})

test('serializeConfigValue keeps strings raw and JSON-encodes structured values', () => {
  assert.equal(serializeConfigValue('titanium'), 'titanium')
  assert.equal(serializeConfigValue(true), 'true')
  assert.equal(serializeConfigValue(70), '70')
  assert.equal(serializeConfigValue(['a', 'b c']), '["a","b c"]')
  assert.equal(serializeConfigValue({ judge: 'a/b:high' }), '{"judge":"a/b:high"}')
  assert.equal(serializeConfigValue(undefined), undefined)
  assert.equal(serializeConfigValue(null), undefined)
})

test('failing omp list surfaces a readable error', async () => {
  const service = new OmpConfigService({
    command: () => 'omp',
    run: async () => ({ ok: false, output: 'Error: omp not found' }),
  })
  await assert.rejects(service.handle({ op: 'list' }), /读取 OMP 配置失败：Error: omp not found/)
})
