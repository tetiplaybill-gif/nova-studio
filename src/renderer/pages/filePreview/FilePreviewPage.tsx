import { FileText, FileX2, Info } from 'lucide-react'
import { useState } from 'react'

import '../libraryWorkbench.css'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@cherrystudio/ui'
import { FilePreview } from '@renderer/components/FilePreview'
import { useCurrentTab } from '@renderer/hooks/tab'
import { getFilePreviewRefreshKey } from '@renderer/utils/filePreview'
import type { AbsoluteFilePath } from '@shared/types/file'

interface FilePreviewPageProps {
  filePath?: AbsoluteFilePath
}

export function FilePreviewPage({ filePath }: FilePreviewPageProps) {
  const { t } = useTranslation()
  const currentTab = useCurrentTab()
  const refreshKey = getFilePreviewRefreshKey(currentTab?.metadata)

  const [detailsOpen, setDetailsOpen] = useState(false)
  const name = filePath?.split(/[\\/]/).pop()
  return (
    <section data-ui="file-preview.view" className="prism-library-desk">
      <header className="prism-library-toolbar">
        <FileText size={16} aria-hidden />
        <h1>{name || t('file_preview.html.mode.preview')}</h1>
        {filePath && (
          <button
            type="button"
            className="prism-library-icon"
            aria-expanded={detailsOpen}
            aria-label={t('error.details')}
            onClick={() => setDetailsOpen(!detailsOpen)}>
            <Info size={16} />
          </button>
        )}
      </header>
      <div className="prism-library-body">
        {filePath ? (
          <main className="prism-library-preview">
            <FilePreview filePath={filePath} refreshKey={refreshKey} />
          </main>
        ) : (
          <EmptyState
            icon={FileX2}
            title={t('file_preview.invalid_path.title')}
            description={t('file_preview.invalid_path.description')}
            className="h-full"
          />
        )}
        {filePath && detailsOpen && (
          <aside className="prism-note-outline">
            <h2>{t('error.details')}</h2>
            <p className="prism-preview-path" dir="auto">
              {filePath}
            </p>
          </aside>
        )}
      </div>
    </section>
  )
}
