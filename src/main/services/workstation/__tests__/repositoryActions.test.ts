import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { it, expect, vi } from 'vitest'

import type { McpServer } from '@shared/data/types/mcpServer'
import { createNovaExtensionDto } from '@shared/types/novaExtension'
const installed = vi.hoisted(() => [] as McpServer[])
vi.mock('@data/services/McpServerService', () => ({ mcpServerService: { list: () => ({ items: installed }) } }))

import { conflictVersions, projectFiles, repositoryRefs, runRepositoryAction } from '../repositoryActions'
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-git-action-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: os.devNull },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trimEnd()
  git('init', '-qb', 'trunk')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  const write = (s: string) => writeFile(path.join(root, 'doc.md'), s)
  await write('one\n')
  git('add', 'doc.md')
  return { root, git, write }
}
const yes = async () => true
it('requires fresh approval and commits exactly the approved index, including an initial commit', async () => {
  const { root, git, write } = await fixture(),
    action = { kind: 'commit', message: 'feat: document' } as const
  expect(await runRepositoryAction(root, action, async () => false)).toBe('canceled')
  expect(
    await runRepositoryAction(root, action, async () => {
      await write('new\n')
      git('add', 'doc.md')
      return true
    })
  ).toBe('stale')
  await write('local\n')
  expect(await runRepositoryAction(root, action, yes)).toBe('done')
  expect(git('show', 'HEAD:doc.md')).toBe('new')
  expect(await readFile(path.join(root, 'doc.md'), 'utf8')).toBe('local\n')
  expect(await runRepositoryAction(root, action, yes)).toBe('noChanges')
})
it('switches clean branches, refuses local modifications and restores tracked stash without consuming it', async () => {
  const { root, git, write } = await fixture()
  git('commit', '-qm', 'initial')
  git('branch', 'topic')
  const target = (await repositoryRefs(root)).branches.find((b) => b.name === 'topic')!
  const switchTo = { kind: 'checkout', branch: target.name, oid: target.oid } as const
  await write('new\n')
  expect(await runRepositoryAction(root, switchTo, yes)).toBe('dirty')
  expect(await runRepositoryAction(root, { kind: 'stash', message: 'draft' }, yes)).toBe('done')
  expect(git('status', '--porcelain')).toBe('')
  expect(await runRepositoryAction(root, switchTo, yes)).toBe('done')
  expect(git('branch', '--show-current')).toBe('topic')
  const { stashes } = await repositoryRefs(root)
  expect(await runRepositoryAction(root, { kind: 'applyStash', oid: stashes[0].oid }, yes)).toBe('done')
  expect(await readFile(path.join(root, 'doc.md'), 'utf8')).toBe('new\n')
  expect((await repositoryRefs(root)).stashes).toEqual(stashes)
})
it('shows conflict ancestors and stages an edited resolution without completing the merge', async () => {
  const { root, git, write } = await fixture()
  git('commit', '-qm', 'base')
  git('switch', '-qc', 'topic')
  await write('theirs\n')
  git('commit', '-qam', 'theirs')
  git('switch', '-q', 'trunk')
  await write('ours\n')
  git('commit', '-qam', 'ours')
  expect(() => git('merge', 'topic')).toThrow()
  expect(await conflictVersions(root, 'doc.md')).toEqual({ base: 'one\n', ours: 'ours\n', theirs: 'theirs\n' })
  const action = { kind: 'resolve', file: 'doc.md' } as const
  expect(await runRepositoryAction(root, action, yes)).toBe('conflict')
  await write('resolved\n')
  expect(await runRepositoryAction(root, action, yes)).toBe('done')
  expect(git('ls-files', '-u')).toBe('')
  expect(git('show', ':doc.md')).toBe('resolved')
  expect(git('rev-parse', '--verify', 'MERGE_HEAD')).not.toBe('')
})
it('lists only contained regular files and directories', async () => {
  const { root } = await fixture()
  await mkdir(path.join(root, 'src'))
  await symlink(os.tmpdir(), path.join(root, 'linked'), 'dir')
  const listing = await projectFiles(root, '')
  expect(listing.entries.map((v) => v.name)).toEqual(['src', 'doc.md'])
  await expect(projectFiles(root, 'linked')).rejects.toThrow()
  await expect(projectFiles(root, '../')).rejects.toThrow()
})

it('paginates large directories without dropping valid files', async () => {
  const { root } = await fixture()
  const folder = path.join(root, 'many')
  await mkdir(folder)
  for (let batch = 0; batch < 10; batch++)
    await Promise.all(
      Array.from({ length: 51 }, (_, i) =>
        writeFile(path.join(folder, 'file-' + String(batch * 51 + i).padStart(3, '0')), '')
      )
    )
  const first = await projectFiles(root, 'many')
  expect(first.entries).toHaveLength(500)
  expect(first.truncated).toBe(true)
  const second = await projectFiles(root, 'many', first.entries.at(-1))
  expect(second.truncated).toBe(false)
  expect(second.entries).toHaveLength(10)
  expect(second.entries[0].name).toBe('file-500')
})

it('rechecks an enabled declarative precommit rule after the user confirms and before writing HEAD', async () => {
  const { root, git } = await fixture()
  const packageText = JSON.stringify({
    format: 'nova-extension/v1',
    id: 'commits',
    title: 'Commits',
    version: '1.0.0',
    contributions: [
      { kind: 'commit-check', name: 'conventional', description: 'Use conventional commits', rule: 'conventional' }
    ]
  })
  const rule = { ...createNovaExtensionDto(packageText), id: 'rules', isActive: true }
  try {
    expect(
      await runRepositoryAction(root, { kind: 'commit', message: 'Unstructured title' }, async () => {
        installed.push(rule)
        return true
      })
    ).toBe('hookRejected')
    expect(git('status', '--porcelain')).toBe('A  doc.md')
    expect(await runRepositoryAction(root, { kind: 'commit', message: 'feat: add document' }, yes)).toBe('done')
  } finally {
    installed.length = 0
  }
})

it('serializes confirmations across windows and releases a canceled transaction', async () => {
  const { root, git, write } = await fixture()
  await write('staged')
  git('add', 'doc.md')
  let enter = () => {},
    cancel = (_: boolean) => {}
  const entered = new Promise<void>((r) => {
    enter = r
  })
  const allowed = new Promise<boolean>((r) => {
    cancel = r
  })
  const action = { kind: 'commit' as const, message: 'review this snapshot' }
  const pending = runRepositoryAction(root, action, async () => {
    enter()
    return allowed
  })
  await entered
  expect(await runRepositoryAction(root, action, async () => true)).toBe('busy')
  cancel(false)
  expect(await pending).toBe('canceled')
  expect(await runRepositoryAction(root, action, async () => true)).toBe('done')
})
