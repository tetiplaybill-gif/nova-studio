import '@renderer/components/chat/shell/prismConversation.css'
import { Languages, LoaderCircle, X } from 'lucide-react'
import { memo, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import type { MarkdownSource } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { translateText } from '@renderer/utils/translate'

import ChatMarkdown from '../markdown/ChatMarkdown'

/**
 * On-demand translation of a finished reasoning block, shown under the original (stacked bilingual).
 * Nothing runs until the reader asks for it; each request is one call to the user's translate model.
 */
type Entry = { status: 'running' | 'done' | 'error'; text: string; controller?: AbortController }
const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
function emit() {
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
function setEntry(id: string, entry: Entry | undefined) {
  if (entry) entries.set(id, entry)
  else entries.delete(id)
  emit()
}
function useEntry(id: string) {
  return useSyncExternalStore(subscribe, () => entries.get(id))
}

export const ThoughtTranslation = memo(({ id, content }: { id: string; content: string }) => {
  const { t } = useTranslation()
  const [targetLanguage] = usePreference('feature.translate.action.preferred_lang')
  const entry = useEntry(id)

  async function start() {
    entries.get(id)?.controller?.abort()
    const controller = new AbortController()
    setEntry(id, { status: 'running', text: '', controller })
    try {
      const text = await translateText(
        content,
        targetLanguage,
        (partial) => setEntry(id, { status: 'running', text: partial, controller }),
        controller.signal
      )
      setEntry(id, { status: 'done', text })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') return
      setEntry(id, { status: 'error', text: '' })
    }
  }

  const running = entry?.status === 'running'
  return (
    <div className="prism-thought-tools">
      {entry && !running ? (
        <button type="button" onClick={() => setEntry(id, undefined)}>
          <X size={12} aria-hidden="true" />
          {t('nova_ui.prism.thought.hide')}
        </button>
      ) : (
        <button
          type="button"
          disabled={running}
          onClick={() => void start()}
          title={t('nova_ui.prism.thought.translate')}>
          {running ? (
            <LoaderCircle size={12} aria-hidden="true" className="motion-safe:animate-spin" />
          ) : (
            <Languages size={12} aria-hidden="true" />
          )}
          {running ? t('nova_ui.prism.thought.translating') : t('nova_ui.prism.thought.translate')}
        </button>
      )}
    </div>
  )
})
ThoughtTranslation.displayName = 'ThoughtTranslation'

export const ThoughtTranslationOutput = memo(({ id }: { id: string }) => {
  const { t } = useTranslation()
  const entry = useEntry(id)
  const block = useMemo<MarkdownSource>(
    () => ({
      id: id + ':translation',
      content: entry?.text ?? '',
      status: entry?.status === 'running' ? 'streaming' : 'success'
    }),
    [entry?.status, entry?.text, id]
  )
  if (!entry) return null
  if (entry.status === 'error')
    return (
      <p className="prism-thought-translation" role="alert">
        {t('nova_ui.prism.thought.failed')}
      </p>
    )
  if (!entry.text) return null
  return (
    <div className="prism-thought-translation">
      <ChatMarkdown block={block} />
    </div>
  )
})
ThoughtTranslationOutput.displayName = 'ThoughtTranslationOutput'
