import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { providerService } from '@main/data/services/ProviderService'
import type { NovaVideoJob } from '@shared/ipc/schemas/novaMedia'

import { NovaMediaService } from '../NovaMediaService'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})
vi.mock('electron', () => ({ BrowserWindow: {}, dialog: {}, Notification: vi.fn(), shell: {} }))
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getRotatedApiKey: vi.fn(() => 'sk-test') }
}))

const speech = { model: 'google/gemini-2.5-pro-tts', modelName: 'Gemini', voice: 'Zephyr', text: 'Hi', speed: 1 }
const rejectMp3 = () =>
  new Response(JSON.stringify({ error: { message: 'Gemini TTS only supports pcm' } }), { status: 400 })
const pcm = () => new Response(new Uint8Array(480), { headers: { 'content-type': 'audio/pcm;rate=24000' } })

const service = new NovaMediaService()

describe('NovaMediaService speech', () => {
  let dir: string
  const fetchMock = vi.fn()

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-speech-'))
    vi.mocked(application.getPath).mockImplementation((_key: string, filename?: string) =>
      path.join(dir, filename ?? '')
    )
    vi.mocked(application.get).mockImplementation((() => ({ broadcast: vi.fn() })) as never)
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(async () => {
    fetchMock.mockReset()
    vi.unstubAllGlobals()
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('saves WAV when a voice cannot produce MP3, instead of failing', async () => {
    fetchMock.mockResolvedValueOnce(rejectMp3()).mockResolvedValueOnce(pcm())

    const result = await service.synthesize({ ...speech, format: 'mp3' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.format).toBe('wav')
    expect(result.data.path.endsWith('.wav')).toBe(true)
    expect((await fs.readFile(result.data.path)).subarray(0, 4).toString('ascii')).toBe('RIFF')
  })

  it('honours a provider that explicitly requires MP3 and stores the actual file type', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: { message: 'This model only supports mp3' } }, { status: 400 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([73, 68, 51]), { headers: { 'content-type': 'audio/mpeg' } }))
    const result = await service.synthesize({ ...speech, format: 'wav' })
    expect(result).toMatchObject({ ok: true, data: { format: 'mp3' } })
    if (result.ok) expect(path.extname(result.data.path)).toBe('.mp3')
  })

  it('does not retry when the request fails for another reason', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 402 }))

    const result = await service.synthesize({ ...speech, format: 'mp3' })

    expect(result).toMatchObject({ ok: false, error: 'insufficient_balance' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('NovaMediaService video polling', () => {
  const fetchMock = vi.fn()
  const job = (createdAt: number) =>
    ({ id: 'j1', remoteId: 'nova-01abc', status: 'pending', createdAt, request: {} }) as unknown as NovaVideoJob
  const poll = (target: NovaVideoJob) =>
    (service as unknown as { pollJob(job: NovaVideoJob): Promise<void> }).pollJob(target)

  beforeEach(() => {
    vi.mocked(application.getPath).mockImplementation((_key: string, filename?: string) =>
      path.join(os.tmpdir(), 'nova-video-test', filename ?? '')
    )
    vi.mocked(application.get).mockImplementation((() => ({ broadcast: vi.fn() })) as never)
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockImplementation(async () => new Response('{}', { status: 404 }))
  })

  afterEach(() => {
    fetchMock.mockReset()
    vi.unstubAllGlobals()
  })

  it('keeps waiting when NOVA does not know a job it has only just accepted', async () => {
    const fresh = job(Date.now() - 30_000)
    await poll(fresh)
    expect(fresh.status).toBe('pending')
  })

  it('marks a job expired once NOVA has not known it for a long time', async () => {
    const old = job(Date.now() - 60 * 60_000)
    await poll(old)
    expect(old.status).toBe('expired')
  })
})

it('does not present cached models after the NOVA API rejects authentication', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'a-text-model', type: 'chat' }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 401 }))
    .mockResolvedValueOnce(Response.json({}, { status: 401 }))
  vi.stubGlobal('fetch', fetch)
  try {
    expect(await service.catalog()).toMatchObject({ ok: true, data: [{ id: 'a-text-model' }] })
    expect(await service.catalog(true)).toEqual({ ok: false, error: 'no_key' })
    expect(await service.catalog()).toEqual({ ok: false, error: 'no_key' })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('coalesces catalogue requests per credential, isolates in-flight results and clears access on sign-out', async () => {
  const key = vi.mocked(providerService.getRotatedApiKey)
  let finish!: (r: Response) => void
  const fetcher = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((r) => {
          finish = r
        })
    )
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'b-model', type: 'chat' }] }))
  vi.stubGlobal('fetch', fetcher)
  try {
    key.mockReturnValue('fixture-a')
    const a = service.catalog(),
      duplicate = service.catalog()
    key.mockReturnValue('fixture-b')
    expect(await service.catalog()).toMatchObject({ ok: true, data: [{ id: 'b-model' }] })
    finish(Response.json({ data: [{ id: 'a-model', type: 'chat' }] }))
    expect(await a).toMatchObject({ ok: false, error: 'no_key' })
    expect(await duplicate).toEqual(await a)
    expect(await service.catalog()).toMatchObject({ ok: true, data: [{ id: 'b-model' }] })
    expect(fetcher).toHaveBeenCalledTimes(2)
    const url = new URL(fetcher.mock.calls[0][0])
    expect(url.searchParams.get('available_only')).toBe('1')
    key.mockReturnValue('')
    expect(await service.catalog()).toEqual({ ok: false, error: 'no_key' })
  } finally {
    key.mockReturnValue('sk-test')
    vi.unstubAllGlobals()
  }
})

it('reads the audio duration from usage or the verbose transcript and rejects malformed success', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ text: 'hello', usage: { seconds: 4.5 } }))
    .mockResolvedValueOnce(Response.json({ text: '', duration: 0, usage: { seconds: 12 } }))
    .mockResolvedValueOnce(Response.json({ error: 'missing transcript' }))
  vi.stubGlobal('fetch', fetcher)
  try {
    const transcribe = () => service.transcribeAudio('vendor/stt', new Uint8Array([1, 2]), 'fixture.wav')
    expect(await transcribe()).toMatchObject({ text: 'hello', durationSeconds: 4.5 })
    expect(await transcribe()).toMatchObject({ text: '', durationSeconds: 0 })
    await expect(transcribe()).rejects.toThrow()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('does not submit speech a second time for an invalid voice or input', async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ error: { message: 'unknown voice' } }, { status: 400 }))
  vi.stubGlobal('fetch', fetcher)
  try {
    expect(await service.synthesize({ ...speech, format: 'mp3' })).toMatchObject({
      ok: false,
      error: 'invalid_request'
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
