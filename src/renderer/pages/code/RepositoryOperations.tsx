import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type {
  RepositoryAction,
  RepositoryOutcome,
  RepositoryRefs,
  GitWorkspaceState
} from '@shared/ipc/schemas/workstation'

const messages: Record<RepositoryOutcome, [string, string]> = {
  done: ['已完成', 'Done'],
  canceled: ['已取消', 'Canceled'],
  stale: ['仓库已改变，请重新核对。', 'Repository changed. Review it again.'],
  hookRejected: [
    '提交说明未通过已启用的 NOVA 扩展规则。请在扩展设置中查看规则。',
    'The message failed an enabled NOVA extension’s commit rule. Review the package in extension settings.'
  ],
  noChanges: ['没有可用于此操作的更改。', 'No changes for this operation.'],
  busy: [
    '此仓库已有一项操作在等待确认或执行。',
    'Another operation is awaiting confirmation or running in this repository.'
  ],
  dirty: ['请先提交或储藏已跟踪文件的更改。', 'Commit or stash tracked changes first.'],
  inProgress: ['仓库正在合并、解决冲突或变基。', 'A merge, conflict or rebase is in progress.'],
  protected: ['此仓库操作需要使用本机 Git 终端。', 'Use your local Git terminal for this repository operation.'],
  identity: ['请先在 Git 中配置提交者姓名和邮箱。', 'Set the Git author name and email first.'],
  conflict: ['存在文件冲突，请检查并编辑冲突文件。', 'Review and edit the conflicting files.'],
  unavailable: [
    'Git 未能完成操作，请在终端查看仓库状态。',
    'Git could not complete the operation. Inspect the repository in the terminal.'
  ]
}
export function RepositoryOperations({
  id,
  version,
  git,
  refresh,
  edit
}: {
  id: string
  version: number
  git: GitWorkspaceState
  refresh: () => Promise<void>
  edit: (file: string) => void
}) {
  const zh = useTranslation().i18n.language.startsWith('zh'),
    loc = (cn: string, en: string) => (zh ? cn : en)
  const [refs, setRefs] = useState<RepositoryRefs>({ branches: [], stashes: [] }),
    [branch, setBranch] = useState(''),
    [stash, setStash] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false),
    [outcome, setOutcome] = useState<RepositoryOutcome | null>(null)
  const conflicts = git.changes.filter(
    (c) => c.index === 'U' || c.worktree === 'U' || c.index + c.worktree === 'AA' || c.index + c.worktree === 'DD'
  )
  const [file, setFile] = useState(''),
    [versions, setVersions] = useState<{ base: string | null; ours: string | null; theirs: string | null } | null>(null)
  useEffect(() => {
    let live = true
    ipcApi
      .request('workstation.refs', { id })
      .then((v) => {
        if (live) setRefs(v)
      })
      .catch(() => {
        if (live) setOutcome('unavailable')
      })
    return () => {
      live = false
    }
  }, [id, version])
  useEffect(() => {
    let live = true
    setVersions(null)
    if (file)
      ipcApi
        .request('workstation.conflict', { id, file })
        .then((v) => {
          if (live) setVersions(v)
        })
        .catch(() => {})
    return () => {
      live = false
    }
  }, [id, file, version])
  async function run(action: RepositoryAction) {
    if (busy) return
    setBusy(true)
    try {
      const result = await ipcApi.request('workstation.action', { id, action })
      setOutcome(result)
      if (result === 'done' && (action.kind === 'commit' || action.kind === 'stash')) setMessage('')
      await refresh()
    } catch {
      setOutcome('unavailable')
    } finally {
      setBusy(false)
    }
  }
  const target = refs.branches.find((r) => r.name === branch)
  return (
    <section className="nova-repo-operations">
      <div className="nova-repo-controls">
        <input
          aria-label={loc('提交或储藏说明', 'Commit or stash message')}
          placeholder={loc('提交或储藏说明', 'Commit or stash message')}
          value={message}
          maxLength={200}
          onChange={(e) => setMessage(e.target.value)}
        />
        <Button disabled={busy || !message.trim()} onClick={() => void run({ kind: 'commit', message })}>
          {loc('提交暂存更改', 'Commit staged changes')}
        </Button>
        <Button disabled={busy || !message.trim()} onClick={() => void run({ kind: 'stash', message })}>
          {loc('储藏已跟踪更改', 'Stash tracked changes')}
        </Button>
      </div>
      <div className="nova-repo-controls">
        <select
          aria-label={loc('切换分支', 'Switch branch')}
          value={branch}
          onChange={(e) => setBranch(e.target.value)}>
          <option value="">{loc('选择本地分支', 'Choose local branch')}</option>
          {refs.branches
            .filter((b) => b.name !== git.branch)
            .map((b) => (
              <option key={b.name}>{b.name}</option>
            ))}
        </select>
        <Button
          disabled={busy || !target || branch === git.branch}
          onClick={() => target && void run({ kind: 'checkout', branch, oid: target.oid })}>
          {loc('切换', 'Switch')}
        </Button>
      </div>
      {refs.stashes.length > 0 && (
        <div className="nova-repo-controls">
          <select aria-label={loc('储藏记录', 'Stash list')} value={stash} onChange={(e) => setStash(e.target.value)}>
            <option value="">{loc('选择储藏', 'Choose stash')}</option>
            {refs.stashes.map((s) => (
              <option key={s.name} value={s.oid}>
                {s.name}
              </option>
            ))}
          </select>
          <Button
            disabled={busy || !refs.stashes.some((s) => s.oid === stash)}
            onClick={() => void run({ kind: 'applyStash', oid: stash })}>
            {loc('应用并保留储藏', 'Apply and keep stash')}
          </Button>
        </div>
      )}
      {conflicts.length > 0 && (
        <>
          <div className="nova-repo-controls">
            <select
              aria-label={loc('冲突文件', 'Conflicting files')}
              value={file}
              onChange={(e) => setFile(e.target.value)}>
              <option value="">{loc('选择冲突文件', 'Choose conflict')}</option>
              {conflicts.map((c) => (
                <option key={c.path}>{c.path}</option>
              ))}
            </select>
            <Button disabled={!file} onClick={() => edit(file)}>
              {loc('打开并编辑', 'Open for editing')}
            </Button>
            <Button disabled={busy || !file} onClick={() => void run({ kind: 'resolve', file })}>
              {loc('标记已解决', 'Mark resolved')}
            </Button>
          </div>
          {versions &&
            (['base', 'ours', 'theirs'] as const).map((side, i) => (
              <details key={side}>
                <summary>{zh ? ['共同祖先', '当前分支', '传入内容'][i] : side}</summary>
                <pre>{versions[side] ?? loc('此版本中没有文件', 'Absent in this version')}</pre>
              </details>
            ))}
        </>
      )}
      {outcome && <p role="status">{messages[outcome][zh ? 0 : 1]}</p>}
    </section>
  )
}
