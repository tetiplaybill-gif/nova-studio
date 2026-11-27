import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { voiceService } from '@renderer/services/voice'

export default function VoiceConnector({
  connector,
  disabled,
  onChange
}: {
  connector: 'openai' | 'elevenlabs'
  disabled: boolean
  onChange: () => void
}) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const [configured, setConfigured] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [removing, setRemoving] = useState(false)
  useEffect(() => {
    let live = true
    void voiceService
      .getConnectorStatus(connector)
      .then((status) => {
        if (live) setConfigured(status)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [connector])
  const save = async (remove: boolean) => {
    if (!input.current || disabled || busy) return
    const value = input.current.value.trim()
    if (!remove && !value) return
    setBusy(true)
    setError('')
    try {
      if (remove) {
        await voiceService.forgetConnector(connector)
        setRemoving(false)
      } else await voiceService.saveConnector({ connector, key: value })
      input.current!.value = ''
      setConfigured(!remove)
      onChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : t('nova_media.error.unavailable'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="rounded-md border border-border p-3" open={!configured || undefined}>
      <summary className="cursor-pointer">{t('nova_media.voice.access')}</summary>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label>
          {t('nova_media.voice.apiKey')}{' '}
          <input
            ref={input}
            type="password"
            autoComplete="off"
            maxLength={2048}
            disabled={busy || disabled}
            className="rounded border border-border bg-background px-2 py-1"
          />
        </label>
        <Button variant="outline" disabled={busy || disabled} onClick={() => void save(false)}>
          {t('common.save')}
        </Button>
        {configured && (
          <Button
            variant="ghost"
            disabled={busy || disabled}
            onClick={() => (removing ? void save(true) : setRemoving(true))}>
            {t(removing ? 'nova_media.voice.confirmForget' : 'nova_media.voice.forget')}
          </Button>
        )}
        {removing && (
          <Button variant="ghost" onClick={() => setRemoving(false)}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </details>
  )
}
