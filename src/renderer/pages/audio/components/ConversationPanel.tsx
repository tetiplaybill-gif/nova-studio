import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { novaErrorText, useNovaBalance, useNovaCatalog } from '@renderer/hooks/useNovaMedia'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { voiceService } from '@renderer/services/voice'
import { NOVA_PROVIDER_ID } from '@shared/data/presets/nova'
import type { NovaVoiceSettings } from '@shared/ipc/schemas/novaMedia'

import { LiveVoiceSession, type SpokenMessage, type VoicePhase } from '../liveVoiceSession'
import { cameraSnapshot } from '../visualContext'

export default function ConversationPanel({ settings }: { settings: NovaVoiceSettings | null }) {
  const { t } = useTranslation()
  const stt = useNovaCatalog('transcription')
  const speech = useNovaCatalog('speech')
  const { defaultModel } = useDefaultModel()
  const { balance, loaded: accountLoaded, refresh } = useNovaBalance()
  const [phase, setPhase] = useState<VoicePhase>('off')
  const [messages, setMessages] = useState<SpokenMessage[]>([])
  const [error, setError] = useState('')
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null)
  const picture = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const pictureJob = useRef<AbortController | null>(null)
  const pictureUrl = useRef('')
  const [preview, setPreview] = useState('')
  const [capturing, setCapturing] = useState(false)
  const clearPicture = () => {
    if (pictureUrl.current) URL.revokeObjectURL(pictureUrl.current)
    pictureUrl.current = ''
    picture.current = null
    setPreview('')
  }
  const cancelPicture = () => {
    pictureJob.current?.abort()
    pictureJob.current = null
    setCapturing(false)
  }
  const snapshot = async (source: 'camera' | 'screen') => {
    if (pictureJob.current || !defaultModel?.inputModalities?.includes('image')) return
    const job = new AbortController()
    pictureJob.current = job
    setCapturing(true)
    setError('')
    try {
      const data = source === 'screen' ? await voiceService.captureScreenContext() : await cameraSnapshot(job.signal)
      if (data && !job.signal.aborted) {
        clearPicture()
        picture.current = Uint8Array.from(data)
        pictureUrl.current = URL.createObjectURL(new Blob([picture.current], { type: 'image/jpeg' }))
        setPreview(pictureUrl.current)
      }
    } catch (error) {
      if (!job.signal.aborted) setError(error instanceof Error ? error.message : t('nova_media.error.unavailable'))
    } finally {
      if (pictureJob.current === job) {
        pictureJob.current = null
        if (!job.signal.aborted) setCapturing(false)
      }
    }
  }
  const canvas = useRef<HTMLCanvasElement>(null)
  const session = useRef<LiveVoiceSession | null>(null)
  const transcriber = stt.models.find((model) => model.id === settings?.transcriptionModel) ?? stt.models[0]
  const speaker = speech.models.find((model) => model.id === settings?.speechModel) ?? speech.models[0]
  const voice = speaker?.voices.find((value) => value === settings?.speechVoice) ?? speaker?.voices[0]
  const catalogError = stt.error ?? speech.error
  const accountNeeded = accountLoaded && balance === null
  const catalogUnavailable = !stt.loading && !speech.loading && (!transcriber || !voice)
  const stop = useCallback(() => {
    session.current?.stop()
    session.current = null
  }, [])
  useEffect(() => {
    const hidden = () => {
      if (document.hidden) stop()
    }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', stop)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', stop)
      pictureJob.current?.abort()
      if (pictureUrl.current) URL.revokeObjectURL(pictureUrl.current)
      pictureUrl.current = ''
      picture.current = null
      stop()
    }
  }, [stop])
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!context || !canvas.current) return
    const { width, height } = canvas.current
    context.clearRect(0, 0, width, height)
    if (!analyser) return
    const data = new Uint8Array(analyser.fftSize)
    const color = getComputedStyle(canvas.current).color
    let frame = 0
    const draw = () => {
      analyser.getByteTimeDomainData(data)
      context.clearRect(0, 0, width, height)
      context.strokeStyle = color
      context.lineWidth = 2
      context.beginPath()
      for (let i = 0; i < data.length; i += 4) context.lineTo((i * width) / data.length, (data[i] * height) / 256)
      context.stroke()
      frame = requestAnimationFrame(draw)
    }
    draw()
    return () => cancelAnimationFrame(frame)
  }, [analyser])

  const start = () => {
    if (capturing || !defaultModel || !transcriber || !speaker || !voice || !balance || session.current) return
    setError('')
    setMessages([])
    const next = new LiveVoiceSession({
      phase: (value) => {
        setPhase(value)
        if (value === 'off') {
          session.current = null
          void refresh()
        }
      },
      analyser: setAnalyser,
      message: (message) => setMessages((items) => [...items.slice(-49), message]),
      error: (reason) => setError(reason instanceof Error ? reason.message : t('nova_media.error.unavailable')),
      transcribe: async (audio) => {
        const result = await ipcApi.request('nova.transcription.run', {
          audio,
          model: transcriber.id,
          modelName: transcriber.name,
          sourceName: 'voice-turn.wav'
        })
        if (!result.ok) throw new Error(novaErrorText(t, result))
        return result.data.text
      },
      reply: async (history, signal) => {
        const requestId = crypto.randomUUID()
        const abort = () => {
          void ipcApi.request('ai.text.abort', { requestId }).catch(() => undefined)
        }
        signal.throwIfAborted()
        signal.addEventListener('abort', abort, { once: true })
        try {
          const attachment = defaultModel.inputModalities?.includes('image') ? picture.current : null
          const messages = attachment
            ? [
                ...history.slice(0, -1),
                {
                  role: 'user' as const,
                  content: [
                    { type: 'text' as const, text: history[history.length - 1].content },
                    { type: 'image' as const, image: attachment, mediaType: 'image/jpeg' }
                  ]
                }
              ]
            : history
          if (attachment) clearPicture()
          return (
            await ipcApi.request('ai.text.generate', {
              requestId,
              uniqueModelId: defaultModel.id,
              disableTools: true,
              system: 'Reply concisely for a spoken conversation, in the language of the speaker.',
              messages
            })
          ).text
        } finally {
          signal.removeEventListener('abort', abort)
        }
      },
      speech: async (text) => {
        const result = await ipcApi.request('nova.speech.synthesize', {
          text,
          voice,
          model: speaker.id,
          modelName: speaker.name,
          speed: 1,
          format: 'mp3'
        })
        if (!result.ok) throw new Error(novaErrorText(t, result))
        const url = await ipcApi.request('nova.media.disk_url', { path: result.data.path })
        if (!url) throw new Error(t('nova_media.error.unavailable'))
        return url
      }
    })
    session.current = next
    void next.start()
  }
  return (
    <section className="mx-auto flex h-full max-w-3xl flex-col gap-4 overflow-auto p-6">
      <h2 className="text-xl font-semibold">{t('nova_media.voice.conversation')}</h2>
      <p className="text-sm text-muted-foreground">{t('nova_media.voice.consent')}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt>{t('nova_media.audio.tab.transcribe')}</dt>
        <dd>{transcriber?.name ?? '—'}</dd>
        <dt>{t('nova_media.voice.chatModel')}</dt>
        <dd>{defaultModel?.name ?? '—'}</dd>
        <dt>{t('nova_media.audio.tab.speech')}</dt>
        <dd>
          {speaker?.name ?? '—'} · {voice ?? '—'}
        </dd>
      </dl>
      {defaultModel?.inputModalities?.includes('image') && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{t('nova_media.voice.context')}</p>
          <div className="flex gap-2">
            <Button variant="outline" disabled={phase !== 'off' || capturing} onClick={() => void snapshot('screen')}>
              {t('nova_media.voice.screen')}
            </Button>
            <Button variant="outline" disabled={phase !== 'off' || capturing} onClick={() => void snapshot('camera')}>
              {t('nova_media.voice.camera')}
            </Button>
            {capturing && (
              <Button variant="ghost" onClick={cancelPicture}>
                {t('common.cancel')}
              </Button>
            )}
          </div>
        </div>
      )}
      {preview && (
        <div className="flex items-center gap-3">
          <img src={preview} className="h-20 max-w-32 object-contain" alt={t('nova_media.voice.context')} />
          <Button variant="ghost" onClick={clearPicture}>
            {t('common.delete')}
          </Button>
        </div>
      )}
      <canvas
        ref={canvas}
        width={720}
        height={64}
        aria-hidden="true"
        className="h-16 w-full rounded-lg bg-background-subtle text-primary"
      />
      <div className="flex items-center gap-4">
        <Button
          onClick={phase === 'off' ? start : stop}
          disabled={
            phase === 'off' && (capturing || !transcriber || !defaultModel || !voice || !balance || balance <= 0)
          }>
          {t(phase === 'off' ? 'nova_media.voice.start' : 'nova_media.voice.stop')}
        </Button>
        <p role="status">{t(`nova_media.voice.phase.${phase}`)}</p>
      </div>
      {phase === 'off' && accountLoaded && (accountNeeded || balance === 0 || catalogError || catalogUnavailable) && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>
            {accountNeeded
              ? t('nova_media.error.no_key')
              : balance === 0
                ? t('nova_media.error.insufficient_balance')
                : catalogError
                  ? novaErrorText(t, catalogError)
                  : t('nova_media.analyze.no_models')}
          </span>
          {accountNeeded || balance === 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => openSettingsTab(`/settings/provider?id=${NOVA_PROVIDER_ID}`)}>
              {t('nova_media.voice.account')}
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={() => void Promise.all([stt.refresh(), speech.refresh()])}>
              {t('common.retry')}
            </Button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="space-y-3">
        {messages.map((message, index) => (
          <p key={index} className="whitespace-pre-wrap">
            <strong>{t(`nova_media.voice.${message.role}`)} · </strong>
            {message.content}
          </p>
        ))}
      </div>
    </section>
  )
}
