import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = join(import.meta.dirname, '..')

/**
 * 发布完整性回归：npm pack 的内容必须带上运行所需的全部产物，且版本与 manifest 一致。
 * 用 --dry-run --ignore-scripts --json：不真正落盘 tgz，也不触发 prepack（否则
 * prepack → check → 本测试 → pack 会无限递归）。
 */
test('packaged tarball carries runtime artifacts and matches the manifest version', async () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const { stdout } = await run('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
    shell: true,
    cwd: root,
    env: { ...process.env, npm_config_cache: join(root, '.build', 'npm-cache') },
    maxBuffer: 32 * 1024 * 1024,
  })
  const [entry] = JSON.parse(stdout)
  assert.equal(entry.name, manifest.name)
  assert.equal(entry.version, manifest.version)
  const files = new Set(entry.files.map(file => file.path))
  for (const required of [
    'lib/index.js',
    'lib/client.js',
    'cordis.patch.yml',
    'locale/zh.json',
    'locale/en.json',
    'package.json',
    'CHANGELOG.md',
    'README.md',
    'README.zh.md',
  ]) {
    assert.ok(files.has(required), `tarball missing ${required}`)
  }
  // 开发期脚本 / 测试 / 本机备份不得进包
  for (const forbidden of ['scripts/selftest-codex-backend.mjs', 'test/backend-config.test.mjs', '.build/full/package.json']) {
    assert.equal(files.has(forbidden), false, `tarball must not ship ${forbidden}`)
  }
  // 客户端 bundle 必须带构建期注入的版本，而不是占位符
  const client = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  assert.ok(client.includes(`__PLUGIN_VERSION__ = "${manifest.version}"`), 'client bundle version injection missing')
})
