import type { TFunction } from 'i18next'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { useProviderById } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import { NOVA_KEY_LABEL, NOVA_PROVIDER_ID } from '@shared/data/presets/nova'
import type { NovaAccountSummary, NovaStatus } from '@shared/ipc/schemas/nova'
import type { NovaMediaError, NovaMediaModel, NovaMediaModelType } from '@shared/ipc/schemas/novaMedia'
import { preferredForType, supportsNovaMediaType } from '@shared/types/workstationDefaults'

let cached: NovaMediaModel[] | null = null
const NOVA_ACCOUNT_CHANGED_EVENT = 'nova-account-changed'

export function notifyNovaAccountChanged(): void {
  cached = null
  void ipcApi.request('nova.media.catalog', { refresh: true }).catch(() => {})
  window.dispatchEvent(new Event(NOVA_ACCOUNT_CHANGED_EVENT))
}

/** Models serving one NOVA endpoint, whatever their main type (decision models also extract). */
export const byEndpoint = (endpoint: string) => (m: NovaMediaModel) => m.endpoints.includes(endpoint)

/** NOVA's model catalog for the media pages, filtered to one type. Shared across pages for the session. */
export function useNovaCatalog(filter: NovaMediaModelType | ((model: NovaMediaModel) => boolean)) {
  const [defaults] = usePreference('workstation.model_defaults')
  const [catalog, setModels] = useState<NovaMediaModel[]>(() => cached ?? [])
  const [predicate] = useState(() => (typeof filter === 'function' ? filter : undefined))
  const type = typeof filter === 'string' ? filter : undefined
  const models = useMemo(() => {
    const available = type
      ? catalog.filter((m) => supportsNovaMediaType(m, type))
      : catalog.filter(predicate ?? (() => true))
    const preferred = type && preferredForType(defaults ?? {}, type)
    const index = preferred ? available.findIndex((m) => m.id === preferred) : -1
    if (index > 0) available.unshift(...available.splice(index, 1))
    return available
  }, [catalog, defaults, predicate, type])
  const [loading, setLoading] = useState(!cached)
  const [error, setError] = useState<NovaMediaError | null>(null)

  const catalogRevision = useRef(0)
  const load = useCallback(async (refresh = false) => {
    const request = ++catalogRevision.current
    setLoading(true)
    const result = await ipcApi
      .request('nova.media.catalog', { refresh })
      .catch((): NovaMediaError => ({ ok: false, error: 'unavailable' }))
    if (request !== catalogRevision.current) return
    if (result.ok) {
      cached = result.data
      setModels(result.data)
      setError(null)
    } else {
      if (result.error === 'no_key') {
        cached = null
        setModels([])
      }
      setError(result)
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    const reconnect = () => {
      setModels([])
      void load(true)
    }
    window.addEventListener(NOVA_ACCOUNT_CHANGED_EVENT, reconnect)
    void load()
    return () => {
      catalogRevision.current++
      window.removeEventListener(NOVA_ACCOUNT_CHANGED_EVENT, reconnect)
    }
  }, [load])

  return { models, loading, error, refresh: () => load(true) }
}

/**
 * The signed-in NOVA account (`null` when signed out, `undefined` while loading). Reloads when this
 * computer's NOVA key changes, so signing in or out updates screens that are already open.
 */
export function useNovaSummary() {
  const { provider } = useProviderById(NOVA_PROVIDER_ID)
  const keyIds = (provider?.apiKeys ?? [])
    .filter((key) => key.isEnabled && key.label === NOVA_KEY_LABEL)
    .map((key) => key.id)
    .join(',')
  const [state, setState] = useState<{
    summary?: NovaAccountSummary | null
    status?: NovaStatus
    unavailable?: boolean
  }>({})
  const revision = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++revision.current
    try {
      const summary = await ipcApi.request('nova.summary')
      const status = summary
        ? ({ signedIn: true, email: summary.email, name: summary.name } as const)
        : await ipcApi.request('nova.status').catch(() => ({ signedIn: false }) as const)
      if (request !== revision.current) return
      setState({ summary, status })
    } catch {
      const status = await ipcApi.request('nova.status').catch(() => undefined)
      if (request !== revision.current) return
      setState((previous) => ({
        summary: null,
        status: status ?? previous.status,
        unavailable: status?.signedIn !== false
      }))
    }
  }, [])
  useEffect(() => {
    void refresh()
  }, [refresh, keyIds])
  useEffect(() => {
    window.addEventListener(NOVA_ACCOUNT_CHANGED_EVENT, refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener(NOVA_ACCOUNT_CHANGED_EVENT, refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [refresh])
  return { ...state, refresh }
}

/** The NOVA balance in USD, refreshed on demand (after each paid job). */
export function useNovaBalance() {
  const { summary, refresh } = useNovaSummary()
  const balance = summary?.keyActive ? summary.balanceUsd : null
  return { balance, loaded: summary !== undefined, refresh }
}

/** One sentence explaining a failed NOVA media request. */
export function novaErrorText(t: TFunction, error: NovaMediaError): string {
  const reason = t(`nova_media.error.${error.error}`)
  return error.message ? `${reason} ${error.message}` : reason
}

export function formatUsd(value: number): string {
  return value < 0.01 ? `$${value.toFixed(3)}` : `$${value.toFixed(2)}`
}
