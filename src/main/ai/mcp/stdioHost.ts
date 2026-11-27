import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isBuiltinMcpServerName } from '@shared/utils/mcp'

export type StdioHostMode = 'isolated' | 'trusted' | 'unavailable'
const binary = '/usr/bin/sandbox-exec'
const systems = ['/bin', '/usr/bin', '/usr/lib', '/usr/share', '/System/Library']
const fingerprint = (s: string) => createHash('sha256').update(s).digest('hex')
const quote = (value: string) => {
  if (!path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw Error('Invalid isolation path')
  return JSON.stringify(value)
}
function profile(directory?: string, runtime?: string) {
  const readable = systems.map((value) => '(subpath ' + quote(value) + ')')
  if (directory) readable.push('(subpath ' + quote(directory) + ')')
  if (runtime) readable.push('(literal ' + quote(runtime) + ')')
  return (
    '(version 1)(deny default)(import "dyld-support.sb")(allow process-exec process-fork)(allow sysctl-read)' +
    '(allow file-read* file-map-executable ' +
    readable.join(' ') +
    ')' +
    '(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))(allow file-write-data (literal "/dev/null"))'
  )
}
let available: boolean | undefined
export function hasIsolatedStdioHost(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin') return false
  if (available !== undefined) return available
  // Exercise both an allowed executable and a readable, public system file outside its policy.
  try {
    accessSync('/private/etc/hosts', constants.R_OK)
    const test = spawnSync(
      binary,
      ['-p', profile(), '/bin/sh', '-c', '[ "$(/bin/echo nova)" = nova ] && ! /bin/cat /private/etc/hosts >/dev/null'],
      { cwd: '/', env: { PATH: '/usr/bin:/bin' }, timeout: 2000, stdio: 'ignore' }
    )
    available = test.status === 0
  } catch {
    available = false
  }
  return available
}
type StdioConfig = Pick<
  McpServer,
  'id' | 'name' | 'args' | 'command' | 'dxtVersion' | 'dxtPath' | 'env' | 'baseUrl' | 'registryUrl' | 'type'
>
export function stdioConfigFingerprint(server: StdioConfig) {
  return fingerprint(
    JSON.stringify([
      server.id,
      server.name,
      server.type,
      server.command,
      server.args,
      server.baseUrl,
      server.dxtPath,
      server.dxtVersion,
      server.registryUrl,
      Object.entries(server.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    ])
  )
}
const permissionFile = (id: string, root: string) => path.join(root, fingerprint(id) + '.grant')
export function grantDirectory() {
  return path.join(application.getPath('app.userdata'), 'MCP Host Permissions')
}
export function hasLocalStdioGrant(server: StdioConfig, root?: string) {
  try {
    return readFileSync(permissionFile(server.id, root ?? grantDirectory()), 'utf8') === stdioConfigFingerprint(server)
  } catch {
    return false
  }
}
export function setLocalStdioGrant(server: StdioConfig, allow: boolean, root = grantDirectory()) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = permissionFile(server.id, root)
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, allow ? stdioConfigFingerprint(server) : 'revoked', { mode: 0o600, flag: 'wx', flush: true })
  renameSync(tmp, file)
}
export function stdioHostMode(server: StdioConfig): StdioHostMode {
  return hasLocalStdioGrant(server) ? 'trusted' : hasIsolatedStdioHost() ? 'isolated' : 'unavailable'
}
export function isExternalCommand(server: { name: string; command?: string; baseUrl?: string; type?: string }) {
  return Boolean(
    server.command && !server.baseUrl && (server.type !== 'inMemory' || !isBuiltinMcpServerName(server.name))
  )
}
function managedBundle(candidate: string, root: string) {
  const base = realpathSync(root)
  const dir = realpathSync(candidate)
  if (
    path.dirname(dir) !== base ||
    !statSync(dir).isDirectory() ||
    !lstatSync(path.join(dir, 'manifest.json')).isFile()
  )
    throw Error('Select a local MCP package installed by NOVA')
  return dir
}
export function isolatedStdioLaunch(server: StdioConfig, packageRoot?: string) {
  if (!hasIsolatedStdioHost()) throw Error('No verified isolated MCP host on this device')
  const directory = server.dxtPath
    ? managedBundle(server.dxtPath, packageRoot ?? application.getPath('feature.mcp'))
    : undefined
  const resolved = directory ? application.get('McpPackageService').getResolvedMcpConfig(directory) : undefined
  if (directory && !resolved) throw Error('Invalid installed MCP package')
  const name = resolved?.command ?? server.command
  if (!name) throw Error('Missing isolated MCP command')
  const candidates: string[] = []
  if (path.isAbsolute(name)) candidates.push(name)
  else if (directory && (name.startsWith('./') || name.includes('/'))) candidates.push(path.resolve(directory, name))
  else if (/^[a-zA-Z0-9_.-]+$/.test(name)) {
    const search = ['/usr/bin', '/bin', ...(process.env.PATH ?? '').split(':').filter(path.isAbsolute)]
    for (const base of search) candidates.push(path.join(base, name))
  }
  let command: string | undefined
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    const actual = realpathSync(candidate)
    const fromBundle = directory && actual.startsWith(directory + path.sep)
    const fromSystem = systems.some((base) => actual.startsWith(base + path.sep))
    const fromRuntime = (name === 'node' || name === 'bun') && path.basename(actual) === name
    if (!fromBundle && !fromSystem && !fromRuntime) continue
    try {
      accessSync(actual, constants.X_OK)
      if (statSync(actual).isFile()) {
        command = actual
        break
      }
    } catch {
      continue
    }
  }
  if (!command) throw Error('Isolated MCP needs an installed executable or locally installed NOVA package')
  return {
    command: binary,
    args: ['-p', profile(directory, command), command, ...(resolved?.args ?? server.args ?? [])],
    // No configuration-controlled loader variables are passed to the host binary.
    env: {
      HOME: '/var/empty',
      LOGNAME: '',
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/sh',
      TERM: 'dumb',
      USER: '',
      TMPDIR: '/var/empty'
    },
    cwd: directory ?? '/',
    stderr: 'pipe' as const
  }
}
