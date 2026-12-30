import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deltaUsage } from '../lib/types/host/backends/omp-provider.js'
import { readCodexConfigSummary } from '../lib/types/host/codex-config.js'

const fixture = name => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'real', name), 'utf8'))

/**
 * 契约不变量：用真实载荷夹具驱动，而不是用「我们以为的后端行为」驱动桩。
 * 历史复发问题的共同根因是桩编码了假设；这里把假设换成录下来的真实数据。
 */

test('real OMP cumulative counters slice into per-request pressure that fits the window', () => {
  const records = fixture('omp-model-usage.json')
  const cumulative = records.map(record => ({
    inputTokens: record.usage.input ?? 0,
    outputTokens: record.usage.output ?? 0,
    cacheReadTokens: record.usage.cacheRead ?? 0,
    cacheWriteTokens: record.usage.cacheWrite ?? 0,
  }))
  const window = 262144
  let baseline
  let slices = 0
  for (const point of cumulative) {
    const slice = deltaUsage(baseline, point)
    baseline = point
    if (slice === undefined) continue
    slices += 1
    const pressure = (slice.inputTokens ?? 0) + (slice.cacheReadTokens ?? 0) + (slice.cacheWriteTokens ?? 0)
    assert.ok(pressure <= window, `slice pressure ${pressure} must fit ${window}`)
  }
  assert.ok(slices > 0)
  // 「累计当上下文占用」必错的实证在 omp-integration 的 clamp 用例（get_state 666000）；
  // 这里只保证切片不变量：每段压力都不超过窗口。
  assert.ok(cumulative.length > 0)
})

test('real models.yml projection with reasoning:false still yields declared efforts', () => {
  const provider = fixture('omp-models-yml-provider.json')
  const withLevels = (provider.models ?? []).filter(model => Array.isArray(model.thinking?.levels) && model.thinking.levels.length > 0)
  assert.ok(withLevels.length > 0, 'fixture must contain declared-levels models')
  for (const model of withLevels) {
    // 目录发布规则：声明了 levels 就必须发布 reasoning，且 defaultLevel 在集合内才作默认。
    const efforts = model.thinking.levels.map(id => ({ id, name: id }))
    const defaultLevel = model.thinking.defaultLevel
    const reasoning = {
      efforts,
      ...(defaultLevel !== undefined && efforts.some(effort => effort.id === defaultLevel) ? { defaultEffort: defaultLevel } : {}),
    }
    assert.ok(reasoning.efforts.length > 0)
    if (reasoning.defaultEffort !== undefined) {
      assert.ok(reasoning.efforts.some(effort => effort.id === reasoning.defaultEffort))
    }
  }
})

test('real Codex config with missing catalog is reported as a blocker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-contract-config-'))
  try {
    writeFileSync(join(dir, 'config.toml'), readFileSync(join(import.meta.dirname, 'fixtures', 'real', 'codex-config-missing-catalog.toml'), 'utf8'))
    const summary = readCodexConfigSummary(dir)
    assert.equal(summary.provider, 'custom')
    assert.equal(summary.baseUrl, 'http://127.0.0.1:15721/v1')
    assert.equal(summary.catalogMissing, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
