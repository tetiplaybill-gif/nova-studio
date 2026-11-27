import fs from 'node:fs/promises'
import os from 'node:os'

import { safeStorage } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { providerService } from '@main/data/services/ProviderService'
import { NOVA_PROVIDER_ID } from '@shared/data/presets/nova'
import {
  NOVA_KEY_LABEL,
  NOVA_ORIGIN,
  type NovaAccountSummary,
  type NovaKeyResult,
  type NovaPortalRequest,
  type NovaPortalResult,
  type NovaSignInResult,
  type NovaStatus
} from '@shared/ipc/schemas/nova'

const logger = loggerService.withContext('NovaAccountService')

export { NOVA_KEY_LABEL, NOVA_ORIGIN }

const SESSION_COOKIES = ['nova_session', 'XSRF-TOKEN'] as const
const MAX_BODY_BYTES = 1024 * 1024
const VERIFY_EVERY_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20_000
const STUDIO_SESSION_INACTIVE = 'studio_session_inactive'

type SessionCookie = (typeof SESSION_COOKIES)[number]

interface StoredAccount {
  cookies: Partial<Record<SessionCookie, string>>
  csrf: string
  email: string
  name: string
  keyId: string | null
}

export interface SecretBox {
  isAvailable(): boolean
  encrypt(value: string): Buffer
  decrypt(value: Buffer): string
}

const electronSecretBox: SecretBox = {
  isAvailable: () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text',
  encrypt: (value) => safeStorage.encryptString(value),
  decrypt: (value) => safeStorage.decryptString(value)
}

class NovaHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown> | null
  ) {
    super(`cdkai.cc answered HTTP ${status}`)
  }
}

class NovaOfflineError extends Error {}

class NovaProtectedKeyError extends Error {}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function pick(source: Record<string, unknown> | null, keys: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  if (!source) return result
  for (const key of keys) if (key in source) result[key] = source[key]
  return result
}

/** Laravel answers a paginator or a bare list; the renderer always receives `{ data: [...] }`. */
function wrapList(body: Record<string, unknown> | null): Record<string, unknown> {
  return body ?? { data: [] }
}

/** A header value is safe only if it cannot smuggle a second header or cookie. */
function headerSafe(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && !/[\r\n;\0]/.test(value)
}

function readUser(body: Record<string, unknown> | null): { email: string; name: string } | null {
  const user = body?.user as Record<string, unknown> | null | undefined
  if (!user || typeof user !== 'object') return null
  const id = user.id
  const email = user.email
  if (typeof id !== 'number' || id <= 0 || typeof email !== 'string' || !email.includes('@') || email.length > 254) {
    return null
  }
  const name = typeof user.name === 'string' && user.name.trim() ? user.name.trim().slice(0, 80) : email
  return { email, name }
}

export interface NovaAccountDeps {
  fetch: typeof fetch
  storagePath: () => string
  secretBox: SecretBox
  hostname: () => string
  now: () => number
  /** This computer's NOVA API key, which reads the balance without a website session. */
  apiKey: () => string | null
  retireApiKey: (key: string) => void
}

/**
 * The NOVA account behind NOVA Studio: signs in to cdkai.cc with the same session the website uses,
 * creates one API key for this computer, and reads the wallet balance.
 *
 * The session cookies never leave the main process. They are kept encrypted with the operating
 * system's keychain; where no keychain is available they are kept in memory only, so the user
 * signs in again after a restart rather than having cookies written to disk in plain text.
 */
export class NovaAccountService {
  private account: StoredAccount | null = null
  private loaded = false
  private verifiedAt = 0
  private studioSessionInactive = false
  private readonly deps: NovaAccountDeps

  constructor(deps: Partial<NovaAccountDeps> = {}) {
    this.deps = {
      fetch: deps.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      storagePath: deps.storagePath ?? (() => application.getPath('app.userdata', 'nova-account.bin')),
      secretBox: deps.secretBox ?? electronSecretBox,
      hostname: deps.hostname ?? (() => os.hostname()),
      now: deps.now ?? (() => Date.now()),
      retireApiKey:
        deps.retireApiKey ??
        ((key) => {
          for (const entry of providerService.getApiKeys(NOVA_PROVIDER_ID)) {
            if (entry.label === NOVA_KEY_LABEL && entry.key === key)
              providerService.deleteApiKey(NOVA_PROVIDER_ID, entry.id)
          }
        }),
      apiKey:
        deps.apiKey ??
        (() => {
          try {
            return (
              providerService
                .getApiKeys(NOVA_PROVIDER_ID, { enabled: true })
                .findLast((key) => key.label === NOVA_KEY_LABEL)?.key ?? null
            )
          } catch {
            return null
          }
        })
    }
  }

  public async status(): Promise<NovaStatus> {
    const account = await this.load()
    if (!account)
      return this.studioSessionInactive ? { signedIn: false, studioSessionInactive: true } : { signedIn: false }
    if (this.deps.now() - this.verifiedAt > VERIFY_EVERY_MS && Object.keys(account.cookies).length) {
      try {
        const user = readUser(await this.request(account, 'GET', '/api/bootstrap'))
        if (user && user.email !== account.email) {
          await this.forget()
          return { signedIn: false }
        }
        if (user) account.name = user.name
        else account.cookies = {}
        this.verifiedAt = this.deps.now()
        await this.save()
      } catch (error) {
        // The website session lapsed: the account and its API key stay; only key changes need a new sign-in.
        if (error instanceof NovaHttpError && (error.status === 401 || error.status === 419)) {
          account.cookies = {}
          await this.save()
        } else {
          logger.debug('Could not re-check the NOVA session', error as Error)
        }
      }
    }
    return { signedIn: true, email: account.email, name: account.name }
  }

  public async signIn(email: string, password: string, otp: string): Promise<NovaSignInResult> {
    email = email.trim().toLowerCase()
    otp = otp.trim()
    if (!email.includes('@') || email.length > 254 || !password || password.length > 128 || otp.length > 6) {
      return { ok: false, error: 'invalid_input' }
    }
    const draft: StoredAccount = { cookies: {}, csrf: '', email, name: email, keyId: null }
    try {
      await this.request(draft, 'GET', '/api/bootstrap')
      if (!draft.csrf) return { ok: false, error: 'unavailable' }
      const claimed = readUser(await this.request(draft, 'POST', '/api/auth/login', { email, password, otp }))
      // A success status alone is not trusted: the rotated session must answer as the same user.
      const verified = readUser(await this.request(draft, 'GET', '/api/bootstrap'))
      if (!claimed || !verified || claimed.email !== verified.email || !draft.cookies.nova_session) {
        return { ok: false, error: 'unavailable' }
      }
      draft.email = verified.email
      draft.name = verified.name
    } catch (error) {
      return { ok: false, error: this.signInError(error) }
    }
    // Signing in again as the same person keeps track of this computer's key; another account starts fresh.
    const previous = await this.load()
    this.studioSessionInactive = false
    this.account = { ...draft, keyId: previous?.email === draft.email ? previous.keyId : null }
    this.verifiedAt = this.deps.now()
    await this.save()
    return { ok: true, email: draft.email, name: draft.name }
  }

  /** Creates this computer's API key. The full key is returned once, to be stored with the NOVA provider. */
  public async createKey(): Promise<NovaKeyResult> {
    const account = await this.load()
    if (!account) return { ok: false, error: 'signed_out' }
    const previousKey = this.deps.apiKey()
    const name = `${NOVA_KEY_LABEL} · ${
      this.deps
        .hostname()
        .replace(/[^\p{L}\p{N} ._-]/gu, '')
        .slice(0, 40) || 'computer'
    }`
    try {
      const body = await this.request(account, 'POST', '/api/platform/keys', { name, client: 'nova-studio' })
      const id = body?.id
      const key = body?.key
      if (typeof id !== 'string' || typeof key !== 'string' || !key.startsWith('sk-nova-')) {
        return { ok: false, error: 'unavailable' }
      }
      const replaced = account.keyId
      account.keyId = id
      await this.save()
      // The key this computer used before is no longer needed once the new one is stored.
      if (replaced && replaced !== id) await this.revokeKey(account, replaced)
      return { ok: true, key }
    } catch (error) {
      if (error instanceof NovaHttpError && error.status === 401 && error.body?.code === STUDIO_SESSION_INACTIVE) {
        await this.invalidateStudioSession(account, previousKey)
        return { ok: false, error: STUDIO_SESSION_INACTIVE }
      }
      return { ok: false, error: this.keyError(error) }
    }
  }

  public async summary(): Promise<NovaAccountSummary | null> {
    const account = await this.load()
    if (!account) return null
    const key = this.deps.apiKey()
    if (!key || !headerSafe(key))
      return { email: account.email, name: account.name, balanceUsd: 0, group: null, keyActive: false }
    let response: Response
    try {
      // The same endpoint and number the website console shows: the balance not held by requests in flight.
      response = await this.deps.fetch(`${NOVA_ORIGIN}/v1/key`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch (error) {
      throw new NovaOfflineError((error as Error).message)
    }
    if (response.status === 401) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null
      if (body?.error?.code === STUDIO_SESSION_INACTIVE) {
        await this.invalidateStudioSession(account, key)
        return null
      }
    }
    if (response.status === 401 || response.status === 403) {
      return { email: account.email, name: account.name, balanceUsd: 0, group: null, keyActive: false }
    }
    if (!response.ok) throw new NovaHttpError(response.status, null)
    const body = (await response.json().catch(() => null)) as { data?: Record<string, unknown> } | null
    const balance = body?.data?.balance
    if (typeof balance !== 'number' || !Number.isFinite(balance)) {
      throw new Error('NOVA key response did not contain a balance')
    }
    const group = body?.data?.group
    return {
      email: account.email,
      name: account.name,
      balanceUsd: Math.floor(Math.max(0, balance) * 100 + 1e-6) / 100,
      group: typeof group === 'string' ? group.slice(0, 40) : null,
      keyActive: true
    }
  }

  private async invalidateStudioSession(account: StoredAccount, key: string | null): Promise<void> {
    // A delayed rejection from an older connection cannot clear a newer sign-in.
    if (this.account !== account) return
    this.studioSessionInactive = true
    if (key) {
      try {
        this.deps.retireApiKey(key)
      } catch (error) {
        logger.warn('Could not clear the inactive NOVA Studio key', error as Error)
      }
    }
    await this.forget()
  }

  /** Revokes this computer's key on cdkai.cc, ends the website session and forgets everything locally. */
  public async signOut(): Promise<void> {
    this.studioSessionInactive = false
    const account = await this.load()
    if (account) {
      if (account.keyId) await this.revokeKey(account, account.keyId)
      try {
        await this.request(account, 'POST', '/api/auth/logout', {})
      } catch (error) {
        logger.debug('NOVA logout request failed; the local session is cleared anyway', error as Error)
      }
    }
    await this.forget()
  }

  private async revokeKey(account: StoredAccount, keyId: string): Promise<void> {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(keyId)) return
    try {
      await this.request(account, 'DELETE', `/api/platform/keys/${keyId}`)
    } catch (error) {
      logger.warn('Could not revoke the previous NOVA Studio key', error as Error)
    }
  }

  /**
   * Website features shown inside NOVA Studio. Every operation maps to one fixed cdkai.cc endpoint;
   * the session cookies stay here. Public operations (status, shop, site notice) also work signed out.
   * This computer's own Studio key cannot be revoked or renamed from here, so the app cannot lock
   * itself out.
   */
  public async portal(input: NovaPortalRequest): Promise<NovaPortalResult> {
    const account = await this.load()
    const anonymous: StoredAccount = { cookies: {}, csrf: '', email: '', name: '', keyId: null }
    const isPublic = input.op === 'status' || input.op === 'products' || input.op === 'overview'
    if (!account && !isPublic) return { ok: false, error: 'signed_out' }
    const session = account ?? anonymous
    const query = (params: Record<string, string | number | undefined>) => {
      const search = new URLSearchParams()
      for (const [key, value] of Object.entries(params))
        if (value !== undefined && value !== '') search.set(key, String(value))
      const text = search.toString()
      return text ? `?${text}` : ''
    }
    try {
      const data = await (async (): Promise<Record<string, unknown>> => {
        switch (input.op) {
          case 'overview': {
            const boot = (await this.request(session, 'GET', '/api/bootstrap')) ?? {}
            const site = pick(asRecord(boot.site), ['name', 'tagline', 'announcement', 'api_base_url', 'telegram'])
            const user = asRecord(boot.user)
            if (!account || !user) return { signedIn: false, site }
            const api = (await this.request(account, 'GET', '/api/platform/keys')) ?? {}
            const keys = Array.isArray(api.keys)
              ? api.keys.map((key) => {
                  const record = asRecord(key) ?? {}
                  return { ...record, current: record.id === account.keyId }
                })
              : []
            return {
              signedIn: true,
              site,
              user: pick(user, ['name', 'email', 'balance_minor', 'held_minor', 'email_verified_at', 'role']),
              api: { ...pick(api, ['enabled', 'group', 'wallet', 'base_url', 'min_topup_usd']), keys }
            }
          }
          case 'wallet':
            return (await this.request(session, 'GET', `/api/wallet${query({ page: input.page })}`)) ?? {}
          case 'orders':
            return wrapList(await this.request(session, 'GET', `/api/orders${query({ page: input.page })}`))
          case 'usage':
            return (await this.request(session, 'GET', `/api/platform/usage${query({ days: input.days })}`)) ?? {}
          case 'requests':
            return (await this.request(session, 'GET', `/api/platform/requests${query({ page: input.page })}`)) ?? {}
          case 'products':
            return (
              (await this.request(
                session,
                'GET',
                `/api/products${query({ category: input.category, q: input.q?.trim(), page: input.page })}`
              )) ?? {}
            )
          case 'status':
            return (await this.request(session, 'GET', '/api/platform/status')) ?? {}
          case 'key.create': {
            if (input.name.startsWith(NOVA_KEY_LABEL)) throw new NovaProtectedKeyError()
            const body: Record<string, unknown> = { name: input.name }
            if (input.spendLimitUsd) body.spend_limit_usd = input.spendLimitUsd
            if (input.expiresDays) body.expires_days = input.expiresDays
            return (await this.request(session, 'POST', '/api/platform/keys', body)) ?? {}
          }
          case 'key.update': {
            if (input.id === account?.keyId || input.name?.startsWith(NOVA_KEY_LABEL)) throw new NovaProtectedKeyError()
            const body: Record<string, unknown> = {}
            if (input.name !== undefined) body.name = input.name
            if (input.spendLimitUsd !== undefined) body.spend_limit_usd = input.spendLimitUsd
            return (await this.request(session, 'PATCH', `/api/platform/keys/${input.id}`, body)) ?? {}
          }
          case 'key.revoke':
            if (input.id === account?.keyId) throw new NovaProtectedKeyError()
            return (await this.request(session, 'DELETE', `/api/platform/keys/${input.id}`)) ?? {}
          case 'redeem':
            return (
              (await this.request(session, 'POST', '/api/platform/credit-codes/redeem', { code: input.code })) ?? {}
            )
        }
      })()
      if (account) await this.save()
      return { ok: true, data }
    } catch (error) {
      return { ok: false, ...this.portalError(error) }
    }
  }

  private portalError(error: unknown): Omit<Extract<NovaPortalResult, { ok: false }>, 'ok'> {
    if (error instanceof NovaProtectedKeyError) return { error: 'protected_key' }
    if (error instanceof NovaOfflineError) return { error: 'offline' }
    if (error instanceof NovaHttpError) {
      const message = typeof error.body?.message === 'string' ? error.body.message.slice(0, 300) : undefined
      if (error.status === 401 || error.status === 419) return { error: 'signed_out' }
      if (error.status === 429) return { error: 'too_many_attempts' }
      if (error.status === 404) return { error: 'not_found' }
      if (error.status === 403 || error.status === 409 || error.status === 422) return { error: 'rejected', message }
    }
    logger.warn('A NOVA website request failed', error as Error)
    return { error: 'unavailable' }
  }

  private signInError(error: unknown): Exclude<NovaSignInResult, { ok: true }>['error'] {
    if (error instanceof NovaOfflineError) return 'offline'
    if (error instanceof NovaHttpError) {
      if (error.body?.requires_otp === true) return 'otp_required'
      if (error.status === 422 || error.status === 401 || error.status === 403) return 'wrong_credentials'
      if (error.status === 429) return 'too_many_attempts'
    }
    logger.warn('NOVA sign-in failed', error as Error)
    return 'unavailable'
  }

  private keyError(error: unknown): Exclude<NovaKeyResult, { ok: true }>['error'] {
    if (error instanceof NovaOfflineError) return 'offline'
    if (error instanceof NovaHttpError) {
      if (error.status === 401 || error.status === 419) return 'signed_out'
      if (error.status === 403) return 'email_unverified'
      if (error.status === 422) return 'key_limit'
      if (error.status === 429) return 'too_many_attempts'
    }
    logger.warn('Creating the NOVA Studio key failed', error as Error)
    return 'unavailable'
  }

  private async request(
    account: StoredAccount,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: NOVA_ORIGIN,
      Referer: `${NOVA_ORIGIN}/login`
    }
    const cookie = SESSION_COOKIES.flatMap((name) => {
      const value = account.cookies[name]
      return value && headerSafe(value) ? [`${name}=${value}`] : []
    }).join('; ')
    if (cookie) headers.Cookie = cookie
    if (account.csrf && headerSafe(account.csrf)) headers['X-CSRF-TOKEN'] = account.csrf
    if (body) headers['Content-Type'] = 'application/json'

    let response: Response
    try {
      response = await this.deps.fetch(`${NOVA_ORIGIN}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch (error) {
      throw new NovaOfflineError((error as Error).message)
    }

    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const [pair, ...attributes] = raw.split(';')
      const at = pair.indexOf('=')
      if (at <= 0) continue
      const name = pair.slice(0, at).trim() as SessionCookie
      if (!SESSION_COOKIES.includes(name)) continue
      const value = pair.slice(at + 1).trim()
      const expired = attributes.some((a) => /^\s*max-age\s*=\s*(0|-)/i.test(a))
      if (!value || expired || value === 'deleted') delete account.cookies[name]
      else if (headerSafe(value)) account.cookies[name] = value
    }

    const text = await response.text()
    if (text.length > MAX_BODY_BYTES) throw new NovaHttpError(response.status, null)
    let data: Record<string, unknown> | null = null
    try {
      const parsed = text ? JSON.parse(text) : null
      data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      data = null
    }
    const csrf = data?.csrf_token
    if (typeof csrf === 'string' && headerSafe(csrf)) account.csrf = csrf
    if (response.status < 200 || response.status >= 300) throw new NovaHttpError(response.status, data)
    if (data === null && method === 'GET') throw new NovaHttpError(502, null)
    return data
  }

  private async load(): Promise<StoredAccount | null> {
    if (this.loaded) return this.account
    this.loaded = true
    try {
      const sealed = await fs.readFile(this.deps.storagePath())
      if (!this.deps.secretBox.isAvailable()) return this.account
      const stored = JSON.parse(this.deps.secretBox.decrypt(sealed)) as StoredAccount
      if (typeof stored?.email === 'string' && stored.cookies && typeof stored.csrf === 'string') {
        this.account = { ...stored, keyId: typeof stored.keyId === 'string' ? stored.keyId : null }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        logger.warn('Ignoring an unreadable NOVA session', error as Error)
    }
    return this.account
  }

  private async save(): Promise<void> {
    if (!this.account || !this.deps.secretBox.isAvailable()) return
    try {
      const sealed = this.deps.secretBox.encrypt(JSON.stringify(this.account))
      await fs.writeFile(this.deps.storagePath(), sealed, { mode: 0o600 })
    } catch (error) {
      logger.warn('Could not save the NOVA session; it will last until NOVA Studio quits', error as Error)
    }
  }

  private async forget(): Promise<void> {
    this.account = null
    this.loaded = true
    this.verifiedAt = 0
    await fs.rm(this.deps.storagePath(), { force: true }).catch(() => undefined)
  }
}

export const novaAccountService = new NovaAccountService()
