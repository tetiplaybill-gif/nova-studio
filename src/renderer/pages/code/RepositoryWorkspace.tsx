import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useOpenFilePreviewTab } from '@renderer/components/FilePreview'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { ProjectAnalysis, GitWorkspaceState, GitReview } from '@shared/ipc/schemas/workstation'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

import { IndexSelection } from './IndexSelection'
import { RepositoryFiles } from './RepositoryFiles'
import { RepositoryOperations } from './RepositoryOperations'

import './RepositoryWorkspace.css'
const ProjectEditor = lazy(() => import('./ProjectEditor'))
type Tab = 'changes' | 'staged' | 'history' | 'blame' | 'operations' | 'files'
export default function RepositoryWorkspace({ tab, onSelectTab }: { tab: Tab; onSelectTab: (tab: Tab) => void }) {
  const { i18n } = useTranslation(),
    zh = i18n.language.startsWith('zh')
  const [project, setProject] = useState<ProjectAnalysis | null>(null),
    [git, setGit] = useState<GitWorkspaceState | null>(null)
  const [file, setFile] = useState(''),
    [other, setOther] = useState(''),
    [branch, setBranch] = useState('')
  const [loadedReview, setReview] = useState<{ scope: string; value: GitReview } | null>(null),
    [status, setStatus] = useState(''),
    [error, setError] = useState(false),
    [busy, setBusy] = useState(false)
  const [version, bump] = useState(0)
  const seq = useRef(0),
    current = useRef('')
  const preview = useOpenFilePreviewTab()
  const [editing, setEditing] = useState<{ id: string; file: string; path: AbsoluteFilePath } | null>(null)
  const refresh = useCallback(async () => {
    const ticket = ++seq.current
    try {
      const next = await ipcApi.request('workstation.current')
      const state = next ? await ipcApi.request('workstation.git', { id: next.id }) : null
      if (ticket !== seq.current) return
      if (current.current !== (next?.id ?? '')) {
        current.current = next?.id ?? ''
        setFile(state?.changes[0]?.path ?? '')
        setOther('')
        setBranch('')
        setStatus('')
      }
      setProject(next)
      setGit(state)
      bump((n) => n + 1)
    } catch {
      if (ticket === seq.current) setError(true)
    }
  }, [])
  useIpcOn('workstation.changed', () => void refresh())
  useEffect(() => {
    void refresh()
    const tick = setInterval(() => {
      if (!document.hidden) void refresh()
    }, 15000)
    return () => {
      seq.current++
      clearInterval(tick)
    }
  }, [refresh])
  const id = project?.id
  const scope = JSON.stringify([id, file, tab])
  const review = loadedReview?.scope === scope ? loadedReview.value : null
  useEffect(() => {
    let live = true
    setError(false)
    if (id && git?.state === 'ready' && tab !== 'operations' && tab !== 'files' && (file || tab === 'history')) {
      ipcApi
        .request('workstation.review', { id, file, tab })
        .then((value) => {
          if (live) setReview({ scope, value })
        })
        .catch(() => {
          if (live) {
            setReview(null)
            setError(true)
          }
        })
    }
    return () => {
      live = false
    }
  }, [id, file, git?.state, tab, version, scope])
  const actions: Record<Tab, string> = {
    files: zh ? '项目文件' : 'Project files',
    operations: zh ? '仓库操作' : 'Repository actions',
    changes: zh ? '工作区差异' : 'Changes',
    staged: zh ? '暂存区差异' : 'Staged',
    history: zh ? '提交历史' : 'History',
    blame: zh ? '逐行归属' : 'Blame'
  }
  async function editFromPanel(file: string) {
    if (!id) return
    try {
      const path = AbsoluteFilePathSchema.parse(await ipcApi.request('workstation.editor', { id, file }))
      if (current.current === id) {
        setFile(file)
        setEditing({ id, file, path })
        onSelectTab('files')
      }
    } catch {
      setError(true)
    }
  }
  async function act(action: 'folder' | 'branch' | 'index' | 'editor' | 'preview', lines?: number[]) {
    if (busy) return
    setBusy(true)
    setError(false)
    setStatus('')
    try {
      if (action === 'folder') {
        await ipcApi.request('workstation.open', {})
        await refresh()
        return
      }
      if (!id) return
      if (action === 'editor' || action === 'preview') {
        const path = AbsoluteFilePathSchema.parse(await ipcApi.request('workstation.editor', { id, file }))
        if (current.current !== id) return
        if (action === 'editor') setEditing({ id, file, path })
        else preview(path)
        return
      }
      const result =
        action === 'branch'
          ? await ipcApi.request('workstation.branch', { id, name: branch, head: git!.head })
          : await ipcApi.request('workstation.index', {
              id,
              file,
              unstage: tab === 'staged',
              lines,
              revision: review!.revision
            })
      await refresh()
      const messages = {
        done: zh ? '已完成' : 'Done',
        canceled: zh ? '已取消' : 'Canceled',
        eof: zh
          ? '请同时选择文件末尾相关的新增和删除行，以保留末行换行状态。'
          : 'Select the related additions and removals at the end of the file together to preserve the line ending.',
        changed:
          action === 'branch'
            ? zh
              ? '分支未创建，请检查名称和当前提交。'
              : 'Branch was not created. Check the name and current commit.'
            : zh
              ? '未应用所选更改。请核对最新差异后重试。'
              : 'Selection was not applied. Review the latest diff and try again.'
      }
      setStatus(messages[result])
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="nova-repository" aria-label={zh ? '代码工作区' : 'Repository workspace'}>
      <header>
        <h2>{project?.name ?? (zh ? '项目工作区' : 'Project workspace')}</h2>
        <div className="nova-repo-header-tools">
          <button disabled={busy} onClick={() => void act('folder')}>
            {zh ? '打开项目文件夹' : 'Open project folder'}
          </button>
        </div>
      </header>
      {project && (
        <>
          <nav className="nova-repo-controls" aria-label={zh ? '仓库工具' : 'Repository tools'}>
            {(Object.keys(actions) as Tab[]).map((key) => (
              <button
                key={key}
                aria-pressed={tab === key}
                onClick={() => {
                  onSelectTab(key)
                  setStatus('')
                }}>
                {actions[key]}
              </button>
            ))}
          </nav>
          <div className="nova-repo-body">
            {tab === 'files' ? (
              <>
                <RepositoryFiles id={project.id} version={version} edit={(file) => void editFromPanel(file)} />
                {editing?.id === project.id && (
                  <Suspense fallback={null}>
                    <ProjectEditor
                      key={editing.path}
                      path={editing.path}
                      owner={'repository:' + project.id}
                      version={version}
                    />
                  </Suspense>
                )}
              </>
            ) : git?.state === 'ready' && tab === 'operations' ? (
              <RepositoryOperations
                key={project.id}
                id={project.id}
                git={git}
                version={version}
                refresh={refresh}
                edit={(file) => void editFromPanel(file)}
              />
            ) : git?.state === 'ready' ? (
              <>
                <div className="nova-repo-controls">
                  <b>{git.branch}</b>
                  <input
                    aria-label={zh ? '新分支名称' : 'New branch name'}
                    placeholder={zh ? '新分支名称' : 'New branch name'}
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    maxLength={128}
                  />
                  <button
                    disabled={busy || !branch || !git.head || git.head === '(initial)'}
                    onClick={() => void act('branch')}>
                    {zh ? '创建分支' : 'Create branch'}
                  </button>
                </div>
                {tab !== 'history' && (
                  <div className="nova-repo-controls">
                    <label>
                      {zh ? '变更文件' : 'Changed file'}{' '}
                      <select
                        aria-label={zh ? '变更文件' : 'Changed file'}
                        value={file}
                        onChange={(e) => setFile(e.target.value)}>
                        <option value="">—</option>
                        {file && !git.changes.some((c) => c.path === file) && <option value={file}>{file}</option>}
                        {git.changes.map((c) => (
                          <option key={c.path} value={c.path}>
                            {c.index}
                            {c.worktree} · {c.path}
                          </option>
                        ))}
                      </select>
                    </label>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        setFile(other)
                      }}>
                      <input
                        aria-label={zh ? '项目相对路径' : 'Project relative path'}
                        value={other}
                        placeholder={zh ? '项目相对路径' : 'Project relative path'}
                        onChange={(e) => setOther(e.target.value)}
                      />
                      <button disabled={!other}>{zh ? '查看文件' : 'Inspect file'}</button>
                    </form>
                    <button disabled={busy || !file} onClick={() => void act('editor')}>
                      {zh ? '编辑文件' : 'Edit file'}
                    </button>
                    <button disabled={busy || !file} onClick={() => void act('preview')}>
                      {zh ? '预览文件' : 'Preview file'}
                    </button>
                  </div>
                )}
                {tab !== 'history' && editing?.id === project.id && editing.file === file && (
                  <Suspense fallback={null}>
                    <ProjectEditor
                      key={editing.path}
                      path={editing.path}
                      owner={'repository:' + project.id}
                      version={version}
                    />
                  </Suspense>
                )}
                {review && (
                  <>
                    {review.partial && (tab === 'staged' || tab === 'changes') ? (
                      <IndexSelection
                        key={scope + review.revision}
                        text={review.text}
                        unstage={tab === 'staged'}
                        busy={busy}
                        onApply={(lines) => void act('index', lines)}
                      />
                    ) : (
                      <pre tabIndex={0}>{review.text || (zh ? '暂无记录' : 'No entries')}</pre>
                    )}
                    {review.truncated && <small>{zh ? '仅显示部分结果' : 'Showing a partial result'}</small>}
                    {(tab === 'changes' || tab === 'staged') && (
                      <button disabled={busy || !review.writable} onClick={() => void act('index')}>
                        {tab === 'changes' ? (zh ? '暂存文件' : 'Stage file') : zh ? '撤销暂存' : 'Unstage file'}
                      </button>
                    )}
                  </>
                )}
              </>
            ) : (
              <p>{zh ? '此文件夹没有可读取的 Git 仓库。' : 'Git is unavailable for this folder.'}</p>
            )}
          </div>
        </>
      )}
      {status && <p role="status">{status}</p>}
      {error && (
        <p role="alert">
          {zh
            ? '读取或执行失败，请检查项目、文件和当前状态。'
            : 'Could not complete the request. Check the project, file and current state.'}
        </p>
      )}
    </section>
  )
}
