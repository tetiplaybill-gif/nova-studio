import { ChevronDown, FileCode2, FolderOpen, Pin, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useTabs } from '@renderer/hooks/tab'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { getDefaultRouteTitle } from '@renderer/utils/routeTitle'
import type { ProjectAnalysis } from '@shared/ipc/schemas/workstation'

export function CodeDirectory() {
  const { i18n, t } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const { activeTab, tabs, setActiveTab, openTab, updateTab } = useTabs()
  const [project, setProject] = useState<ProjectAnalysis | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const revision = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++revision.current
    try {
      const next = await ipcApi.request('workstation.current')
      if (request === revision.current) {
        setProject(next)
        setError(false)
      }
    } catch {
      if (request === revision.current) setError(true)
    }
  }, [])
  useIpcOn('workstation.changed', () => void refresh())
  useEffect(() => {
    void refresh()
    return () => {
      revision.current++
    }
  }, [refresh])

  function showProject() {
    const tab = tabs.find((entry) => parseAppRouteUrl(entry.url)?.pathname === '/app/code')
    if (!tab) {
      openTab('/app/code?view=project')
      return
    }
    const url = parseAppRouteUrl(tab.url)!
    url.searchParams.set('view', 'project')
    updateTab(tab.id, { url: url.pathname + url.search })
    setActiveTab(tab.id)
  }

  async function openProject() {
    setLoading(true)
    setError(false)
    try {
      const opened = await ipcApi.request('workstation.open', {})
      if (opened) {
        setProject(opened)
        showProject()
      }
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }

  const documents = tabs.filter(
    (tab) => !tab.url.startsWith('/app/chat') && !tab.url.startsWith('/app/agents') && !tab.url.startsWith('/settings')
  )
  return (
    <div className="obs-document-tree">
      <div className="obs-project-header">
        <span>{t('nova_ui.prism.projects')}</span>
        <button
          type="button"
          aria-label={t('nova_ui.prism.open_project')}
          disabled={loading}
          onClick={() => void openProject()}>
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      {error && <p role="alert">{t('common.error')}</p>}
      {project ? (
        <button className="obs-project-link" type="button" title={project.root} onClick={showProject}>
          <FolderOpen size={15} aria-hidden="true" />
          <span>{project.name}</span>
        </button>
      ) : (
        <p>{t('nova_ui.prism.no_project')}</p>
      )}
      <details open>
        <summary>
          <ChevronDown size={13} aria-hidden="true" />
          {t('nova_ui.prism.open_documents')}
          <small>{documents.length}</small>
        </summary>
        <ul>
          {documents.map((tab) => {
            const title = tab.title || getDefaultRouteTitle(tab.url)
            const Icon = tab.isPinned ? Pin : FileCode2
            return (
              <li key={tab.id}>
                <button
                  type="button"
                  title={title}
                  aria-label={(zh ? '切换到 ' : 'Switch to ') + title}
                  aria-current={tab.id === activeTab?.id ? 'true' : undefined}
                  onClick={() => setActiveTab(tab.id)}>
                  <Icon size={13} aria-hidden="true" />
                  <span>{title}</span>
                </button>
              </li>
            )
          })}
        </ul>
      </details>
    </div>
  )
}
