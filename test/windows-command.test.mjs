import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveWindowsCommand } from '../lib/types/host/windows-command.js'

const skip = process.platform === 'win32' ? false : 'Windows command parsing test'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-windows-command-'))
  const shimDir = join(root, 'npm')
  await mkdir(shimDir, { recursive: true })
  return {
    root,
    shimDir,
    env: {
      PATH: shimDir,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: root,
    },
    async writeShim(name, text) {
      const file = join(shimDir, name)
      await writeFile(file, text, 'utf8')
      return file
    },
    async dispose() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('resolves a bun-generated omp shim through USERPROFILE', { skip }, async () => {
  const f = await fixture()
  try {
    await f.writeShim('omp.cmd', '@echo off\r\n"%USERPROFILE%\\.bun\\bin\\omp.exe" %*\r\n')
    const result = resolveWindowsCommand('omp', ['--version'], f.env, 'win32')
    assert.equal(result.command, join(f.root, '.bun', 'bin', 'omp.exe'))
    assert.deepEqual(result.args, ['--version'])
  } finally {
    await f.dispose()
  }
})

test('resolves a dp0 shim without an interpreter', { skip }, async () => {
  const f = await fixture()
  try {
    await f.writeShim('opencode.cmd', [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*',
      '',
    ].join('\r\n'))
    const result = resolveWindowsCommand('opencode', ['--x'], f.env, 'win32')
    assert.equal(result.command, join(f.shimDir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'))
    assert.deepEqual(result.args, ['--x'])
  } finally {
    await f.dispose()
  }
})

test('resolves a node shim beside the shim directory', { skip }, async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.shimDir, 'node.exe'), '', 'utf8')
    await f.writeShim('tool.cmd', '@node "%~dp0\\tool.js" %*\r\n')
    const result = resolveWindowsCommand('tool', ['--help'], f.env, 'win32')
    assert.equal(result.command, join(f.shimDir, 'node.exe'))
    assert.deepEqual(result.args, [join(f.shimDir, 'tool.js'), '--help'])
  } finally {
    await f.dispose()
  }
})
