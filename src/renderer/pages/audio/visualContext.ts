import { voiceService } from '@renderer/services/voice'

/** No continuous video is transmitted. The stream is local and is released as soon as one JPEG is made. */
export async function cameraSnapshot(signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!(await voiceService.requestCameraPermission())) return null
  signal.throwIfAborted()
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { width: { ideal: 960 }, height: { ideal: 540 } }
  })
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  const closed = () => {
    stream.getTracks().forEach((track) => track.stop())
    video.pause()
    video.srcObject = null
  }
  signal.addEventListener('abort', closed, { once: true })
  try {
    signal.throwIfAborted()
    video.srcObject = stream
    await video.play()
    signal.throwIfAborted()
    if (!video.videoWidth || !video.videoHeight) throw new Error('No camera frame available')
    const ratio = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(video.videoWidth * ratio))
    canvas.height = Math.max(1, Math.round(video.videoHeight * ratio))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Camera frame unavailable')
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (value) => (value ? resolve(value) : reject(new Error('Camera encoding failed'))),
        'image/jpeg',
        0.8
      )
    )
    return new Uint8Array(await blob.arrayBuffer())
  } finally {
    signal.removeEventListener('abort', closed)
    closed()
  }
}
