import {
  Check,
  RotateCcw,
  Download,
  Ellipsis,
  Folder,
  FolderOpen,
  LoaderCircle,
  MessageSquare,
  Pin,
  PinOff,
  ShieldAlert
} from 'lucide-react'
import { type DragEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import type { TopicFolder } from '@shared/data/api/schemas/topics'
import type { Topic } from '@shared/data/types/topic'

type RowAction = 'stop' | 'pin' | 'rename' | 'export' | 'archive' | 'delete' | 'restore'

export function ChatDirectoryRow({
  topic,
  pinned,
  active,
  checked,
  disabled,
  pinDisabled,
  folders,
  onOpen,
  onAction,
  onMove,
  onDragStart,
  onDragEnd
}: {
  topic: Topic
  pinned: boolean
  active: boolean
  checked?: boolean
  disabled: boolean
  pinDisabled: boolean
  folders: TopicFolder[]
  onOpen: () => void
  onAction: (action: RowAction) => void
  onMove: (folderId: string | null) => void
  onDragStart: (event: DragEvent) => void
  onDragEnd: () => void
}) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const archived = Boolean(topic.deletedAt)
  const selecting = checked !== undefined
  const title = topic.name || t('nova_ui.home.untitled')
  const Icon = pinned ? Pin : MessageSquare
  const { isPending: streaming, awaitingApprovalAnchors } = useTopicStreamStatus(topic.id)
  const awaiting = !archived && awaitingApprovalAnchors.length > 0
  const running = !archived && streaming
  const destinations = folders.filter((folder) => folder.id !== topic.folderId)

  return (
    <li className="obs-chat-topic-row">
      <Button
        type="button"
        variant="ghost"
        className="obs-chat-topic-link"
        role={selecting ? 'checkbox' : undefined}
        aria-checked={checked}
        aria-current={!selecting && active ? 'true' : undefined}
        title={title}
        disabled={disabled}
        draggable={!selecting && !archived && !running && !awaiting && !disabled}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onContextMenu={(event) => {
          if (selecting || disabled) return
          event.preventDefault()
          setMenuOpen(true)
        }}
        onClick={onOpen}>
        {selecting ? (
          <i className="obs-topic-select" aria-hidden="true">
            {checked && <Check size={11} />}
          </i>
        ) : (
          <Icon size={13} aria-hidden="true" />
        )}
        <span>{title}</span>
        {running && (
          <LoaderCircle
            size={12}
            aria-label={t('history.records.status.running')}
            className="motion-safe:animate-spin"
          />
        )}
        {awaiting && <ShieldAlert size={12} aria-label={t('selection.agent.capsule.needs_approval')} />}
      </Button>
      {!selecting && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              className="obs-chat-topic-more"
              aria-label={t('common.more') + ' · ' + title}
              disabled={disabled}>
              <Ellipsis size={14} aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" className="max-h-72 overflow-y-auto">
            {running && <DropdownMenuItem onSelect={() => onAction('stop')}>{t('common.stop')}</DropdownMenuItem>}
            {!archived && (
              <>
                <DropdownMenuItem disabled={pinDisabled} onSelect={() => onAction('pin')}>
                  {pinned ? <PinOff size={14} /> : <Pin size={14} />}
                  {t(pinned ? 'chat.topics.unpin' : 'chat.topics.pin')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onAction('rename')}>{t('common.rename')}</DropdownMenuItem>
                {(topic.folderId || destinations.length > 0) && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>{t('chat.topics.move_to')}</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
                      {topic.folderId && (
                        <DropdownMenuItem onSelect={() => onMove(null)}>
                          <FolderOpen size={14} />
                          {t('nova_ui.prism.chat.root')}
                        </DropdownMenuItem>
                      )}
                      {destinations.map((folder) => (
                        <DropdownMenuItem key={folder.id} onSelect={() => onMove(folder.id)}>
                          <Folder size={14} />
                          <span className="truncate">{folder.name}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={() => onAction('export')}>
              <Download size={14} />
              {t('chat.topics.export.md.label')}
            </DropdownMenuItem>
            {archived ? (
              <DropdownMenuItem onSelect={() => onAction('restore')}>
                {t('settings.data.trash.restore.label')}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem disabled={running || awaiting} onSelect={() => onAction('archive')}>
                {t('common.archive')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              variant="destructive"
              disabled={pinned || running || awaiting}
              title={pinned ? t('recycle_bin.delete.pinned') : undefined}
              onSelect={() => onAction('delete')}>
              {t('common.delete_permanently')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {archived && (
        <Button
          variant="ghost"
          size="icon"
          type="button"
          className="obs-chat-topic-more"
          aria-label={t('nova_ui.prism.chat.restore_topic', { name: title })}
          title={t('settings.data.trash.restore.label')}
          disabled={disabled}
          onClick={() => onAction('restore')}>
          <RotateCcw size={14} aria-hidden="true" />
        </Button>
      )}
    </li>
  )
}
