import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Blocks,
  BookOpen,
  CalendarClock,
  Clapperboard,
  Code2,
  Files,
  Film,
  House,
  Image as ImageIcon,
  Languages,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  Wallet
} from 'lucide-react'
import {
  Activity,
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { useSidebarResize } from '@renderer/components/Sidebar'
import { useTabs } from '@renderer/hooks/tab'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { getDefaultRouteTitle } from '@renderer/utils/routeTitle'

import GlobalSearchPopup from '../GlobalSearch/GlobalSearchPopup'
import { ChatDirectory } from './ChatDirectory'
import { useNovaCode } from './useNovaCode'
import { useWorkspaceHistory } from './useWorkspaceHistory'
import { CodeDirectory } from './WorkstationDirectory'
import { WorkstationJobs } from './WorkstationJobs'

import './Workstation.css'
import './prismChatMode.css'

const modes = [
  [Code2, 'Code', '编程', '/app/code'],
  [MessageSquare, 'Chat', '对话', '/app/chat']
] as const
// The essentials only, in one list. Code (agents) and Chat are modes; Automations sits in the
// Code sidebar. Notes, analysis, browser, mini apps, launchpad and release notes stay reachable by
// URL, global search and Settings → About.
const tools = [
  [Clapperboard, '/app/create'],
  [ImageIcon, '/app/paintings'],
  [Film, '/app/video'],
  [AudioLines, '/app/audio'],
  [Languages, '/app/translate'],
  [BookOpen, '/app/knowledge'],
  [Files, '/app/files'],
  [Blocks, '/app/marketplace'],
  [Wallet, '/app/nova']
] as const

const compactQuery = '(max-width: 760px)'
function subscribeToCompactWidth(listener: () => void) {
  const media = window.matchMedia(compactQuery)
  media.addEventListener('change', listener)
  return () => media.removeEventListener('change', listener)
}
const isCompactWidth = () => window.matchMedia(compactQuery).matches

export function WorkstationRail() {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const { activeTab, tabs, setActiveTab, openTab } = useTabs()
  const novaCode = useNovaCode()
  const compact = useSyncExternalStore(subscribeToCompactWidth, isCompactWidth)
  const [foldedOverride, setFoldedOverride] = useState<boolean | null>(null)
  const folded = foldedOverride ?? compact
  const [directoryWidth, setDirectoryWidth] = useState(256)
  const resizeDirectory = useCallback((width: number) => setDirectoryWidth(Math.min(280, Math.max(180, width))), [])
  const { sidebarRef, startResizing } = useSidebarResize(directoryWidth, resizeDirectory)
  const history = useWorkspaceHistory()
  const [titleNav, setTitleNav] = useState<HTMLElement | null>(null)
  useEffect(() => setTitleNav(document.getElementById('obs-title-nav')), [])
  const navigationId = useId()
  const [selectedMode, setSelectedMode] = useState<'code' | 'chat'>('code')
  const [allTools, showTools] = useState(false)
  const drawerId = useId()
  const toolTrigger = useRef<HTMLButtonElement>(null)
  const drawer = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState('')
  const targets = tools.map(([icon, url]) => ({ url, icon, title: getDefaultRouteTitle(url) }))
  const matches = targets.filter(({ title }) => title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
  useEffect(() => {
    if (!allTools) return
    drawer.current?.querySelector('input')?.focus()
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !drawer.current?.contains(e.target) && !toolTrigger.current?.contains(e.target))
        showTools(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [allTools])
  const current = activeTab?.url.split('?')[0]
  const mode =
    current === '/app/chat' ? 'chat' : current === '/app/code' || current === '/app/agents' ? 'code' : selectedMode
  // The render queue only matters where renders are made.
  const creativeRoute = ['/app/create', '/app/paintings', '/app/video', '/app/audio'].some(
    (path) => current === path || current?.startsWith(path + '/')
  )
  function go(url: string) {
    const found = tabs.reduce<(typeof tabs)[number] | undefined>((latest, tab) => {
      if (tab.url.split('?')[0] !== url) return latest
      return !latest || (latest.lastAccessTime ?? 0) < (tab.lastAccessTime ?? 0) ? tab : latest
    }, undefined)
    if (found) setActiveTab(found.id)
    else openTab(url)
  }

  function switchMode(next: 'code' | 'chat', url: string) {
    setSelectedMode(next)
    go(url)
  }
  return (
    <aside
      className="obs-directory"
      data-folded={folded || undefined}
      style={{ '--obs-directory-width': `${directoryWidth}px` } as CSSProperties}>
      <div ref={sidebarRef} className="obs-directory-frame">
        <nav id={navigationId} aria-label={zh ? '工作区' : 'Workspaces'} className="obs-directory-rail">
          {folded ? (
            <header className="obs-rail-head">
              <button
                type="button"
                title={t('nova_ui.nav.home')}
                aria-label={t('nova_ui.nav.home')}
                data-workstation-home
                aria-current={current === '/app/home' ? 'page' : undefined}
                onClick={() => go('/app/home')}>
                <House size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                title={folded ? (zh ? '展开侧栏' : 'Expand sidebar') : zh ? '折叠侧栏' : 'Collapse sidebar'}
                aria-expanded={!folded}
                aria-controls={navigationId}
                onClick={() => setFoldedOverride(!folded)}>
                {folded ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
              </button>
              <button
                type="button"
                title={t('nova_ui.prism.back')}
                aria-label={t('nova_ui.prism.back')}
                disabled={!history.back}
                onClick={history.back}>
                <ArrowLeft size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                title={t('nova_ui.prism.forward')}
                aria-label={t('nova_ui.prism.forward')}
                disabled={!history.forward}
                onClick={history.forward}>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="obs-search"
                title={zh ? '搜索' : 'Search'}
                aria-label={zh ? '搜索' : 'Search'}
                onClick={() => void GlobalSearchPopup.show()}>
                <Search size={15} />
              </button>
            </header>
          ) : (
            titleNav &&
            createPortal(
              <>
                <button
                  type="button"
                  title={t('nova_ui.nav.home')}
                  aria-label={t('nova_ui.nav.home')}
                  data-workstation-home
                  aria-current={current === '/app/home' ? 'page' : undefined}
                  onClick={() => go('/app/home')}>
                  <House size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  title={t('nova_ui.prism.back')}
                  aria-label={t('nova_ui.prism.back')}
                  disabled={!history.back}
                  onClick={history.back}>
                  <ArrowLeft size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  title={t('nova_ui.prism.forward')}
                  aria-label={t('nova_ui.prism.forward')}
                  disabled={!history.forward}
                  onClick={history.forward}>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              </>,
              titleNav
            )
          )}
          <div className={folded ? undefined : 'obs-rail-top'}>
            <div className="obs-modes" data-mode={mode} role="group" aria-label={t('nova_ui.prism.mode')}>
              <span className="obs-mode-indicator" aria-hidden="true" />
              {modes.map(([Icon, en, cn, url], index) => {
                const next = index === 0 ? 'code' : 'chat'
                return (
                  <button
                    key={url}
                    type="button"
                    title={zh ? cn : en}
                    aria-label={zh ? cn : en}
                    aria-pressed={mode === next}
                    aria-current={current === url ? 'page' : undefined}
                    onClick={() => switchMode(next, url)}>
                    <Icon size={14} aria-hidden="true" />
                    <span>{zh ? cn : en}</span>
                  </button>
                )
              })}
            </div>

            {!folded && (
              <>
                <button
                  type="button"
                  className="obs-search"
                  title={zh ? '搜索' : 'Search'}
                  aria-label={zh ? '搜索' : 'Search'}
                  onClick={() => void GlobalSearchPopup.show()}>
                  <Search size={15} />
                </button>
                <button
                  type="button"
                  title={folded ? (zh ? '展开侧栏' : 'Expand sidebar') : zh ? '折叠侧栏' : 'Collapse sidebar'}
                  aria-expanded={!folded}
                  aria-controls={navigationId}
                  onClick={() => setFoldedOverride(!folded)}>
                  {folded ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
                </button>
              </>
            )}
          </div>

          {(mode === 'code' || folded) && (
            <div className="obs-library">
              <button
                type="button"
                aria-label={mode === 'code' ? t('nova_ui.prism.code.new_conversation') : t('chat.conversation.new')}
                title={mode === 'code' ? t('nova_ui.prism.code.new_conversation') : t('chat.conversation.new')}
                disabled={mode === 'code' && novaCode.busy}
                onClick={() => (mode === 'code' ? void novaCode.startConversation() : go('/app/home'))}>
                <Plus size={16} aria-hidden="true" />
                <span>{mode === 'code' ? t('nova_ui.prism.code.new_conversation') : t('chat.conversation.new')}</span>
              </button>
              {mode === 'code' && (
                <button
                  type="button"
                  aria-label={t('nova_ui.prism.automations')}
                  title={t('nova_ui.prism.automations')}
                  aria-current={current === '/app/scheduled-tasks' ? 'page' : undefined}
                  onClick={() => go('/app/scheduled-tasks')}>
                  <CalendarClock size={16} aria-hidden="true" />
                  <span>{t('nova_ui.prism.automations')}</span>
                </button>
              )}
            </div>
          )}
          <Activity mode={mode === 'chat' && !folded ? 'visible' : 'hidden'}>
            <ChatDirectory
              onNewChat={() => go('/app/home')}
              onOpenKnowledge={() => go('/app/knowledge')}
              knowledgeActive={current === '/app/knowledge'}
            />
          </Activity>
          <Activity mode={mode === 'code' && !folded ? 'visible' : 'hidden'}>
            <CodeDirectory />
          </Activity>
          <footer className="obs-rail-foot">
            {creativeRoute && <WorkstationJobs />}
            <button
              type="button"
              aria-label={zh ? '所有工具' : 'All tools'}
              title={zh ? '所有工具' : 'All tools'}
              ref={toolTrigger}
              aria-controls={drawerId}
              aria-expanded={allTools}
              onClick={() => showTools(!allTools)}>
              <Menu size={16} />
              <span>{zh ? '所有工具' : 'All tools'}</span>
            </button>
            <button
              type="button"
              aria-label={t('nova_ui.prism.customizations')}
              title={t('nova_ui.prism.customizations')}
              onClick={() => openSettingsTab('/settings/appearance')}>
              <SlidersHorizontal size={16} aria-hidden="true" />
              <span>{t('nova_ui.prism.customizations')}</span>
            </button>
            <button
              type="button"
              title={zh ? '设置' : 'Settings'}
              aria-label={zh ? '设置' : 'Settings'}
              aria-current={current?.startsWith('/settings') ? 'page' : undefined}
              onClick={() => openSettingsTab()}>
              <Settings2 size={16} />
              <span>{zh ? '设置' : 'Settings'}</span>
            </button>
          </footer>
        </nav>
      </div>
      {!folded && (
        <div
          className="obs-sidebar-sash"
          role="separator"
          aria-orientation="vertical"
          aria-controls={navigationId}
          aria-label={t('nova_ui.prism.sidebar_width')}
          aria-valuemin={180}
          aria-valuemax={280}
          aria-valuenow={directoryWidth}
          tabIndex={0}
          onMouseDown={startResizing}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            resizeDirectory(directoryWidth + (event.key === 'ArrowLeft' ? -12 : 12))
          }}
        />
      )}

      {allTools && (
        <div
          className="obs-tool-drawer"
          ref={drawer}
          id={drawerId}
          role="region"
          aria-label={zh ? '工具目录' : 'Tool directory'}
          onPointerDown={(event) => {
            // Account menus are portaled, but still belong to this drawer.
            if (event.target instanceof Node && !event.currentTarget.contains(event.target)) event.stopPropagation()
          }}
          onKeyDown={(e) => {
            if (!e.defaultPrevented && e.key === 'Escape') {
              showTools(false)
              toolTrigger.current?.focus()
            }
          }}>
          <div className="obs-command-list">
            <label>
              <Search size={14} />
              <input
                type="search"
                aria-label={zh ? '筛选工具' : 'Filter tools'}
                placeholder={zh ? '筛选工具…' : 'Filter tools…'}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            {matches.map(({ url, title, icon: Icon }) => (
              <button
                type="button"
                key={url}
                data-tool-route={url}
                aria-current={current === url ? 'page' : undefined}
                onClick={() => {
                  go(url)
                  showTools(false)
                  setFilter('')
                  toolTrigger.current?.focus()
                }}>
                <Icon size={15} aria-hidden="true" />
                <span>{title}</span>
              </button>
            ))}
            {!matches.length && <p>{zh ? '没有匹配的工具' : 'No matching tools'}</p>}
          </div>
        </div>
      )}
    </aside>
  )
}
