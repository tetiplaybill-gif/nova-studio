import { providerService } from '@main/data/services/ProviderService'

import { hasVoiceKey, readVoiceKey, VOICE_CONNECTORS, type VoiceConnector } from './voiceCredentials'

function localAccount(origin: string) {
  const connector = (Object.keys(VOICE_CONNECTORS) as VoiceConnector[]).find(
    (key) => VOICE_CONNECTORS[key].origin === origin
  )
  return connector && hasVoiceKey(connector)
    ? { id: 'voice:' + connector, name: VOICE_CONNECTORS[connector].name, connector }
    : null
}
export function officialVoiceAccounts(origin: string) {
  const local = localAccount(origin)
  const accounts = providerService
    .list({ enabled: true })
    .filter((provider) => {
      if (!provider.apiKeys.some((key) => key.isEnabled)) return false
      const endpoints = Object.values(provider.endpointConfigs ?? {}).flatMap((endpoint) =>
        endpoint?.baseUrl ? [endpoint.baseUrl] : []
      )
      return (
        endpoints.length > 0 &&
        endpoints.every((raw) => {
          try {
            const url = new URL(raw)
            return (
              url.origin === origin &&
              !url.username &&
              !url.password &&
              !url.search &&
              !url.hash &&
              ['/', '/v1', '/v1/'].includes(url.pathname)
            )
          } catch {
            return false
          }
        })
      )
    })
    .map(({ id, name }) => ({ id, name }))
  return local ? [{ id: local.id, name: local.name }, ...accounts] : accounts
}
export function officialVoiceKey(origin: string, id: string) {
  const local = localAccount(origin)
  if (local?.id === id) return readVoiceKey(local.connector)
  if (!officialVoiceAccounts(origin).some((provider) => provider.id === id))
    throw new Error('An enabled provider with its official URL is required.')
  const key = providerService.getRotatedApiKey(id)
  if (!key) throw new Error('The selected provider has no active key.')
  return key
}
