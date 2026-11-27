import * as z from 'zod'

import { officialVoiceAccounts, officialVoiceKey } from './officialVoiceAccounts'

const HOST = 'https://api.openai.com'
const REALTIME = /^gpt-realtime(?:-mini|-1\.5|-2(?:\.1)?(?:-mini)?)?(?:-\d{4}-\d{2}-\d{2})?$/
export const realtimeProviders = () => officialVoiceAccounts(HOST)
export async function realtimeModels(providerId: string) {
  const token = officialVoiceKey(HOST, providerId)
  const response = await fetch(HOST + '/v1/models', {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(15000)
  })
  if (!response.ok) throw new Error(`OpenAI HTTP ${response.status}`)
  const { data } = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await response.json())
  return data
    .map((model) => model.id)
    .filter((id) => REALTIME.test(id))
    .sort()
}
export async function openRealtimeCall(providerId: string, model: string, offer: string) {
  if (!REALTIME.test(model) || !/^v=0\r?\n/.test(offer) || !/^m=audio /m.test(offer) || /^m=video /m.test(offer))
    throw new Error('Invalid audio session offer.')
  const token = officialVoiceKey(HOST, providerId)
  const form = new FormData()
  form.set('sdp', offer)
  form.set(
    'session',
    JSON.stringify({
      type: 'realtime',
      model,
      audio: { input: { turn_detection: { type: 'server_vad', create_response: true, interrupt_response: true } } }
    })
  )
  const response = await fetch(HOST + '/v1/realtime/calls', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    body: form,
    signal: AbortSignal.timeout(30000)
  })
  if (!response.ok) throw new Error(`OpenAI HTTP ${response.status}`)
  const location = response.headers.get('location')
  const call = location ? new URL(location, HOST) : null
  const pathname =
    call?.origin === HOST && /^\/v1\/realtime\/calls\/[A-Za-z0-9_-]+$/.test(call.pathname) ? call.pathname : null
  const close = async () => {
    if (!pathname) return
    const stopped = await fetch(HOST + pathname + '/hangup', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    })
    if (!stopped.ok && stopped.status !== 404) throw new Error('Unable to confirm call termination')
  }
  try {
    const answer = await response.text()
    if (answer.length > 120000 || !/^v=0\r?\n/.test(answer) || !/^m=audio /m.test(answer))
      throw new Error('Invalid realtime session response.')
    return { answer, close }
  } catch (error) {
    await close()
    throw error
  }
}
