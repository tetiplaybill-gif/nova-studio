import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { voiceService } from '@renderer/services/voice'

import { acquireMicrophone } from '../microphoneLease'
import VoiceConnector from './VoiceConnector'

export default function DuplexPanel() {
  const { t } = useTranslation()
  const [providers, setProviders] = useState<{ id: string; name: string }[]>([])
  const [accountRevision, setAccountRevision] = useState(0)
  const [provider, setProvider] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [model, setModel] = useState('')
  const [status, setStatus] = useState('off')
  const [problem, setProblem] = useState('')
  const [transcript, setTranscript] = useState('')
  const job = useRef<AbortController | null>(null)
  useEffect(() => {
    let alive = true
    void voiceService
      .listRealtimeProviders()
      .then((accounts) => {
        if (alive) {
          setProviders(accounts)
          setProvider(accounts[0]?.id ?? '')
        }
      })
      .catch((e) => {
        if (alive) setProblem(String(e))
      })
    const hidden = () => {
      if (document.hidden) job.current?.abort()
    }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      alive = false
      document.removeEventListener('visibilitychange', hidden)
      job.current?.abort()
    }
  }, [accountRevision])
  useEffect(() => {
    let alive = true
    setModels([])
    setModel('')
    if (provider)
      void voiceService
        .listRealtimeModels({ providerId: provider })
        .then((available) => {
          if (alive) {
            setModels(available)
            setModel(available[0] ?? '')
          }
        })
        .catch((e) => {
          if (alive) setProblem(String(e))
        })
    return () => {
      alive = false
    }
  }, [provider, accountRevision])

  const start = async () => {
    if (job.current || !model || !provider) return
    const controller = new AbortController(),
      sessionId = crypto.randomUUID()
    job.current = controller
    let stream: MediaStream | undefined
    let pc: RTCPeerConnection | undefined
    let player: HTMLAudioElement | undefined
    let dc: RTCDataChannel | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let connectTimeout: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      clearTimeout(timer)
      clearTimeout(connectTimeout)
      stream?.getTracks().forEach((track) => track.stop())
      if (player) {
        player.pause()
        player.srcObject = null
      }
      if (dc) {
        dc.onmessage = null
        dc.close()
      }
      if (pc) {
        pc.ontrack = pc.onconnectionstatechange = null
        pc.close()
      }
      if (job.current === controller) {
        job.current = null
        setStatus('off')
      }
    }
    controller.signal.addEventListener('abort', stop, { once: true })
    try {
      setStatus('opening')
      setProblem('')
      setTranscript('')
      await acquireMicrophone(controller.signal, () => controller.abort(), sessionId)
      controller.signal.throwIfAborted()
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false })
      if (controller.signal.aborted) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      const peer = new RTCPeerConnection()
      pc = peer
      const audio = new Audio()
      player = audio
      peer.ontrack = ({ streams, track }) => {
        audio.srcObject = streams[0] ?? new MediaStream([track])
        void audio.play().catch((e) => {
          if (!controller.signal.aborted) {
            setProblem(String(e))
            controller.abort()
          }
        })
      }
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'connected') {
          clearTimeout(connectTimeout)
          setStatus('listening')
        }
        if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected') {
          setProblem(t('nova_media.error.unavailable'))
          controller.abort()
        }
      }
      for (const track of stream.getAudioTracks()) {
        peer.addTrack(track, stream)
        track.onended = () => controller.abort()
      }
      const events = peer.createDataChannel('oai-events')
      dc = events
      events.onmessage = ({ data }) => {
        if (typeof data !== 'string') return
        try {
          const event = JSON.parse(data)
          if (event.type === 'input_audio_buffer.speech_started') setStatus('hearing')
          else if (event.type === 'input_audio_buffer.speech_stopped') setStatus('thinking')
          else if (event.type === 'output_audio_buffer.started') setStatus('playing')
          else if (event.type === 'output_audio_buffer.stopped' || event.type === 'output_audio_buffer.cleared')
            setStatus('listening')
          else if (event.type === 'response.output_audio_transcript.done' && typeof event.transcript === 'string')
            setTranscript((text) => (text + '\n' + event.transcript).slice(-5000))
          else if (event.type === 'error') {
            setProblem(String(event.error?.message ?? t('nova_media.error.unavailable')))
            controller.abort()
          }
        } catch {
          /* Ignore unknown or non-JSON extension events. */
        }
      }
      const offer = await peer.createOffer()
      controller.signal.throwIfAborted()
      await peer.setLocalDescription(offer)
      controller.signal.throwIfAborted()
      const answer = await voiceService.connectRealtime({
        sessionId,
        providerId: provider,
        model,
        sdp: offer.sdp ?? ''
      })
      controller.signal.throwIfAborted()
      connectTimeout = setTimeout(() => {
        setProblem(t('nova_media.error.unavailable'))
        controller.abort()
      }, 20000)
      await peer.setRemoteDescription({ type: 'answer', sdp: answer })
      if (!controller.signal.aborted) timer = setTimeout(() => controller.abort(), 300000)
    } catch (error) {
      if (!controller.signal.aborted)
        setProblem(error instanceof Error ? error.message : t('nova_media.error.unavailable'))
      controller.abort()
    }
  }
  return (
    <section className="mx-auto flex h-full max-w-3xl flex-col gap-4 overflow-auto p-6">
      <h2 className="text-xl font-semibold">{t('nova_media.voice.duplex')}</h2>
      <p className="text-sm text-muted-foreground">{t('nova_media.voice.duplexNotice')}</p>
      <VoiceConnector
        connector="openai"
        disabled={status !== 'off'}
        onChange={() => setAccountRevision((n) => n + 1)}
      />
      <label>
        {t('nova_media.voice.account')}{' '}
        <select value={provider} disabled={status !== 'off'} onChange={(e) => setProvider(e.target.value)}>
          {providers.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('nova_media.video.model')}{' '}
        <select value={model} disabled={status !== 'off'} onChange={(e) => setModel(e.target.value)}>
          {models.map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </label>
      <div className="flex items-center gap-3">
        <Button
          disabled={status === 'off' && !model}
          onClick={() => (status === 'off' ? void start() : job.current?.abort())}>
          {t(status === 'off' ? 'nova_media.voice.start' : 'nova_media.voice.stop')}
        </Button>
        <span role="status">{t('nova_media.voice.phase.' + status)}</span>
      </div>
      {problem && (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
      {transcript && <p className="select-text whitespace-pre-wrap">{transcript}</p>}
    </section>
  )
}
