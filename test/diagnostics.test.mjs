import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDiagnostics,
  diagnosticsFilename,
  recentEvents,
  recordEvent,
  redactSecrets,
  resetEvents,
} from '../lib/types/host/diagnostics.js'

test('diagnostics export redacts credentials at any depth', () => {
  const redacted = redactSecrets({
    opencode: { command: 'opencode', apiKey: 'test-key-value', options: { token: 't', nested: [{ secret: 's' }] } },
    list: [{ password: 'p' }],
    plain: 'kept',
  })
  assert.deepEqual(redacted, {
    opencode: { command: 'opencode', apiKey: '***', options: { token: '***', nested: [{ secret: '***' }] } },
    list: [{ password: '***' }],
    plain: 'kept',
  })
})

test('event ring keeps only the most recent entries', () => {
  resetEvents()
  for (let index = 0; index < 450; index++) recordEvent('test', `line ${index}`)
  const events = recentEvents()
  assert.equal(events.length, 400)
  assert.match(events[0], /line 50$/)
  assert.match(events.at(-1), /line 449$/)
})

test('diagnostics bundle carries the sections a maintainer needs', () => {
  resetEvents()
  recordEvent('acp', 'effort max -> nearest high for laptop/deepseek-v4.1-flash-1017')
  const now = new Date('2026-12-08T15:00:00.000Z')
  const result = buildDiagnostics({
    version: '0.0.8',
    conflicts: [],
    activeSessions: 1,
    settings: { opencode: { enabled: true, command: 'opencode', apiKey: 'sk-x' } },
    backends: [{ id: 'opencode', enabled: true, command: 'opencode' }],
    models: [{ backend: 'opencode', id: 'laptop/deepseek-v4.1-flash-1017', contextWindow: 262144, efforts: ['low', 'medium', 'high', 'default'] }],
    sessions: [{ dshSessionId: 'session-1', backend: 'opencode', backendSessionId: 'ses_1', model: 'laptop/x' }],
    debugLogTail: 'tail line',
  }, now)

  assert.equal(result.filename, 'dsh-tianque-backend-bridge-diagnostics-2026-12-08T15-00-00-000Z.json')
  const payload = JSON.parse(result.json)
  assert.equal(payload.schema, 'dsh-tianque-backend-bridge/diagnostics@1')
  assert.equal(payload.plugin.version, '0.0.8')
  assert.equal(payload.settings.opencode.apiKey, '***')
  assert.equal(payload.settings.opencode.command, 'opencode')
  assert.deepEqual(payload.models[0].efforts, ['low', 'medium', 'high', 'default'])
  assert.equal(payload.activeSessions, 1)
  assert.ok(payload.events.some(line => line.includes('nearest high')))
  assert.equal(payload.debugLogTail, 'tail line')
  assert.equal(payload.runtime.node, process.version)
})

test('filename is stable for a fixed timestamp', () => {
  const now = new Date('2026-01-02T03:04:05.678Z')
  assert.equal(diagnosticsFilename(now), 'dsh-tianque-backend-bridge-diagnostics-2026-01-02T03-04-05-678Z.json')
})