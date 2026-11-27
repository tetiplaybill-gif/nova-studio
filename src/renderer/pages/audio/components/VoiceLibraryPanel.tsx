import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Textarea } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { CloneEntry } from '@shared/ipc/schemas/novaMedia'

import { useAudioUrl } from '../useAudioFile'
import VoiceConnector from './VoiceConnector'

const field = 'rounded-md border border-border bg-background px-2 py-1.5'
function Clip({ path }: { path: string }) {
  const url = useAudioUrl(path)
  return url ? <audio controls preload="none" src={url} /> : null
}
export default function VoiceLibraryPanel() {
  const { t } = useTranslation()
  const [providers, setProviders] = useState<CloneEntry[]>([])
  const [provider, setProvider] = useState('')
  const [voices, setVoices] = useState<CloneEntry[]>([])
  const [models, setModels] = useState<CloneEntry[]>([])
  const [voice, setVoice] = useState('')
  const [model, setModel] = useState('')
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [info, setInfo] = useState('')
  const [name, setName] = useState('')
  const [permitted, setPermitted] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [path, setPath] = useState('')
  const [reload, setReload] = useState(0)
  const [accountRevision, setAccountRevision] = useState(0)
  const pending = useRef(false)
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    void ipcApi
      .request('nova.voice.clone.providers')
      .then((list) => {
        if (alive.current) {
          setProviders(list)
          setProvider(list[0]?.id ?? '')
        }
      })
      .catch((e) => {
        if (alive.current) setInfo(String(e))
      })
    return () => {
      alive.current = false
    }
  }, [accountRevision])
  useEffect(() => {
    let live = true
    setVoices([])
    setModels([])
    setVoice('')
    setModel('')
    setCursor(null)
    if (provider)
      void Promise.all([
        ipcApi.request('nova.voice.clone.list', { providerId: provider }),
        ipcApi.request('nova.voice.clone.models', { providerId: provider })
      ])
        .then(([page, list]) => {
          if (!live) return
          setVoices(page.voices)
          setVoice(page.voices[0]?.id ?? '')
          setCursor(page.cursor)
          setModels(list)
          setModel(list[0]?.id ?? '')
        })
        .catch((e) => {
          if (live) setInfo(String(e))
        })
    return () => {
      live = false
    }
  }, [provider, reload])
  const perform = async (operation: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setInfo('')
    try {
      await operation()
    } catch (e) {
      if (alive.current) setInfo(e instanceof Error ? e.message : t('nova_media.error.unavailable'))
    } finally {
      pending.current = false
      if (alive.current) setBusy(false)
    }
  }
  const select = (label: string, entries: CloneEntry[], id: string, update: (value: string) => void) => (
    <label className="flex flex-col gap-1">
      {label}
      <select value={id} disabled={busy} className={field} onChange={(e) => update(e.target.value)}>
        {entries.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <section className="mx-auto flex h-full max-w-3xl flex-col gap-4 overflow-auto p-6">
      <h2 className="text-xl font-semibold">{t('nova_media.voice.clones')}</h2>
      <p className="text-sm text-muted-foreground">{t('nova_media.voice.cloneProvider')}</p>
      <VoiceConnector
        connector="elevenlabs"
        disabled={busy}
        onChange={() => {
          setAccountRevision((n) => n + 1)
          setReload((n) => n + 1)
        }}
      />
      {select(t('nova_media.voice.account'), providers, provider, (id) => {
        setProvider(id)
        setPath('')
        setInfo('')
      })}
      {provider && (
        <>
          <label className="flex flex-col gap-1">
            {t('nova_media.voice.cloneName')}
            <input
              className={field}
              disabled={busy}
              value={name}
              maxLength={100}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            {t('nova_media.voice.cloneSample')}{' '}
            <input ref={file} disabled={busy} type="file" accept="audio/*" onChange={() => setPermitted(false)} />
          </label>
          <label>
            <input
              type="checkbox"
              checked={permitted}
              disabled={busy}
              onChange={(e) => setPermitted(e.target.checked)}
            />{' '}
            {t('nova_media.voice.rights')}
          </label>
          <Button
            disabled={!name.trim() || !permitted || busy}
            onClick={() =>
              void perform(async () => {
                const sample = file.current?.files?.[0]
                if (!sample || sample.size < 1 || sample.size > 12 * 1024 * 1024)
                  throw new Error(t('nova_media.voice.cloneSample'))
                const bytes = new Uint8Array(await sample.arrayBuffer())
                if (!alive.current) return
                const result = await ipcApi.request('nova.voice.clone.create', {
                  providerId: provider,
                  name: name.trim(),
                  fileName: sample.name,
                  sample: bytes,
                  permitted: true
                })
                if (!alive.current) return
                setInfo(t(result.needsVerification ? 'nova_media.voice.verification' : 'nova_media.voice.created'))
                setPermitted(false)
                setName('')
                if (file.current) file.current.value = ''
                setReload((x) => x + 1)
              })
            }>
            {t('nova_media.voice.cloneCreate')}
          </Button>
          <div className="grid grid-cols-2 gap-3">
            {select(t('nova_media.voice.clones'), voices, voice, setVoice)}
            {select(t('nova_media.video.model'), models, model, setModel)}
          </div>
          {cursor && (
            <Button
              disabled={busy}
              variant="outline"
              onClick={() =>
                void perform(async () => {
                  const page = await ipcApi.request('nova.voice.clone.list', { providerId: provider, cursor })
                  if (alive.current) {
                    setVoices((old) => [...old, ...page.voices])
                    setCursor(page.cursor)
                  }
                })
              }>
              {t('nova_media.voice.more')}
            </Button>
          )}
          <Textarea.Input
            value={text}
            rows={3}
            maxLength={5000}
            placeholder={t('nova_media.audio.text_placeholder')}
            onValueChange={setText}
          />
          <Button
            disabled={busy || !voice || !model || !text.trim()}
            onClick={() =>
              void perform(async () => {
                const item = await ipcApi.request('nova.voice.clone.speak', {
                  providerId: provider,
                  voiceId: voice,
                  modelId: model,
                  text
                })
                if (alive.current) setPath(item.path)
              })
            }>
            {t('nova_media.voice.cloneGenerate')}
          </Button>
          {path && <Clip path={path} />}
        </>
      )}
      {info && <p role="status">{info}</p>}
    </section>
  )
}
