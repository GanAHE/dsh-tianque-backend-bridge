import test from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../lib/types/index.js'

/** volatile 字段解析后是 ConfigRef（`.get()`），普通字段是值本身。 */
const parse = input => {
  const value = new Config(input)
  const section = name => {
    const raw = value[name]
    return raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw
  }
  return { omp: section('omp'), opencode: section('opencode'), codex: section('codex') }
}

/** 三个后端的默认配置：OMP / OpenCode 开箱可用，Codex 需要用户显式启用。 */
test('backend defaults keep OMP and OpenCode on and Codex opt-in', () => {
  const value = parse({})
  assert.equal(value.omp.enabled, true)
  assert.equal(value.opencode.enabled, true)
  assert.equal(value.codex.enabled, false)
})

test('Codex defaults launch the ACP adapter with a pinned version and an update mapping', () => {
  const value = parse({})
  assert.equal(value.codex.command, 'npx')
  assert.deepEqual(value.codex.args, ['-y', '@agentclientprotocol/codex-acp@2.16.1'])
  assert.equal(value.codex.update.package, '@agentclientprotocol/codex-acp')
  assert.equal(value.codex.update.manager, 'npm')
  assert.deepEqual(value.codex.contextWindows, {})
  assert.equal(value.codex.homeDir, '')
})

test('Codex configuration accepts custom command, args, directories and context windows', () => {
  const value = parse({
    codex: {
      enabled: true,
      command: 'codex-acp',
      args: ['--stdio'],
      cwd: 'D:\\Code\\Demo',
      homeDir: 'D:\\codex-home',
      contextWindows: { 'gpt-5-codex': 400000 },
      update: { manager: 'bun', package: '@agentclientprotocol/codex-acp' },
    },
  })
  assert.equal(value.codex.enabled, true)
  assert.equal(value.codex.command, 'codex-acp')
  assert.deepEqual(value.codex.args, ['--stdio'])
  assert.equal(value.codex.cwd, 'D:\\Code\\Demo')
  assert.equal(value.codex.homeDir, 'D:\\codex-home')
  assert.deepEqual(value.codex.contextWindows, { 'gpt-5-codex': 400000 })
  assert.equal(value.codex.update.manager, 'bun')
})

test('OpenCode context windows stay configurable for compaction budgets', () => {
  const value = parse({ opencode: { contextWindows: { 'laptop/qwen': 262144 } } })
  assert.deepEqual(value.opencode.contextWindows, { 'laptop/qwen': 262144 })
})
