const RATE = 16000
const PRE_ROLL = RATE * 0.3
const MAX_TURN = RATE * 30

/** A mono 16kHz PCM turn detector. Thresholds and durations use samples, not render frames. */
export class VoiceTurnDetector {
  private chunks: Float32Array[] = []
  private length = 0
  private voiced = 0
  private silence = 0
  private speaking = false
  private blocked = false

  push(samples: Float32Array, start: () => void, end: (audio: Uint8Array<ArrayBuffer>) => void) {
    if (!samples.length) return
    let power = 0
    for (const sample of samples) power += sample * sample
    const loud = Math.sqrt(power / samples.length) >= (this.speaking ? 0.012 : 0.022)
    this.silence = loud ? 0 : this.silence + samples.length
    if (this.blocked) {
      if (this.silence >= RATE * 0.7) this.blocked = false
      return
    }
    this.chunks.push(samples)
    this.length += samples.length
    if (!this.speaking) {
      this.voiced = loud ? this.voiced + samples.length : 0
      while (this.chunks.length > 1 && this.length - this.chunks[0].length >= PRE_ROLL)
        this.length -= this.chunks.shift()!.length
      if (this.voiced < RATE * 0.18) return
      this.speaking = true
      start()
    } else if (this.length >= MAX_TURN || this.silence >= RATE * 0.7) {
      this.blocked = this.length >= MAX_TURN
      const audio = encodeMonoWav(this.chunks, this.length)
      this.chunks = []
      this.length = this.voiced = this.silence = 0
      this.speaking = false
      end(audio)
    }
  }
}

function encodeMonoWav(chunks: Float32Array[], length: number) {
  const bytes = new Uint8Array(44 + length * 2)
  const view = new DataView(bytes.buffer)
  for (const [offset, text] of [
    [0, 'RIFF'],
    [8, 'WAVEfmt '],
    [36, 'data']
  ] as const)
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i)
  view.setUint32(4, bytes.length - 8, true)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, RATE, true)
  view.setUint32(28, RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  view.setUint32(40, bytes.length - 44, true)
  let offset = 44
  for (const chunk of chunks)
    for (const sample of chunk) {
      const clamped = Math.max(-1, Math.min(1, sample))
      view.setInt16(offset, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true)
      offset += 2
    }
  return bytes
}
