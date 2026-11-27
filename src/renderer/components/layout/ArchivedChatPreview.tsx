import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'
import { useDataChange, useInfiniteQuery } from '@data/hooks/useDataApi'
import type { Topic } from '@shared/data/types/topic'

const ARCHIVE_QUERY = { inTrash: true, includeSiblings: false } as const

export function ArchivedChatPreview({
  topic,
  pending,
  onClose,
  onRestore,
  onExport
}: {
  topic: Topic
  pending: boolean
  onClose: () => void
  onRestore: () => void
  onExport: () => void
}) {
  const { t } = useTranslation()
  const { pages, error, isLoading, isRefreshing, hasNext, loadNext, refresh } = useInfiniteQuery(
    '/topics/:topicId/messages',
    {
      params: { topicId: topic.id },
      query: ARCHIVE_QUERY,
      limit: 40
    }
  )
  useDataChange('/topics/:id', () => void refresh(), { routeParams: { id: topic.id } })
  const messages = [...pages].reverse().flatMap((page) => page.items.map(({ message }) => message))
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{topic.name || t('nova_ui.home.untitled')}</DialogTitle>
          <DialogDescription>
            {t('common.archive')} · {t('common.preview')}
          </DialogDescription>
        </DialogHeader>
        <div className="obs-archived-chat-transcript">
          {isLoading && <p role="status">{t('common.loading')}</p>}
          {error ? (
            <Button variant="ghost" onClick={() => void refresh()}>
              {t('common.retry')}
            </Button>
          ) : (
            <>
              {hasNext && (
                <Button variant="outline" size="sm" disabled={isRefreshing} onClick={loadNext}>
                  {t('nova_ui.prism.load_more')}
                </Button>
              )}
              {!isLoading && messages.length === 0 && <p>{t('agent.right_pane.flow.no_messages.title')}</p>}
              {messages.map((message) => (
                <article key={message.id}>
                  <strong>{message.role === 'user' ? t('common.you') : t('common.assistant_one')}</strong>
                  <div>
                    {(message.data.parts ?? []).map((part, index) => {
                      if (part.type === 'text' && part.text.trim()) return <pre key={index}>{part.text}</pre>
                      if (part.type === 'file' && part.filename) return <p key={index}>{part.filename}</p>
                      return null
                    })}
                  </div>
                </article>
              ))}
            </>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onExport} disabled={pending || isLoading || Boolean(error)}>
            {t('chat.topics.export.md.label')}
          </Button>
          <Button onClick={onRestore} disabled={pending}>
            {t('settings.data.trash.restore.label')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
