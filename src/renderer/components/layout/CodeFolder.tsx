import {
  ChevronDown,
  Ellipsis,
  Folder,
  FolderOpen,
  LoaderCircle,
  Pin,
  PinOff,
  Plus,
  ShieldAlert,
  SquareTerminal
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input
} from '@cherrystudio/ui'
import { useInvalidateCache, useMutation, useQuery } from '@data/hooks/useDataApi'
import { useCloseConversationTabs, useTabs } from '@renderer/hooks/tab'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { buildAgentSessionTopicId } from '@renderer/utils/agentSession'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import { conversationRouteUrl } from '@shared/utils/conversationRoute'

type Editor = { kind: 'folder'; name: string } | { kind: 'session'; session: AgentSessionEntity; name: string }

/** One project folder in the Code sidebar with the coding conversations that run in it. */
export function CodeFolder({
  workspace,
  active,
  expanded,
  activeSessionId,
  busy,
  pinnedIds,
  onTogglePin,
  onToggle,
  onNewConversation,
  onShowProject
}: {
  workspace: AgentWorkspaceEntity
  active: boolean
  expanded: boolean
  activeSessionId: string | null
  busy: boolean
  pinnedIds: readonly string[]
  onTogglePin: (sessionId: string) => void
  onToggle: () => void
  onNewConversation: () => void
  onShowProject: () => void
}) {
  const { t } = useTranslation()
  const { openTab, tabs, updateTab } = useTabs()
  const invalidate = useInvalidateCache()
  const closeConversationTabs = useCloseConversationTabs()
  const [menuOpen, setMenuOpen] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const [removing, setRemoving] = useState(false)
  const [pending, setPending] = useState(false)
  const { data } = useQuery('/agent-sessions', {
    query: { workspaceId: workspace.id, limit: 50 },
    enabled: expanded
  })
  const sessions = data?.items ?? []
  const { trigger: renameFolder } = useMutation('PATCH', '/agent-workspaces/:workspaceId', {
    refresh: ['/agent-workspaces', '/agent-sessions']
  })
  const { trigger: renameSession } = useMutation('PATCH', '/agent-sessions/:sessionId', {
    refresh: ['/agent-sessions']
  })

  async function run(task: () => Promise<void>, failure: string) {
    setPending(true)
    try {
      await task()
      return true
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, failure))
      return false
    } finally {
      setPending(false)
    }
  }

  async function deleteSession(session: AgentSessionEntity) {
    await run(async () => {
      const result = await ipcApi.request('ai.agent.session.delete', { sessionIds: [session.id] })
      closeConversationTabs('agents', result.deletedIds)
      await invalidate(['/agent-sessions', '/pins'])
    }, t('agent.session.delete.error.failed'))
  }

  const editName = editor?.name.trim() ?? ''
  const Icon = expanded ? FolderOpen : Folder

  return (
    <li className="obs-code-folder" data-active={active || undefined}>
      <div className="obs-code-folder-head">
        <button
          type="button"
          className="obs-code-folder-link"
          aria-expanded={expanded}
          title={workspace.path}
          onClick={onToggle}
          onContextMenu={(event) => {
            event.preventDefault()
            setMenuOpen(true)
          }}>
          <ChevronDown size={12} aria-hidden="true" className="obs-code-chevron" />
          <Icon size={14} aria-hidden="true" />
          <span>{workspace.name}</span>
        </button>
        <button
          type="button"
          className="obs-code-folder-action"
          aria-label={t('nova_ui.prism.code.new_in_folder', { name: workspace.name })}
          title={t('nova_ui.prism.code.new_in_folder', { name: workspace.name })}
          disabled={busy}
          onClick={onNewConversation}>
          {busy ? <LoaderCircle size={13} className="motion-safe:animate-spin" /> : <Plus size={13} />}
        </button>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="obs-code-folder-action"
              aria-label={t('common.more') + ' · ' + workspace.name}>
              <Ellipsis size={13} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start">
            <DropdownMenuItem onSelect={onNewConversation}>
              <Plus size={14} />
              {t('nova_ui.prism.code.new_conversation')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onShowProject}>
              <SquareTerminal size={14} />
              {t('nova_ui.prism.code.open_git')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                void ipcApi
                  .request('system.shell.open_path', workspace.path)
                  .catch((error) =>
                    toast.error(formatErrorMessageWithPrefix(error, t('nova_ui.prism.code.folder_unavailable')))
                  )
              }>
              <FolderOpen size={14} />
              {t('nova_ui.prism.code.reveal')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setEditor({ kind: 'folder', name: workspace.name })}>
              {t('common.rename')}
            </DropdownMenuItem>
            <DropdownMenuItem className="text-destructive" onSelect={() => setRemoving(true)}>
              {t('nova_ui.prism.code.remove_folder')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {expanded && (
        <ul className="obs-code-sessions">
          {sessions.length === 0 && (
            <li>
              <button type="button" className="obs-code-session obs-code-session-empty" onClick={onNewConversation}>
                <span>{t('nova_ui.prism.code.no_conversations')}</span>
              </button>
            </li>
          )}
          {sessions.map((session) => (
            <CodeSessionRow
              key={session.id}
              session={session}
              active={session.id === activeSessionId}
              pinned={pinnedIds.includes(session.id)}
              onTogglePin={() => onTogglePin(session.id)}
              onOpen={() =>
                openTab(conversationRouteUrl({ conversationType: 'agent', conversationId: session.id }), {
                  title: session.name || t('nova_ui.prism.code.untitled')
                })
              }
              onRename={() => setEditor({ kind: 'session', session, name: session.name })}
              onDelete={() => void deleteSession(session)}
            />
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={!!editor}
        onOpenChange={(open) => {
          if (!open && !pending) setEditor(undefined)
        }}
        title={t('common.rename')}
        content={
          <Input
            autoFocus
            aria-label={t('common.rename')}
            maxLength={255}
            value={editor?.name ?? ''}
            onChange={(event) => setEditor((current) => current && { ...current, name: event.target.value })}
          />
        }
        confirmText={t('common.save')}
        cancelText={t('common.cancel')}
        confirmLoading={pending}
        confirmDisabled={!editName}
        cancelDisabled={pending}
        onConfirm={async () => {
          if (!editor) return
          const done = await run(async () => {
            if (editor.kind === 'folder') {
              await renameFolder({ params: { workspaceId: workspace.id }, body: { name: editName } })
            } else {
              await renameSession({
                params: { sessionId: editor.session.id },
                body: { name: editName, isNameManuallyEdited: true }
              })
              const url = conversationRouteUrl({ conversationType: 'agent', conversationId: editor.session.id })
              for (const tab of tabs) if (tab.url === url) updateTab(tab.id, { title: editName })
            }
          }, t('common.error'))
          if (done) setEditor(undefined)
          return done
        }}
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={(open) => {
          if (!open && !pending) setRemoving(false)
        }}
        title={t('agent.session.workdir.delete.title')}
        description={t('agent.session.workdir.delete.content')}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={pending}
        cancelDisabled={pending}
        onConfirm={async () => {
          const done = await run(async () => {
            const result = await ipcApi.request('ai.agent.workspace.delete', { workspaceId: workspace.id })
            closeConversationTabs('agents', result.deletedIds)
            await invalidate(['/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels'])
          }, t('agent.session.workdir.delete.error.failed'))
          if (done) setRemoving(false)
          return done
        }}
      />
    </li>
  )
}

export function CodeSessionRow({
  session,
  active,
  pinned,
  onOpen,
  onTogglePin,
  onRename,
  onDelete
}: {
  session: AgentSessionEntity
  active: boolean
  pinned: boolean
  onOpen: () => void
  onTogglePin: () => void
  onRename?: () => void
  onDelete?: () => void
}) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const title = session.name || t('nova_ui.prism.code.untitled')
  const { isPending: running, awaitingApprovalAnchors } = useTopicStreamStatus(buildAgentSessionTopicId(session.id))
  const awaiting = awaitingApprovalAnchors.length > 0
  return (
    <li className="obs-code-session-row">
      <button
        type="button"
        className="obs-code-session"
        aria-current={active ? 'true' : undefined}
        title={title}
        onClick={onOpen}
        onContextMenu={(event) => {
          event.preventDefault()
          setMenuOpen(true)
        }}>
        {pinned && <Pin size={11} aria-hidden="true" className="obs-code-session-pin" />}
        <span>{title}</span>
        {awaiting ? (
          <ShieldAlert
            size={12}
            aria-label={t('selection.agent.capsule.needs_approval')}
            className="obs-code-attention"
          />
        ) : (
          running && (
            <LoaderCircle
              size={12}
              aria-label={t('history.records.status.running')}
              className="motion-safe:animate-spin"
            />
          )
        )}
      </button>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            type="button"
            className="obs-code-session-more"
            aria-label={t('common.more') + ' · ' + title}>
            <Ellipsis size={13} aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start">
          <DropdownMenuItem onSelect={onTogglePin}>
            {pinned ? <PinOff size={14} /> : <Pin size={14} />}
            {t(pinned ? 'chat.topics.unpin' : 'chat.topics.pin')}
          </DropdownMenuItem>
          {onRename && <DropdownMenuItem onSelect={onRename}>{t('common.rename')}</DropdownMenuItem>}
          {onDelete && (
            <DropdownMenuItem className="text-destructive" onSelect={onDelete}>
              {t('common.delete')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}
