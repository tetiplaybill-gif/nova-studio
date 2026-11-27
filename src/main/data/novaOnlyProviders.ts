/**
 * NOVA Studio shows one provider: NOVA. Every other preset stays in the bundled registry (so the
 * upstream catalog and its tests are unchanged) but is treated as unavailable by ProviderService.
 *
 * `enabled` exists so the upstream provider tests, which exercise other presets, can turn the rule off.
 */
import { novaOnlyProviders, NOVA_PROVIDER_ID } from '@shared/data/presets/nova'

export { novaOnlyProviders, NOVA_PROVIDER_ID }

/**
 * NOVA is the only provider, so its first API key switches it on: a key pasted in by hand (rather than
 * from signing in) must make the models usable without a second, easily missed toggle.
 */
export function enablesOnFirstKey(providerId: string): boolean {
  return novaOnlyProviders.enabled && providerId === NOVA_PROVIDER_ID
}

export function isHiddenInNovaStudio(providerId: string | null | undefined, presetProviderId?: string | null): boolean {
  return novaOnlyProviders.enabled && providerId !== NOVA_PROVIDER_ID && presetProviderId !== NOVA_PROVIDER_ID
}

/**
 * The NOVA provider always talks to the cdkai.cc API: address overrides sent for it are dropped, so
 * only other per-endpoint settings are stored. Other providers are returned unchanged.
 */
export function withoutNovaAddressOverrides<T>(providerId: string, endpointConfigs: T): T {
  if (!novaOnlyProviders.enabled || providerId !== NOVA_PROVIDER_ID || !endpointConfigs) return endpointConfigs
  return Object.fromEntries(
    Object.entries(endpointConfigs as Record<string, unknown>).map(([endpoint, config]) => {
      if (!config || typeof config !== 'object') return [endpoint, config]
      const { baseUrl: _baseUrl, ...rest } = config as Record<string, unknown>
      return [endpoint, rest]
    })
  ) as T
}
