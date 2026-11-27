import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { ChevronDown, PanelLeft, Search, Settings2, Wrench } from 'lucide-react'
import type { FC, MouseEvent } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BUILTIN_TOOLS_GROUP_KEY, settingsMenu } from '@renderer/components/settingsMenu'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import SettingsFocusScroll from '@renderer/pages/settings/settingsSearch/SettingsFocusScroll'
import SettingsFocusUrl from '@renderer/pages/settings/settingsSearch/SettingsFocusUrl'
import SettingsSearchBox from '@renderer/pages/settings/settingsSearch/SettingsSearchBox'
import { SettingsSearchDomIdsProvider } from '@renderer/pages/settings/settingsSearch/SettingsSearchDomIds'
import { openExternalWebsite } from '@renderer/services/website'

import '@renderer/assets/styles/controlDeck.css'
import NovaAccountCard from './NovaAccountCard'

const builtinTools = settingsMenu.filter((item) => item.builtinTool)

const groups = [...new Set(settingsMenu.map((item) => item.groupKey))]
const directory = settingsMenu.filter((item) => !item.builtinTool || item === builtinTools[0])

const SettingsPage: FC = () => {
  const location = useLocation()
  const navigate = useNavigate()
  const { pathname } = location
  const { t } = useTranslation()
  const isMacTransparentWindow = useMacTransparentWindow()
  // Anchor-lookup scope for SettingsFocusScroll (this tab's content column)
  const contentRef = useRef<HTMLDivElement>(null)
  // The full-width search field mounts only while a search session is active;
  // the quiet header icon opens it, leaving the search page collapses it back
  const [searchOpen, setSearchOpen] = useState(pathname === '/settings/search')
  useEffect(() => {
    setSearchOpen(pathname === '/settings/search')
  }, [pathname])

  const [category, setCategory] = useState<string | undefined>()
  const [directoryOpen, setDirectoryOpen] = useState(true)
  const directoryId = useId()
  const activeItem = settingsMenu.find((item) => pathname === item.route || pathname.startsWith(item.route + '/'))
  const currentGroup = activeItem?.groupKey
  useEffect(() => {
    setCategory((previous) => (previous && currentGroup ? currentGroup : previous))
  }, [currentGroup])

  const isActive = (path: string) => pathname === path || pathname.startsWith(`${path}/`)
  const activeBuiltinTool = builtinTools.some((item) => isActive(item.route))
  const go = (path: string) => navigate({ to: path })

  const openExternalLink = (event: MouseEvent<HTMLDivElement>) => {
    if (event.type === 'auxclick' && event.button !== 1) return
    const anchor = (event.target as Element).closest<HTMLAnchorElement>('a[href]')
    if (!anchor || !/^https?:\/\//i.test(anchor.getAttribute('href') ?? '')) return
    event.preventDefault()
    event.stopPropagation()
    void openExternalWebsite(anchor.href)
  }

  const chooseCategory = (group?: string) => {
    setCategory(group)
    setDirectoryOpen(true)
    const first = directory.find((item) => item.groupKey === group)
    if (first && currentGroup !== group) void go(first.route)
  }

  return (
    <SettingsSearchDomIdsProvider>
      <div
        className="nova-control-deck"
        data-ui="settings.view"
        data-transparent={isMacTransparentWindow || undefined}
        onClickCapture={openExternalLink}
        onAuxClickCapture={openExternalLink}>
        <div className="nova-control-body">
          {directoryOpen && (
            <aside id={directoryId} data-ui="settings.navigation" className="nova-control-directory">
              <div className="nova-control-directory-title">
                <Settings2 size={16} aria-hidden="true" />
                {t('title.settings')}
              </div>
              <nav aria-label={t('title.settings')}>
                {groups
                  .filter((group) => !category || group === category)
                  .map((group) => (
                    <section key={group}>
                      <h2>{t(group)}</h2>
                      {directory
                        .filter((item) => item.groupKey === group)
                        .map((item) => {
                          const active = item.builtinTool ? activeBuiltinTool : isActive(item.route)
                          return (
                            <button
                              type="button"
                              key={item.route}
                              data-active={active || undefined}
                              aria-current={active ? 'page' : undefined}
                              onClick={() => go(item.route)}>
                              {item.builtinTool ? <Wrench /> : item.icon}
                              <span>{t(item.builtinTool ? BUILTIN_TOOLS_GROUP_KEY : item.titleKey)}</span>
                              {item.builtinTool && <ChevronDown className="nova-control-caret" />}
                            </button>
                          )
                        })}
                    </section>
                  ))}
              </nav>
              <div className="nova-control-account">
                <NovaAccountCard />
              </div>
            </aside>
          )}
          <main className="nova-control-workspace">
            <header className="nova-control-header">
              <button
                type="button"
                aria-label={t(directoryOpen ? 'common.collapse' : 'common.expand')}
                className="nova-control-directory-toggle"
                aria-expanded={directoryOpen}
                aria-controls={directoryOpen ? directoryId : undefined}
                onClick={() => setDirectoryOpen(!directoryOpen)}>
                <PanelLeft size={16} />
              </button>
              <h1>{t(activeItem?.titleKey ?? (searchOpen ? 'common.search' : 'title.settings'))}</h1>
              <div className="nova-control-search">
                {searchOpen ? (
                  <SettingsSearchBox onCollapse={() => setSearchOpen(false)} />
                ) : (
                  <button
                    type="button"
                    aria-label={t('settings.search.placeholder')}
                    onClick={() => setSearchOpen(true)}>
                    <Search size={15} />
                    <span>{t('common.search')}</span>
                  </button>
                )}
              </div>
            </header>
            <div className="nova-control-tabs">
              <div role="group" aria-label={t('title.settings')} className="nova-control-categories">
                {groups.map((group) => (
                  <button
                    type="button"
                    key={group}
                    aria-pressed={category === group}
                    onClick={() => chooseCategory(group)}>
                    {t(group)}
                  </button>
                ))}
                <button type="button" aria-pressed={category === undefined} onClick={() => chooseCategory()}>
                  {t('common.all')}
                </button>
              </div>
            </div>
            {activeBuiltinTool && (
              <nav aria-label={t(BUILTIN_TOOLS_GROUP_KEY)} className="nova-control-tools">
                {builtinTools.map((tool) => (
                  <button
                    key={tool.route}
                    type="button"
                    aria-current={isActive(tool.route) ? 'page' : undefined}
                    data-active={isActive(tool.route) || undefined}
                    onClick={() => go(tool.route)}>
                    {tool.icon}
                    {t(tool.titleKey)}
                  </button>
                ))}
              </nav>
            )}
            <div ref={contentRef} data-ui="settings.content" className="nova-control-outlet">
              <Outlet />
              <SettingsFocusUrl />
              <SettingsFocusScroll scopeRef={contentRef} />
            </div>
          </main>
        </div>
      </div>
    </SettingsSearchDomIdsProvider>
  )
}

export default SettingsPage
