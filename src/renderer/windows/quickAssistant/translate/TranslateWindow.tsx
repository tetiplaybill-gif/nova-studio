import { isEmpty } from 'es-toolkit/compat'
import { ArrowLeftRight } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useEffectEvent, useState } from 'react'
import { useHotkeys } from 'react-hotkeys-hook'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import LanguageSelect from '@renderer/components/LanguageSelect'
import { useTranslate } from '@renderer/hooks/translate'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { useSmoothStream } from '@renderer/hooks/useSmoothStream'
import { toast } from '@renderer/services/toast'

interface Props {
  text: string
}

const Translate: FC<Props> = ({ text }) => {
  const [result, setResult] = useState('')
  const [targetLanguage, setTargetLanguage] = usePreference('feature.translate.mini_window.target_lang')
  const { translateModel } = useDefaultModel()
  const { t } = useTranslation()
  const {
    translate: runTranslate,
    cancel,
    isTranslating
  } = useTranslate({
    loggerContext: 'TranslateWindow',
    onResponse: (text, isComplete) => updateSmoothStream(text, isComplete)
  })
  const { reset: resetSmoothStream, update: updateSmoothStream } = useSmoothStream({
    onUpdate: setResult,
    streamDone: !isTranslating
  })

  const translateCurrentText = useEffectEvent(() => {
    resetSmoothStream('')
    if (!text.trim() || !translateModel) {
      cancel()
      return
    }
    void runTranslate(text, targetLanguage)
  })

  useEffect(() => {
    translateCurrentText()
  }, [text, targetLanguage, translateModel?.id])

  useHotkeys('c', () => {
    void navigator.clipboard.writeText(result)
    toast.success(t('message.copy.success'))
  })

  return (
    <section className="prism-quick-translate">
      <header className="prism-quick-languages">
        <div className="flex h-9 min-w-25 flex-1 items-center rounded-md border border-input bg-muted px-3 text-foreground-disabled text-sm">
          <span className="truncate">{t('translate.any.language')}</span>
        </div>
        <ArrowLeftRight className="size-4 shrink-0 text-muted-foreground" />
        <LanguageSelect
          showSearch
          value={targetLanguage}
          className="min-w-32.5 flex-1"
          optionFilterProp="label"
          onChange={async (value) => {
            return await setTargetLanguage(value)
          }}
        />
      </header>
      <div className="prism-translate-panes">
        <blockquote dir="auto">{text}</blockquote>
        <article aria-busy={isTranslating} className="prism-quick-output">
          {isEmpty(result) ? (
            <div className="text-foreground-tertiary italic">{t('translate.output.placeholder')}...</div>
          ) : (
            <ScrollArea contentProps={{ className: 'flex flex-col gap-2.5' }} className="flex-1">
              <div className="w-full whitespace-pre-wrap break-words">{result}</div>
            </ScrollArea>
          )}
        </article>
      </div>
    </section>
  )
}

export default Translate
