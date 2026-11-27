import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LiveVoiceSession } from '../liveVoiceSession'
import { runProductionQueue } from '../productionQueue'
import { VoiceTurnDetector } from '../voiceActivity'

const harness = vi.hoisted(() => ({
  lease: vi.fn(),
  cancel: vi.fn(),
  capture: vi.fn(),
  interrupt: undefined as (() => void) | undefined,
  push: undefined as ((chunk: { samples: Float32Array }) => Promise<void>) | undefined
}))
vi.mock('../microphoneLease', () => ({ acquireMicrophone: harness.lease }))
vi.mock('@renderer/services/voice/PcmCapture', () => ({
  PcmCapture: class {
    start = harness.capture
    cancel = harness.cancel
    analyser = {}
    constructor(write: typeof harness.push) {
      harness.push = write
    }
  }
}))
const block = (loud: boolean) => new Float32Array(1600).fill(loud ? 0.1 : 0)
async function send(loud: boolean, count: number) {
  for (let i = 0; i < count; i++) await harness.push?.({ samples: block(loud) })
}
const actions = () => ({
  transcribe: vi.fn(async () => 'hello'),
  reply: vi.fn(async () => 'hi'),
  speech: vi.fn(async () => 'nova-media://asset'),
  phase: vi.fn(),
  analyser: vi.fn(),
  message: vi.fn(),
  error: vi.fn()
})
beforeEach(() => {
  harness.lease.mockReset().mockImplementation(async (_signal, interrupted) => {
    harness.interrupt = interrupted
  })
  harness.capture.mockReset().mockResolvedValue(undefined)
  harness.cancel.mockReset().mockResolvedValue(undefined)
})
describe('voice production', () => {
  it('rejects silence and clicks, retains speech onset in a real 16kHz mono WAV', () => {
    const detector = new VoiceTurnDetector()
    const start = vi.fn(),
      end = vi.fn()
    for (let i = 0; i < 40; i++) detector.push(block(i === 3), start, end)
    expect(start).not.toHaveBeenCalled()
    for (let i = 0; i < 11; i++) detector.push(block(i < 4), start, end)
    expect(start).toHaveBeenCalledOnce()
    expect(end).toHaveBeenCalledOnce()
    const wav: Uint8Array<ArrayBuffer> = end.mock.calls[0][0]
    const header = new DataView(wav.buffer)
    expect(header.getUint32(24, true)).toBe(16000)
    expect(header.getUint16(22, true)).toBe(1)
    expect(header.getUint32(40, true)).toBe(wav.byteLength - 44)
    expect(header.getInt16(44 + 1600 * 2, true)).toBeGreaterThan(0)
  })
  it('bounds a sustained sound to one request, then waits for a pause before rearming', () => {
    const detector = new VoiceTurnDetector(),
      start = vi.fn(),
      end = vi.fn()
    for (let i = 0; i < 650; i++) detector.push(block(true), start, end)
    expect(end).toHaveBeenCalledOnce()
    expect(end.mock.calls[0][0].byteLength).toBeLessThanOrEqual(16000 * 30 * 2 + 44)
    for (let i = 0; i < 20; i++) detector.push(block(i >= 8 && i < 12), start, end)
    expect(end).toHaveBeenCalledTimes(2)
  })
  it('cancels the old turn before submitting any subsequent chargeable stage on interruption', async () => {
    let resolve!: (s: string) => void
    const a = actions()
    a.transcribe.mockImplementation(
      () =>
        new Promise((res) => {
          resolve = res
        })
    )
    const session = new LiveVoiceSession(a)
    await session.start()
    await send(true, 3)
    await send(false, 7)
    expect(a.transcribe).toHaveBeenCalledOnce()
    await send(true, 3)
    resolve('late billing result')
    await Promise.resolve()
    expect(a.reply).not.toHaveBeenCalled()
    harness.interrupt?.()
    expect(harness.cancel).toHaveBeenCalledOnce()
    expect(a.phase).toHaveBeenLastCalledWith('off')
    expect(a.analyser).toHaveBeenLastCalledWith(null)
  })
  it('never opens capture when stopped during admission', async () => {
    let allow!: () => void
    harness.lease.mockImplementation(
      () =>
        new Promise<void>((res) => {
          allow = res
        })
    )
    const a = actions(),
      session = new LiveVoiceSession(a)
    const started = session.start()
    session.stop()
    allow()
    await started
    expect(harness.capture).not.toHaveBeenCalled()
    expect(a.error).not.toHaveBeenCalled()
  })
  it('serializes paid work, stops after the confirmed item and does not retry failures', async () => {
    const controller = new AbortController()
    const run = vi.fn(async (item: number) => item)
    await runProductionQueue([1, 2], controller.signal, run, () => controller.abort())
    expect(run.mock.calls).toEqual([[1]])
    const fail = vi.fn(async () => {
      throw new Error('ambiguous result')
    })
    await expect(runProductionQueue([1, 2], new AbortController().signal, fail, vi.fn())).rejects.toThrow('ambiguous')
    expect(fail).toHaveBeenCalledOnce()
  })
})
