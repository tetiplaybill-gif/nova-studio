import * as z from 'zod'

import type { InputFor } from '@shared/ipc/types'

import { officialVoiceAccounts, officialVoiceKey } from './officialVoiceAccounts'

const HOST = 'https://api.elevenlabs.io'
export const cloneProviders = () => officialVoiceAccounts(HOST)

async function request(providerId: string, path: string, init: RequestInit = {}) {
  const key = officialVoiceKey(HOST, providerId)
  const response = await fetch(HOST + path, {
    ...init,
    headers: { ...init.headers, 'xi-api-key': key },
    redirect: 'error',
    signal: AbortSignal.timeout(120_000)
  })
  if (!response.ok) throw new Error(`ElevenLabs HTTP ${response.status}`)
  return response
}
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export async function cloneList(input: InputFor<'nova.voice.clone.list'>) {
  const params = new URLSearchParams({ category: 'cloned', voice_type: 'personal', page_size: '100' })
  if (input.cursor) params.set('next_page_token', input.cursor)
  const response = await request(input.providerId, '/v2/voices?' + params)
  const page = z
    .object({
      voices: z.array(z.object({ voice_id: id, name: z.string() })),
      has_more: z.boolean(),
      next_page_token: z.string().nullish()
    })
    .parse(await response.json())
  return {
    voices: page.voices.map((voice) => ({ id: voice.voice_id, name: voice.name })),
    cursor: page.has_more ? (page.next_page_token ?? null) : null
  }
}
export async function cloneModels({ providerId }: InputFor<'nova.voice.clone.models'>) {
  const response = await request(providerId, '/v1/models')
  const models = z
    .array(z.object({ model_id: id, name: z.string(), can_do_text_to_speech: z.boolean() }))
    .parse(await response.json())
  return models
    .filter((model) => model.can_do_text_to_speech)
    .map((model) => ({ id: model.model_id, name: model.name }))
}
export async function cloneCreate(input: InputFor<'nova.voice.clone.create'>) {
  const form = new FormData()
  form.append('name', input.name)
  form.append('files', new Blob([Uint8Array.from(input.sample)]), input.fileName.replace(/^.*[\\/]/, ''))
  const response = await request(input.providerId, '/v1/voices/add', { method: 'POST', body: form })
  const voice = z.object({ voice_id: id, requires_verification: z.boolean() }).parse(await response.json())
  return { id: voice.voice_id, needsVerification: voice.requires_verification }
}
export async function cloneSpeak(input: InputFor<'nova.voice.clone.speak'>) {
  const response = await request(input.providerId, '/v1/text-to-speech/' + encodeURIComponent(input.voiceId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text: input.text, model_id: input.modelId })
  })
  if (!response.headers.get('content-type')?.startsWith('audio/')) throw new Error('ElevenLabs returned no audio.')
  const data = new Uint8Array(await response.arrayBuffer())
  if (!data.length) throw new Error('ElevenLabs returned empty audio.')
  return data
}
