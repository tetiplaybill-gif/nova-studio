import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { KnowledgePageProvider, useKnowledgePage } from './KnowledgePageProvider'
import KnowledgePageDetailSection from './sections/KnowledgePageDetailSection'
import KnowledgePageDialogSection from './sections/KnowledgePageDialogSection'
import KnowledgePageEmptyStateSection from './sections/KnowledgePageEmptyStateSection'
import KnowledgePageNavigatorSection from './sections/KnowledgePageNavigatorSection'
import KnowledgePageShell from './sections/KnowledgePageShell'

const KnowledgePageContent = () => {
  const { t } = useTranslation()
  const { bases, filePreview, isLoading, selectedBase } = useKnowledgePage()

  const [navigatorOpen, setNavigatorOpen] = useState(true)
  const navigatorId = useId()
  const empty = !isLoading && bases.length === 0

  return (
    <KnowledgePageShell
      controls={
        !empty &&
        !filePreview && (
          <button
            type="button"
            className="prism-library-icon"
            aria-label={t(navigatorOpen ? 'navbar.hide_sidebar' : 'navbar.show_sidebar')}
            aria-controls={navigatorId}
            aria-expanded={navigatorOpen}
            onClick={() => setNavigatorOpen((value) => !value)}>
            {navigatorOpen ? <PanelLeftClose size={16} aria-hidden /> : <PanelLeftOpen size={16} aria-hidden />}
          </button>
        )
      }>
      {!empty && (
        <div
          id={navigatorId}
          className={filePreview || !navigatorOpen ? 'hidden' : 'contents'}
          hidden={Boolean(filePreview) || !navigatorOpen}>
          <KnowledgePageNavigatorSection />
        </div>
      )}
      {empty ? (
        <KnowledgePageEmptyStateSection />
      ) : selectedBase ? (
        <KnowledgePageDetailSection />
      ) : (
        <main
          data-ui="knowledge.content"
          className="flex min-h-0 min-w-0 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
          {t('common.loading')}
        </main>
      )}
    </KnowledgePageShell>
  )
}

interface KnowledgePageProps {
  baseId?: string
  onBaseIdChange: (baseId?: string) => void
}

const KnowledgePage = ({ baseId, onBaseIdChange }: KnowledgePageProps) => {
  return (
    <KnowledgePageProvider baseId={baseId} onBaseIdChange={onBaseIdChange}>
      <KnowledgePageContent />
      <KnowledgePageDialogSection />
    </KnowledgePageProvider>
  )
}

export default KnowledgePage
