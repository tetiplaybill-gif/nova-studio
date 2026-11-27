import { createHash } from 'node:crypto'
import { lstat, opendir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

import { mcpServerService } from '@data/services/McpServerService'
import type { RepositoryAction, RepositoryOutcome, RepositoryRefs } from '@shared/ipc/schemas/workstation'
import { allowNativeCommit } from '@shared/types/novaExtension'

import { LocalGitPolicyError, allowedGitPath, omitted, projectEditorFile, repository } from './gitService'

type Run = Awaited<ReturnType<typeof repository>>
class Refusal extends Error {
  constructor(readonly reason: RepositoryOutcome) {
    super(reason)
  }
}
function refuse(reason: RepositoryOutcome): never {
  throw new Refusal(reason)
}
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
function hash(...values: (Buffer | string)[]) {
  const digest = createHash('sha256')
  for (const value of values) digest.update(value).update('\0')
  return digest.digest('hex')
}
function fields(b: Buffer) {
  return b.toString().split('\0').filter(Boolean)
}
function refs(output: Buffer) {
  return output
    .toString()
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, name] = line.split('\0')
      if (!oid.test(id) || !name) throw Error('Unexpected reference')
      return { oid: id, name }
    })
}
export async function repositoryRefs(root: string): Promise<RepositoryRefs> {
  const run = await repository(root)
  const [branches, stashes] = await Promise.all([
    run(['for-each-ref', '--sort=refname', '--format=%(objectname)%00%(refname:lstrip=2)', 'refs/heads/']),
    run(['stash', 'list', '--no-color', '--format=%H%x00%gd %gs'])
  ])
  return { branches: refs(branches), stashes: refs(stashes) }
}
type FileEntry = { name: string; directory: boolean }
const sortFiles = (a: FileEntry, b: FileEntry) =>
  Number(b.directory) - Number(a.directory) || (a.name < b.name ? -1 : Number(a.name > b.name))
export async function projectFiles(root: string, dir: string, after?: FileEntry) {
  if (dir && !allowedGitPath(dir)) refuse('protected')
  const folder = path.join(await realpath(root), dir)
  if ((await realpath(folder)) !== folder) refuse('protected')
  const entries: FileEntry[] = []
  const limit = 500
  for await (const item of await opendir(folder)) {
    const file = dir ? dir + '/' + item.name : item.name
    if (!allowedGitPath(file) || omitted.has(item.name) || (!item.isFile() && !item.isDirectory())) continue
    const entry = { name: item.name, directory: item.isDirectory() }
    if (after && sortFiles(entry, after) <= 0) continue
    entries.push(entry)
    if (entries.length >= 2 * limit) {
      entries.sort(sortFiles)
      entries.length = limit + 1
    }
  }
  entries.sort(sortFiles)
  return { entries: entries.slice(0, limit), truncated: entries.length > limit }
}
async function conflictEntries(run: Run, file: string) {
  if (!allowedGitPath(file)) refuse('protected')
  const rows = fields(await run(['ls-files', '-u', '-z', '--', file]))
  if (!rows.length) refuse('stale')
  return rows.map((row) => {
    const match = /^(100644|100755) ([a-f0-9]+) ([123])\t(.+)$/.exec(row)
    if (!match || match[4] !== file) refuse('protected')
    return { stage: Number(match[3]), oid: match[2] }
  })
}
export async function conflictVersions(root: string, file: string) {
  const run = await repository(root),
    stages = await conflictEntries(run, file)
  const versions: { base: string | null; ours: string | null; theirs: string | null } = {
    base: null,
    ours: null,
    theirs: null
  }
  for (const stage of stages) {
    if (Number((await run(['cat-file', '-s', stage.oid])).toString()) > 65536) refuse('protected')
    const data = await run(['cat-file', 'blob', stage.oid])
    if (data.includes(0) || !Buffer.from(data.toString()).equals(data)) refuse('protected')
    versions[(['base', 'ours', 'theirs'] as const)[stage.stage - 1]] = data.toString()
  }
  return versions
}
async function protectFilters(run: Run, files: string[], source?: string) {
  if (!files.length) return
  const attrs = await run(
    ['check-attr', ...(source ? ['--source=' + source] : []), '-z', '--stdin', 'filter'],
    Buffer.from(files.join('\0') + '\0')
  )
  const values = attrs.toString().split('\0')
  for (let i = 2; i < values.length; i += 3) if (!['unset', 'unspecified'].includes(values[i])) refuse('protected')
}
async function snapshot(run: Run, root: string, action: RepositoryAction) {
  const status = await run([
    'status',
    '--branch',
    '--porcelain=v2',
    '--untracked-files=no',
    '-z',
    '--ignore-submodules=none',
    '--no-renames'
  ])
  const lines = fields(status)
  const head = lines.find((line) => line.startsWith('# branch.oid '))?.slice(13) ?? ''
  const branch = lines.find((line) => line.startsWith('# branch.head '))?.slice(14) ?? ''
  const changes = lines.filter((line) => !line.startsWith('# '))
  const gitDir = (await run(['rev-parse', '--absolute-git-dir'])).toString().trimEnd()
  if (action.kind !== 'resolve') {
    for (const marker of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'rebase-merge',
      'rebase-apply',
      'sequencer',
      'BISECT_START'
    ]) {
      try {
        await lstat(path.join(gitDir, marker))
        refuse('inProgress')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
    if (changes.some((line) => line.startsWith('u '))) refuse('inProgress')
  }
  let stamp = '',
    tree = '',
    mode = ''
  let files: string[] = []
  if (action.kind === 'commit') {
    if (!allowNativeCommit(mcpServerService.list({ isActive: true, type: 'inMemory' }).items, action.message))
      refuse('hookRejected')
    if (!branch || branch.startsWith('(') || branch.includes('\n')) refuse('protected')
    files = fields(await run(['diff', '--cached', '--name-only', '--no-renames', '-z', '--']))
    if (!files.length) refuse('noChanges')
    if (files.some((f) => !allowedGitPath(f))) refuse('protected')
    const signed = (await run(['config', '--type=bool', '--default=false', '--get', 'commit.gpgsign']))
      .toString()
      .trim()
    if (signed !== 'false') refuse('protected')
    try {
      await run(['-c', 'user.useConfigOnly=true', 'var', 'GIT_AUTHOR_IDENT'])
      await run(['-c', 'user.useConfigOnly=true', 'var', 'GIT_COMMITTER_IDENT'])
    } catch {
      refuse('identity')
    }
    tree = (await run(['write-tree'])).toString().trim()
    stamp = tree
  } else if (action.kind === 'checkout' || action.kind === 'applyStash') {
    if (changes.length) refuse('dirty')
    const refs = await repositoryRefs(root)
    const valid =
      action.kind === 'checkout'
        ? refs.branches.some((ref) => ref.name === action.branch && ref.oid === action.oid)
        : refs.stashes.some((ref) => ref.oid === action.oid)
    if (!valid || !oid.test(head)) refuse('stale')
    files = fields(await run(['diff', '--name-only', '--no-renames', '-z', head, action.oid, '--']))
    await protectFilters(run, files)
    await protectFilters(run, files, action.oid)
    if (
      action.kind === 'applyStash' &&
      (await run(['rev-list', '--parents', '-n', '1', action.oid])).toString().trim().split(' ').length !== 3
    )
      refuse('protected')
    stamp = action.oid
  } else if (action.kind === 'stash') {
    if (!oid.test(head) || !changes.length) refuse('noChanges')
    files = fields(await run(['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--']))
    const staged = fields(await run(['diff', '--cached', '--name-only', '--no-renames', '-z', '--']))
    files = Array.from(new Set([...files, ...staged]))
    if (!files.length || files.some((f) => !allowedGitPath(f))) refuse('protected')
    await protectFilters(run, files)
    await protectFilters(run, files, 'HEAD')
    stamp = hash(
      await run(['diff', '--binary', '--no-textconv', '--no-ext-diff', '--no-renames', 'HEAD', '--']),
      await run(['ls-files', '--stage', '-z'])
    )
  } else {
    const stages = await conflictEntries(run, action.file)
    const target = await projectEditorFile(root, action.file)
    const stat = await lstat(target)
    if (!stat.isFile() || stat.size > 524288) refuse('protected')
    const bytes = await readFile(target)
    if (bytes.includes(0) || /^(?:<{7,}|={7,}|>{7,}|\|{7,})(?:\s|$)/m.test(bytes.toString())) refuse('conflict')
    await protectFilters(run, [action.file])
    mode = stat.mode & 0o111 ? '100755' : '100644'
    tree = (await run(['hash-object', '--path', action.file, '--stdin'], bytes)).toString().trim()
    stamp = hash(tree, mode, JSON.stringify(stages))
    files = [action.file]
  }
  return { revision: hash(status, stamp, JSON.stringify(action)), head, branch, files, tree, mode }
}
const activeTransactions = new Set<string>()
export async function runRepositoryAction(
  root: string,
  action: RepositoryAction,
  approve: (detail: string) => Promise<boolean>
): Promise<RepositoryOutcome> {
  const key = await realpath(root).catch(() => null)
  if (!key) return 'unavailable'
  if (activeTransactions.has(key)) return 'busy'
  activeTransactions.add(key)
  try {
    const policy = action.kind === 'commit' || action.kind === 'applyStash' ? action.kind : undefined
    let run = await repository(root, policy)
    const original = await snapshot(run, root, action)
    const caption =
      action.kind === 'checkout'
        ? action.branch + ' @ ' + action.oid
        : action.kind === 'applyStash'
          ? action.oid
          : action.kind === 'resolve'
            ? action.file
            : action.message
    if (
      !(await approve(
        [
          root,
          original.branch + ' @ ' + original.head,
          caption,
          ...original.files.slice(0, 12),
          original.files.length > 12 ? '… (' + original.files.length + ')' : ''
        ]
          .filter(Boolean)
          .join('\n')
      ))
    )
      return 'canceled'
    run = await repository(root, policy)
    const current = await snapshot(run, root, action)
    if (current.revision !== original.revision) return 'stale'
    if (action.kind === 'commit') {
      const parent = oid.test(current.head) ? ['-p', current.head] : []
      const commit = (
        await run(
          ['-c', 'user.useConfigOnly=true', 'commit-tree', current.tree, ...parent, '-F', '-'],
          Buffer.from(action.message + '\n')
        )
      )
        .toString()
        .trim()
      if (!oid.test(commit)) return 'unavailable'
      const ref = 'refs/heads/' + current.branch
      const old = parent.length ? current.head : '0'.repeat(commit.length)
      await run(
        ['update-ref', '-m', 'commit: ' + action.message.split('\n')[0], '--stdin'],
        Buffer.from('start\nupdate ' + ref + ' ' + commit + ' ' + old + '\nprepare\ncommit\n')
      )
    } else if (action.kind === 'checkout') {
      await run(['switch', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore', '--', action.branch])
    } else if (action.kind === 'stash') {
      await run(['stash', 'push', '-m', action.message])
    } else if (action.kind === 'applyStash') {
      try {
        await run(['stash', 'apply', '--index', action.oid])
      } catch {
        if ((await run(['ls-files', '-u', '-z'])).length) return 'conflict'
        throw Error('Apply failed')
      }
    } else {
      const target = await projectEditorFile(root, action.file)
      if ((await lstat(target)).size > 524288) return 'stale'
      const resolved = (await run(['hash-object', '-w', '--path', action.file, '--stdin'], await readFile(target)))
        .toString()
        .trim()
      if (resolved !== current.tree) return 'stale'
      await run(['update-index', '--add', '--cacheinfo', current.mode, current.tree, action.file])
    }
    return 'done'
  } catch (e) {
    if (e instanceof LocalGitPolicyError) return 'protected'
    return e instanceof Refusal ? e.reason : 'unavailable'
  } finally {
    activeTransactions.delete(key)
  }
}
