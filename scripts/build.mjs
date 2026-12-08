import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

await mkdir('lib', { recursive: true })

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external: [
    '@deepseek-ai/*',
    '@agentclientprotocol/sdk',
    'yaml',
    'react',
    'react-dom',
  ],
})

const client = await build({
  entryPoints: ['src/client/index.tsx'],
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  write: false,
  target: 'chrome120',
  define: { __PLUGIN_VERSION__: JSON.stringify(pkg.version) },
  external: [
    '@deepseek-ai/*',
    'react',
    'react-dom',
    'react/jsx-runtime',
  ],
})

const body = client.outputFiles[0]?.text
if (body === undefined) throw new Error('client bundle produced no output')
await writeFile('lib/client.js', `window.__ModuleLoader__.load({ id: "dsh-tianque-backend-bridge", factory: (require) => {
var module = { exports: {} };
var exports = module.exports;
${body}
return module.exports;
} });
`)
