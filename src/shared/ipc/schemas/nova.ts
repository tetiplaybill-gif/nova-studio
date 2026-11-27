import * as z from 'zod'

import { defineRoute } from '../define'

/**
 * NOVA account IPC schemas: sign in to cdkai.cc, create this computer's API key, read the balance
 * and sign out. Session cookies stay in the main process; only the account's name and email, the
 * balance and (once, on creation) the new API key reach the renderer.
 */

export { NOVA_KEY_LABEL, NOVA_ORIGIN } from '../../data/presets/nova'

const novaStatusSchema = z.discriminatedUnion('signedIn', [
  z.object({ signedIn: z.literal(false), studioSessionInactive: z.literal(true).optional() }),
  z.object({ signedIn: z.literal(true), email: z.string(), name: z.string() })
])

const novaSignInResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), email: z.string(), name: z.string() }),
  z.object({
    ok: z.literal(false),
    error: z.enum(['invalid_input', 'otp_required', 'wrong_credentials', 'too_many_attempts', 'offline', 'unavailable'])
  })
])

const novaKeyResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), key: z.string() }),
  z.object({
    ok: z.literal(false),
    error: z.enum([
      'signed_out',
      'studio_session_inactive',
      'email_unverified',
      'key_limit',
      'too_many_attempts',
      'offline',
      'unavailable'
    ])
  })
])

const novaAccountSummarySchema = z.object({
  email: z.string(),
  name: z.string(),
  balanceUsd: z.number(),
  group: z.string().nullable(),
  keyActive: z.boolean()
})

const ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/i)
const page = z.number().int().min(1).max(10_000).optional()
const usd = z.string().regex(/^\d{1,6}(\.\d{1,2})?$/)

/**
 * Website features NOVA Studio shows natively. Each operation maps to one fixed cdkai.cc endpoint in
 * the main process, so the renderer never chooses a URL and never sees the website session.
 */
const novaPortalRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('overview') }),
  z.object({ op: z.literal('wallet'), page }),
  z.object({ op: z.literal('orders'), page }),
  z.object({ op: z.literal('usage'), days: z.union([z.literal(7), z.literal(30), z.literal(90)]) }),
  z.object({ op: z.literal('requests'), page }),
  z.object({
    op: z.literal('products'),
    category: z.enum(['direct', 'cdk', 'card', 'proxy']).optional(),
    q: z.string().max(100).optional(),
    page
  }),
  z.object({ op: z.literal('status') }),
  z.object({
    op: z.literal('key.create'),
    name: z.string().trim().min(1).max(64),
    spendLimitUsd: usd.nullable().optional(),
    expiresDays: z.number().int().min(1).max(3650).nullable().optional()
  }),
  z.object({
    op: z.literal('key.update'),
    id: ulid,
    name: z.string().trim().min(1).max(64).optional(),
    spendLimitUsd: usd.nullable().optional()
  }),
  z.object({ op: z.literal('key.revoke'), id: ulid }),
  z.object({ op: z.literal('redeem'), code: z.string().trim().min(4).max(40) })
])

const novaPortalResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }),
  z.object({
    ok: z.literal(false),
    error: z.enum([
      'signed_out',
      'offline',
      'too_many_attempts',
      'rejected',
      'not_found',
      'protected_key',
      'unavailable'
    ]),
    message: z.string().max(300).optional()
  })
])

export type NovaPortalRequest = z.infer<typeof novaPortalRequestSchema>
export type NovaPortalResult = z.infer<typeof novaPortalResultSchema>
export type NovaStatus = z.infer<typeof novaStatusSchema>
export type NovaSignInResult = z.infer<typeof novaSignInResultSchema>
export type NovaKeyResult = z.infer<typeof novaKeyResultSchema>
export type NovaAccountSummary = z.infer<typeof novaAccountSummarySchema>

export const novaRequestSchemas = {
  'nova.status': defineRoute({ input: z.void(), output: novaStatusSchema }),
  'nova.sign_in': defineRoute({
    input: z.object({ email: z.string().max(254), password: z.string().max(128), otp: z.string().max(6) }),
    output: novaSignInResultSchema
  }),
  'nova.create_key': defineRoute({ input: z.void(), output: novaKeyResultSchema }),
  'nova.summary': defineRoute({ input: z.void(), output: novaAccountSummarySchema.nullable() }),
  'nova.sign_out': defineRoute({ input: z.void(), output: z.void() }),
  'nova.portal': defineRoute({ input: novaPortalRequestSchema, output: novaPortalResultSchema })
}
