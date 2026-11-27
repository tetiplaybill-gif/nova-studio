import { History } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { ReleaseNotes } from '@renderer/components/ReleaseNotes'
import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'
import { ipcApi } from '@renderer/ipc'
import type { ReleaseNotesEntry } from '@shared/utils/releaseNotes'
import { localizeReleaseNotes, mergeReleaseHistory, mergeReleaseNotes } from '@shared/utils/releaseNotes'

const logger = loggerService.withContext('ReleaseNotesPage')

export default function ReleaseNotesPage() {
  const { t, i18n } = useTranslation()
  const language = i18n.resolvedLanguage ?? i18n.language
  const [bundledReleases] = useState(() =>
    mergeReleaseNotes(
      { releaseNotes: __APP_RELEASE_NOTES__, version: __APP_RELEASE_VERSION__ },
      __APP_RELEASE_HISTORY__
    )
  )
  const [remoteReleases, setRemoteReleases] = useState<ReleaseNotesEntry[] | null>(null)
  const [expandedVersions, setExpandedVersions] = useState<string[]>([__APP_RELEASE_VERSION__])
  const indexId = useId()
  const releases = remoteReleases ? mergeReleaseHistory(remoteReleases, bundledReleases) : bundledReleases

  useEffect(() => {
    let active = true

    void ipcApi
      .request('app.updater.release_notes.get')
      .then((releaseHistory) => {
        if (!active || !releaseHistory) return

        setRemoteReleases(releaseHistory)
        setExpandedVersions([mergeReleaseHistory(releaseHistory, bundledReleases)[0].version])
      })
      .catch((error) => logger.warn('Failed to fetch release history', error as Error))

    return () => {
      active = false
    }
  }, [bundledReleases])

  const toggle = (version: string) =>
    setExpandedVersions((current) =>
      current.includes(version) ? current.filter((item) => item !== version) : [...current, version]
    )
  return (
    <ToolWorkbench
      surface="releases.view"
      title={t('settings.about.releases.title')}
      icon={History}
      actions={<span className="optical-version">v{releases[0].version}</span>}>
      <div className="optical-release-workspace">
        <nav className="optical-release-index" aria-label={t('settings.about.releases.title')}>
          {releases.map(({ version }) => (
            <button
              key={version}
              type="button"
              onClick={() => toggle(version)}
              aria-expanded={expandedVersions.includes(version)}
              aria-controls={`${indexId}-${version}`}>
              v{version}
            </button>
          ))}
        </nav>
        <div className="optical-release-reader">
          {releases.map(({ version, releaseNotes }) => (
            <article
              key={version}
              id={`${indexId}-${version}`}
              aria-label={version}
              hidden={!expandedVersions.includes(version)}>
              {expandedVersions.includes(version) && (
                <ReleaseNotes
                  className="min-w-0 max-w-full break-words [overflow-wrap:anywhere]"
                  content={localizeReleaseNotes(releaseNotes, language)}
                />
              )}
            </article>
          ))}
        </div>
      </div>
    </ToolWorkbench>
  )
}
