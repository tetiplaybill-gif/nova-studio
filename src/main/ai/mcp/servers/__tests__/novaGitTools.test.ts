import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { McpServer } from '@modelcontextprotocol/server'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { expect, it, vi } from 'vitest'

import { registerGitTools } from '../novaGitTools'

vi.mock('@data/services/McpServerService', () => ({ mcpServerService: { list: () => ({ items: [] }) } }))
it('uses the session repository and asks before each mutation', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'nova-git-mcp-')))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_COUNT: '0' }
    }).trim()
  git('init', '-qb', 'main')
  git('config', 'user.email', 'local@example.invalid')
  git('config', 'user.name', 'Studio QA')
  git('config', 'core.hooksPath', os.devNull)
  await writeFile(path.join(dir, 'note'), 'first\n')
  git('add', 'note')
  git('commit', '-qm', 'first')
  await writeFile(path.join(dir, 'note'), 'second\n')
  const confirm = vi.fn(async () => false)
  const client = await connectMcpTestClient(() => {
    const s = new McpServer({ name: 'git', version: '1' })
    registerGitTools(s, dir, confirm)
    return s
  })
  try {
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      'git_blame',
      'git_branch',
      'git_commit',
      'git_diff',
      'git_log',
      'git_status'
    ])
    const request = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args })
    expect(JSON.stringify(await request('git_status'))).toContain('note')
    expect(JSON.stringify(await request('git_diff', { file: 'note' }))).toContain('+second')
    expect((await request('git_diff', { file: '../note' })).isError).toBe(true)
    expect(JSON.stringify(await request('git_branch', { name: 'review' }))).toContain('canceled')
    expect(git('branch', '--list', 'review')).toBe('')
    confirm.mockResolvedValue(true)
    await request('git_branch', { name: 'review' })
    expect(git('branch', '--list', 'review')).toContain('review')
    git('add', 'note')
    await request('git_commit', { message: 'accepted change' })
    expect(git('log', '-1', '--format=%s')).toBe('accepted change')
    expect(confirm).toHaveBeenCalledTimes(3)
  } finally {
    await client.close()
  }
})
