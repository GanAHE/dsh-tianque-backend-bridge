/**
 * 把 esbuild 产出的客户端 IIFE 包进宿主需要的 __ModuleLoader__ 外壳，并注入版本号。
 *
 * 这里只做文件读写，不 spawn 子进程：构建统一走 esbuild CLI（`npm run build`），
 * 这样在受限沙箱里也能跑完整个 `npm run check`。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const bundlePath = join(root, '.build', 'client.cjs')
if (!existsSync(bundlePath)) {
  console.error(`[build-client] 缺少 ${bundlePath}，先运行 npm run build:client:bundle`)
  process.exit(1)
}
const body = readFileSync(bundlePath, 'utf8')
const out = `window.__ModuleLoader__.load({ id: "dsh-tianque-backend-bridge", factory: (require) => {
var module = { exports: {} };
var exports = module.exports;
var __PLUGIN_VERSION__ = ${JSON.stringify(pkg.version)};
${body}
return module.exports;
} });
`
mkdirSync(join(root, 'lib'), { recursive: true })
writeFileSync(join(root, 'lib', 'client.js'), out)
console.log(`[build-client] lib/client.js ${out.length}B (version ${pkg.version})`)