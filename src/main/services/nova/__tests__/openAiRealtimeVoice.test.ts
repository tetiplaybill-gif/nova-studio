import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { openRealtimeCall, realtimeModels } from '../openAiRealtimeVoice'
vi.mock('../voiceCredentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../voiceCredentials')>()),
  hasVoiceKey: () => false
}))
const registry = vi.hoisted(() => ({ list: vi.fn(), getRotatedApiKey: vi.fn() }))
vi.mock('@main/data/services/ProviderService', () => ({ providerService: registry }))
const fetcher = vi.fn(),
  offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'
beforeEach(() => {
  vi.stubGlobal('fetch', fetcher)
  fetcher.mockReset()
  registry.getRotatedApiKey.mockReturnValue('not-a-real-key')
  registry.list.mockReturnValue([
    {
      id: 'account',
      name: 'test',
      apiKeys: [{ isEnabled: true }],
      endpointConfigs: { openai: { baseUrl: 'https://api.openai.com/v1' } }
    }
  ])
})
afterEach(() => vi.unstubAllGlobals())
it('filters the actual account model list to supported duplex conversation models', async () => {
  fetcher.mockResolvedValue(
    Response.json({
      data: [{ id: 'gpt-realtime-2.1' }, { id: 'gpt-realtime-translate' }, { id: 'gpt-realtime-whisper' }, { id: 'o1' }]
    })
  )
  expect(await realtimeModels('account')).toEqual(['gpt-realtime-2.1'])
})
it('negotiates audio-only SDP with actual server VAD then closes the exact call', async () => {
  fetcher.mockResolvedValueOnce(
    new Response(offer, { status: 201, headers: { Location: '/v1/realtime/calls/rtc_abc' } })
  )
  fetcher.mockResolvedValueOnce(new Response(null, { status: 200 }))
  const call = await openRealtimeCall('account', 'gpt-realtime-2.1', offer)
  expect(call.answer).toBe(offer)
  const [url, request] = fetcher.mock.calls[0]
  expect(url).toBe('https://api.openai.com/v1/realtime/calls')
  expect(JSON.parse(request.body.get('session')).audio.input.turn_detection).toEqual({
    type: 'server_vad',
    create_response: true,
    interrupt_response: true
  })
  await call.close()
  expect(fetcher.mock.calls[1][0]).toBe('https://api.openai.com/v1/realtime/calls/rtc_abc/hangup')
})
it('rejects unsupported models and video before contacting the provider', async () => {
  await expect(openRealtimeCall('account', 'gpt-4.1', offer)).rejects.toThrow(/offer/)
  await expect(openRealtimeCall('account', 'gpt-realtime', offer + 'm=video 9 RTP/AVP 31\r\n')).rejects.toThrow(/offer/)
  expect(fetcher).not.toHaveBeenCalled()
})
