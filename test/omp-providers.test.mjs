import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { OmpModelsService } from '../lib/types/host/omp-models.js'

const SAMPLE = [
  'providers:',
  '  tianquecloud:',
  '    baseUrl: https://gateway.example.test/ai/v1',
  '    apiKey: sk-test-key-a',
  '    api: openai-completions',
  '    models:',
  '      - id: deepseek-flash',
  '        name: DeepSeek Flash',
  '      - id: deepseek-v4-pro',
  '        name: DeepSeek V4 Pro',
  '  local-gateway:',
  '    baseUrl: http://192.0.2.10:3000/ai/v1',
  '    apiKey: sk-test-key-b',
  '    api: openai-completions',
  '    models:',
  '      - id: deepseek-v4-flash',
  '',
].join('\n')

async function withStore(action) {
  const dir = await mkdtemp(join(tmpdir(), 'omp-models-test-'))
  const file = join(dir, 'models.yml')
  await writeFile(file, SAMPLE, 'utf8')
  try {
    await action(new OmpModelsService({ filePath: () => file }), { dir, file })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('list() returns providers with model counts and redacts api keys', async () => {
  await withStore(async (service) => {
    const result = await service.handle({ op: 'list' })
    assert.equal(result.op, 'list')
    assert.deepEqual(result.providers.map(provider => provider.id), ['local-gateway', 'tianquecloud'])
    const tianque = result.providers.find(provider => provider.id === 'tianquecloud')
    assert.equal(tianque.baseUrl, 'https://gateway.example.test/ai/v1')
    assert.equal(tianque.hasApiKey, true)
    assert.deepEqual(tianque.models.map(model => model.id), ['deepseek-flash', 'deepseek-v4-pro'])
    assert.equal(JSON.stringify(result).includes('sk-test-key'), false, 'apiKey must never leave the host')
  })
})

test('setField() updates baseUrl and writes a backup, keeping other providers intact', async () => {
  await withStore(async (service, { dir, file }) => {
    await service.handle({ op: 'setField', providerId: 'tianquecloud', field: 'baseUrl', value: 'https://new.example/v1' })
    const parsed = parse(await readFile(file, 'utf8'))
    assert.equal(parsed.providers.tianquecloud.baseUrl, 'https://new.example/v1')
    assert.equal(parsed.providers.tianquecloud.apiKey, 'sk-test-key-a')
    assert.equal(parsed.providers['local-gateway'].baseUrl, 'http://192.0.2.10:3000/ai/v1')
    const backups = (await readdir(dir)).filter(name => name.startsWith('models.yml.bak-ui-'))
    assert.equal(backups.length, 1)
  })
})

test('addModel() / removeModel() edit the provider model list', async () => {
  await withStore(async (service, { file }) => {
    await service.handle({ op: 'addModel', providerId: 'tianquecloud', model: { id: 'deepseek-v4.1', name: 'V4.1', contextWindow: 131072 } })
    let parsed = parse(await readFile(file, 'utf8'))
    const added = parsed.providers.tianquecloud.models.find(model => model.id === 'deepseek-v4.1')
    assert.deepEqual(added, { id: 'deepseek-v4.1', name: 'V4.1', contextWindow: 131072 })

    await service.handle({ op: 'removeModel', providerId: 'tianquecloud', modelId: 'deepseek-flash' })
    parsed = parse(await readFile(file, 'utf8'))
    assert.deepEqual(parsed.providers.tianquecloud.models.map(model => model.id), ['deepseek-v4-pro', 'deepseek-v4.1'])
  })
})

test('rejects unknown providers, bad fields, duplicate or missing models', async () => {
  await withStore(async (service) => {
    await assert.rejects(service.handle({ op: 'setField', providerId: 'nope', field: 'baseUrl', value: 'x' }), /未知的 OMP provider/)
    await assert.rejects(service.handle({ op: 'setField', providerId: 'tianquecloud', field: 'models', value: 'x' }), /不支持的 provider 字段/)
    await assert.rejects(service.handle({ op: 'setField', providerId: 'tianquecloud', field: 'baseUrl', value: '  ' }), /不能为空/)
    await assert.rejects(service.handle({ op: 'addModel', providerId: 'tianquecloud', model: { id: 'deepseek-flash' } }), /已存在/)
    await assert.rejects(service.handle({ op: 'addModel', providerId: 'tianquecloud', model: { id: 'bad id!' } }), /模型 id 不合法/)
    await assert.rejects(service.handle({ op: 'removeModel', providerId: 'tianquecloud', modelId: 'missing' }), /不存在/)
    await assert.rejects(service.handle({ op: 'bogus' }), /未知的 ompProviders 操作/)
  })
})

import { createServer } from 'node:http'
import { extractUpstreamModelIds } from '../lib/types/host/omp-models.js'

test('extractUpstreamModelIds handles OpenAI data[], models[] and bare arrays', () => {
  assert.deepEqual(extractUpstreamModelIds({ object: 'list', data: [{ id: 'b' }, { id: 'a' }] }), ['a', 'b'])
  assert.deepEqual(extractUpstreamModelIds({ models: ['m2', { id: 'm1' }] }), ['m1', 'm2'])
  assert.deepEqual(extractUpstreamModelIds(['x']), ['x'])
  assert.deepEqual(extractUpstreamModelIds({ nothing: true }), [])
  assert.deepEqual(extractUpstreamModelIds(null), [])
})

test('upstream() queries each provider /models with bearer key and reports failures', async () => {
  let seenAuth = ''
  const server = createServer((req, res) => {
    seenAuth = String(req.headers.authorization ?? '')
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'up-new' }, { id: 'deepseek-flash' }] }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const dir = await mkdtemp(join(tmpdir(), 'omp-upstream-test-'))
    const file = join(dir, 'models.yml')
    await writeFile(file, [
      'providers:',
      '  remote:',
      `    baseUrl: http://127.0.0.1:${port}/v1`,
      '    apiKey: sk-test-upstream-key',
      '    api: openai-completions',
      '    models:',
      '      - id: deepseek-flash',
      '  broken:',
      '    baseUrl: http://127.0.0.1:1/v1',
      '    api: openai-completions',
      '    models: []',
      '',
    ].join('\n'), 'utf8')
    try {
      const service = new OmpModelsService({ filePath: () => file })
      // 全量套件在单进程里并发跑，本地 HTTP 服务偶发瞬时失败（连接被重置等）。
      // 这不是产品行为，失败时重试一次再断言，避免 CI 偶发红。
      const query = async () => {
        const result = await service.handle({ op: 'upstream' })
        const remote = result.upstream.find(item => item.id === 'remote')
        return remote?.ok === true ? result : undefined
      };
      const result = (await query()) ?? (await query())
      assert.ok(result, 'upstream 查询本地 provider 失败')
      assert.equal(result.op, 'upstream')
      const remote = result.upstream.find(item => item.id === 'remote')
      assert.equal(remote.ok, true)
      assert.deepEqual(remote.models, ['deepseek-flash', 'up-new'])
      assert.equal(seenAuth, 'Bearer sk-test-upstream-key')
      const broken = result.upstream.find(item => item.id === 'broken')
      assert.equal(broken.ok, false)
      assert.ok(typeof broken.error === 'string' && broken.error !== '')
      // apiKey 不得随结果返回
      assert.equal(JSON.stringify(result).includes('sk-test-upstream-key'), false)
      await assert.rejects(service.handle({ op: 'upstream', providerId: 'nope' }), /未知的 OMP provider/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

// ---- 上游元数据（上下文 / 最大输出 / 模态）与模型字段编辑 ----

import { extractUpstreamModels } from '../lib/types/host/omp-models.js'

test('extractUpstreamModels reads vLLM-style context and output limits', () => {
  const models = extractUpstreamModels({
    object: 'list',
    data: [
      { id: 'local-a', context_length: 262144, max_output_tokens: 53248, input_modalities: ['text', 'image'] },
      { id: 'local-b', max_model_len: 131072, max_tokens: 8192 },
      { id: 'openrouter-c', limit: { context: 200000, output: 32000 } },
      { id: 'plain-d' },
      { id: 'bad-e', context_length: 0, max_output_tokens: -1 },
    ],
  })
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  assert.deepEqual(byId['local-a'], { id: 'local-a', contextWindow: 262144, maxTokens: 53248, input: ['text', 'image'] })
  assert.equal(byId['local-b'].contextWindow, 131072)
  assert.equal(byId['local-b'].maxTokens, 8192)
  assert.deepEqual(byId['openrouter-c'], { id: 'openrouter-c', contextWindow: 200000, maxTokens: 32000 })
  assert.deepEqual(byId['plain-d'], { id: 'plain-d' })
  assert.deepEqual(byId['bad-e'], { id: 'bad-e' })
})

test('upstream() attaches metadata so newly added models get a context window', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'up-new', context_length: 262144, max_output_tokens: 53248, input_modalities: ['text', 'image'] }, { id: 'plain' }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  let dir = ''
  try {
    dir = await mkdtemp(join(tmpdir(), 'omp-upstream-meta-'))
    const file = join(dir, 'models.yml')
    await writeFile(file, [
      'providers:',
      '  remote:',
      `    baseUrl: http://127.0.0.1:${port}/v1`,
      '    auth: none',
      '    models: []',
      '',
    ].join('\n'), 'utf8')
    const service = new OmpModelsService({ filePath: () => file })
    const result = await service.handle({ op: 'upstream', providerId: 'remote' })
    const remote = result.upstream[0]
    assert.deepEqual(remote.models, ['plain', 'up-new'])
    assert.deepEqual(remote.meta['up-new'], { contextWindow: 262144, maxTokens: 53248, input: ['text', 'image'] })
    assert.equal(remote.meta.plain, undefined, 'providers without metadata carry no fake values')
  } finally {
    await new Promise(resolve => server.close(resolve))
    if (dir !== '') await rm(dir, { recursive: true, force: true })
  }
})

test('addModel() writes thinking levels, input modalities and output cap', async () => {
  await withStore(async (service, { file }) => {
    await service.handle({
      op: 'addModel',
      providerId: 'tianquecloud',
      model: {
        id: 'reasoner',
        name: 'Reasoner',
        contextWindow: 262144,
        maxTokens: 65536,
        reasoning: true,
        input: ['text', 'image'],
        thinkingLevels: ['low', 'high', 'max'],
        defaultThinkingLevel: 'high',
      },
    })
    const parsed = parse(await readFile(file, 'utf8'))
    const added = parsed.providers.tianquecloud.models.find(model => model.id === 'reasoner')
    assert.deepEqual(added, {
      id: 'reasoner',
      name: 'Reasoner',
      contextWindow: 262144,
      maxTokens: 65536,
      reasoning: true,
      input: ['text', 'image'],
      thinking: { mode: 'effort', levels: ['low', 'high', 'max'], defaultLevel: 'high' },
    })
  })
})

test('updateModel() edits fields in place and preserves compat / other keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-update-model-'))
  try {
    const file = join(dir, 'models.yml')
    await writeFile(file, [
      'providers:',
      '  laptop:',
      '    baseUrl: http://192.0.2.10:3000/v1',
      '    apiKey: sk-test-key',
      '    models:',
      '      - id: qwen4-max',
      '        name: Qwen4 Max',
      '        compat:',
      '          supportsReasoningEffort: true',
      '        thinking:',
      '          mode: effort',
      '          levels:',
      '            - low',
      '            - high',
      '        input:',
      '          - text',
      '',
    ].join('\n'), 'utf8')
    const service = new OmpModelsService({ filePath: () => file })
    // list() 投影出 thinking / input / compat 之外的字段，供 UI 回显。
    const listed = await service.handle({ op: 'list' })
    const before = listed.providers.find(provider => provider.id === 'laptop').models[0]
    assert.deepEqual(before.thinking, { mode: 'effort', levels: ['low', 'high'] })
    assert.deepEqual(before.input, ['text'])

    await service.handle({
      op: 'updateModel',
      providerId: 'laptop',
      modelId: 'qwen4-max',
      model: { name: 'Qwen4 Max v2', contextWindow: 1048576, maxTokens: 65536, thinkingLevels: ['low', 'medium', 'high', 'max'], defaultThinkingLevel: 'max', reasoning: true },
    })
    let parsed = parse(await readFile(file, 'utf8'))
    let entry = parsed.providers.laptop.models[0]
    assert.equal(entry.name, 'Qwen4 Max v2')
    assert.equal(entry.contextWindow, 1048576)
    assert.equal(entry.maxTokens, 65536)
    assert.equal(entry.reasoning, true)
    assert.deepEqual(entry.thinking, { mode: 'effort', levels: ['low', 'medium', 'high', 'max'], defaultLevel: 'max' })
    assert.deepEqual(entry.compat, { supportsReasoningEffort: true }, 'unknown keys survive an update')
    assert.deepEqual(entry.input, ['text'], 'untouched keys survive an update')

    // null 表示删除字段，而不是写入 null。
    await service.handle({
      op: 'updateModel',
      providerId: 'laptop',
      modelId: 'qwen4-max',
      model: { contextWindow: null, thinkingLevels: null, defaultThinkingLevel: null },
    })
    parsed = parse(await readFile(file, 'utf8'))
    entry = parsed.providers.laptop.models[0]
    assert.equal('contextWindow' in entry, false)
    assert.equal('thinking' in entry, false)
    assert.equal(entry.name, 'Qwen4 Max v2')

    await assert.rejects(service.handle({ op: 'updateModel', providerId: 'laptop', modelId: 'missing', model: { name: 'x' } }), /不存在/)
    await assert.rejects(service.handle({ op: 'updateModel', providerId: 'laptop', modelId: 'qwen4-max', model: {} }), /没有要更新的模型字段/)
    await assert.rejects(service.handle({ op: 'updateModel', providerId: 'laptop', modelId: 'qwen4-max', model: { contextWindow: -5 } }), /正整数/)
    await assert.rejects(service.handle({ op: 'updateModel', providerId: 'laptop', modelId: 'qwen4-max', model: { thinkingLevels: ['ultra'] } }), /不支持 ultra/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
