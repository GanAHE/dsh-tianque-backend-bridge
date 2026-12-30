import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { linkifyFilePaths } from '../lib/types/host/backend/linkify.js'
import { BackendStreamTranslator } from '../lib/types/host/backend/event-translator.js'

/** 在临时目录里建一个真实文件，回调用正斜杠形式的路径。 */
function withFile(name, run) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-linkify-'))
  const file = join(dir, name)
  writeFileSync(file, 'x')
  try {
    run(file.replace(/\\/g, '/'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('existing absolute path becomes a clickable markdown link', () => {
  withFile('report.html', (path) => {
    const result = linkifyFilePaths(`报告已生成：${path}，请查收。`)
    assert.equal(result, `报告已生成：[${path}](<${path}>)，请查收。`)
  })
})

test('backslash windows path is linked with normalized target', () => {
  withFile('data.csv', (path) => {
    const backslash = path.replace(/\//g, '\\')
    const result = linkifyFilePaths(`文件在 ${backslash} 。`)
    assert.equal(result, `文件在 [${path}](<${path}>) 。`)
  })
})

test('missing paths, url tails, dates and ratios stay untouched', () => {
  const text = 'see D:/Nope/missing.html, https://example.com/docs/guide, 2026/12/20, 12/30 and a/b'
  assert.equal(linkifyFilePaths(text), text)
})

test('fenced code, existing links and angle autolinks are preserved; whole-path inline code becomes a card link', () => {
  withFile('a.txt', (path) => {
    const text = [
      `inline \`${path}\` stays`,
      '```',
      path,
      '```',
      `already [报告](<${path}>)`,
      `auto <${path}>`,
      `bare ${path}`,
    ].join('\n')
    const result = linkifyFilePaths(text)
    assert.ok(result.includes(`inline [${path}](<${path}>) stays`), 'whole-path inline code becomes link')
    assert.ok(result.includes(`\`\`\`\n${path}\n\`\`\``), 'fenced code preserved')
    assert.ok(result.includes(`already [报告](<${path}>)`), 'existing markdown link preserved')
    assert.ok(result.includes(`auto <${path}>`), 'angle autolink preserved')
    assert.ok(result.includes(`bare [${path}](<${path}>)`), 'bare path linked')
  })
})

test('trailing punctuation stays outside the link', () => {
  withFile('b.txt', (path) => {
    const result = linkifyFilePaths(`文件在 ${path}. 完成。`)
    assert.equal(result, `文件在 [${path}](<${path}>). 完成。`)
  })
})

test('translator rewrites text block-end but leaves reasoning untouched', () => {
  withFile('c.txt', (path) => {
    const translator = new BackendStreamTranslator()
    const chunks = [
      ...translator.push({ type: 'reasoning-delta', text: `考虑 ${path}` }),
      ...translator.push({ type: 'text-delta', text: `结果 ${path}` }),
      ...translator.finalize(),
    ]
    const reasoningEnd = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    const textEnd = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
    assert.equal(reasoningEnd.block.text, `考虑 ${path}`)
    assert.equal(textEnd.block.text, `结果 [${path}](<${path}>)`)
  })
})
test('backticked whole-path inline code becomes a clickable link', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-linkify-code-'))
  const file = join(dir, 'genshin-summer-island.html')
  await writeFile(file, '<html></html>')
  try {
    const out = linkifyFilePaths(`场景文件： \`${file}\` （44KB）`)
    const normalized = file.replace(/\\/g, '/')
    assert.ok(out.includes(`[${normalized}](<${normalized}>)`), out)
    // 非路径行内代码与不存在的路径保持原样
    assert.equal(linkifyFilePaths('use `npm run check` now'), 'use `npm run check` now')
    assert.equal(linkifyFilePaths(`\`${join(dir, 'missing.html')}\``), `\`${join(dir, 'missing.html')}\``)
    // 围栏代码块里的路径不改写
    const fenced = '```\n' + file + '\n```'
    assert.equal(linkifyFilePaths(fenced), fenced)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('directory roots are not linkified as files', () => {
  assert.equal(linkifyFilePaths('片段 // 与 /\\ 不是文件'), '片段 // 与 /\\ 不是文件')
  assert.equal(linkifyFilePaths('根目录 C:/ 也不是文件'), '根目录 C:/ 也不是文件')
  withFile('real.txt', (path) => {
    assert.ok(linkifyFilePaths(`文件 ${path}`).includes(`[${path}](<${path}>)`))
  })
})
