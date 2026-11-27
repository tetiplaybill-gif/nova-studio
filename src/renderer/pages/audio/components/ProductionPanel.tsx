import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Textarea } from '@cherrystudio/ui'
import { novaErrorText, useNovaBalance, useNovaCatalog } from '@renderer/hooks/useNovaMedia'
import { ipcApi } from '@renderer/ipc'

import { runProductionQueue } from '../productionQueue'
import { useAudioUrl } from '../useAudioFile'

const field = 'rounded-md border border-border bg-background px-2 py-1.5 text-sm'
function AudioResult({ path }: { path: string }) {
  const url = useAudioUrl(path)
  return url ? <audio controls src={url} preload="none" /> : null
}

export default function ProductionPanel({ mode }: { mode: 'dialogue' | 'batch' }) {
  const { t } = useTranslation()
  const dialogue = mode === 'dialogue'
  const { models } = useNovaCatalog(dialogue ? 'speech' : 'transcription')
  const { balance, refresh } = useNovaBalance()
  const [modelId, setModelId] = useState('')
  const model = models.find((item) => item.id === modelId) ?? models[0]
  const [voiceA, setA] = useState('')
  const [voiceB, setB] = useState('')
  const voices = model?.voices ?? []
  const first = voices.includes(voiceA) ? voiceA : voices[0]
  const second = voices.includes(voiceB) ? voiceB : voices[1]
  const [script, setScript] = useState('')
  const files = useRef<File[]>([])
  const [names, setNames] = useState<string[]>([])
  const [finished, setFinished] = useState<Array<{ name: string; text?: string; path?: string }>>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const done = useRef(0)
  const stopAfterCurrent = useRef(false)
  useEffect(
    () => () => {
      controller.current?.abort()
    },
    []
  )
  const reset = () => {
    done.current = 0
    setFinished([])
    setError('')
  }
  const lines = script
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const count = dialogue ? lines.length : names.length
  const valid = dialogue
    ? count > 0 &&
      count <= 100 &&
      first &&
      second &&
      first !== second &&
      lines.every((line) => /^[AB][:：]\s*\S/i.test(line) && line.slice(2).trim().length <= 5000)
    : names.length > 0
  const start = async () => {
    if (!valid || !model || controller.current || !balance || balance <= 0) return
    const job = new AbortController()
    controller.current = job
    stopAfterCurrent.current = false
    setBusy(true)
    setError('')
    try {
      await runProductionQueue(
        Array.from({ length: count - done.current }, (_, i) => done.current + i),
        job.signal,
        async (index) => {
          if (dialogue) {
            const line = lines[index]
            const voice = line[0].toUpperCase() === 'A' ? first : second
            if (!voice) throw new Error(t('nova_media.audio.no_speech_models'))
            const result = await ipcApi.request('nova.speech.synthesize', {
              model: model.id,
              modelName: model.name,
              voice,
              text: line.slice(2).trim(),
              speed: 1,
              format: 'mp3'
            })
            if (!result.ok) throw new Error(novaErrorText(t, result))
            return { name: line, path: result.data.path }
          }
          const file = files.current[index]
          const audio = new Uint8Array(await file.arrayBuffer())
          job.signal.throwIfAborted()
          const result = await ipcApi.request('nova.transcription.run', {
            model: model.id,
            modelName: model.name,
            sourceName: file.name,
            audio
          })
          if (!result.ok) throw new Error(novaErrorText(t, result))
          return { name: file.name, text: result.data.text }
        },
        (_, item) => {
          done.current += 1
          if (stopAfterCurrent.current) job.abort()
          setFinished((current) => [...current, item])
        }
      )
    } catch (e) {
      if (!job.signal.aborted) setError(e instanceof Error ? e.message : t('nova_media.error.unavailable'))
    } finally {
      controller.current = null
      setBusy(false)
      void refresh()
    }
  }
  return (
    <section className="mx-auto flex h-full max-w-3xl flex-col gap-4 overflow-auto p-6">
      <h2 className="text-xl font-semibold">{t(`nova_media.voice.${mode}`)}</h2>
      <label className="flex flex-col gap-1">
        {t('nova_media.video.model')}
        <select
          className={field}
          value={model?.id ?? ''}
          disabled={busy}
          onChange={(event) => {
            reset()
            setModelId(event.target.value)
          }}>
          {models.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {dialogue ? (
        <>
          <div className="flex flex-wrap gap-3">
            {(
              [
                [first, setA],
                [second, setB]
              ] as const
            ).map(([value, setter], index) => (
              <label key={index} className="flex items-center gap-2">
                {index ? 'B' : 'A'}
                <select
                  className={field}
                  disabled={busy}
                  value={value ?? ''}
                  onChange={(event) => {
                    reset()
                    setter(event.target.value)
                  }}>
                  {voices.map((voice) => (
                    <option key={voice}>{voice}</option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <label>
            {t('nova_media.voice.script')}
            <Textarea.Input
              rows={6}
              value={script}
              disabled={busy}
              onValueChange={(value) => {
                reset()
                setScript(value)
              }}
              placeholder={'A: …\nB: …'}
            />
          </label>
        </>
      ) : (
        <label>
          {t('nova_media.voice.files')}
          <input
            className={field}
            type="file"
            accept="audio/*,video/mp4"
            multiple
            disabled={busy}
            onChange={(event) => {
              const selected = Array.from(event.target.files ?? [])
              reset()
              if (
                selected.length > 100 ||
                selected.some(
                  (item) =>
                    !item.size ||
                    item.size > 25 * 1024 * 1024 ||
                    !/\.(mp3|wav|m4a|ogg|webm|flac|mp4|mpeg|mpga)$/i.test(item.name)
                )
              ) {
                files.current = []
                setNames([])
                setError(t('nova_media.voice.invalidFiles'))
                event.target.value = ''
                return
              }
              files.current = selected
              setNames(selected.map((item) => item.name))
            }}
          />
        </label>
      )}
      <p className="text-sm text-muted-foreground">{t('nova_media.voice.queueNotice')}</p>
      <div className="flex items-center gap-3">
        <Button
          disabled={busy || !valid || !balance || balance <= 0 || finished.length >= count}
          onClick={() => void start()}>
          {t('nova_media.voice.run')}
        </Button>
        {busy && (
          <Button
            variant="outline"
            onClick={() => {
              stopAfterCurrent.current = true
            }}>
            {t('nova_media.voice.stopAfter')}
          </Button>
        )}
        <span role="status">
          {finished.length} / {count}
        </span>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {finished.map((item, i) => (
        <article className="rounded-lg border border-border p-3" key={i}>
          <b>{item.name}</b>
          {item.path ? (
            <AudioResult path={item.path} />
          ) : (
            <p className="select-text whitespace-pre-wrap">{item.text}</p>
          )}
        </article>
      ))}
    </section>
  )
}
