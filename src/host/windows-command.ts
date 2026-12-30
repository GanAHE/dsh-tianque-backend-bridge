import { readFileSync, statSync } from 'node:fs'
import { win32 } from 'node:path'

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'
const EXECUTABLE_EXTENSIONS = new Set(['.exe', '.com'])
const BATCH_EXTENSIONS = new Set(['.cmd', '.bat'])
const EXE = '.exe'
const DEFAULT_INTERPRETER = 'node'
const MAX_SHIM_DEPTH = 4
const NPM_PROG = '%_prog%'
const SHIM_LAUNCH = /(?:("[^"]*"|[^\s"]+)[ \t]+)?"%~?dp0%?\\([^"]*)"[ \t]+%\*/g
const NPM_PROG_VALUE = /SET "_prog=([^"]+)"/g
const VARIABLE_LAUNCH = /^[ \t]*"%(\w+)%"[ \t]+"%(\w+)%"[ \t]+%\*/gm
const DP0_PREFIX = /^%(?:~dp0|dp0%)\\/i

export interface WindowsCommand {
  command: string
  args: string[]
}

interface Lookup {
  path?: string
  pathExt?: string
  env?: NodeJS.ProcessEnv
  files: {
    isFile(path: string): boolean
    read(path: string): string | undefined
  }
}

const unquote = (text: string): string => text.replace(/^"(.*)"$/, '$1')

function extensions(pathExt: string | undefined): string[] {
  return (pathExt ?? DEFAULT_PATHEXT)
    .split(';')
    .map(ext => ext.trim().toLowerCase())
    .filter(ext => ext.startsWith('.'))
}

function searchDirs(name: string, path: string | undefined): string[] {
  if (win32.basename(name) !== name) return ['']
  return (path ?? '')
    .split(';')
    .map(dir => unquote(dir.trim()))
    .filter(dir => dir !== '')
}

function locate(name: string, options: Lookup): string | undefined {
  const exts = extensions(options.pathExt)
  const named = exts.includes(win32.extname(name).toLowerCase())
  const candidates = named ? [name] : exts.map(ext => `${name}${ext}`)
  for (const dir of searchDirs(name, options.path)) {
    const found = candidates.map(file => win32.join(dir, file)).find(file => options.files.isFile(file))
    if (found !== undefined) return found
  }
  return undefined
}

function readLaunch(shim: string): { interpreter?: string; target: string } | undefined {
  const [last] = [...shim.matchAll(SHIM_LAUNCH)].slice(-1)
  const target = last?.[2]
  if (last === undefined || target === undefined) return undefined
  const interpreter = last[1] === undefined ? undefined : unquote(last[1]).replace(/^@/, '')
  if (interpreter?.toLowerCase() !== NPM_PROG) return { interpreter, target }
  const fallback = [...shim.matchAll(NPM_PROG_VALUE)]
    .map(match => match[1])
    .find(value => !value?.includes('dp0'))
  return { interpreter: fallback ?? DEFAULT_INTERPRETER, target }
}

function assignments(shim: string, name: string): string[] {
  return [...shim.matchAll(new RegExp(`SET "${name}=([^"]+)"`, 'gi'))].flatMap(match => match[1] ?? [])
}

function readVariableLaunch(shim: string): { interpreter?: string; target: string } | undefined {
  const [last] = [...shim.matchAll(VARIABLE_LAUNCH)].slice(-1)
  if (last?.[1] === undefined || last[2] === undefined) return undefined
  const target = assignments(shim, last[2]).find(value => DP0_PREFIX.test(value))
  if (target === undefined) return undefined
  const interpreter = assignments(shim, last[1]).find(value => !DP0_PREFIX.test(value))
  return { interpreter: interpreter ?? DEFAULT_INTERPRETER, target: target.replace(DP0_PREFIX, '') }
}

function envValue(env: NodeJS.ProcessEnv | undefined, name: string): string | undefined {
  if (env === undefined) return undefined
  const exact = env[name]
  if (exact !== undefined) return exact
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

function expandShimToken(token: string, shim: string, env: NodeJS.ProcessEnv | undefined): string | undefined {
  const dir = win32.dirname(shim)
  let text = token.replace(/%~?dp0%?/gi, dir)
  let missing = false
  text = text.replace(/%([^%]+)%/g, (_match, name: string) => {
    if (name.toLowerCase() === 'dp0') return dir
    const value = envValue(env, name)
    if (value === undefined) missing = true
    return value ?? ''
  })
  if (missing) return undefined
  return win32.isAbsolute(text) ? win32.normalize(text) : win32.resolve(dir, text)
}

function readSimpleLaunch(shim: string, lookup: Lookup): { interpreter?: string; target: string } | undefined {
  const line = shim.split(/\r?\n/).filter(candidate => candidate.includes('%*')).at(-1)
  if (line === undefined) return undefined
  const head = line
    .slice(0, line.lastIndexOf('%*'))
    .trim()
    .replace(/^@\s*/, '')
    .replace(/^CALL\s+/i, '')
  const tokens = [...head.matchAll(/"([^"]*)"|([^\s"]+)/g)]
    .map(match => match[1] ?? match[2])
    .filter((token): token is string => token !== undefined && token !== '' && token !== '@' && token.toLowerCase() !== 'call')
  if (tokens.length === 0) return undefined
  const target = expandShimToken(tokens.at(-1)!, shim, lookup.env)
  if (target === undefined) return undefined
  const interpreter = tokens.length > 1 ? expandShimToken(tokens[0]!, shim, lookup.env) : undefined
  return interpreter === undefined ? { target } : { interpreter, target }
}

function unsupported(shim: string): Error {
  return new Error(`无法在不经过命令行的情况下启动 ${shim}。请在配置里把这个 CLI 的 command 改成 .exe 或它的 node 脚本的完整路径。`)
}

function missingInterpreter(interpreter: string, shim: string): Error {
  return new Error(`找不到 ${interpreter}：启动 ${shim} 需要它。请先安装 ${interpreter} 并加入 PATH，或在配置里把这个 CLI 的 command 改成 .exe 的完整路径。`)
}

function interpreterArgv(interpreter: string, shim: string, lookup: Lookup, depth: number): string[] {
  const shimDir = win32.dirname(shim)
  const bare = win32.basename(interpreter) === interpreter
  const beside = win32.join(shimDir, win32.extname(interpreter) === '' ? `${interpreter}${EXE}` : interpreter)
  if (bare && lookup.files.isFile(beside)) return [beside]
  const found = locate(interpreter, lookup)
  if (found === undefined) throw missingInterpreter(interpreter, shim)
  const ext = win32.extname(found).toLowerCase()
  if (EXECUTABLE_EXTENSIONS.has(ext)) return [found]
  if (BATCH_EXTENSIONS.has(ext) && depth < MAX_SHIM_DEPTH) return argvForShim(found, [], lookup, depth + 1)
  throw unsupported(shim)
}

function argvForShim(shim: string, args: string[], lookup: Lookup, depth: number): string[] {
  const text = lookup.files.read(shim)
  const launch = text === undefined
    ? undefined
    : (readLaunch(text) ?? readVariableLaunch(text) ?? readSimpleLaunch(text, lookup))
  if (launch === undefined) throw unsupported(shim)
  const target = win32.resolve(win32.dirname(shim), launch.target)
  if (launch.interpreter === undefined) {
    if (EXECUTABLE_EXTENSIONS.has(win32.extname(target).toLowerCase())) return [target, ...args]
    throw unsupported(shim)
  }
  return [...interpreterArgv(launch.interpreter, shim, lookup, depth), target, ...args]
}

function resolve(command: string, args: string[], lookup: Lookup): WindowsCommand {
  const found = locate(command, lookup)
  if (found === undefined) return { command, args }
  const ext = win32.extname(found).toLowerCase()
  if (BATCH_EXTENSIONS.has(ext)) {
    const argv = argvForShim(found, args, lookup, 0)
    return { command: argv[0]!, args: argv.slice(1) }
  }
  return { command: found, args }
}

const diskFiles = {
  isFile: (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false,
  read: (path: string): string | undefined => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  },
}

/** PATH 里找不到 npx/npm 时的兜底：node 自带的 npm cli 脚本（无需 shell 即可 spawn）。 */
function npmCliFallback(command: string, args: string[], env: NodeJS.ProcessEnv): WindowsCommand | undefined {
  const base = win32.basename(command).toLowerCase()
  if (base !== 'npx' && base !== 'npm') return undefined
  const appData = envValue(env, 'APPDATA')
  const programFiles = envValue(env, 'ProgramFiles')
  const candidates = [
    win32.join(win32.dirname(process.execPath), 'node_modules', 'npm', 'bin', `${base}-cli.js`),
    ...(appData === undefined ? [] : [win32.join(appData, 'npm', 'node_modules', 'npm', 'bin', `${base}-cli.js`)]),
    ...(programFiles === undefined ? [] : [win32.join(programFiles, 'nodejs', 'node_modules', 'npm', 'bin', `${base}-cli.js`)]),
  ]
  const cli = candidates.find(candidate => diskFiles.isFile(candidate))
  if (cli === undefined) return undefined
  const node = win32.extname(process.execPath).toLowerCase() === '.exe'
    ? process.execPath
    : locate('node', { path: env.PATH, pathExt: env.PATHEXT, env, files: diskFiles })
  if (node === undefined) return undefined
  return { command: node, args: [cli, ...args] }
}

export function resolveWindowsCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): WindowsCommand {
  if (platform !== 'win32') return { command, args }
  const resolved = resolve(command, args, { path: env.PATH, pathExt: env.PATHEXT, env, files: diskFiles })
  if (resolved.command === command) {
    const fallback = npmCliFallback(command, args, env)
    if (fallback !== undefined) return fallback
  }
  return resolved
}
