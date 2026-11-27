import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import { gitStatus, scanProject } from '../gitService'

it('counts project modalities without following linked folders, hidden trees or dependencies', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-scan-'))
  await mkdir(path.join(root, 'node_modules'))
  await writeFile(path.join(root, 'node_modules', 'skip.ts'), '')
  await symlink(os.tmpdir(), path.join(root, 'outside'), 'dir')
  await Promise.all(
    ['scene.mp4', 'package.json', 'draft.md', 'voice.wav', 'map.png', '.secret.py'].map((name) =>
      writeFile(path.join(root, name), '')
    )
  )
  const result = await scanProject(root, 'fixture')
  expect(result.files).toEqual({ code: 1, video: 1, image: 1, audio: 1, document: 1 })
})
it('distinguishes an ordinary folder and reads staged and untracked filenames without modifying the index', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-git-'))
  expect((await gitStatus(root)).state).toBe('not_repository')
  const env = { ...process.env, GIT_CONFIG_COUNT: '0' }
  execFileSync('git', ['init', '-q', '-b', 'feature-test', root], { env })
  await writeFile(path.join(root, 'two words.ts'), 'first')
  execFileSync('git', ['-C', root, 'add', '--', 'two words.ts'], { env })
  await writeFile(path.join(root, 'two words.ts'), 'modified')
  await writeFile(path.join(root, 'new.md'), 'draft')
  const status = await gitStatus(root)
  expect(status.branch).toBe('feature-test')
  expect(status.changes).toEqual(
    expect.arrayContaining([
      { path: 'two words.ts', index: 'A', worktree: 'M' },
      { path: 'new.md', index: '?', worktree: '?' }
    ])
  )
  const nested = path.join(root, 'child')
  await mkdir(nested)
  expect((await gitStatus(nested)).state).toBe('not_repository')
})
