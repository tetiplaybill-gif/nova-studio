import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { NOVA_KEY_LABEL, NOVA_PROVIDER_ID } from '@shared/data/presets/nova'

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false } }))
vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))

import { NOVA_ORIGIN, NovaAccountService, type SecretBox } from '../NovaAccountService'

type Reply = { status?: number; body?: unknown; cookies?: string[] }
type Seen = { method: string; path: string; headers: Record<string, string>; body: unknown }

const user = { id: 7, email: 'buyer@example.com', name: 'Buyer' }
const KEY_ID = '01JX0000000000000000000001'
const NEW_KEY_ID = '01JX0000000000000000000002'

/** A stand-in for cdkai.cc: answers each path from a queue and records what the client sent. */
function fakeSite(routes: Record<string, Reply[]>) {
  const seen: Seen[] = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url)
    const method = init.method ?? 'GET'
    seen.push({
      method,
      path: pathname,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined
    })
    if (!url.startsWith(`${NOVA_ORIGIN}/`)) throw new Error(`unexpected host ${url}`)
    const queue = routes[`${method} ${pathname}`]
    if (!queue?.length) throw new Error(`unexpected request ${method} ${pathname}`)
    const reply = queue.length > 1 ? queue.shift()! : queue[0]
    const headers = new Headers({ 'Content-Type': 'application/json' })
    for (const cookie of reply.cookies ?? []) headers.append('Set-Cookie', cookie)
    return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers
    })
  })
  return { fetch: fetch as unknown as typeof globalThis.fetch, seen }
}

const reversibleBox: SecretBox = {
  isAvailable: () => true,
  encrypt: (value) => Buffer.from(`sealed:${Buffer.from(value).toString('base64')}`),
  decrypt: (value) => Buffer.from(value.toString().replace(/^sealed:/, ''), 'base64').toString()
}

const signInRoutes = (): Record<string, Reply[]> => ({
  'GET /api/bootstrap': [
    {
      body: { user: null, csrf_token: 'csrf-1' },
      cookies: ['XSRF-TOKEN=x1; path=/', 'nova_session=guest; path=/; httponly']
    },
    { body: { user, csrf_token: 'csrf-2' } }
  ],
  'POST /api/auth/login': [
    { body: { user }, cookies: ['nova_session=signed-in; path=/; httponly', 'XSRF-TOKEN=x2; path=/'] }
  ]
})

let dir: string
let storagePath: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-account-'))
  storagePath = path.join(dir, 'nova-account.bin')
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const service = (
  fetch: typeof globalThis.fetch,
  secretBox: SecretBox = reversibleBox,
  now = () => 1_000,
  apiKey: () => string | null = () => 'sk-nova-first'
) =>
  new NovaAccountService({
    fetch,
    secretBox,
    storagePath: () => storagePath,
    hostname: () => 'Wang’s Mac\r\nX',
    now,
    apiKey
  })

describe('NovaAccountService', () => {
  it('reads signed-out status and summary without opening the system keychain', async () => {
    const isAvailable = vi.fn(() => true)
    const site = fakeSite({})
    const nova = service(site.fetch, { ...reversibleBox, isAvailable })
    expect(await nova.status()).toEqual({ signedIn: false })
    expect(await nova.summary()).toBeNull()
    expect(isAvailable).not.toHaveBeenCalled()
    expect(site.seen).toHaveLength(0)
  })

  it('signs in with the CSRF token, keeps the rotated session cookie and verifies it before trusting it', async () => {
    const site = fakeSite(signInRoutes())
    const result = await service(site.fetch).signIn(' Buyer@Example.com ', 'secret', '')

    expect(result).toEqual({ ok: true, email: 'buyer@example.com', name: 'Buyer' })
    const login = site.seen[1]
    expect(login).toMatchObject({
      method: 'POST',
      path: '/api/auth/login',
      body: { email: 'buyer@example.com', password: 'secret', otp: '' }
    })
    expect(login.headers['X-CSRF-TOKEN']).toBe('csrf-1')
    expect(login.headers.Cookie).toBe('nova_session=guest; XSRF-TOKEN=x1')
    expect(site.seen[2].headers.Cookie).toBe('nova_session=signed-in; XSRF-TOKEN=x2')

    const saved = await fs.readFile(storagePath)
    expect(saved.toString()).not.toContain('signed-in')
    expect(JSON.parse(reversibleBox.decrypt(saved)).cookies.nova_session).toBe('signed-in')
  })

  it('asks for the authenticator code and reports wrong passwords without keeping a session', async () => {
    const otp = fakeSite({
      ...signInRoutes(),
      'POST /api/auth/login': [{ status: 422, body: { message: 'code', requires_otp: true } }]
    })
    expect(await service(otp.fetch).signIn('buyer@example.com', 'secret', '')).toEqual({
      ok: false,
      error: 'otp_required'
    })

    const wrong = fakeSite({ ...signInRoutes(), 'POST /api/auth/login': [{ status: 422, body: { errors: {} } }] })
    const nova = service(wrong.fetch)
    expect(await nova.signIn('buyer@example.com', 'nope', '')).toEqual({ ok: false, error: 'wrong_credentials' })
    expect(await nova.status()).toEqual({ signedIn: false })
    await expect(fs.access(storagePath)).rejects.toThrow()
  })

  it('rejects a success answer whose session does not belong to the same user', async () => {
    const site = fakeSite({
      ...signInRoutes(),
      'GET /api/bootstrap': [
        { body: { user: null, csrf_token: 'csrf-1' } },
        { body: { user: { id: 8, email: 'other@example.com' }, csrf_token: 'csrf-2' } }
      ],
      'POST /api/auth/login': [{ body: { user }, cookies: ['nova_session=s; path=/'] }]
    })
    expect(await service(site.fetch).signIn('buyer@example.com', 'secret', '')).toEqual({
      ok: false,
      error: 'unavailable'
    })
  })

  it('reports a network failure as offline', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof globalThis.fetch
    expect(await service(fetch).signIn('buyer@example.com', 'secret', '')).toEqual({ ok: false, error: 'offline' })
  })

  it('creates one key named for this computer and replaces the previous one', async () => {
    const site = fakeSite({
      ...signInRoutes(),
      'POST /api/platform/keys': [
        { body: { id: KEY_ID, key: 'sk-nova-first' } },
        { body: { id: NEW_KEY_ID, key: 'sk-nova-second' } }
      ],
      [`DELETE /api/platform/keys/${KEY_ID}`]: [{ body: { status: 'revoked' } }]
    })
    const nova = service(site.fetch)
    await nova.signIn('buyer@example.com', 'secret', '')

    expect(await nova.createKey()).toEqual({ ok: true, key: 'sk-nova-first' })
    expect(site.seen.at(-1)?.body).toEqual({ name: 'NOVA Studio · Wangs MacX', client: 'nova-studio' })
    expect(await nova.createKey()).toEqual({ ok: true, key: 'sk-nova-second' })
    expect(site.seen.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/platform/keys/${KEY_ID}` })
  })

  it('explains why a key could not be created', async () => {
    for (const [status, error] of [
      [403, 'email_unverified'],
      [422, 'key_limit'],
      [419, 'signed_out']
    ] as const) {
      const site = fakeSite({ ...signInRoutes(), 'POST /api/platform/keys': [{ status, body: { message: 'x' } }] })
      const nova = service(site.fetch)
      await nova.signIn('buyer@example.com', 'secret', '')
      expect(await nova.createKey()).toEqual({ ok: false, error })
    }
    const noKeychain: SecretBox = { ...reversibleBox, isAvailable: () => false }
    expect(await service(fakeSite({}).fetch, noKeychain).createKey()).toEqual({ ok: false, error: 'signed_out' })
  })

  it('reads the same available balance as the website with this computer’s key, without a website session', async () => {
    const site = fakeSite({
      ...signInRoutes(),
      'GET /v1/key': [
        { body: { data: { balance: 722.258965, group: 'retail', usage: 1 } } },
        { status: 401, body: { error: { code: 'invalid_api_key' } } }
      ]
    })
    const nova = service(site.fetch)
    await nova.signIn('buyer@example.com', 'secret', '')

    expect(await nova.summary()).toEqual({
      email: 'buyer@example.com',
      name: 'Buyer',
      balanceUsd: 722.25,
      group: 'retail',
      keyActive: true
    })
    const keyRead = site.seen.find((r) => r.path === '/v1/key')!
    expect(keyRead.headers.Authorization).toBe('Bearer sk-nova-first')
    expect(keyRead.headers.Cookie).toBeUndefined()
    // A revoked key is reported, not mistaken for a zero balance on a working key.
    expect((await nova.summary())?.keyActive).toBe(false)
  })

  it('clears only this device’s Studio credential after another device takes over', async () => {
    const site = fakeSite({
      ...signInRoutes(),
      'GET /v1/key': [{ status: 401, body: { error: { code: 'studio_session_inactive' } } }]
    })
    const retireApiKey = vi.fn()
    const nova = new NovaAccountService({
      fetch: site.fetch,
      secretBox: reversibleBox,
      storagePath: () => storagePath,
      apiKey: () => 'sk-nova-old-device',
      retireApiKey
    })
    await nova.signIn('buyer@example.com', 'secret', '')

    expect(await nova.summary()).toBeNull()
    expect(retireApiKey).toHaveBeenCalledExactlyOnceWith('sk-nova-old-device')
    expect(await nova.status()).toEqual({ signedIn: false, studioSessionInactive: true })
    expect(await nova.createKey()).toEqual({ ok: false, error: 'signed_out' })
    expect(site.seen.some((request) => request.path === '/api/platform/keys')).toBe(false)
  })

  it('reports a failed balance read when the response has no usable balance', async () => {
    const site = fakeSite({ ...signInRoutes(), 'GET /v1/key': [{ body: { data: {} } }] })
    const nova = service(site.fetch)
    await nova.signIn('buyer@example.com', 'secret', '')

    await expect(nova.summary()).rejects.toThrow('NOVA key response did not contain a balance')
  })

  describe('local provider key selection', () => {
    const database = setupTestDatabase()

    it('reads the signed-in customer’s wallet with the newest enabled Studio key even with manual keys present', async () => {
      vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
        if (key === 'feature.provider_registry.data' && filename) {
          return path.resolve('packages/provider-registry/data', filename)
        }
        return filename ? `/mock/${key}/${filename}` : `/mock/${key}`
      })
      await database.db.insert(userProviderTable).values({
        providerId: NOVA_PROVIDER_ID,
        presetProviderId: NOVA_PROVIDER_ID,
        name: 'NOVA',
        orderKey: 'a0',
        isEnabled: true,
        apiKeys: [
          { id: 'manual', key: 'sk-nova-other-account', label: 'Manual', isEnabled: true },
          { id: 'studio-old', key: 'sk-nova-old-studio', label: NOVA_KEY_LABEL, isEnabled: true },
          { id: 'studio-current', key: 'sk-nova-current-studio', label: NOVA_KEY_LABEL, isEnabled: true },
          { id: 'studio-disabled', key: 'sk-nova-disabled-studio', label: NOVA_KEY_LABEL, isEnabled: false }
        ]
      })
      const site = fakeSite({ ...signInRoutes(), 'GET /v1/key': [{ body: { data: { balance: 47.2 } } }] })
      const nova = new NovaAccountService({
        fetch: site.fetch,
        storagePath: () => storagePath,
        secretBox: reversibleBox
      })
      await nova.signIn('buyer@example.com', 'secret', '')

      await expect(nova.summary()).resolves.toMatchObject({ balanceUsd: 47.2, keyActive: true })
      expect(site.seen.at(-1)?.headers.Authorization).toBe('Bearer sk-nova-current-studio')
    })
  })

  it('restores the saved account after a restart and keeps it when the website session lapses', async () => {
    const first = fakeSite(signInRoutes())
    await service(first.fetch).signIn('buyer@example.com', 'secret', '')

    const later = fakeSite({ 'GET /api/bootstrap': [{ body: { user, csrf_token: 'c' } }] })
    expect(await service(later.fetch, reversibleBox, () => 10_000_000).status()).toEqual({
      signedIn: true,
      email: 'buyer@example.com',
      name: 'Buyer'
    })
    expect(later.seen[0].headers.Cookie).toContain('nova_session=signed-in')

    // The two-hour website session ran out: the app stays signed in and keeps using its key.
    const expired = fakeSite({ 'GET /api/bootstrap': [{ body: { user: null, csrf_token: 'c' } }] })
    expect((await service(expired.fetch, reversibleBox, () => 10_000_000).status()).signedIn).toBe(true)
    await expect(fs.access(storagePath)).resolves.toBeUndefined()

    // Someone else's session on this computer is never kept.
    const other = fakeSite({ 'GET /api/bootstrap': [{ body: { user: { id: 9, email: 'x@example.com' } } }] })
    await service(fakeSite(signInRoutes()).fetch).signIn('buyer@example.com', 'secret', '')
    expect(await service(other.fetch, reversibleBox, () => 10_000_000).status()).toEqual({ signedIn: false })
  })

  it('stays signed in while offline', async () => {
    await service(fakeSite(signInRoutes()).fetch).signIn('buyer@example.com', 'secret', '')
    const offline = vi.fn(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof globalThis.fetch
    expect((await service(offline, reversibleBox, () => 10_000_000).status()).signedIn).toBe(true)
  })

  it('signs out by revoking this computer’s key, ending the website session and deleting the saved session', async () => {
    const site = fakeSite({
      ...signInRoutes(),
      'POST /api/platform/keys': [{ body: { id: KEY_ID, key: 'sk-nova-first' } }],
      [`DELETE /api/platform/keys/${KEY_ID}`]: [{ body: { status: 'revoked' } }],
      'POST /api/auth/logout': [{ body: { ok: true } }]
    })
    const nova = service(site.fetch)
    await nova.signIn('buyer@example.com', 'secret', '')
    await nova.createKey()
    await nova.signOut()

    expect(site.seen.slice(-2).map((r) => `${r.method} ${r.path}`)).toEqual([
      `DELETE /api/platform/keys/${KEY_ID}`,
      'POST /api/auth/logout'
    ])
    expect(await nova.status()).toEqual({ signedIn: false })
    await expect(fs.access(storagePath)).rejects.toThrow()
  })

  it('never writes the session to disk when the system keychain is unavailable', async () => {
    const noKeychain: SecretBox = { ...reversibleBox, isAvailable: () => false }
    const nova = service(fakeSite(signInRoutes()).fetch, noKeychain)
    expect((await nova.signIn('buyer@example.com', 'secret', '')).ok).toBe(true)
    expect((await nova.status()).signedIn).toBe(true)
    await expect(fs.access(storagePath)).rejects.toThrow()
  })

  it('refuses a CSRF token that could inject headers', async () => {
    const site = fakeSite({
      'GET /api/bootstrap': [{ body: { user: null, csrf_token: 'bad\r\nX-Evil: 1' } }]
    })
    expect(await service(site.fetch).signIn('buyer@example.com', 'secret', '')).toEqual({
      ok: false,
      error: 'unavailable'
    })
    expect(site.seen).toHaveLength(1)
  })
})

describe('NovaAccountService website portal', () => {
  const OTHER_KEY_ID = '01JX0000000000000000000009'

  const signedIn = async (extra: Record<string, Reply[]>) => {
    const site = fakeSite({
      ...signInRoutes(),
      'POST /api/platform/keys': [{ body: { id: KEY_ID, key: 'sk-nova-studio' } }],
      ...extra
    })
    const nova = service(site.fetch)
    await nova.signIn('buyer@example.com', 'secret', '')
    await nova.createKey()
    site.seen.length = 0
    return { nova, site }
  }

  it('serves public operations signed out and refuses account operations without a request', async () => {
    const site = fakeSite({
      'GET /api/bootstrap': [{ body: { user: null, site: { name: 'NOVA', announcement: 'Hello', secret: 'x' } } }],
      'GET /api/platform/status': [{ body: { state: 'operational' } }]
    })
    const nova = service(site.fetch)

    expect(await nova.portal({ op: 'overview' })).toEqual({
      ok: true,
      data: { signedIn: false, site: { name: 'NOVA', announcement: 'Hello' } }
    })
    expect(await nova.portal({ op: 'status' })).toEqual({ ok: true, data: { state: 'operational' } })
    expect(await nova.portal({ op: 'wallet' })).toEqual({ ok: false, error: 'signed_out' })
    expect(site.seen.map((request) => request.path)).toEqual(['/api/bootstrap', '/api/platform/status'])
  })

  it('marks this computer’s key and never revokes or renames it', async () => {
    const { nova, site } = await signedIn({
      'GET /api/platform/keys': [
        {
          body: {
            enabled: true,
            wallet: { available_micro: 5_000_000 },
            keys: [
              { id: KEY_ID, name: `${NOVA_KEY_LABEL} · Mac` },
              { id: OTHER_KEY_ID, name: 'CI' }
            ],
            credit_codes: [{ code: 'hidden' }]
          }
        }
      ],
      'DELETE /api/platform/keys/01JX0000000000000000000009': [{ body: { status: 'revoked' } }]
    })
    const overview = await nova.portal({ op: 'overview' })
    expect(overview.ok && (overview.data.api as { keys: { id: string; current: boolean }[] }).keys).toEqual([
      { id: KEY_ID, name: `${NOVA_KEY_LABEL} · Mac`, current: true },
      { id: OTHER_KEY_ID, name: 'CI', current: false }
    ])
    expect(overview.ok && 'credit_codes' in (overview.data.api as object)).toBe(false)

    expect(await nova.portal({ op: 'key.revoke', id: KEY_ID })).toEqual({ ok: false, error: 'protected_key' })
    expect(await nova.portal({ op: 'key.update', id: OTHER_KEY_ID, name: `${NOVA_KEY_LABEL} · fake` })).toEqual({
      ok: false,
      error: 'protected_key'
    })
    expect(await nova.portal({ op: 'key.create', name: `${NOVA_KEY_LABEL} · fake` })).toEqual({
      ok: false,
      error: 'protected_key'
    })
    expect(await nova.portal({ op: 'key.revoke', id: OTHER_KEY_ID })).toEqual({
      ok: true,
      data: { status: 'revoked' }
    })
    expect(site.seen.filter((request) => request.method === 'DELETE').map((request) => request.path)).toEqual([
      `/api/platform/keys/${OTHER_KEY_ID}`
    ])
  })

  it('passes the website’s own refusal message through and maps an expired session', async () => {
    const { nova } = await signedIn({
      'POST /api/platform/credit-codes/redeem': [{ status: 422, body: { message: '兑换码无效或已使用。' } }],
      'GET /api/platform/usage': [{ status: 401, body: {} }]
    })

    expect(await nova.portal({ op: 'redeem', code: 'NOVA-1234' })).toEqual({
      ok: false,
      error: 'rejected',
      message: '兑换码无效或已使用。'
    })
    expect(await nova.portal({ op: 'usage', days: 30 })).toEqual({ ok: false, error: 'signed_out' })
  })

  it('sends the chosen filters as query parameters on fixed endpoints', async () => {
    const { nova, site } = await signedIn({
      'GET /api/products': [{ body: { data: [], total: 0 } }],
      'GET /api/platform/usage': [{ body: { days: 7, daily: [] } }]
    })

    await nova.portal({ op: 'products', category: 'cdk', q: ' claude ', page: 2 })
    await nova.portal({ op: 'usage', days: 7 })

    const fetchMock = site.fetch as unknown as { mock: { calls: [string][] } }
    const urls = fetchMock.mock.calls.slice(-2).map(([url]) => url)
    expect(urls).toEqual([
      `${NOVA_ORIGIN}/api/products?category=cdk&q=claude&page=2`,
      `${NOVA_ORIGIN}/api/platform/usage?days=7`
    ])
  })
})
