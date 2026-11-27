import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useInvalidateCache } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { useTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import {
  createNovaCodeSession,
  findRecentProjectFolder,
  NovaCodeModelMissingError,
  prepareNovaCodeAgent,
  NovaCodeProviderOffError
} from '@renderer/services/novaCode/novaCodeAgent'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { conversationRouteUrl } from '@shared/utils/conversationRoute'

/** Code-mode actions shared by the rail's New Conversation button and the project folder list. */
export function useNovaCode() {
  const { t } = useTranslation()
  const { openTab } = useTabs()
  const invalidate = useInvalidateCache()
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [busy, setBusy] = useState(false)

  /** Native folder picker → opens the folder as the window's project and registers it for conversations. */
  const addFolder = useCallback(async (): Promise<AgentWorkspaceEntity | null> => {
    const project = await ipcApi.request('workstation.open', {})
    if (!project) return null
    const workspace = await ipcApi.request('ai.agent.workspace.register', {
      path: AbsoluteFilePathSchema.parse(project.root),
      name: project.name
    })
    await invalidate('/agent-workspaces')
    return workspace
  }, [invalidate])

  const startConversation = useCallback(
    async (workspaceId?: string) => {
      if (busy) return
      setBusy(true)
      try {
        // Fail fast (signed out, no model) before asking for a folder.
        await prepareNovaCodeAgent(defaultModelId)
        let target = workspaceId
        if (!target) {
          const current = await ipcApi.request('workstation.current')
          if (current) {
            target = (
              await ipcApi.request('ai.agent.workspace.register', {
                path: AbsoluteFilePathSchema.parse(current.root),
                name: current.name
              })
            ).id
          } else {
            target = (await findRecentProjectFolder()) ?? (await addFolder())?.id
          }
        }
        if (!target) return
        const session = await createNovaCodeSession(target, defaultModelId)
        await invalidate(['/agent-sessions', '/agents', '/agent-workspaces'])
        openTab(conversationRouteUrl({ conversationType: 'agent', conversationId: session.id }), {
          title: t('nova_ui.prism.code.untitled')
        })
      } catch (error) {
        if (error instanceof NovaCodeProviderOffError) {
          toast.error(t('nova_ui.prism.code.signed_out'))
          openSettingsTab(error.providerId === 'nova' ? '/settings/profile' : '/settings/provider')
          return
        }
        toast.error(
          error instanceof NovaCodeModelMissingError
            ? t('nova_ui.prism.code.model_missing')
            : formatErrorMessageWithPrefix(error, t('nova_ui.prism.code.start_failed'))
        )
      } finally {
        setBusy(false)
      }
    },
    [addFolder, busy, defaultModelId, invalidate, openTab, t]
  )

  return { addFolder, startConversation, busy }
}
