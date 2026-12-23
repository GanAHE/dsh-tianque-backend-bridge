import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatCodexConfigSummary, readCodexConfigSummary } from '../lib/types/host/codex-config.js'

test('codex config summary exposes custom upstream and missing catalog', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-config-'))
  try {
    await writeFile(join(home, 'config.toml'), [
      'model = "deepseek-flash"',
      'model_provider = "custom"',
      'model_catalog_json = "model-catalogs/missing.json"',
      '',
      '[model_providers.custom]',
      'name = "custom"',
      'base_url = "http://127.0.0.1:15721/v1"',
      'wire_api = "responses"',
      '',
    ].join('\n'))
    const summary = readCodexConfigSummary(home)
    assert.equal(summary.provider, 'custom')
    assert.equal(summary.baseUrl, 'http://127.0.0.1:15721/v1')
    assert.equal(summary.model, 'deepseek-flash')
    assert.equal(summary.catalogMissing, true)
    const text = formatCodexConfigSummary(summary)
    assert.ok(text.includes('base_url=http://127.0.0.1:15721/v1'))
    assert.ok(text.includes('缺失'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('codex config summary marks an existing catalog as present', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-config-ok-'))
  try {
    await mkdir(join(home, 'model-catalogs'))
    await writeFile(join(home, 'model-catalogs', 'c.json'), '[]')
    await writeFile(join(home, 'config.toml'), 'model_catalog_json = "model-catalogs/c.json"\n')
    const summary = readCodexConfigSummary(home)
    assert.equal(summary.catalogMissing, undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('missing config.toml yields no summary instead of throwing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-config-none-'))
  try {
    assert.equal(readCodexConfigSummary(home), undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
