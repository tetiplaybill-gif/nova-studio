import { Check, ChevronDown, Ellipsis, Folder, FolderOpen, ListChecks, Plus, Search, X } from 'lucide-react'
import { type DragEvent, useDeferredValue, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  Input
} from '@cherrystudio/ui'
import { useDataChange, useMutation, useQuery } from '@data/hooks/useDataApi'
import { useTabs } from '@renderer/hooks/tab'
import { usePins } from '@renderer/hooks/usePins'
import { mapApiTopicToRendererTopic, useTopicMutations, useTopics } from '@renderer/hooks/useTopic'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { getResourceTimeBucket } from '@renderer/utils/chat/resourceListBase'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { TopicFolder } from '@shared/data/api/schemas/topics'
import type { Topic } from '@shared/data/types/topic'
import { CONVERSATION_ROUTES, conversationRouteUrl } from '@shared/utils/conversationRoute'

import { ArchivedChatPreview } from './ArchivedChatPreview'
import { ChatDirectoryRow } from './ChatDirectoryRow'

const BATCH_LIMIT = 200
const TIME_GROUPS = [
  ['today', 'chat.topics.group.today'],
  ['yesterday', 'chat.topics.group.yesterday'],
  ['this-week', 'chat.topics.group.this_week'],
  ['earlier', 'chat.topics.group.earlier']
] as const
const NO_FOLDERS: TopicFolder[] = []

export function ChatDirectory({
  onNewChat,
  onOpenKnowledge,
  knowledgeActive
}: {
  onNewChat: () => void
  onOpenKnowledge: () => void
  knowledgeActive: boolean
}) {
  const { t } = useTranslation()
  const { activeTab, openTab, tabs, updateTab } = useTabs()
  const active = parseAppRouteUrl(activeTab?.url ?? '')
  const activeId =
    active?.pathname === CONVERSATION_ROUTES.assistant.path
      ? active.searchParams.get(CONVERSATION_ROUTES.assistant.keyParam)
      : undefined
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const selectTrigger = useRef<HTMLButtonElement>(null)
  const term = useDeferredValue(query.trim())
  const list = useTopics({ q: term, pageSize: 24 })
  const {
    pinnedIds,
    isLoading: pinsLoading,
    isRefreshing: pinsRefreshing,
    isMutating: pinsMutating,
    togglePin,
    error: pinsError
  } = usePins('topic')
  const [archiveOpen, setArchiveOpen] = useState(false)
  const archive = useTopics({ inTrash: true, q: term, pageSize: 24, enabled: archiveOpen })
  const { createTopic, updateTopic, deleteTopic, manageTopics, restoreTopic } = useTopicMutations()
  const folderQuery = useQuery('/topic-folders')
  const folders = folderQuery.data ?? NO_FOLDERS
  useDataChange('/topic-folders', () => void folderQuery.refetch())
  const { trigger: addFolder } = useMutation('POST', '/topic-folders', { refresh: ['/topic-folders'] })
  const { trigger: renameFolder } = useMutation('PATCH', '/topic-folders/:id', { refresh: ['/topic-folders'] })
  const { trigger: removeFolder } = useMutation('DELETE', '/topic-folders/:id', {
    refresh: ['/topics', '/topic-folders']
  })
  const { trigger: moveTopics } = useMutation('PATCH', '/topics/folder:batch', { refresh: ['/topics'] })

  const [selection, setSelection] = useState<Set<string> | null>(null)
  const [deleteIds, setDeleteIds] = useState<string[]>([])
  const [deleteArchived, setDeleteArchived] = useState<Topic>()
  const [preview, setPreview] = useState<Topic>()
  const [topicEditor, setTopicEditor] = useState<{ topic: Topic; name: string }>()
  const [dragged, setDragged] = useState<Topic>()
  const [dropTarget, setDropTarget] = useState<string>()
  const pinDisabled = pinsLoading || pinsRefreshing || pinsMutating
  const [removingFolder, setRemovingFolder] = useState<TopicFolder>()
  const [folderEditor, setFolderEditor] = useState<{ folderId?: string; name: string }>()
  const [folderError, setFolderError] = useState('')
  const [pending, setPending] = useState(false)
  const inFlight = useRef(false)
  const selecting = selection !== null
  const count = selection?.size ?? 0

  useEffect(() => {
    if (searchOpen) search.current?.focus()
  }, [searchOpen])

  function closeSearch() {
    setQuery('')
    setSearchOpen(false)
    searchTrigger.current?.focus()
  }

  function stopSelection() {
    setSelection(null)
    selectTrigger.current?.focus()
  }

  function toggleSelected(id: string) {
    setSelection((previous) => {
      if (!previous) return previous
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else if (next.size < BATCH_LIMIT) next.add(id)
      return next
    })
  }

  async function run(operation: () => Promise<void>, fallback = t('common.error')) {
    if (inFlight.current) return false
    inFlight.current = true
    setPending(true)
    try {
      await operation()
      return true
    } catch {
      toast.error(fallback)
      return false
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  async function applyBatch(ids: string[], action: 'move' | 'archive' | 'delete', folderId: string | null = null) {
    return run(async () => {
      const completed =
        action === 'move'
          ? (await moveTopics({ body: { topicIds: ids, folderId } })).movedIds.length
          : (await manageTopics(ids, action)).deletedCount
      if (action === 'archive' && completed > 0) setArchiveOpen(true)
      if (selection) stopSelection()
      const skipped = ids.length - completed
      const summary = t(
        action === 'move'
          ? 'chat.topics.manage.move.success'
          : action === 'archive'
            ? 'recycle_bin.moved_count'
            : 'common.delete_success',
        { count: completed }
      )
      if (skipped > 0) {
        toast.info(t('nova_ui.prism.chat.batch_result', { completed, skipped }))
      } else {
        toast.success(summary)
      }
    })
  }

  function editFolder(folder?: TopicFolder) {
    setFolderEditor({ folderId: folder?.id, name: folder?.name ?? '' })
    setFolderError('')
  }

  async function saveFolder() {
    if (!folderEditor?.name.trim() || inFlight.current) return
    const { folderId, name } = folderEditor
    await run(async () => {
      try {
        if (folderId) await renameFolder({ params: { id: folderId }, body: { name } })
        else await addFolder({ body: { name } })
        setFolderEditor(undefined)
      } catch (error) {
        if (isDataApiError(error) && error.code === ErrorCode.CONFLICT) {
          setFolderError(t('nova_ui.prism.chat.folder_exists'))
          return
        }
        throw error
      }
    })
  }

  function openTopic(topic: Topic) {
    openTab(conversationRouteUrl({ conversationType: 'assistant', conversationId: topic.id }))
  }

  function endDrag() {
    setDragged(undefined)
    setDropTarget(undefined)
  }

  function dropzone(target: string, receive: (topic: Topic) => void) {
    return {
      'data-drop-active': dropTarget === target || undefined,
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!dragged || selecting || pending || !event.dataTransfer.types.includes('application/x-nova-topic')) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        setDropTarget(target)
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setDropTarget((current) => (current === target ? undefined : current))
        }
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!dragged || selecting || pending || event.dataTransfer.getData('application/x-nova-topic') !== dragged.id)
          return
        event.preventDefault()
        event.stopPropagation()
        receive(dragged)
        endDrag()
      }
    }
  }

  function moveOne(topic: Topic, folderId: string | null) {
    if ((topic.folderId ?? null) !== folderId) void applyBatch([topic.id], 'move', folderId)
  }

  async function restoreArchived(topic: Topic) {
    await run(async () => {
      await restoreTopic(topic.id)
      setPreview((current) => (current?.id === topic.id ? undefined : current))
      toast.success(t('recycle_bin.restored'))
    }, t('recycle_bin.restore_failed'))
  }

  async function exportMarkdown(topic: Topic) {
    await run(async () => {
      const { exportTopicAsMarkdown } = await import('@renderer/services/ExportService')
      await exportTopicAsMarkdown({
        ...mapApiTopicToRendererTopic(topic),
        deletedAt: topic.deletedAt,
        name: topic.name || t('nova_ui.home.untitled')
      })
    }, t('chat.topics.export.failed'))
  }

  function topicRow(topic: Topic, pinned = false) {
    const isArchived = Boolean(topic.deletedAt)
    const checked = selecting && !isArchived ? selection?.has(topic.id) : undefined
    return (
      <ChatDirectoryRow
        key={topic.id}
        topic={topic}
        pinned={pinned}
        active={activeId === topic.id}
        checked={checked}
        disabled={pending || (checked === false && count >= BATCH_LIMIT)}
        pinDisabled={pinDisabled}
        folders={folders}
        onOpen={() => {
          if (isArchived) setPreview(topic)
          else if (selecting) toggleSelected(topic.id)
          else openTopic(topic)
        }}
        onAction={(action) => {
          switch (action) {
            case 'stop':
              void run(() => ipcApi.request('ai.stream.abort', { topicId: topic.id }))
              break
            case 'pin':
              void run(() => togglePin(topic.id))
              break
            case 'rename':
              setTopicEditor({ topic, name: topic.name })
              break
            case 'export':
              void exportMarkdown(topic)
              break
            case 'archive':
              void applyBatch([topic.id], 'archive')
              break
            case 'delete':
              if (isArchived) setDeleteArchived(topic)
              else setDeleteIds([topic.id])
              break
            case 'restore':
              void restoreArchived(topic)
              break
          }
        }}
        onMove={(id) => moveOne(topic, id)}
        onDragStart={(event) => {
          if (selecting || isArchived || pending) {
            event.preventDefault()
            return
          }
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('application/x-nova-topic', topic.id)
          setDragged(topic)
        }}
        onDragEnd={endDrag}
      />
    )
  }

  const folderIds = new Set(folders.map(({ id }) => id))
  const byId = new Map(list.topics.map((topic) => [topic.id, topic]))
  const pins = pinnedIds.flatMap((id) => {
    const topic = byId.get(id)
    return topic && (!topic.folderId || !folderIds.has(topic.folderId)) ? [topic] : []
  })
  const pinned = new Set(pinnedIds)
  const byFolder = new Map<string, Topic[]>()
  const root: Topic[] = []
  for (const topic of list.topics) {
    if (topic.folderId && folderIds.has(topic.folderId)) {
      const entries = byFolder.get(topic.folderId) ?? []
      entries.push(topic)
      byFolder.set(topic.folderId, entries)
    } else if (!pinned.has(topic.id)) {
      root.push(topic)
    }
  }

  const rootByTime = Map.groupBy(
    root.sort((first, second) => second.lastActivityAt.localeCompare(first.lastActivityAt)),
    (topic) => getResourceTimeBucket(topic.lastActivityAt)
  )
  const editName = topicEditor?.name.trim() ?? ''

  return (
    <div
      className="obs-chat-directory"
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          selecting &&
          !pending &&
          !deleteIds.length &&
          !removingFolder
        ) {
          stopSelection()
        }
      }}>
      <div className="obs-chat-directory-head">
        <Button variant="ghost" type="button" onClick={onNewChat}>
          <Plus size={15} aria-hidden="true" />
          <span>{t('chat.conversation.new')}</span>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          ref={searchTrigger}
          type="button"
          title={t('chat.topics.search.placeholder')}
          aria-label={t('chat.topics.search.placeholder')}
          aria-expanded={searchOpen}
          onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}>
          <Search size={14} aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          ref={selectTrigger}
          type="button"
          title={t('nova_ui.prism.chat.multi_select')}
          aria-label={t('nova_ui.prism.chat.multi_select')}
          aria-pressed={selecting}
          disabled={pending}
          onClick={() => (selecting ? stopSelection() : setSelection(new Set()))}>
          <ListChecks size={15} aria-hidden="true" />
        </Button>
      </div>
      {searchOpen && (
        <Input
          ref={search}
          className="obs-conversation-search"
          type="search"
          aria-label={t('chat.topics.search.placeholder')}
          placeholder={t('chat.topics.search.placeholder')}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              closeSearch()
            }
          }}
        />
      )}
      <div className="obs-document-tree obs-chat-tree">
        <div className="obs-project-header">
          <Button
            variant="ghost"
            type="button"
            aria-current={knowledgeActive ? 'page' : undefined}
            onClick={onOpenKnowledge}>
            <FolderOpen size={15} aria-hidden="true" />
            <span>{t('title.knowledge')}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            type="button"
            title={t('notes.new_folder')}
            aria-label={t('notes.new_folder')}
            disabled={pending}
            onClick={() => editFolder()}>
            <Plus size={14} aria-hidden="true" />
          </Button>
        </div>
        {folderEditor && (
          <form
            className="obs-chat-folder-form"
            onSubmit={(event) => {
              event.preventDefault()
              void saveFolder()
            }}>
            <Input
              autoFocus
              maxLength={80}
              className="obs-conversation-search"
              placeholder={t('nova_ui.prism.chat.folder_name')}
              aria-label={t('nova_ui.prism.chat.folder_name')}
              aria-invalid={!!folderError}
              value={folderEditor.name}
              disabled={pending}
              onChange={(event) => {
                setFolderEditor({ ...folderEditor, name: event.currentTarget.value })
                setFolderError('')
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  setFolderEditor(undefined)
                }
              }}
            />
            <Button
              type="submit"
              variant="ghost"
              size="icon"
              aria-label={t('common.save')}
              disabled={pending || !folderEditor.name.trim()}>
              <Check size={14} aria-hidden="true" />
            </Button>
            {folderError && <p role="alert">{folderError}</p>}
          </form>
        )}
        {pinsError && <p role="alert">{t('common.error')}</p>}
        {folderQuery.error && (
          <Button variant="ghost" onClick={() => void folderQuery.refetch()}>
            {t('common.retry')}
          </Button>
        )}
        {(pins.length > 0 || dragged) && (
          <details open>
            <summary
              {...dropzone('pin', (topic) => {
                if (!pinned.has(topic.id) && !pinDisabled) void run(() => togglePin(topic.id))
              })}>
              <ChevronDown size={13} aria-hidden="true" />
              {t('nova_ui.prism.pinned')}
            </summary>
            {!pins.length && <p>{t('nova_ui.prism.no_pinned')}</p>}
            <ul>{pins.map((topic) => topicRow(topic, true))}</ul>
          </details>
        )}
        <details open>
          <summary {...dropzone('root', (topic) => moveOne(topic, null))}>
            <ChevronDown size={13} aria-hidden="true" />
            {t('globalSearch.groups.recent')}
          </summary>
          {list.error && (
            <Button variant="ghost" onClick={() => void list.refetch()}>
              {t('common.retry')}
            </Button>
          )}
          {!list.isLoading && !root.length && !list.error && <p>{t('nova_ui.prism.no_recent')}</p>}
          {TIME_GROUPS.map(([bucket, label]) => {
            const rows = rootByTime.get(bucket)
            return rows?.length ? (
              <div className="obs-chat-time-section" key={bucket}>
                <span>{t(label)}</span>
                <ul>{rows.map((topic) => topicRow(topic))}</ul>
              </div>
            ) : null
          })}
        </details>
        {folders.map((folder) => {
          const entries = byFolder.get(folder.id) ?? []
          if (term && !entries.length) return null
          return (
            <div className="obs-chat-folder" key={folder.id}>
              <details open>
                <summary title={folder.name} {...dropzone(folder.id, (topic) => moveOne(topic, folder.id))}>
                  <ChevronDown size={13} aria-hidden="true" />
                  <Folder size={13} aria-hidden="true" />
                  <span>{folder.name}</span>
                </summary>
                <ul>{entries.map((topic) => topicRow(topic, pinned.has(topic.id)))}</ul>
              </details>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    aria-label={t('nova_ui.prism.chat.folder_options', { name: folder.name })}
                    disabled={pending}>
                    <Ellipsis size={15} aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="right" align="start">
                  <DropdownMenuItem
                    onSelect={() =>
                      void run(async () => {
                        openTopic(await createTopic({ folderId: folder.id }))
                      })
                    }>
                    {t('chat.conversation.new')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => editFolder(folder)}>{t('common.rename')}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setRemovingFolder(folder)}>{t('common.delete')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )
        })}
        {list.hasNext && (
          <Button variant="ghost" disabled={list.isRefreshing} onClick={() => list.loadNext()}>
            {t('nova_ui.prism.load_more')}
          </Button>
        )}
        <details open={archiveOpen} onToggle={(event) => setArchiveOpen(event.currentTarget.open)}>
          <summary>
            <ChevronDown size={13} aria-hidden="true" />
            {t('common.archive')}
          </summary>
          {archiveOpen && (
            <>
              {archive.error && (
                <Button variant="ghost" onClick={() => void archive.refetch()}>
                  {t('common.retry')}
                </Button>
              )}
              {!archive.isLoading && !archive.topics.length && !archive.error && (
                <p>{t('settings.data.trash.empty.section')}</p>
              )}
              <ul>{archive.topics.map((topic) => topicRow(topic))}</ul>
              {archive.hasNext && (
                <Button variant="ghost" disabled={archive.isRefreshing} onClick={archive.loadNext}>
                  {t('nova_ui.prism.load_more')}
                </Button>
              )}
            </>
          )}
        </details>
      </div>
      {selection && (
        <div className="obs-chat-batch" role="group" aria-label={t('nova_ui.prism.chat.multi_select')}>
          <div>
            <span role="status">{t('files.footer_selected_count', { count })}</span>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              title={t('common.cancel')}
              aria-label={t('common.cancel')}
              disabled={pending}
              onClick={stopSelection}>
              <X size={14} aria-hidden="true" />
            </Button>
          </div>
          <div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" type="button" size="sm" disabled={!count || pending}>
                  {t('chat.topics.move_to')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="max-h-72 overflow-y-auto">
                <DropdownMenuLabel>{t('nova_ui.prism.chat.move_target', { count })}</DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => void applyBatch([...selection], 'move')}>
                  <FolderOpen size={14} aria-hidden="true" />
                  {t('nova_ui.prism.chat.root')}
                </DropdownMenuItem>
                {folders.map((folder) => (
                  <DropdownMenuItem key={folder.id} onSelect={() => void applyBatch([...selection], 'move', folder.id)}>
                    <Folder size={14} aria-hidden="true" />
                    <span className="truncate">{folder.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="outline"
              type="button"
              size="sm"
              disabled={!count || pending}
              onClick={() => void applyBatch([...selection], 'archive')}>
              {t('common.archive')}
            </Button>
            <Button
              variant="destructive"
              type="button"
              size="sm"
              disabled={!count || pending}
              onClick={() => setDeleteIds([...selection])}>
              {t('common.delete')}
            </Button>
          </div>
        </div>
      )}
      {preview && (
        <ArchivedChatPreview
          key={preview.id}
          topic={preview}
          pending={pending}
          onClose={() => setPreview(undefined)}
          onRestore={() => void restoreArchived(preview)}
          onExport={() => void exportMarkdown(preview)}
        />
      )}
      <ConfirmDialog
        open={!!topicEditor}
        onOpenChange={(open) => {
          if (!open && !inFlight.current) setTopicEditor(undefined)
        }}
        title={t('common.rename')}
        content={
          <Input
            autoFocus
            aria-label={t('common.rename')}
            maxLength={255}
            value={topicEditor?.name ?? ''}
            onChange={(event) => setTopicEditor((current) => current && { ...current, name: event.target.value })}
          />
        }
        confirmText={t('common.save')}
        cancelText={t('common.cancel')}
        confirmLoading={pending}
        confirmDisabled={!editName}
        cancelDisabled={pending}
        onConfirm={() =>
          topicEditor &&
          run(async () => {
            await updateTopic(topicEditor.topic.id, { name: editName, isNameManuallyEdited: true })
            for (const tab of tabs) {
              const route = parseAppRouteUrl(tab.url)
              if (
                route?.pathname === CONVERSATION_ROUTES.assistant.path &&
                route.searchParams.get(CONVERSATION_ROUTES.assistant.keyParam) === topicEditor.topic.id
              ) {
                updateTab(tab.id, { title: editName })
              }
            }
          })
        }
      />
      <ConfirmDialog
        open={!!deleteArchived}
        onOpenChange={(open) => {
          if (!open && !inFlight.current) setDeleteArchived(undefined)
        }}
        title={t('settings.data.trash.permanent_delete.batch_confirm_title', { count: 1 })}
        description={t('settings.data.trash.permanent_delete.scope.topics')}
        confirmText={t('common.delete_permanently')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={pending}
        cancelDisabled={pending}
        onConfirm={() =>
          deleteArchived &&
          run(async () => {
            await deleteTopic(deleteArchived.id, { permanent: true })
            setPreview((current) => (current?.id === deleteArchived.id ? undefined : current))
            toast.success(t('common.delete_success'))
          })
        }
      />
      <ConfirmDialog
        open={deleteIds.length > 0}
        onOpenChange={(open) => {
          if (!open && !inFlight.current) setDeleteIds([])
        }}
        title={t('settings.data.trash.permanent_delete.batch_confirm_title', { count: deleteIds.length })}
        description={t('nova_ui.prism.chat.delete_description')}
        confirmText={t('common.delete_permanently')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={pending}
        cancelDisabled={pending}
        onConfirm={() => applyBatch(deleteIds, 'delete')}
      />
      <ConfirmDialog
        open={!!removingFolder}
        onOpenChange={(open) => {
          if (!open && !inFlight.current) setRemovingFolder(undefined)
        }}
        title={t('nova_ui.prism.chat.remove_folder', { name: removingFolder?.name ?? '' })}
        description={t('nova_ui.prism.chat.remove_folder_description')}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={pending}
        cancelDisabled={pending}
        onConfirm={() =>
          removingFolder &&
          run(async () => {
            await removeFolder({ params: { id: removingFolder.id } })
          })
        }
      />
    </div>
  )
}
