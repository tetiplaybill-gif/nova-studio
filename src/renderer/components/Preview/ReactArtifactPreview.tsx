import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import HtmlArtifactPreviewSurface from '@renderer/components/CodeBlockView/HtmlArtifactPreviewSurface'

import { compileReactArtifact } from './reactArtifactRuntime'
import type { BasicPreviewProps } from './types'

export default function ReactArtifactPreview({ children, isStreaming }: BasicPreviewProps) {
  const { t } = useTranslation()
  const [rendered, setRendered] = useState<{ source: string; html: string } | null>(null)
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    setRendered(null)
    setBusy(false)
    setError('')
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [children])
  const compile = async () => {
    if (active.current || isStreaming) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')
    try {
      const html = await compileReactArtifact(children, controller.signal)
      if (!controller.signal.aborted) setRendered({ source: children, html })
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (active.current === controller) {
        active.current = null
        setBusy(false)
      }
    }
  }
  const shown = rendered?.source === children && !isStreaming
  return (
    <section className="space-y-2 p-2">
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {shown && rendered && (
        <div className="h-80 overflow-hidden rounded border border-border">
          <HtmlArtifactPreviewSurface authorized html={rendered.html} title="React" />
        </div>
      )}
      <Button
        variant="outline"
        size="sm"
        disabled={isStreaming || busy}
        onClick={() => (shown ? setRendered(null) : void compile())}>
        {t(shown ? 'chat.artifact.stop_react' : 'chat.artifact.run_react')}
      </Button>
    </section>
  )
}
