import test from 'node:test'
import assert from 'node:assert/strict'
import { compareVersions, isValidPackageName, parseVersionOutput, updateCommandFor } from '../lib/types/host/tooling.js'

test('parses CLI version output shapes', () => {
  assert.equal(parseVersionOutput('omp/19.4.0'), '19.4.0')
  assert.equal(parseVersionOutput('opencode v2.4.1'), '2.4.1')
  assert.equal(parseVersionOutput('2.4.1'), '2.4.1')
  assert.equal(parseVersionOutput('no version here'), undefined)
})

test('compares semantic versions by numeric segments', () => {
  assert.equal(compareVersions('2.4.4', '2.4.1') > 0, true)
  assert.equal(compareVersions('2.4.1', '2.4.4') < 0, true)
  assert.equal(compareVersions('19.4.0', '19.4.0'), 0)
  assert.equal(compareVersions('1.0.0-beta', '1.0.0') < 0, true)
})

test('update commands are whitelist-built and reject injection', () => {
  assert.deepEqual(updateCommandFor('npm', '@opencode/cli'), ['npm', 'install', '-g', '@opencode/cli@latest'])
  assert.deepEqual(updateCommandFor('bun', 'omp'), ['bun', 'add', '-g', 'omp@latest'])
  assert.equal(updateCommandFor('npm', 'bad name; rm -rf /'), undefined)
  assert.equal(isValidPackageName('@scope/pkg.name_1'), true)
  assert.equal(isValidPackageName('pkg && evil'), false)
})

import { parseOmpSelfUpdateCheck } from '../lib/types/host/tooling.js'

test('parses omp update --check output (new version available)', () => {
  const parsed = parseOmpSelfUpdateCheck('Current version: 19.8.2\nNew version available: 19.8.4\n')
  assert.deepEqual(parsed, { current: '19.8.2', latest: '19.8.4' })
})

test('parses omp update --check output when already up to date', () => {
  const parsed = parseOmpSelfUpdateCheck('Current version: 19.8.4\n')
  assert.deepEqual(parsed, { current: '19.8.4' })
})

test('reports the first output line when check output carries no versions', () => {
  const parsed = parseOmpSelfUpdateCheck('Error: Unknown command update\n')
  assert.deepEqual(parsed, { error: 'Error: Unknown command update' })
})

// ---- 启动器版本推导（Codex 默认 npx -y pkg@ver） ----

import { isLauncherCommand, pinnedPackageVersion } from '../lib/types/host/tooling.js'

test('launcher commands are recognised across platforms and shims', () => {
  assert.equal(isLauncherCommand('npx'), true)
  assert.equal(isLauncherCommand('C:\\Users\\me\\AppData\\Roaming\\npm\\npx.cmd'), true)
  assert.equal(isLauncherCommand('/usr/local/bin/bunx'), true)
  assert.equal(isLauncherCommand('opencode'), false)
  assert.equal(isLauncherCommand('omp'), false)
})

test('pinned package version comes from launcher args, not from npm itself', () => {
  const pkg = '@agentclientprotocol/codex-acp'
  assert.equal(pinnedPackageVersion(['-y', `${pkg}@2.5.0`], pkg), '2.5.0')
  assert.equal(pinnedPackageVersion(['-y', `${pkg}@2.16.1`], pkg), '2.16.1')
  assert.equal(pinnedPackageVersion(['-y', `${pkg}@latest`], pkg), undefined)
  assert.equal(pinnedPackageVersion(['-y', pkg], pkg), undefined)
  assert.equal(pinnedPackageVersion(['-y', 'other-pkg@1.0.0'], pkg), undefined)
  assert.equal(pinnedPackageVersion(['-y', `${pkg}@2.5.0`], ''), undefined)
})
