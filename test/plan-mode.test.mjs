import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendAdapter } from '../lib/types/host/backend/adapter.js'
import { BackendRegistry, BackendSessionStore } from '../lib/types/host/backend/registry.js'

/**
 * plan 模式相关回归：
 * - OMP 的 `/plan` 是 TUI-only 命令，RPC 文本模式不认，下发会被当普通提示词发给模型；
 * - 因此适配器改为用提示段落告知后端，不再调用后端的 setPlanMode。
 */
function createHarness ({ planActive = false } = {}) {
  const seen = { prompts: [], planModeCalls: [] }
  const agent = {
    id: 'session-1',
    session: {
      id: 'session-1',
      header: { cwd: 'D:/workspace' },
      deriveMessages: () => [],
    },
  }
  const provider = {
    id: 'omp',
    async listModels() { return [] },
    async createSession(options) { return { id: 'omp-1', backend: 'omp', model: options.model ?? '', planMode: false } },
    async resumeSession() { throw new Error('unused') },
    async * prompt(input) {
      seen.prompts.push(input.text)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'complete', stopReason: 'completed' }
    },
    async cancel() {},
    async setModel() {},
    async setThinking() {},
    async setPlanMode(enabled) { seen.planModeCalls.push(enabled) },
    async handlePermission() { return { kind: 'allow', scope: 'once' } },
    async getUsage() { return undefined },
    async getContextUsage() { return undefined },
    async dispose() {},
  }
  const listeners = new Map()
  const ctx = {
    on(name, fn) { const list = listeners.get(name) ?? []; list.push(fn); listeners.set(name, list); return () => {} },
    get(name) {
      if (name === 'agents') return { get: () => agent, list: () => [agent] }
      // DSH 契约：active = 已生效状态；pending = 待生效选择（存在时优先）。
      if (name === 'planMode') return { get: () => ({ active: planActive }) }
      return undefined
    },
    logger: { warn() {}, info() {}, error() {} },
    emit() {},
  }
  const registry = new BackendRegistry({})
  registry.register({ id: 'omp', create: () => provider })
  return { ctx, registry, provider, agent, seen }
}

const userTurn = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '干活' }] }]

async function runStream (harness, dir) {
  const adapter = new BackendAdapter(harness.ctx, harness.registry, new BackendSessionStore(join(dir, 'sessions.json')), {})
  for await (const _chunk of adapter.stream({
    provider: 'tianque-omp', model: 'laptop/qwen', sessionId: 'session-1',
    messages: userTurn,
  })) { /* drain */ }
}

test('plan mode active: backend prompt carries a plan notice, no slash command is sent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plan-test-'))
  try {
    const harness = createHarness({ planActive: true })
    await runStream(harness, dir)
    assert.equal(harness.seen.prompts.length, 1)
    assert.ok(harness.seen.prompts[0].includes('Plan mode is active'), 'plan notice must reach the backend prompt')
    // 适配器仍统一调用 setPlanMode（ACP 后端需要它）；OMP 侧实现为空操作，
    // 不再把 `/plan` 当提示词发给模型。
    assert.deepEqual(harness.seen.planModeCalls, [true])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('plan mode inactive: no plan notice in the prompt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plan-test-'))
  try {
    const harness = createHarness({ planActive: false })
    await runStream(harness, dir)
    assert.equal(harness.seen.prompts.length, 1)
    assert.ok(!harness.seen.prompts[0].includes('Plan mode is active'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
