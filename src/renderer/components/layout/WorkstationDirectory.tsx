import { ChevronDown, FileCode2, FolderPlus, Pin, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useQuery } from '@data/hooks/useDataApi'
import { useTabs } from '@renderer/hooks/tab'
import { usePins } from '@renderer/hooks/usePins'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { getDefaultRouteTitle } from '@renderer/utils/routeTitle'
import { type AgentWorkspaceEntity, AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { ProjectAnalysis } from '@shared/ipc/schemas/workstation'
import { CONVERSATION_ROUTES, conversationRouteUrl } from '@shared/utils/conversationRoute'

import { CodeFolder, CodeSessionRow } from './CodeFolder'
import { useNovaCode } from './useNovaCode'

function samePath(a: string | undefined, b: string) {
  if (!a) return false
  const trim = (value: string) => value.replace(/[\\/]+$/, '')
  return trim(a) === trim(b)
}

export function CodeDirectory() {
  const { i18n, t } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const { activeTab, tabs, setActiveTab, openTab, updateTab } = useTabs()
  const [project, setProject] = useState<ProjectAnalysis | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const { addFolder, startConversation, busy } = useNovaCode()
  const { data: workspaces } = useQuery('/agent-workspaces')
  const { pinnedIds, togglePin } = usePins('session')
  const { data: pinnedPage } = useQuery('/agent-sessions', {
    query: { ids: [...pinnedIds], limit: 50 },
    enabled: pinnedIds.length > 0
  })
  const pinnedSessions = pinnedIds.length > 0 ? (pinnedPage?.items ?? []) : []
  const pinSession = (sessionId: string) =>
    void togglePin(sessionId).catch((err) => toast.error(formatErrorMessageWithPrefix(err, t('common.error'))))
  const activeRoute = activeTab ? parseAppRouteUrl(activeTab.url) : undefined
  const activeSessionId =
    activeRoute?.pathname === CONVERSATION_ROUTES.agent.path
      ? activeRoute.searchParams.get(CONVERSATION_ROUTES.agent.keyParam)
      : null
  const folders = (workspaces ?? []).filter((workspace) => workspace.type === AGENT_WORKSPACE_TYPE.USER)
  const activeFolderId = folders.find((workspace) => samePath(project?.root, workspace.path))?.id
  useEffect(() => {
    if (activeFolderId)
      setExpanded((current) => (current.has(activeFolderId) ? current : new Set(current).add(activeFolderId)))
  }, [activeFolderId])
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

  async function addProject() {
    setLoading(true)
    setError(false)
    try {
      const workspace = await addFolder()
      if (workspace) {
        setExpanded((current) => new Set(current).add(workspace.id))
        void refresh()
        showProject()
      }
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }

  async function activate(workspace: AgentWorkspaceEntity) {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(workspace.id) && samePath(project?.root, workspace.path)) next.delete(workspace.id)
      else next.add(workspace.id)
      return next
    })
    if (samePath(project?.root, workspace.path)) return
    try {
      const opened = await ipcApi.request('workstation.activate', { workspaceId: workspace.id })
      if (opened) setProject(opened)
    } catch (err) {
      toast.error(formatErrorMessageWithPrefix(err, t('nova_ui.prism.code.folder_unavailable')))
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
          aria-label={t('nova_ui.prism.code.add_folder')}
          title={t('nova_ui.prism.code.add_folder')}
          disabled={loading}
          onClick={() => void addProject()}>
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      {error && <p role="alert">{t('common.error')}</p>}
      {pinnedSessions.length > 0 && (
        <>
          <div className="obs-project-header">
            <span>{t('nova_ui.prism.code.pinned')}</span>
          </div>
          <ul className="obs-code-sessions obs-code-pinned">
            {pinnedSessions.map((session) => (
              <CodeSessionRow
                key={session.id}
                session={session}
                active={session.id === activeSessionId}
                pinned
                onTogglePin={() => pinSession(session.id)}
                onOpen={() =>
                  openTab(conversationRouteUrl({ conversationType: 'agent', conversationId: session.id }), {
                    title: session.name || t('nova_ui.prism.code.untitled')
                  })
                }
              />
            ))}
          </ul>
        </>
      )}
      {folders.length === 0 ? (
        <button className="obs-code-empty" type="button" disabled={loading} onClick={() => void addProject()}>
          <FolderPlus size={15} aria-hidden="true" />
          <span>{t('nova_ui.prism.code.no_folders')}</span>
        </button>
      ) : (
        <ul className="obs-code-folders">
          {folders.map((workspace) => (
            <CodeFolder
              key={workspace.id}
              workspace={workspace}
              active={samePath(project?.root, workspace.path)}
              expanded={expanded.has(workspace.id)}
              activeSessionId={activeSessionId}
              busy={busy}
              pinnedIds={pinnedIds}
              onTogglePin={pinSession}
              onToggle={() => void activate(workspace)}
              onNewConversation={() => void startConversation(workspace.id)}
              onShowProject={() =>
                void (async () => {
                  await activate(workspace)
                  showProject()
                })()
              }
            />
          ))}
        </ul>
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
