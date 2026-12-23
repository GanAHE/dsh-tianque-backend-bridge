import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendRegistry, sweepStaleModelCacheTemps } from '../lib/types/host/backend/registry.js'

const waitFor = async (predicate, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('condition was not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('invalidateModels waits out an in-flight discovery and then forces a fresh catalog', async () => {
  let calls = 0
  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  let disposed = 0
  const events = []
  const registry = new BackendRegistry({
    cacheTtlMs: 60_000,
    onModelsUpdated: backend => events.push(backend),
  })
  registry.register({
    id: 'omp',
    create: () => ({
      async listModels () {
        calls += 1
        if (calls === 1) {
          await firstGate
          return [{ id: 'old/model', name: 'Old', provider: 'old' }]
        }
        return [{ id: 'new/model', name: 'New', provider: 'new' }]
      },
      async dispose () { disposed += 1 },
    }),
  })

  // 第一次读到空缓存，listModels 会异步排一次发现；让它在读取旧目录时卡住。
  assert.deepEqual(await registry.listModels('omp'), [])
  await waitFor(() => calls === 1)
  const invalidating = registry.invalidateModels('omp')
  releaseFirst()
  await invalidating

  const after = await registry.listModels('omp')
  assert.deepEqual(after.map(model => model.id), ['new/model'])
  assert.equal(calls, 2)
  assert.equal(disposed, 2)
  assert.ok(events.length >= 2, 'both the in-flight and the forced refresh notify the host')
})

test('invalidateModels drops the old catalog immediately when a refresh fails', async () => {
  let fail = false
  const registry = new BackendRegistry()
  registry.register({
    id: 'omp',
    create: () => ({
      async listModels () {
        if (fail) throw new Error('omp unavailable')
        return [{ id: 'old/model', name: 'Old', provider: 'old' }]
      },
      async dispose () {},
    }),
  })
  await registry.invalidateModels('omp')
  assert.deepEqual((await registry.listModels('omp')).map(model => model.id), ['old/model'])

  fail = true
  await registry.invalidateModels('omp')
  assert.deepEqual(await registry.listModels('omp'), [])
})

test('concurrent refreshes persist one shared cache without leaving temp files behind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-model-cache-'))
  try {
    const cachePath = join(dir, 'models.json')
    const registry = new BackendRegistry({ cachePath })
    for (const id of ['omp', 'opencode', 'claude', 'kimi']) {
      registry.register({
        id,
        create: () => ({
          async listModels () { return [{ id: `${id}/m`, name: 'M', provider: id }] },
          async dispose () {},
        }),
      })
    }
    await Promise.all(['omp', 'opencode', 'claude', 'kimi'].map(id => registry.invalidateModels(id)))

    const names = await readdir(dir)
    assert.deepEqual(names, ['models.json'], 'no .models.tmp files should survive a successful persist')
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.deepEqual(Object.keys(parsed.backends).sort(), ['claude', 'kimi', 'omp', 'opencode'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sweepStaleModelCacheTemps only deletes old uuid-named cache temp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-model-sweep-'))
  try {
    const cachePath = join(dir, 'models.json')
    const oldTemp = join(dir, `.${randomUUID()}.models.tmp`)
    const freshTemp = join(dir, `.${randomUUID()}.models.tmp`)
    const unrelated = join(dir, 'notes.txt')
    await writeFile(oldTemp, 'old')
    await writeFile(freshTemp, 'fresh')
    await writeFile(unrelated, 'keep')
    const old = new Date(Date.now() - 60 * 60_000)
    await utimes(oldTemp, old, old)

    const removed = await sweepStaleModelCacheTemps(cachePath, 5 * 60_000, Date.now())
    assert.equal(removed, 1)
    const left = (await readdir(dir)).sort()
    assert.deepEqual(left, [freshTemp.split(/[\\/]/).pop(), 'notes.txt'].sort())
    assert.ok((await stat(freshTemp)).isFile())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an old cache format is ignored so new model fields (inputModalities) are refreshed immediately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-model-version-'))
  try {
    const cachePath = join(dir, 'models.json')
    await writeFile(cachePath, JSON.stringify({
      version: 1,
      backends: { omp: { at: Date.now(), key: '', models: [{ id: 'old/model', name: 'Old', provider: 'old', backend: 'omp' }] } },
    }))
    let calls = 0
    const registry = new BackendRegistry({ cachePath, cacheTtlMs: 60_000 })
    registry.register({
      id: 'omp',
      create: () => ({
        async listModels () {
          calls += 1
          return [{ id: 'new/model', name: 'New', provider: 'new', inputModalities: ['text', 'image'] }]
        },
        async dispose () {},
      }),
    })
    assert.deepEqual(await registry.listModels('omp'), [], 'stale v1 entries are not served')
    await waitFor(() => calls === 1)
    await waitFor(async () => (await registry.listModels('omp')).length === 1)
    await waitFor(async () => JSON.parse(await readFile(cachePath, 'utf8')).version === 2)
    const models = await registry.listModels('omp')
    assert.deepEqual(models[0].inputModalities, ['text', 'image'])
    assert.equal(JSON.parse(await readFile(cachePath, 'utf8')).version, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ensureModels waits for a cold catalog once, then serves it without another discovery', async () => {
  let calls = 0
  const registry = new BackendRegistry({ cacheTtlMs: 60_000 })
  registry.register({
    id: 'omp',
    create: () => ({
      async listModels () {
        calls += 1
        return [{ id: 'laptop/qwen', name: 'Qwen', provider: 'laptop', contextWindow: 200000 }]
      },
      async dispose () {},
    }),
  })
  assert.deepEqual((await registry.ensureModels('omp')).map(model => model.id), ['laptop/qwen'])
  assert.equal(calls, 1)
  assert.deepEqual((await registry.ensureModels('omp')).map(model => model.id), ['laptop/qwen'])
  assert.equal(calls, 1, 'a warm catalog is served without spawning discovery again')
})

test('ensureModels caches an empty catalog for the TTL instead of rediscovering on every call', async () => {
  let calls = 0
  const registry = new BackendRegistry({ cacheTtlMs: 60_000 })
  registry.register({
    id: 'codex',
    create: () => ({
      async listModels () {
        calls += 1
        return []
      },
      async dispose () {},
    }),
  })
  assert.deepEqual(await registry.ensureModels('codex'), [])
  assert.deepEqual(await registry.ensureModels('codex'), [])
  assert.equal(calls, 1, 'an empty result is a confirmed negative, not a reason to respawn discovery')
  // 未注册的后端不触发任何发现。
  assert.deepEqual(await registry.ensureModels('pi'), [])
})

test('model discovery failures are recorded for diagnostics and cleared after a later success', async () => {
  let fail = true
  const registry = new BackendRegistry({ cacheTtlMs: 60_000 })
  registry.register({
    id: 'codex',
    create: () => ({
      async listModels () {
        if (fail) throw new Error('codex auth required')
        return [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', provider: 'openai' }]
      },
      async dispose () {},
    }),
  })
  assert.deepEqual(await registry.ensureModels('codex'), [])
  const errors = registry.modelDiscoveryErrors()
  assert.equal(errors.length, 1)
  assert.equal(errors[0].backend, 'codex')
  assert.match(errors[0].message, /codex auth required/)
  fail = false
  await registry.invalidateModels('codex')
  assert.deepEqual((await registry.ensureModels('codex')).map(model => model.id), ['gpt-5-codex'])
  assert.deepEqual(registry.modelDiscoveryErrors(), [])
})
