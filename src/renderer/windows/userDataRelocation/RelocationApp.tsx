import { ArrowRight, CircleCheck, FolderOpen, Loader2, XCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'

import { useRelocationProgress } from './hooks/useRelocationProgress'

const RelocationApp = () => {
  const { t } = useTranslation()
  const { progress, restart } = useRelocationProgress()
  const stage = progress?.stage

  return (
    <div
      data-ui="relocation.view"
      className="grid h-screen grid-rows-[36px_minmax(0,1fr)] bg-background text-foreground">
      <header className="flex items-center justify-center gap-2 border-b border-border-subtle bg-background-subtle text-xs [-webkit-app-region:drag]">
        <FolderOpen size={14} aria-hidden="true" />
        <span>NOVA Studio</span>
      </header>
      <main className="overflow-y-auto p-5">
        <div className="mx-auto grid max-w-lg gap-5">
          <h1 className="text-lg font-semibold">{t('relocation.title')}</h1>
          {progress && (
            <Paths
              fromLabel={t('relocation.from')}
              toLabel={t('relocation.to')}
              from={progress.from}
              to={progress.to}
            />
          )}
          <section
            aria-live="polite"
            className="flex min-h-24 items-center justify-center border-t border-border-subtle py-3">
            {!progress && <Spinner label={t('relocation.preparing')} />}
            {stage === 'preparing' && <Spinner label={t('relocation.preparing')} />}
            {stage === 'copying' && progress && (
              <Copying label={t('relocation.copying')} copied={progress.bytesCopied} total={progress.bytesTotal} />
            )}
            {stage === 'committing' && <Spinner label={t('relocation.committing')} />}
            {stage === 'completed' && (
              <Completion
                title={t('relocation.completed.title')}
                description={t('relocation.completed.description')}
                buttonLabel={t('relocation.restart_success')}
                onRestart={restart}
              />
            )}
            {stage === 'failed' && (
              <Failure
                title={t('relocation.failed.title')}
                description={t('relocation.failed.description')}
                buttonLabel={t('relocation.restart_failure')}
                error={progress?.error}
                onRestart={restart}
              />
            )}
          </section>
        </div>
      </main>
    </div>
  )
}

const Spinner = ({ label }: { label: string }) => (
  <div className="flex flex-col items-center gap-3 text-center">
    <Loader2 className="animate-spin text-foreground-tertiary" size={28} />
    <p className="text-sm text-muted-foreground">{label}</p>
  </div>
)

const Copying = ({ label, copied, total }: { label: string; copied: number; total: number }) => {
  const hasTotal = total > 0
  const percent = hasTotal ? Math.min(100, Math.max(0, Math.round((copied / total) * 100))) : 0

  return (
    <div className="flex w-full max-w-[360px] flex-col items-center gap-3">
      <p className="text-sm text-muted-foreground">{label}</p>
      <div className="h-2 w-full overflow-hidden rounded-full bg-border">
        {hasTotal ? (
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-200"
            style={{ width: `${percent}%` }}
          />
        ) : (
          <div className="h-full w-1/3 animate-pulse rounded-full bg-primary" />
        )}
      </div>
      <span className="min-h-4 text-xs text-foreground-tertiary">{hasTotal ? `${percent}%` : ''}</span>
    </div>
  )
}

const Failure = ({
  title,
  description,
  buttonLabel,
  error,
  onRestart
}: {
  title: string
  description: string
  buttonLabel: string
  error?: string
  onRestart: () => void
}) => (
  <div className="flex w-full flex-col items-center gap-3 text-center">
    <XCircle className="text-destructive" size={40} />
    <h2 className="text-base font-semibold text-foreground">{title}</h2>
    <p className="text-sm text-muted-foreground">{description}</p>
    {error && (
      <pre className="max-h-24 w-full overflow-auto rounded border border-border bg-background-subtle px-3 py-2 text-left text-xs break-words whitespace-pre-wrap text-foreground-tertiary">
        {error}
      </pre>
    )}
    <Button onClick={onRestart} className="mt-2 w-full">
      {buttonLabel}
    </Button>
  </div>
)

const Completion = ({
  title,
  description,
  buttonLabel,
  onRestart
}: {
  title: string
  description: string
  buttonLabel: string
  onRestart: () => void
}) => (
  <div className="flex w-full flex-col items-center gap-3 text-center">
    <CircleCheck className="text-success" size={40} />
    <h2 className="text-base font-semibold text-foreground">{title}</h2>
    <p className="text-sm text-muted-foreground">{description}</p>
    <Button onClick={onRestart} className="mt-2 w-full">
      {buttonLabel}
    </Button>
  </div>
)

const Paths = ({ fromLabel, toLabel, from, to }: { fromLabel: string; toLabel: string; from: string; to: string }) => (
  <dl className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 rounded-md border border-border-subtle bg-background-subtle p-3">
    <PathRow label={fromLabel} value={from} />
    <ArrowRight size={14} aria-hidden="true" />
    <PathRow label={toLabel} value={to} />
  </dl>
)

const PathRow = ({ label, value }: { label: string; value: string }) => (
  <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="mt-1 break-all select-text font-mono text-xs">{value}</dd>
  </div>
)

export default RelocationApp
