import { ipcApi } from '@renderer/ipc'
import type { NovaPortalRequest, NovaPortalResult } from '@shared/ipc/schemas/nova'

export type PortalRecord = Record<string, unknown>

export async function portal(request: NovaPortalRequest): Promise<NovaPortalResult> {
  try {
    return await ipcApi.request('nova.portal', request)
  } catch {
    return { ok: false, error: 'unavailable' }
  }
}

export const record = (value: unknown): PortalRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as PortalRecord) : {}

/** Laravel paginators put rows under `data`; plain lists arrive as-is. */
export const rows = (value: unknown): PortalRecord[] => {
  const list = Array.isArray(value) ? value : Array.isArray(record(value).data) ? (record(value).data as unknown[]) : []
  return list.map(record)
}

export const text = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : String(value))
export const num = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 })
const cnyFormat = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' })
/** API wallet amounts are millionths of a dollar. */
export const microUsd = (value: unknown) => usdFormat.format(num(value) / 1_000_000)
/** Store amounts are cents. */
export const minorUsd = (value: unknown) => usdFormat.format(num(value) / 100)
export const minorCny = (value: unknown) => cnyFormat.format(num(value) / 100)

export function shortDate(value: unknown, locale: string): string {
  const raw = text(value)
  if (!raw) return '—'
  const date = new Date(raw)
  return Number.isNaN(date.getTime())
    ? raw
    : date.toLocaleString(locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      })
}

export const PORTAL_ERROR_KEYS: Record<Extract<NovaPortalResult, { ok: false }>['error'], string> = {
  signed_out: 'nova_center.error.signed_out',
  offline: 'nova_center.error.offline',
  too_many_attempts: 'nova_center.error.too_many_attempts',
  rejected: 'nova_center.error.rejected',
  not_found: 'nova_center.error.not_found',
  protected_key: 'nova_center.error.protected_key',
  unavailable: 'nova_center.error.unavailable'
}
