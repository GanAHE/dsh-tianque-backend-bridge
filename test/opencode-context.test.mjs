import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  collectOpenCodeContextWindows,
  readOpenCodeContextWindows,
} from '../lib/types/host/backends/opencode-context.js'

const providerTable = {
  laptop: {
    models: {
      'deepseek-v4.1-flash-1017': { name: 'x', limit: { context: 262144, output: 262144 } },
      broken: { name: 'y' },
      zero: { limit: { context: 0 } },
      text: { limit: { context: 'big' } },
    },
  },
  untouched: [{ limit: { context: 1 } }],
}

test('collector turns provider/model limit.context into flat window table', () => {
  const windows = {}
  collectOpenCodeContextWindows(providerTable, windows)
  assert.deepEqual(windows, { 'laptop/deepseek-v4.1-flash-1017': 262144 })
})

test('collector ignores non-object documents and malformed entries', () => {
  const windows = {}
  for (const document of [null, undefined, 'x', 42, [], {}]) {
    collectOpenCodeContextWindows(document, windows)
  }
  assert.deepEqual(windows, {})
})

test('reader merges the models.dev cache and lets the opencode config win', () => {
  const root = mkdtempSync(join(tmpdir(), 'opencode-context-'))
  const cache = join(root, 'cache')
  const config = join(root, 'config')
  mkdirSync(join(cache, 'opencode'), { recursive: true })
  mkdirSync(join(config, 'opencode'), { recursive: true })
  writeFileSync(join(cache, 'opencode', 'models.json'), JSON.stringify({
    laptop: { models: { 'deepseek-v4.1-flash-1017': { limit: { context: 111 } }, 'only-cache': { limit: { context: 222 } } } },
  }))
  writeFileSync(join(config, 'opencode', 'opencode.json'), JSON.stringify({
    provider: { laptop: { models: { 'deepseek-v4.1-flash-1017': { limit: { context: 262144 } } } } },
  }))
  const windows = readOpenCodeContextWindows({ XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: config })
  assert.equal(windows['laptop/deepseek-v4.1-flash-1017'], 262144)
  assert.equal(windows['laptop/only-cache'], 222)
})

test('reader honours OPENCODE_CONFIG over the default config location', () => {
  const root = mkdtempSync(join(tmpdir(), 'opencode-context-'))
  const cache = join(root, 'cache')
  const config = join(root, 'config')
  const override = join(root, 'custom.json')
  mkdirSync(join(cache, 'opencode'), { recursive: true })
  mkdirSync(join(config, 'opencode'), { recursive: true })
  writeFileSync(join(config, 'opencode', 'opencode.json'), JSON.stringify({
    provider: { laptop: { models: { m: { limit: { context: 10 } } } } },
  }))
  writeFileSync(override, '{ not json')
  const windows = readOpenCodeContextWindows({ XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: config, OPENCODE_CONFIG: override })
  assert.equal(windows['laptop/m'], 10)
})

test('reader returns an empty table when nothing is configured', () => {
  const root = mkdtempSync(join(tmpdir(), 'opencode-context-'))
  const windows = readOpenCodeContextWindows({
    XDG_CACHE_HOME: join(root, 'missing-cache'),
    XDG_CONFIG_HOME: join(root, 'missing-config'),
  })
  assert.deepEqual(windows, {})
})