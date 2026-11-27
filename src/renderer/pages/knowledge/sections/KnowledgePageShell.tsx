import { LibraryBig } from 'lucide-react'
import type { PropsWithChildren, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import '../../libraryWorkbench.css'
import { useKnowledgePage } from '../KnowledgePageProvider'

const KnowledgePageShell = ({ children, controls }: PropsWithChildren<{ controls?: ReactNode }>) => {
  const { t } = useTranslation()
  const { contentRef, bases, selectedBase } = useKnowledgePage()
  return (
    <section data-ui="knowledge.view" className="prism-library-desk">
      <header className="prism-library-toolbar">
        <LibraryBig size={16} aria-hidden />
        <h1>{t('knowledge.title')}</h1>
        <span className="prism-library-count">{bases.length}</span>
        {selectedBase && <span className="prism-library-context">{selectedBase.name}</span>}
        {controls}
      </header>
      <div ref={contentRef} className="prism-library-body">
        {children}
      </div>
    </section>
  )
}
export default KnowledgePageShell
