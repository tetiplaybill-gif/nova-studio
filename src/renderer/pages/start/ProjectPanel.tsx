import { ChevronDown, Folder, FolderOpen, GitBranch, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { useModels } from '@renderer/hooks/useModel'
import { useNovaCatalog } from '@renderer/hooks/useNovaMedia'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { NOVA_PROVIDER_ID } from '@shared/data/presets/nova'
import { parseUniqueModelId } from '@shared/data/types/model'
import type { GitWorkspaceState, ProjectAnalysis } from '@shared/ipc/schemas/workstation'

import { recommendModels } from './workstationModels'

const priceUnits: Record<string, readonly [string, string]> = {
  prompt: ['input token', '输入词元'],
  image: ['image', '张'],
  second: ['second', '秒'],
  character: ['character', '字符']
}

export function ProjectPanel({ active }: { active: boolean }) {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [project, setProject] = useState<ProjectAnalysis | null>(null)
  const [git, setGit] = useState<GitWorkspaceState | null>(null)
  const [error, setError] = useState(false)
  const [picking, setPicking] = useState(false)
  const [recent, setRecent] = useState<string[]>(() => {
    try {
      const list: unknown = JSON.parse(localStorage.getItem('nova.studio.recentProjects') ?? '[]')
      return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string').slice(0, 6) : []
    } catch {
      return []
    }
  })
  const catalog = useNovaCatalog(() => true)
  const { models } = useModels({ enabled: true })
  const [defaults] = usePreference('workstation.model_defaults')
  const ranked = useMemo(
    () =>
      project
        ? recommendModels(
            project,
            catalog.models,
            new Map(
              models
                .filter((m) => m.providerId === NOVA_PROVIDER_ID)
                .map((m) => [
                  m.apiModelId ?? parseUniqueModelId(m.id).modelId,
                  {
                    context: m.contextWindow,
                    fast: m.supportsFastMode,
                    tools: m.capabilities.some((c) => c === 'function-call')
                  }
                ])
            ),
            defaults
          )
        : [],
    [project, catalog.models, models, defaults]
  )
  const revision = useRef<symbol | null>(null)
  const load = useCallback(async () => {
    const token = Symbol()
    revision.current = token
    try {
      const next = await ipcApi.request('workstation.current')
      const state = next ? await ipcApi.request('workstation.git', { id: next.id }) : null
      if (token === revision.current) {
        setProject(next)
        setGit(state)
        setError(false)
        if (next)
          setRecent((previous) => {
            if (previous[0] === next.root) return previous
            const list = [next.root, ...previous.filter((path) => path !== next.root)].slice(0, 6)
            try {
              localStorage.setItem('nova.studio.recentProjects', JSON.stringify(list))
            } catch {
              /* Optional preference. */
            }
            return list
          })
      }
    } catch {
      if (token === revision.current) setError(true)
    }
  }, [])
  useIpcOn('workstation.changed', () => {
    if (active) void load()
  })
  useEffect(() => {
    if (!active) return
    void load()
    const tick = setInterval(() => {
      if (!document.hidden) void load()
    }, 15000)
    return () => {
      clearInterval(tick)
      revision.current = null
    }
  }, [load, active])
  async function choose(recentPath?: string) {
    setPicking(true)
    try {
      const next = await ipcApi.request('workstation.open', { recentPath })
      if (next) {
        await load()
      }
    } catch {
      setError(true)
    } finally {
      setPicking(false)
    }
  }
  return (
    <section className="obs-project" aria-label={zh ? '项目工作区' : 'Project workspace'}>
      <header>
        <div>
          <h2>{project?.name ?? (zh ? '项目工作区' : 'Project workspace')}</h2>
        </div>
        <Button
          variant="outline"
          type="button"
          className="prism-open-folder"
          disabled={picking}
          onClick={() => void choose()}>
          <FolderOpen size={15} aria-hidden="true" />
          {picking ? (zh ? '正在读取…' : 'Reading…') : zh ? '打开文件夹' : 'Open folder'}
        </Button>
      </header>
      {error && (
        <p role="alert">
          {zh ? '读取失败，请重新选择文件夹。' : 'Could not read this workspace. Select the folder again.'}
        </p>
      )}
      {!project && (
        <div className="prism-project-empty">
          <Folder size={26} strokeWidth={1.25} aria-hidden="true" />
          <p>
            {zh
              ? '选择文件夹后，查看 Git 更改和适合该项目的模型。'
              : 'Choose a folder to see Git changes and models suited to its files.'}
          </p>
        </div>
      )}
      {project && (
        <>
          <dl className="obs-project-metadata">
            <div>
              <dt>{zh ? '路径' : 'Folder'}</dt>
              <dd title={project.root}>{project.root}</dd>
            </div>
            <div>
              <dt>{zh ? '扫描' : 'Scan'}</dt>
              <dd>
                {project.visited} {zh ? '项已检查' : 'entries inspected'}
                {project.partial ? (zh ? ' · 部分扫描' : ' · partial scan') : ''}
              </dd>
            </div>
          </dl>
          <details className="prism-git">
            <summary>
              <GitBranch size={15} />{' '}
              {git?.state === 'ready'
                ? git.branch + ' · ' + git.changes.length + (git.truncated ? '+' : '') + (zh ? ' 项更改' : ' changes')
                : git?.state === 'not_repository'
                  ? zh
                    ? '普通文件夹'
                    : 'Folder without Git'
                  : zh
                    ? 'Git 不可用'
                    : 'Git unavailable'}
            </summary>
            <ul>
              {git?.changes.map((c) => (
                <li key={c.path}>
                  <code>
                    {c.index}
                    {c.worktree}
                  </code>{' '}
                  {c.path}
                </li>
              ))}
            </ul>
          </details>
          <h3>{zh ? '推荐模型' : 'Recommended models'}</h3>
          <dl className="obs-project-models">
            {ranked.map((r) => (
              <div className="prism-recommendation" key={r.role}>
                <dt>
                  {
                    {
                      chat: zh ? '对话' : 'Chat',
                      code: zh ? '编程' : 'Code',
                      image: zh ? '图像' : 'Image',
                      video: zh ? '视频' : 'Video',
                      audio: zh ? '声音' : 'Audio'
                    }[r.role]
                  }
                </dt>
                <dd>
                  {r.name}
                  <small>
                    {r.evidence
                      ? r.evidence + (zh ? ' 个相关文件' : ' matching files')
                      : zh
                        ? '通用对话'
                        : 'General conversation'}
                    {r.role === 'code' && r.tools ? (zh ? ' · 支持工具调用' : ' · supports tool calls') : ''}
                    {r.context
                      ? ' · ' + r.context.toLocaleString(i18n.language) + (zh ? ' 词元上下文' : ' context tokens')
                      : ''}
                    {r.fast ? (zh ? ' · 支持快速模式' : ' · fast mode supported') : ''}
                    {r.price !== undefined ? ' · $' + r.price + '/' + (priceUnits[r.unit]?.[zh ? 1 : 0] ?? r.unit) : ''}
                  </small>
                </dd>
              </div>
            ))}
          </dl>
          {!ranked.length && (
            <p>
              {catalog.loading
                ? zh
                  ? '正在读取模型…'
                  : 'Loading models…'
                : zh
                  ? '暂无可验证的模型'
                  : 'No verified models available'}
            </p>
          )}
          {catalog.error && (
            <Button variant="ghost" type="button" onClick={() => void catalog.refresh()}>
              <RefreshCw size={14} />
              {zh ? '重试模型目录' : 'Retry catalog'}
            </Button>
          )}
        </>
      )}
      {recent.length > 0 && (
        <details className="prism-recent">
          <summary>
            <Folder size={15} aria-hidden="true" />
            {zh ? '最近项目' : 'Recent projects'} · {recent.length}
            <ChevronDown size={14} aria-hidden="true" />
          </summary>
          {recent.map((p) => (
            <Button variant="ghost" type="button" disabled={picking} title={p} key={p} onClick={() => void choose(p)}>
              {p.split(/[\\/]/).pop() || p}
            </Button>
          ))}
        </details>
      )}
    </section>
  )
}
