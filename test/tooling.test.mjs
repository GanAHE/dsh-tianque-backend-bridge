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
