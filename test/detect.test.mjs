import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectBackends } from '../lib/types/host/detect.js'
import { resolveWindowsCommand } from '../lib/types/host/windows-command.js'

const probeWith = versions => async command => {
  const version = versions[command]
  return version === undefined ? { error: 'not-found' } : { version, path: `/usr/bin/${command}` }
}

test('detect distinguishes Codex desktop, CLI and both, and reports login/config blockers', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-detect-'))
  try {
    const report = await detectBackends({
      codexHomeDir: home,
      probe: probeWith({ omp: '19.8.6', opencode: '2.4.1', codex: '0.179.0' }),
      desktopRoots: () => ['C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__abc\\app'],
      scanNpmGlobal: false,
    })
    const codex = report.backends.find(entry => entry.id === 'codex')
    assert.equal(codex.kind, 'both')
    assert.equal(codex.version, '0.179.0')
    assert.equal(codex.usable, false)
    assert.ok(codex.blockers.some(blocker => blocker.includes('未登录')))
    // Windows 下必须展开成可直接 spawn 的 .exe；裸 npx 会让宿主 ENOENT 崩溃。
    const expected = resolveWindowsCommand('npx', ['-y', '@agentclientprotocol/codex-acp@2.16.1'])
    assert.equal(codex.suggested.command, expected.command)
    assert.deepEqual(codex.suggested.args, expected.args)
    assert.equal(codex.suggested.homeDir, home)

    await writeFile(join(home, 'auth.json'), '{}')
    const loggedIn = await detectBackends({
      codexHomeDir: home,
      probe: probeWith({ codex: '0.179.0' }),
      desktopRoots: () => [],
      scanNpmGlobal: false,
    })
    const cliOnly = loggedIn.backends.find(entry => entry.id === 'codex')
    assert.equal(cliOnly.kind, 'cli')
    assert.equal(cliOnly.usable, true)
    assert.deepEqual(cliOnly.blockers, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('detect flags a missing model catalog as a blocker even when logged in', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-detect-catalog-'))
  try {
    await writeFile(join(home, 'auth.json'), '{}')
    await writeFile(join(home, 'config.toml'), 'model_provider = "custom"\nmodel_catalog_json = "model-catalogs/missing.json"\n\n[model_providers.custom]\nbase_url = "http://127.0.0.1:15721/v1"\n')
    const report = await detectBackends({ codexHomeDir: home, probe: probeWith({ codex: '0.179.0' }), desktopRoots: () => [], scanNpmGlobal: false })
    const codex = report.backends.find(entry => entry.id === 'codex')
    assert.equal(codex.usable, false)
    assert.ok(codex.blockers.some(blocker => blocker.includes('model_catalog_json')))
    assert.equal(codex.config.baseUrl, 'http://127.0.0.1:15721/v1')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('detect reports not-installed backends with actionable blockers and no suggestion', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-detect-none-'))
  try {
    const report = await detectBackends({ codexHomeDir: home, probe: async () => ({ error: 'not-found' }), desktopRoots: () => [], scanNpmGlobal: false })
    for (const entry of report.backends) {
      assert.equal(entry.installed, false)
      assert.equal(entry.usable, false)
      assert.equal(entry.suggested, undefined)
      assert.ok(entry.blockers.length > 0)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
