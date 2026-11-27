import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

import { customType } from 'drizzle-orm/sqlite-core'

export interface VaultKey {
  id: string
  key: Buffer
}
export const isVaultId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s)
export const envelopePrefix = 'NVSECRET1.'
let active: VaultKey | undefined
export function setActiveCredentialKey(key: VaultKey | undefined) {
  active = key
}

export function seal(data: Buffer, key: Buffer, context: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context))
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]).toString('base64')
}
export function unseal(encoded: string, key: Buffer, context: string) {
  const data = Buffer.from(encoded, 'base64')
  if (data.length < 28) throw Error('Invalid encrypted credential')
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(data.subarray(-16))
  return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()])
}
export function encodeField(raw: string, scope: string, key: VaultKey | undefined = active) {
  if (!key || raw === '{}' || raw === '[]' || raw === 'null') return raw
  return envelopePrefix + key.id + '.' + seal(Buffer.from(raw), key.key, key.id + ':' + scope)
}
export function decodeField(raw: string, scope: string, key: VaultKey | undefined = active) {
  if (!raw.startsWith(envelopePrefix)) return raw
  const [id, ciphertext, ...extra] = raw.slice(envelopePrefix.length).split('.')
  if (!key || id !== key.id || !ciphertext || extra.length) throw Error('Credential recovery key required')
  return unseal(ciphertext, key.key, id + ':' + scope).toString('utf8')
}

/** Keep driver-visible column storage TEXT. All typed Drizzle callers keep their JSON contract. */
export function protectedJson<T>(columnName: string, scope: string) {
  return customType<{ data: T; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) => encodeField(JSON.stringify(value), scope),
    fromDriver: (value) => JSON.parse(decodeField(value, scope)) as T
  })(columnName)
}
