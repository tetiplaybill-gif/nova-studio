import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { opendir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { getBundledGitPath } from '@main/utils/bundledGit'
import { findExecutable } from '@main/utils/commandResolver'
import type { GitWorkspaceState, ProjectAnalysis } from '@shared/ipc/schemas/workstation'

import { selectedPatch } from './selectedPatch'

const execute = promisify(execFile)
export const omitted = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '__pycache__',
  'venv'
])
const kinds: Record<string, keyof ProjectAnalysis['files']> = Object.create(null)
for (const [kind, extensions] of Object.entries({
  code: 'ts tsx js jsx mjs py rb rs go java kt cpp c h cs sh swift vue',
  image: 'png jpg jpeg webp svg tif psd',
  video: 'mp4 mov mkv webm avi',
  audio: 'wav mp3 flac m4a ogg',
  document: 'pdf doc docx md txt'
}))
  for (const ext of extensions.split(' ')) kinds[ext] = kind as keyof ProjectAnalysis['files']

export async function scanProject(root: string, id: string): Promise<ProjectAnalysis> {
  const project: ProjectAnalysis = {
    id,
    root,
    name: path.basename(root) || root,
    files: { code: 0, image: 0, video: 0, audio: 0, document: 0 },
    visited: 0,
    partial: false
  }
  const queue = [{ dir: root, depth: 0 }]
  for (let i = 0; i < queue.length; i++) {
    const { dir, depth } = queue[i]
    try {
      for await (const entry of await opendir(dir)) {
        if (++project.visited >= 5000) {
          project.partial = true
          return project
        }
        if (entry.name.startsWith('.') || omitted.has(entry.name) || entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (depth < 5) queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 })
          else project.partial = true
        } else if (entry.isFile()) {
          const kind = entry.name === 'package.json' ? 'code' : kinds[path.extname(entry.name).slice(1).toLowerCase()]
          if (kind) project.files[kind]++
        }
      }
    } catch (error) {
      if (dir === root) throw error
      project.partial = true
    }
  }
  return project
}

export class LocalGitPolicyError extends Error {}

export async function repository(root: string, operation?: 'commit' | 'applyStash') {
  // Never discover a parent checkout when the customer selected a nested or unrelated directory.
  const options = {
    cwd: root,
    timeout: 5000,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_CEILING_DIRECTORIES: path.dirname(root),
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      LC_ALL: 'C'
    }
  }
  const git =
    process.platform === 'win32'
      ? (findExecutable('git', { extensions: ['.exe'] }) ?? getBundledGitPath())
      : '/usr/bin/git'
  if (!git) throw Error('Git unavailable')
  const top = await execute(git, ['rev-parse', '--show-toplevel'], options)
  if ((await realpath(top.stdout.replace(/\r?\n$/, ''))) !== (await realpath(root)))
    throw Error('Invalid repository root')
  // Even a status read can invoke a clean/process driver declared in repository configuration.
  // Override each configured driver for this subprocess, without editing the repository.
  const config = await execute(git, ['config', '--includes', '--null', '--name-only', '--list'], options)
  if (operation === 'applyStash' && config.stdout.split('\0').some((key) => /^merge\..+\.driver$/i.test(key)))
    throw new LocalGitPolicyError('Custom merge driver requires the local terminal')
  if (operation === 'commit') {
    const hooksDir = (
      await execute(git, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], options)
    ).stdout.trimEnd()
    for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction']) {
      const hook = await stat(path.resolve(root, hooksDir, name)).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null
        throw e
      })
      if (hook?.isFile() && (process.platform === 'win32' || hook.mode & 0o111))
        throw new LocalGitPolicyError('Repository hooks require the local terminal')
    }
  }
  const drivers = new Set(
    config.stdout
      .split('\0')
      .filter((key) => /^filter\..+\.(clean|smudge|process)$/i.test(key))
      .map((key) => key.slice(0, key.lastIndexOf('.')))
  )
  const overrides = Array.from(drivers).flatMap((key) => [
    '-c',
    key + '.clean=',
    '-c',
    key + '.smudge=',
    '-c',
    key + '.process=',
    '-c',
    key + '.required=false'
  ])
  const flags = [
    '--no-pager',
    '--literal-pathspecs',
    '--no-optional-locks',
    ...overrides,
    '-c',
    'core.hooksPath=' + os.devNull,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'core.quotePath=true'
  ]
  return async (args: string[], input?: Buffer, allowDifferent = false): Promise<Buffer> => {
    const task = execute(git, [...flags, ...args], { ...options, encoding: 'buffer' })
    if (input) {
      task.child.stdin?.on('error', () => {})
      task.child.stdin?.end(input)
    }
    try {
      return (await task).stdout
    } catch (error) {
      const failure = error as { code?: number; stdout?: Buffer; stderr?: Buffer }
      if (allowDifferent && failure.code === 1 && !failure.stderr?.length && failure.stdout) return failure.stdout
      throw error
    }
  }
}

export async function gitStatus(root: string): Promise<GitWorkspaceState> {
  const result: GitWorkspaceState = { state: 'unavailable', branch: '', head: '', changes: [], truncated: false }
  try {
    const run = await repository(root)
    const stdout = (
      await run([
        'status',
        '--porcelain=v2',
        '--branch',
        '-z',
        '--ignore-submodules=all',
        '--no-renames',
        '--untracked-files=all'
      ])
    ).toString()
    result.state = 'ready'
    for (const record of stdout.split('\0')) {
      if (record.startsWith('# branch.head ')) result.branch = record.slice(14)
      else if (record.startsWith('# branch.oid ')) result.head = record.slice(13)
      else if (/^[1u?] /.test(record)) {
        if (result.changes.length >= 200) {
          result.truncated = true
          break
        }
        const fields = record.split(' ')
        const unknown = fields[0] === '?'
        result.changes.push({
          path: unknown ? record.slice(2) : fields.slice(fields[0] === 'u' ? 10 : 8).join(' '),
          index: unknown ? '?' : fields[1][0],
          worktree: unknown ? '?' : fields[1][1]
        })
      }
    }
  } catch (err) {
    if (err instanceof Error && 'stderr' in err && String(err.stderr).includes('not a git repository'))
      result.state = 'not_repository'
  }
  return result
}

export type ReviewTab = 'changes' | 'staged' | 'history' | 'blame'
type Repo = Awaited<ReturnType<typeof repository>>
export function allowedGitPath(file: string) {
  return (
    !!file &&
    file.length <= 2048 &&
    !path.isAbsolute(file) &&
    !/[\\:\p{Cc}]/u.test(file) &&
    file
      .split('/')
      .every(
        (p) =>
          !!p &&
          !['.', '..', '.git'].includes(p.toLowerCase()) &&
          !/^(\.env(?:\.|$)|id_(?:rsa|ed25519)$)|\.(?:pem|p12|pfx|key)$/i.test(p)
      )
  )
}
async function safeFile(root: string, file: string) {
  if (!allowedGitPath(file)) throw Error('File is outside review scope')
  const target = path.join(root, file)
  const base = await realpath(root)
  let dir = path.dirname(file)
  while (dir !== '.') {
    try {
      if ((await realpath(path.join(root, dir))) !== path.join(base, dir)) throw Error('Linked folder')
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    dir = path.dirname(dir)
  }
  return target
}
export async function projectEditorFile(root: string, file: string) {
  const target = await safeFile(root, file)
  const canonical = await realpath(target)
  if (!(await stat(canonical)).isFile() || canonical !== path.join(await realpath(root), file))
    throw Error('Linked file')
  return canonical
}
async function patchFor(run: Repo, root: string, file: string, staged: boolean) {
  await safeFile(root, file)
  const tracked = await run(['ls-files', '--stage', '-z', '--', file])
  const entries = tracked.toString().split('\0').filter(Boolean)
  if (entries.some((entry) => entry.slice(entry.indexOf('\t') + 1) !== file)) throw Error('Select a single file')
  if (staged && !entries.length) {
    const paths = await run([
      'diff',
      '--cached',
      '--no-renames',
      '--ignore-submodules=all',
      '--name-only',
      '-z',
      '--',
      file
    ])
    if (paths.length && paths.toString() !== file + '\0') throw Error('Select a single file')
  }
  const conflicted = tracked
    .toString()
    .split('\0')
    .some((line) => /^[0-7]+ [a-f0-9]+ [123]\t/.test(line))
  const flags = [
    '--full-index',
    '--output-indicator-new=+',
    '--output-indicator-old=-',
    '--output-indicator-context= ',
    '--no-textconv',
    '--no-ext-diff',
    '--no-renames',
    '--ignore-submodules=all',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/'
  ]
  let patch: Buffer
  if (!staged && !tracked.length) {
    const visible = await run(['ls-files', '-z', '--others', '--exclude-standard', '--', file])
    if (visible.toString() !== file + '\0') throw Error('File unavailable')
    await projectEditorFile(root, file)
    patch = await run(['diff', '--no-index', ...flags, '--', '/dev/null', file], undefined, true)
  } else patch = await run(['diff', ...flags, ...(staged ? ['--cached'] : []), '--', file])
  const head = await run([
    'status',
    '--branch',
    '--porcelain=v2',
    '-z',
    '--untracked-files=no',
    '--ignore-submodules=all',
    '--',
    file
  ])
  const attr = (await run(['check-attr', '-z', 'filter', '--', file])).toString().split('\0')[2]
  const writable =
    !conflicted &&
    patch.length > 0 &&
    patch.length <= 65536 &&
    !/^Binary files .* differ$/m.test(patch.toString()) &&
    (attr === 'unspecified' || attr === 'unset')
  const revision = createHash('sha256')
    .update(staged ? 'index' : 'worktree')
    .update(file)
    .update(tracked)
    .update(head)
    .update(patch)
    .digest('hex')
  const indexEntry = /^(100644|100755) ([a-f0-9]+) 0\t/.exec(entries[0] ?? '')
  const metadata = patch.toString().split('\n@@ ')[0]
  const regular =
    (!entries.length || !!indexEntry) &&
    !/^(?:(?:new|deleted) file mode|new mode|old mode) (?!100(?:644|755)$)/m.test(metadata)
  const textPatch =
    writable && regular && !patch.includes(0) && patch.includes('\n@@ ') && Buffer.from(patch.toString()).equals(patch)
  const partial =
    textPatch && (!indexEntry || Number((await run(['cat-file', '-s', indexEntry[2]])).toString()) <= 512 * 1024)
  return { patch, revision, writable, partial, indexBlob: indexEntry?.[2] }
}
export async function gitReview(root: string, tab: ReviewTab, file: string) {
  const run = await repository(root)
  if (tab === 'history') {
    const body = await run([
      'log',
      '--all',
      '--graph',
      '--max-count=60',
      '--no-show-signature',
      '--no-color',
      '--format=%h %cs %s'
    ])
    return { text: body.toString().slice(0, 65536), revision: '', writable: false, truncated: body.length > 65536 }
  }
  if (tab === 'blame') {
    await projectEditorFile(root, file)
    const body = await run(['blame', '--no-textconv', '--date=short', '-L', '1,+200', '--', file])
    return {
      text: body.toString().slice(0, 65536),
      revision: '',
      writable: false,
      truncated: body.length > 65536 || body.toString().split('\n').length > 200
    }
  }
  const { patch, revision, writable, partial } = await patchFor(run, root, file, tab === 'staged')
  return { text: patch.subarray(0, 65536).toString(), revision, writable, partial, truncated: patch.length > 65536 }
}
export async function applyGitReview(root: string, file: string, unstage: boolean, revision: string, lines?: number[]) {
  const run = await repository(root)
  const review = await patchFor(run, root, file, unstage)
  if (!review.writable || review.revision !== revision) return false
  if (lines !== undefined) {
    if (!review.partial) return false
    const base = review.indexBlob ? await run(['cat-file', 'blob', review.indexBlob]) : Buffer.alloc(0)
    if (base.includes(0) || !Buffer.from(base.toString()).equals(base)) return false
    const patch = selectedPatch(file, review.patch.toString(), base.toString(), !!review.indexBlob, unstage, lines)
    if (!patch) return false
    await run(['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--whitespace=nowarn', '-'], Buffer.from(patch))
    return true
  }
  await run(
    ['apply', '--cached', '--binary', '--whitespace=nowarn', ...(unstage ? ['--reverse'] : []), '-'],
    review.patch
  )
  return true
}
export async function createGitBranch(root: string, name: string, head: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(name) || !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
    throw Error('Invalid branch or commit')
  const run = await repository(root)
  await run(['check-ref-format', '--branch', name])
  await run(
    ['update-ref', '--stdin'],
    Buffer.from('start\nverify HEAD ' + head + '\ncreate refs/heads/' + name + ' ' + head + '\nprepare\ncommit\n')
  )
}
