import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { novaMediaRequestSchemas } from '@shared/ipc/schemas/novaMedia'

import { cloneCreate, cloneList, cloneModels, cloneProviders, cloneSpeak } from '../elevenLabsVoices'

vi.mock('../voiceCredentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../voiceCredentials')>()),
  hasVoiceKey: () => false
}))
const registry = vi.hoisted(() => ({ list: vi.fn(), getRotatedApiKey: vi.fn() }))
vi.mock('@main/data/services/ProviderService', () => ({ providerService: registry }))
const fetcher = vi.fn()
const provider = (baseUrl: string) => ({
  id: 'speech',
  name: 'Studio audio',
  apiKeys: [{ isEnabled: true }],
  endpointConfigs: { speech: { baseUrl } }
})
beforeEach(() => {
  vi.stubGlobal('fetch', fetcher)
  fetcher.mockReset()
  registry.list.mockReturnValue([provider('https://api.elevenlabs.io/v1')])
  registry.getRotatedApiKey.mockReset().mockReturnValue('test-fixture')
})
afterEach(() => vi.unstubAllGlobals())
it('never reads credentials or calls the network for a lookalike host', async () => {
  registry.list.mockReturnValue([provider('https://api.elevenlabs.io.invalid/v1')])
  expect(cloneProviders()).toEqual([])
  await expect(cloneList({ providerId: 'speech' })).rejects.toThrow(/enabled/)
  expect(fetcher).not.toHaveBeenCalled()
  expect(registry.getRotatedApiKey).not.toHaveBeenCalled()
})
it('passes cursor as data, filters personal cloned voices and refuses redirects', async () => {
  fetcher.mockResolvedValue(
    Response.json({ voices: [{ voice_id: 'abc', name: 'My Voice' }], has_more: true, next_page_token: 'two' })
  )
  expect(await cloneList({ providerId: 'speech', cursor: '+&' })).toEqual({
    voices: [{ id: 'abc', name: 'My Voice' }],
    cursor: 'two'
  })
  const url = new URL(fetcher.mock.calls[0][0])
  expect([
    url.pathname,
    url.searchParams.get('category'),
    url.searchParams.get('voice_type'),
    url.searchParams.get('next_page_token')
  ]).toEqual(['/v2/voices', 'cloned', 'personal', '+&'])
  expect(fetcher.mock.calls[0][1].redirect).toBe('error')
})
it('requires explicit voice rights and preserves a real verification requirement', async () => {
  const input = {
    providerId: 'speech',
    name: 'A',
    fileName: 'sample.wav',
    sample: new Uint8Array([1]),
    permitted: true as const
  }
  expect(
    novaMediaRequestSchemas['nova.voice.clone.create'].input.safeParse({ ...input, permitted: false }).success
  ).toBe(false)
  fetcher.mockResolvedValue(Response.json({ voice_id: 'abc', requires_verification: true }))
  expect(await cloneCreate(input)).toEqual({ id: 'abc', needsVerification: true })
  expect(fetcher.mock.calls[0][1].body.get('files').name).toBe('sample.wav')
})
it('offers only advertised TTS models and rejects a non-audio response', async () => {
  fetcher.mockResolvedValueOnce(
    Response.json([
      { model_id: 's', name: 's', can_do_text_to_speech: false },
      { model_id: 'v', name: 'v', can_do_text_to_speech: true }
    ])
  )
  expect(await cloneModels({ providerId: 'speech' })).toEqual([{ id: 'v', name: 'v' }])
  fetcher.mockResolvedValueOnce(Response.json({}))
  await expect(cloneSpeak({ providerId: 'speech', voiceId: 'abc', modelId: 'v', text: 'Hello' })).rejects.toThrow(
    /no audio/
  )
})
