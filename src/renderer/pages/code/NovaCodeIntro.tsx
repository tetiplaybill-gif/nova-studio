import { FolderPlus, Plus, Sparkles } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useNovaCode } from '@renderer/components/layout/useNovaCode'

/** Points Code mode at the built-in agent first; the external CLI launchers stay below it. */
export function NovaCodeIntro() {
  const { t } = useTranslation()
  const { addFolder, startConversation, busy } = useNovaCode()
  return (
    <section className="nova-code-intro" aria-labelledby="nova-code-intro-title">
      <Sparkles size={18} aria-hidden="true" />
      <div>
        <h2 id="nova-code-intro-title">{t('nova_ui.prism.code.intro_title')}</h2>
        <p>{t('nova_ui.prism.code.intro_body')}</p>
      </div>
      <div className="nova-code-intro-actions">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void addFolder()}>
          <FolderPlus size={14} aria-hidden="true" />
          {t('nova_ui.prism.code.add_folder')}
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => void startConversation()}>
          <Plus size={14} aria-hidden="true" />
          {t('nova_ui.prism.code.new_conversation')}
        </Button>
      </div>
    </section>
  )
}
