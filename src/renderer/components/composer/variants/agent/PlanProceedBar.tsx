import '@renderer/components/chat/shell/prismConversation.css'
import { ClipboardCheck, LoaderCircle } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'

/**
 * Antigravity-style plan review: after a Planning-mode reply the user either types feedback
 * (the agent revises the plan) or presses Proceed, which leaves Planning mode and starts the work.
 */
export function PlanProceedBar({ onProceed }: { onProceed: () => Promise<void> }) {
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)
  return (
    <div className="prism-plan-bar" role="region" aria-label={t('nova_ui.prism.plan.ready')}>
      <ClipboardCheck size={15} aria-hidden="true" />
      <div>
        <strong>{t('nova_ui.prism.plan.ready')}</strong>
        <span>{t('nova_ui.prism.plan.hint')}</span>
      </div>
      <Button
        type="button"
        size="sm"
        disabled={pending}
        onClick={async () => {
          setPending(true)
          try {
            await onProceed()
          } finally {
            setPending(false)
          }
        }}>
        {pending && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
        {t('nova_ui.prism.plan.proceed')}
      </Button>
    </div>
  )
}
