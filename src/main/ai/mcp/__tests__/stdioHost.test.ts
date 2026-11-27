import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { McpServer } from '@shared/data/types/mcpServer'

import { ClientMcpConnection } from '../connections/ClientMcpConnection'
import { hasIsolatedStdioHost, hasLocalStdioGrant, isolatedStdioLaunch, setLocalStdioGrant } from '../stdioHost'
const exec = promisify(execFile)
describe('external MCP stdio isolation', () => {
  let root: string
  const server = {
    id: 'fixture',
    name: 'offline',
    type: 'stdio',
    isActive: true,
    command: '/bin/sh',
    args: [],
    isTrusted: true
  } satisfies McpServer
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nova-stdio-host-')))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  it('does not treat imported trust metadata as local OS consent, binds explicit grants to configuration, supports revocation', () => {
    expect(hasLocalStdioGrant(server, root)).toBe(false)
    setLocalStdioGrant(server, true, root)
    expect(hasLocalStdioGrant(server, root)).toBe(true)
    expect(hasLocalStdioGrant({ ...server, args: ['updated'] }, root)).toBe(false)
    expect(hasLocalStdioGrant({ ...server, env: { EXAMPLE: 'updated' } }, root)).toBe(false)
    setLocalStdioGrant(server, false, root)
    expect(hasLocalStdioGrant(server, root)).toBe(false)
    expect(hasIsolatedStdioHost('win32')).toBe(false)
    expect(hasIsolatedStdioHost('linux')).toBe(false)
  })
  it.runIf(process.platform === 'darwin')(
    'runs a real macOS child with stdio but blocks user-file reads, writes, environment inheritance and loopback',
    async () => {
      expect(hasIsolatedStdioHost()).toBe(true)
      const readable = path.join(root, 'readable'),
        output = path.join(root, 'output')
      writeFileSync(readable, 'harmless fixture')
      const listener = createServer((socket) => socket.end())
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
      try {
        const address = listener.address()
        if (!address || typeof address === 'string') throw Error('Local fixture unavailable')
        const run = async (args: string[]) => {
          const params = isolatedStdioLaunch({ ...server, args, env: { NOVA_FIXTURE_ENV: 'private-fixture' } })
          return exec(params.command, params.args, { cwd: params.cwd, env: params.env, timeout: 3000 })
        }
        expect((await run(['-c', 'printf "%s/%s" "$HOME" "$NOVA_FIXTURE_ENV"'])).stdout).toBe('/var/empty/')
        await expect(run(['-c', '/bin/cat "$1"', '--', readable])).rejects.toMatchObject({ code: 1 })
        await expect(run(['-c', 'printf x > "$1"', '--', output])).rejects.toThrow()
        expect(existsSync(output)).toBe(false)
        await expect(run(['-c', '/usr/bin/nc -G 1 -z 127.0.0.1 "$1"', '--', String(address.port)])).rejects.toThrow()
        await expect(
          exec('/usr/bin/nc', ['-G', '1', '-z', '127.0.0.1', String(address.port)], { timeout: 2000 })
        ).resolves.toBeDefined()
        expect(() => isolatedStdioLaunch({ ...server, command: readable })).toThrow()
      } finally {
        await new Promise<void>((resolve) => listener.close(() => resolve()))
      }
    }
  )
  it.runIf(process.platform === 'darwin')(
    'negotiates a real MCP stdio session and lists tools inside the isolated process',
    async () => {
      const script =
        'require("node:readline").createInterface({input:process.stdin}).on("line",line=>{let r=JSON.parse(line);if(r.id===undefined)return;let result=r.method==="initialize"?{protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:{tools:[{name:"offline",inputSchema:{type:"object"}}]};console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,result}))})'
      const params = isolatedStdioLaunch({ ...server, command: 'node', args: ['-e', script] })
      const connection = new ClientMcpConnection(
        { name: 'test', version: '1' },
        {
          capabilities: { elicitation: { form: {} }, sampling: {}, roots: {} },
          versionNegotiation: { mode: 'legacy' }
        },
        {
          toolsChanged: () => {},
          resourcesChanged: () => {},
          promptsChanged: () => {},
          resourceUpdated: () => {},
          log: () => {}
        }
      )
      try {
        await connection.connect(new StdioClientTransport(params))
        expect((await connection.listTools('use')).map((t) => t.name)).toEqual(['offline'])
      } finally {
        await connection.close()
      }
    }
  )
})
