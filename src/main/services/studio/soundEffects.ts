import { writeFile } from 'node:fs/promises'

/** Deterministic local Foley oscillator and noise envelopes. Produces a real 48 kHz PCM asset. */
export async function synthesizeEffect(file: string, preset: string, duration: number, seed: number) {
  if (
    !['click', 'sweep', 'impact', 'chime'].includes(preset) ||
    duration < 0.1 ||
    duration > 12 ||
    !Number.isFinite(duration)
  )
    throw Error('Choose a sound effect up to 12 seconds')
  const rate = 48000,
    samples = Math.round(rate * duration),
    wave = Buffer.alloc(44 + samples * 2)
  wave.write('RIFF')
  wave.writeUInt32LE(36 + samples * 2, 4)
  wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(rate, 24)
  wave.writeUInt32LE(rate * 2, 28)
  wave.writeUInt16LE(2, 32)
  wave.writeUInt16LE(16, 34)
  wave.write('data', 36)
  wave.writeUInt32LE(samples * 2, 40)
  let phase = 0,
    rng = seed >>> 0,
    noise = 0
  for (let i = 0; i < samples; i++) {
    const t = i / rate,
      u = i / samples
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0
    const white = rng / 2147483648 - 1
    noise += 0.12 * (white - noise)
    phase += (2 * Math.PI * (preset === 'impact' ? 35 + 130 * Math.exp(-15 * t) : 110 + 1000 * u * u)) / rate
    const attack = Math.min(1, t / 0.004),
      release = Math.min(1, (duration - t) / 0.012)
    let x = 0
    if (preset === 'sweep') x = (noise * 1.7 + 0.12 * Math.sin(phase)) * Math.sin(Math.PI * u) ** 1.6
    else if (preset === 'impact') x = (Math.sin(phase) * 0.7 + noise) * Math.exp(-7 * t)
    else if (preset === 'click') x = (white * 0.6 + Math.sin(2 * Math.PI * 1450 * t) * 0.35) * Math.exp(-85 * t)
    else
      x =
        (Math.sin(2 * Math.PI * 740 * t) * 0.4 +
          Math.sin(2 * Math.PI * 1110 * t) * 0.26 +
          Math.sin(2 * Math.PI * 1480 * t) * 0.15) *
        Math.exp(-4 * u)
    wave.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x * attack * release)) * 30000), 44 + i * 2)
  }
  await writeFile(file, wave, { flag: 'wx', mode: 0o600 })
}
