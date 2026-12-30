/**
 * 发布门禁：部署前必须全绿，避免「单元测试全过但一部署就坏」。
 *
 * 用法：node scripts/release-gate.mjs [--live]
 *  - 默认：npm run check（类型+测试+构建+产物校验）+ 安装包内容/版本一致性。
 *  - --live：额外对真实后端做只读自检（OMP 模型目录、OpenCode/Codex 仅握手），
 *    不建会话、不发 prompt。Codex 受本机配置/网络阻塞时记 WARN（残留风险），不算门禁失败。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const live = process.argv.includes('--live')
const sessions = process.argv.includes('--sessions')
const results = []
const record = (name, status, detail = '') => {
  results.push({ name, status, detail })
  console.log(`${status.padEnd(4)} ${name}${detail === '' ? '' : `  ${detail}`}`)
}

const run = (command, args, timeoutMs) => new Promise(resolve => {
  const child = spawn(command, args, { cwd: root, shell: process.platform === 'win32', windowsHide: true })
  let out = ''
  const timer = setTimeout(() => { child.kill('SIGTERM'); resolve({ code: -1, out: `${out}\n[timeout]` }) }, timeoutMs)
  child.stdout?.on('data', c => { out += String(c) })
  child.stderr?.on('data', c => { out += String(c) })
  child.on('error', e => { clearTimeout(timer); resolve({ code: -1, out: e.message }) })
  child.on('exit', code => { clearTimeout(timer); resolve({ code, out }) })
})

const check = await run('npm', ['run', 'check'], 600_000)
record('npm run check', check.code === 0 ? 'PASS' : 'FAIL', check.code === 0 ? '' : check.out.split(/\r?\n/).slice(-6).join(' | '))

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const tgz = join(root, `${manifest.name}-${manifest.version}.tgz`)
if (!existsSync(tgz)) {
  record('packaged tarball', 'FAIL', `missing ${tgz}; run npm pack`)
} else {
  const listing = await run('tar', ['-tzf', tgz], 60_000)
  const files = listing.out.split(/\r?\n/)
  const required = ['package/lib/index.js', 'package/lib/client.js', 'package/cordis.patch.yml', 'package/locale/zh.json', 'package/package.json']
  const missing = required.filter(file => !files.includes(file))
  const client = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  const versionOk = client.includes(`__PLUGIN_VERSION__ = "${manifest.version}"`)
  record('packaged tarball', missing.length === 0 && versionOk ? 'PASS' : 'FAIL', missing.join(',') || (versionOk ? '' : 'client version injection missing'))
}

if (live) {
  const { OmpBackendProvider } = await import('../lib/types/host/backends/omp-provider.js')
  const { AcpBackendProvider } = await import('../lib/types/host/backends/acp-provider.js')
  const { resolveOpenCodeCommand } = await import('../lib/types/host/detect.js')
  const omp = new OmpBackendProvider({ command: 'omp', cwd: root })
  try {
    const models = await omp.listModels()
    const bad = models.filter(model => model.reasoning !== undefined && model.reasoning.efforts.length === 0)
    record('live OMP model catalog', models.length > 0 && bad.length === 0 ? 'PASS' : 'FAIL', `${models.length} models`)
  } catch (error) {
    record('live OMP model catalog', 'FAIL', error.message)
  } finally { await omp.dispose().catch(() => undefined) }

  const oc = new AcpBackendProvider({ id: 'opencode', command: resolveOpenCodeCommand('opencode'), cwd: root })
  try {
    const handshake = await oc.probeConnection()
    record('live OpenCode handshake', 'PASS', handshake.detail)
  } catch (error) {
    record('live OpenCode handshake', 'FAIL', error.message)
  } finally { await oc.dispose().catch(() => undefined) }

  const cx = new AcpBackendProvider({
    id: 'codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@2.16.1'], cwd: root, protocol: 'v2',
    configIds: { model: 'model', effort: 'reasoning_effort', mode: 'mode' },
  })
  try {
    const handshake = await cx.probeConnection()
    record('live Codex handshake', 'PASS', handshake.detail)
  } catch (error) {
    record('live Codex handshake', 'WARN', `env-blocked: ${error.message}`)
  } finally { await cx.dispose().catch(() => undefined) }
}

if (sessions) {
  const audit = await run('node', ['scripts/audit-session-logs.mjs'], 300_000)
  record('session log safety audit', audit.code === 0 ? 'PASS' : 'FAIL', audit.out.split(/\r?\n/).filter(Boolean).slice(0, 3).join(' | '))
}

const failed = results.filter(entry => entry.status === 'FAIL')
console.log(`\n${results.length - failed.length}/${results.length} gate checks passed${live ? '' : ' (use --live for real-backend handshakes)'}${sessions ? '' : '; --sessions audits stored session logs'}`)
process.exit(failed.length === 0 ? 0 : 1)
