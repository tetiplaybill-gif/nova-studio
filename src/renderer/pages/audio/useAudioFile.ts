import { useEffect, useRef, useState } from 'react'

import { ipcApi } from '@renderer/ipc'

import { acquireMicrophone } from './microphoneLease'

export function useAudioUrl(path: string): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setUrl(null)
    void ipcApi
      .request('nova.media.disk_url', { path })
      .then((v) => {
        if (live) setUrl(v)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [path])
  return url
}

/** Records from the microphone into a WebM/Opus file. */
export function useRecorder() {
  const [recording, setRecording] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const recorder = useRef<MediaRecorder | null>(null)
  const session = useRef<AbortController | null>(null)

  useEffect(
    () => () => {
      session.current?.abort()
    },
    []
  )

  const start = async () => {
    if (session.current) return
    const current = new AbortController()
    session.current = current
    let stream: MediaStream | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    current.signal.addEventListener(
      'abort',
      () => {
        clearInterval(timer)
        if (recorder.current?.state === 'recording') recorder.current.stop()
        stream?.getTracks().forEach((track) => track.stop())
        recorder.current = null
        session.current = null
        setRecording(false)
      },
      { once: true }
    )
    try {
      await acquireMicrophone(current.signal, () => current.abort())
      current.signal.throwIfAborted()
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (current.signal.aborted) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      const next = new MediaRecorder(stream)
      recorder.current = next
      next.start()
      setSeconds(0)
      setRecording(true)
      timer = setInterval(() => setSeconds((value) => value + 1), 1000)
      stream.getAudioTracks()[0]?.addEventListener('ended', () => current.abort(), { once: true })
    } catch (error) {
      current.abort()
      throw error
    }
  }

  const stop = () =>
    new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      const current = recorder.current
      const controller = session.current
      if (current?.state !== 'recording' || !controller) return resolve(new Uint8Array())
      const chunks: Blob[] = []
      current.ondataavailable = (event) => chunks.push(event.data)
      current.onstop = () => {
        const cancelled = controller.signal.aborted
        controller.abort()
        if (cancelled) return resolve(new Uint8Array())
        void new Blob(chunks).arrayBuffer().then((data) => resolve(new Uint8Array(data)), reject)
      }
      current.onerror = () => {
        controller.abort()
        reject(new Error('Audio recording failed'))
      }
      current.stop()
    })

  return { recording, seconds, start, stop }
}
