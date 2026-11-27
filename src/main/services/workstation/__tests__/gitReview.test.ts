import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile, symlink, mkdir, rename } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import { reviewHunks } from '@shared/utils/gitHunks'

import { gitReview, applyGitReview, createGitBranch, projectEditorFile, gitStatus } from '../gitService'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-index-'))
  function git(...args: string[]) {
    return execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'core.hooksPath=' + os.devNull,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args
      ],
      { env: { ...process.env, GIT_CONFIG_COUNT: '0' }, encoding: 'utf8' }
    ).trim()
  }
  git('init', '-q', '-b', 'trunk')
  const indexText = (file: string) =>
    execFileSync('git', ['-C', root, 'show', ':' + file], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_COUNT: '0' }
    })
  return { root, git, indexText }
}
it('stages and unstages the reviewed bytes and rejects an outdated approval', async () => {
  const { root, git } = await fixture(),
    file = 'two [drafts].ts'
  expect((await gitReview(root, 'history', '')).text).toBe('')
  await writeFile(path.join(root, file), 'first\n')
  const original = await gitReview(root, 'changes', file)
  expect(original.text).toContain('+first')
  await writeFile(path.join(root, file), 'second\n')
  expect(await applyGitReview(root, file, false, original.revision)).toBe(false)
  const fresh = await gitReview(root, 'changes', file)
  expect(await applyGitReview(root, file, false, fresh.revision)).toBe(true)
  expect(git('show', ':' + file)).toBe('second')
  const staged = await gitReview(root, 'staged', file)
  expect(await applyGitReview(root, file, true, staged.revision)).toBe(true)
  expect(git('ls-files')).toBe('')
  expect(await readFile(path.join(root, file), 'utf8')).toBe('second\n')
})
it('reads history and blame and creates a branch only at the approved HEAD', async () => {
  const { root, git } = await fixture(),
    file = 'tracked.md'
  await writeFile(path.join(root, file), 'hello\n')
  git('add', file)
  git('commit', '-qm', 'start')
  const head = git('rev-parse', 'HEAD')
  expect((await gitReview(root, 'history', '')).text).toContain('start')
  expect((await gitReview(root, 'blame', file)).text).toContain('hello')
  await createGitBranch(root, 'topic/x', head)
  expect(git('rev-parse', 'topic/x')).toBe(head)
  expect((await gitStatus(root)).branch).toBe('trunk')
  git('commit', '--allow-empty', '-qm', 'advance')
  await expect(createGitBranch(root, 'topic/stale', head)).rejects.toThrow()
  expect(git('branch', '--list', 'topic/stale')).toBe('')
})
it('refuses file traversal, linked directories, credential files and binary staging', async () => {
  const { root } = await fixture(),
    outside = await mkdtemp(path.join(os.tmpdir(), 'nova-other-'))
  await writeFile(path.join(outside, 'sample.txt'), 'fixture')
  await symlink(outside, path.join(root, 'linked'), 'dir')
  await mkdir(path.join(root, 'inside'))
  for (const file of ['linked/sample.txt', '../other', '.git/config', '.env.local', 'inside/key.pem'])
    await expect(projectEditorFile(root, file)).rejects.toThrow()
  await writeFile(path.join(root, 'binary.dat'), Buffer.from([0, 1, 2, 3]))
  const review = await gitReview(root, 'changes', 'binary.dat')
  expect(review.writable).toBe(false)
})

function rowIds(text: string, keep: (row: string, hunk: number) => boolean) {
  return reviewHunks(text).flatMap((hunk, h) => hunk.lines.flatMap((row, i) => (keep(row, h) ? [i + hunk.first] : [])))
}
it('partially stages and unstages replacements across separated hunks without rewriting the worktree', async () => {
  const { root, git } = await fixture(),
    file = '中文 "example".txt'
  const middle = Array.from({ length: 16 }, (_, i) => 'line ' + i).join('\r\n')
  const old = 'old A\r\n' + middle + '\r\nold B',
    edited = 'new A\r\n' + middle + '\r\nnew B'
  await writeFile(path.join(root, file), old)
  git('add', '--', file)
  git('commit', '-qm', 'initial')
  await writeFile(path.join(root, file), edited)
  const review = await gitReview(root, 'changes', file)
  const first = rowIds(review.text, (row, i) => i === 0 && /^[+-]/.test(row))
  expect(first).toHaveLength(2)
  expect(await applyGitReview(root, file, false, review.revision, first)).toBe(true)
  expect(git('show', ':' + file)).toBe(old.replace('old A', 'new A'))
  const staged = await gitReview(root, 'staged', file)
  const onlyAddition = rowIds(staged.text, (line) => line.startsWith('+new A'))
  expect(await applyGitReview(root, file, true, staged.revision, onlyAddition)).toBe(true)
  expect(git('show', ':' + file)).toBe(middle + '\r\nold B')
  expect(await readFile(path.join(root, file), 'utf8')).toBe(edited)
})
it('selects additions and deletions in an unborn repository and preserves an unterminated final line', async () => {
  const { root, git } = await fixture(),
    file = 'demo.txt'
  await writeFile(path.join(root, file), 'one\ntwo\nthree')
  const review = await gitReview(root, 'changes', file)
  const selected = rowIds(review.text, (row) => row === '+one' || row === '+three')
  expect(await applyGitReview(root, file, false, review.revision, selected)).toBe(true)
  expect(git('show', ':' + file)).toBe('one\nthree')
  const staged = await gitReview(root, 'staged', file)
  expect(
    await applyGitReview(
      root,
      file,
      true,
      staged.revision,
      rowIds(staged.text, (row) => row === '+one')
    )
  ).toBe(true)
  expect(git('show', ':' + file)).toBe('three')
  const last = await gitReview(root, 'staged', file)
  expect(
    await applyGitReview(
      root,
      file,
      true,
      last.revision,
      rowIds(last.text, (row) => row === '+three')
    )
  ).toBe(true)
  expect(git('ls-files')).toBe('')
  expect(await readFile(path.join(root, file), 'utf8')).toBe('one\ntwo\nthree')
})
it('rejects stale and invalid selections and refuses a directory passed as a single file', async () => {
  const { root, git } = await fixture(),
    file = 'folder/draft.txt'
  await mkdir(path.join(root, 'folder'))
  await writeFile(path.join(root, file), 'before\n')
  git('add', file)
  git('commit', '-qm', 'initial')
  await writeFile(path.join(root, file), 'after\n')
  const review = await gitReview(root, 'changes', file)
  const ids = rowIds(review.text, (row) => row === '+after')
  for (const invalid of [[], [9999], [...ids, ...ids]])
    expect(await applyGitReview(root, file, false, review.revision, invalid)).toBe(false)
  await writeFile(path.join(root, file), 'different\n')
  expect(await applyGitReview(root, file, false, review.revision, ids)).toBe(false)
  await expect(gitReview(root, 'changes', 'folder')).rejects.toThrow('single file')
  expect(git('diff', '--cached', '--name-only')).toBe('')
})

it('partially removes and restores a deleted file without recreating its working copy', async () => {
  const { root, git, indexText } = await fixture(),
    file = 'remove.txt'
  await writeFile(path.join(root, file), 'first\nsecond\n')
  git('add', file)
  git('commit', '-qm', 'baseline')
  await rename(path.join(root, file), path.join(root, 'moved.txt'))
  let review = await gitReview(root, 'changes', file)
  expect(
    await applyGitReview(
      root,
      file,
      false,
      review.revision,
      rowIds(review.text, (row) => row === '-first')
    )
  ).toBe(true)
  expect(indexText(file)).toBe('second\n')
  review = await gitReview(root, 'changes', file)
  expect(
    await applyGitReview(
      root,
      file,
      false,
      review.revision,
      rowIds(review.text, (row) => row === '-second')
    )
  ).toBe(true)
  expect(git('ls-files', file)).toBe('')
  review = await gitReview(root, 'staged', file)
  expect(
    await applyGitReview(
      root,
      file,
      true,
      review.revision,
      rowIds(review.text, (row) => row === '-first')
    )
  ).toBe(true)
  expect(indexText(file)).toBe('first\n')
  await expect(readFile(path.join(root, file))).rejects.toMatchObject({ code: 'ENOENT' })
})
it('requires related EOF changes together when partial additions would join two lines', async () => {
  const { root, git, indexText } = await fixture(),
    file = 'tail.txt'
  await writeFile(path.join(root, file), 'last')
  git('add', file)
  git('commit', '-qm', 'baseline')
  await writeFile(path.join(root, file), 'last\nmore')
  const review = await gitReview(root, 'changes', file)
  await expect(
    applyGitReview(
      root,
      file,
      false,
      review.revision,
      rowIds(review.text, (row) => row === '+more')
    )
  ).rejects.toThrow()
  expect(indexText(file)).toBe('last')
  expect(
    await applyGitReview(
      root,
      file,
      false,
      review.revision,
      rowIds(review.text, (row) => /^[+-]/.test(row))
    )
  ).toBe(true)
  expect(indexText(file)).toBe('last\nmore')
})
it('keeps the existing whole-file path available when a small diff touches a large index blob', async () => {
  const { root, git } = await fixture(),
    file = 'large.txt',
    base = 'unchanged row\n'.repeat(45000)
  await writeFile(path.join(root, file), base)
  git('add', file)
  git('commit', '-qm', 'baseline')
  await writeFile(path.join(root, file), base + 'end\n')
  const review = await gitReview(root, 'changes', file)
  expect(review).toMatchObject({ writable: true, partial: false })
})
