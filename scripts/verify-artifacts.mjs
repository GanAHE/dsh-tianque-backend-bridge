/**
 * 发布产物校验：防止「源码改了、宿主还在加载旧 lib」这类问题（第一次会话报
 * `no context capacity` 就是它）。
 *
 * 校验三件事：
 * 1. 产物存在且包含当前功能的关键符号；
 * 2. 没有任何 src 文件比 host 产物新（产物陈旧）；
 * 3. 客户端 bundle 与 package 版本一致。
 */
import { readFileSync, statSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const failures = []

const readIfAny = path => {
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}

const host = readIfAny(join(root, 'lib', 'index.js'))
const client = readIfAny(join(root, 'lib', 'client.js'))
const types = readIfAny(join(root, 'lib', 'types', 'index.js'))

if (host === undefined) failures.push('lib/index.js 不存在（先 npm run build）')
else {
  const required = [
    'bridgeTeardownFailure',
    'discoverModelEfforts',
    'nearestEffort',
    'readOpenCodeContextWindows',
    'providerRetryPolicy',
  ]
  for (const symbol of required) {
    if (!host.includes(symbol)) failures.push(`lib/index.js 缺少 ${symbol}（产物不是当前源码构建的）`)
  }
  if (host.length < 200_000) failures.push(`lib/index.js 只有 ${host.length} 字节，疑似构建不完整`)
}

if (client === undefined) failures.push('lib/client.js 不存在（先 npm run build）')
else {
  if (!client.includes('__ModuleLoader__')) failures.push('lib/client.js 缺少 __ModuleLoader__ 外壳')
  if (!client.includes(pkg.version)) failures.push(`lib/client.js 未包含版本号 ${pkg.version}`)
}

if (types === undefined) failures.push('lib/types/index.js 不存在（tsc 未产出）')

// 产物陈旧检查：任何 src 文件比 host 产物新，说明构建没跑或跑了一半。
const hostTime = statSync(join(root, 'lib', 'index.js')).mtimeMs
const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else out.push(path)
  }
  return out
}
const stale = walk(join(root, 'src'))
  .filter(file => statSync(file).mtimeMs > hostTime)
  .map(file => file.slice(root.length + 1))
if (stale.length > 0) failures.push(`源码比 lib/index.js 新，请重新构建：${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ' …' : ''}`)

if (failures.length > 0) {
  console.error('[verify-artifacts] 失败：')
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log(`[verify-artifacts] ok  v${pkg.version}  host=${host.length}B client=${client.length}B`)
