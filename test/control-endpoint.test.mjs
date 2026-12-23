import test from 'node:test'
import { request as httpRequest } from 'node:http'
import assert from 'node:assert/strict'
import { isAllowedOrigin, isMutatingRequest, ControlService } from '../lib/types/host/control.js'

/**
 * 控制端点的边界。
 *
 * 端点没有凭据（client 与 host 之间的唯一通道，且宿主无法在运行时写自己的配置，
 * 因此分发不了共享密钥）。安全边界靠三层：来源收敛到 DSH 自己的页面、
 * 强制客户端自定义头（触发浏览器预检）、Host 头指向本监听端口（挡 DNS rebinding）。
 */

test('the desktop shell origins are always trusted', () => {
  assert.equal(isAllowedOrigin('tauri://localhost', []), true)
  assert.equal(isAllowedOrigin('http://tauri.localhost', []), true)
  assert.equal(isAllowedOrigin('tauri://localhost', ['http://127.0.0.1:3080']), true)
})

test('without a host origin every loopback port is trusted (old hosts)', () => {
  assert.equal(isAllowedOrigin('http://127.0.0.1:5173', []), true)
  assert.equal(isAllowedOrigin('http://localhost:5173', []), true)
  assert.equal(isAllowedOrigin('https://evil.example.com', []), false)
  assert.equal(isAllowedOrigin('http://192.0.2.10:3000', []), false)
})

test('a known host origin narrows the allowlist to that page', () => {
  const host = ['http://127.0.0.1:3080']
  assert.equal(isAllowedOrigin('http://127.0.0.1:3080', host), true)
  assert.equal(isAllowedOrigin('http://localhost:3080', host), true, 'the loopback alias of the same port is trusted')
  assert.equal(isAllowedOrigin('http://localhost:5173', host), false, 'another local page is not trusted')
  assert.equal(isAllowedOrigin('http://127.0.0.1:5173', host), false)
  assert.equal(isAllowedOrigin('https://evil.example.com', host), false)
})

test('requests without an Origin are not browser cross-site requests', () => {
  assert.equal(isAllowedOrigin(undefined, ['http://127.0.0.1:3080']), true)
})

test('write operations are recognised', () => {
  assert.equal(isMutatingRequest({ id: '1', action: 'status' }), false)
  assert.equal(isMutatingRequest({ id: '1', action: 'sessions', args: { backend: 'omp' } }), false)
  assert.equal(isMutatingRequest({ id: '1', action: 'ompConfig', args: { ompConfig: { op: 'list' } } }), false)
  assert.equal(isMutatingRequest({ id: '1', action: 'ompProviders', args: { ompProviders: { op: 'upstream' } } }), false)
  assert.equal(isMutatingRequest({ id: '1', action: 'update', args: { backend: 'omp' } }), true)
  assert.equal(isMutatingRequest({ id: '1', action: 'ompConfig', args: { ompConfig: { op: 'set' } } }), true)
  assert.equal(isMutatingRequest({ id: '1', action: 'ompProviders', args: { ompProviders: { op: 'setField' } } }), true)
  assert.equal(isMutatingRequest({ id: '1', action: 'ompProviders', args: { ompProviders: { op: 'updateModel' } } }), true)
  assert.equal(isMutatingRequest({ id: '1', action: 'ompMemory', args: { ompMemory: { op: 'list' } } }), false)
  assert.equal(isMutatingRequest({ id: '1', action: 'ompMemory', args: { ompMemory: { op: 'delete', id: 'm1' } } }), true)
})

// ---- 端点行为 ----

const logger = { info () {}, warn () {}, error () {} }

function makeService (hostOrigins) {
  return new ControlService({
    ctx: { logger },
    store: { get: () => undefined },
    catalog: { list: async () => ({ backend: 'omp', sessions: [] }) },
    ompConfig: { handle: async args => ({ op: args.op }) },
    ompProviders: { handle: async args => ({ op: args.op }) },
    diagnostics: async () => ({ filename: 'd.json', json: '{}' }),
    backends: () => [],
    conflicts: () => [],
    activeSessions: () => 0,
    ...(hostOrigins === undefined ? {} : { hostOrigins: () => hostOrigins }),
  })
}

async function withService (hostOrigins, run) {
  const service = makeService(hostOrigins)
  try {
    await service.start()
    const port = service.boundPort
    assert.ok(port > 0, 'control endpoint is listening')
    await run(port)
  } finally {
    service.dispose()
  }
}

const post = (port, { origin, host, header } = {}) => fetch(`http://127.0.0.1:${port}/control`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    ...(origin === undefined ? {} : { Origin: origin }),
    ...(host === undefined ? {} : { Host: host }),
    ...(header === undefined ? {} : { 'X-Dsh-Bridge': header }),
  },
  body: JSON.stringify({ id: '1', action: 'conflicts' }),
})

test('a request without the client header is refused', async () => {
  await withService(['http://127.0.0.1:3080'], async port => {
    const response = await post(port, { origin: 'http://127.0.0.1:3080' })
    assert.equal(response.status, 403)
    const body = await response.json()
    assert.equal(body.error, 'client header missing')
  })
})

test('a request from another local page is refused', async () => {
  await withService(['http://127.0.0.1:3080'], async port => {
    const response = await post(port, { origin: 'http://localhost:5173', header: '1' })
    assert.equal(response.status, 403)
    const body = await response.json()
    assert.equal(body.error, 'origin not allowed')
  })
})

test('a request with a foreign Host header is refused', async () => {
  await withService(['http://127.0.0.1:3080'], async port => {
    // fetch 不允许改 Host 头（受限头名），这里用原始 http 客户端发。
    const status = await new Promise((resolve, reject) => {
      const request = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/control',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Host': 'evil.example.com',
          'X-Dsh-Bridge': '1',
          'Content-Length': String(Buffer.byteLength(JSON.stringify({ id: '1', action: 'conflicts' }))),
        },
      }, response => {
        response.resume()
        response.on('end', () => resolve(response.statusCode ?? 0))
      })
      request.on('error', reject)
      request.end(JSON.stringify({ id: '1', action: 'conflicts' }))
    })
    assert.equal(status, 403)
  })
})

test('the preflight answers with the client header allowed', async () => {
  await withService(['http://127.0.0.1:3080'], async port => {
    const response = await fetch(`http://127.0.0.1:${port}/control`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:3080', 'Access-Control-Request-Headers': 'content-type, x-dsh-bridge' },
    })
    assert.equal(response.status, 204)
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3080')
    assert.match(response.headers.get('access-control-allow-headers') ?? '', /x-dsh-bridge/i)
  })
})

test('a well formed request is answered', async () => {
  await withService(['http://127.0.0.1:3080'], async port => {
    const response = await post(port, { origin: 'http://127.0.0.1:3080', header: '1' })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
  })
})

// ---- 连接自检（probe） ----

test('probe reports backend connectivity and requires a backend argument', async () => {
  const service = new ControlService({
    ctx: { logger },
    store: { get: () => undefined },
    catalog: { list: async () => ({ backend: 'codex', sessions: [] }) },
    ompConfig: { handle: async args => ({ op: args.op }) },
    ompProviders: { handle: async args => ({ op: args.op }) },
    diagnostics: async () => ({ filename: 'd.json', json: '{}' }),
    backends: () => [],
    conflicts: () => [],
    activeSessions: () => 0,
    probe: async backend => ({ backend, ok: backend === 'codex', models: backend === 'codex' ? 3 : 0, elapsedMs: 12, ...(backend === 'codex' ? {} : { error: 'not registered' }) }),
  })
  try {
    await service.start()
    const port = service.boundPort
    const call = async body => {
      const response = await fetch(`http://127.0.0.1:${port}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Dsh-Bridge': '1' },
        body: JSON.stringify(body),
      })
      return await response.json()
    }
    const ok = await call({ id: '1', action: 'probe', args: { backend: 'codex' } })
    assert.equal(ok.ok, true)
    assert.equal(ok.data.ok, true)
    assert.equal(ok.data.models, 3)
    const missing = await call({ id: '2', action: 'probe', args: {} })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /backend/)
    // 自检不是写操作：不触发写锁 / 活动会话守卫。
    assert.equal(isMutatingRequest({ id: '3', action: 'probe', args: { backend: 'codex' } }), false)
  } finally {
    service.dispose()
  }
})
