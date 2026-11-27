import '@renderer/components/chat/shell/prismConversation.css'
import { FileCode2, GitCompareArrows, LayoutList, Plug, SquareTerminal } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { useOptionalTabsContext } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'

type Target = { panel: 'changes' | 'files'; terminal?: false } | { panel?: undefined; terminal: true }

/**
 * Antigravity-style Overview for a coding conversation: review the agent's changes, browse the
 * project or open its terminal, all scoped to the folder this conversation works in.
 */
export function ProjectOverviewButton({ workspaceId, name }: { workspaceId: string; name: string }) {
  const { t } = useTranslation()
  const tabsContext = useOptionalTabsContext()
  const [open, setOpen] = useState(false)
  const label = t('nova_ui.prism.overview.title')
  // Detached windows have no tab strip to open the project view in.
  if (!tabsContext) return null
  const { tabs, openTab, updateTab, setActiveTab } = tabsContext

  async function show(target: Target) {
    setOpen(false)
    try {
      await ipcApi.request('workstation.activate', { workspaceId })
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('nova_ui.prism.code.folder_unavailable')))
      return
    }
    const existing = tabs.find((tab) => parseAppRouteUrl(tab.url)?.pathname === '/app/code')
    const url = parseAppRouteUrl(existing?.url ?? '/app/code')!
    url.searchParams.set('view', 'project')
    if (target.panel) url.searchParams.set('panel', target.panel)
    if (target.terminal) url.searchParams.set('terminal', 'open')
    const next = url.pathname + url.search
    if (!existing) {
      openTab(next)
      return
    }
    updateTab(existing.id, { url: next })
    setActiveTab(existing.id)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon" aria-label={label} title={label}>
          <LayoutList size={16} aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="prism-overview" aria-label={label}>
        <div className="prism-overview-title" title={name}>
          <LayoutList size={15} aria-hidden="true" />
          {name}
        </div>
        <Button type="button" variant="ghost" onClick={() => void show({ panel: 'changes' })}>
          <GitCompareArrows size={14} aria-hidden="true" />
          {t('nova_ui.prism.overview.review')}
        </Button>
        <Button type="button" variant="ghost" onClick={() => void show({ panel: 'files' })}>
          <FileCode2 size={14} aria-hidden="true" />
          {t('nova_ui.prism.overview.files')}
        </Button>
        <Button type="button" variant="ghost" onClick={() => void show({ terminal: true })}>
          <SquareTerminal size={14} aria-hidden="true" />
          {t('nova_ui.prism.overview.terminal')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            setOpen(false)
            openSettingsTab('/settings/mcp/servers')
          }}>
          <Plug size={14} aria-hidden="true" />
          {t('nova_ui.prism.overview.mcp')}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
