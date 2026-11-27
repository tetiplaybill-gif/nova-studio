import type { FC, ReactNode } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { ConversationSidebarToggleButton } from '@renderer/components/chat/shell/ConversationSidebarToggleButton'
import { ConversationTopBarPortalHost } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import { NavbarHeader } from '@renderer/components/Navbar'

interface HeaderNavbarProps {
  conversationControls?: ReactNode
  conversationTitle?: string
  showSidebarControls?: boolean
  sidebarOpen?: boolean
  onSidebarToggle?: () => void
}

const HeaderNavbar: FC<HeaderNavbarProps> = ({
  conversationControls,
  conversationTitle,
  showSidebarControls = true,
  sidebarOpen,
  onSidebarToggle
}) => {
  const [preferredShowSidebar] = usePreference('topic.tab.show')
  const showSidebar = sidebarOpen ?? preferredShowSidebar

  return (
    <NavbarHeader className="home-navbar relative" style={{ height: 'var(--navbar-height)' }}>
      <div className="-mx-1 flex h-full min-w-0 flex-1 items-center justify-between overflow-hidden">
        <div data-navbar-left-occupant className="flex min-w-0 flex-1 items-center overflow-hidden">
          {showSidebarControls && (
            <ConversationSidebarToggleButton
              sidebarOpen={showSidebar}
              onSidebarToggle={onSidebarToggle}
              tooltipPlacement="bottom"
            />
          )}
          <ConversationTopBarPortalHost>
            {conversationControls}
            {conversationTitle && (
              <>
                <span aria-hidden="true" className="shrink-0 text-muted-foreground">
                  /
                </span>
                <span title={conversationTitle} className="min-w-0 truncate text-sm font-medium">
                  {conversationTitle}
                </span>
              </>
            )}
          </ConversationTopBarPortalHost>
        </div>
      </div>
    </NavbarHeader>
  )
}

export default HeaderNavbar
