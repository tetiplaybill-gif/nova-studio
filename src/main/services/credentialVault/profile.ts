import { createHmac, randomBytes, randomUUID, scrypt as derive, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, renameSync } from 'node:fs'
import path from 'node:path'

import type Database from 'better-sqlite3'

import {
  decodeField,
  encodeField,
  envelopePrefix,
  isVaultId,
  seal,
  unseal,
  setActiveCredentialKey,
  type VaultKey
} from './codec'

const marker = 'nova_credential_vault'
const fields: Record<string, string[]> = {
  user_provider: ['api_keys', 'auth_config', 'endpoint_configs', 'provider_settings'],
  mcp_server: ['env', 'headers']
}
export interface DeviceVault {
  root: string
  available(): boolean
  encrypt(text: string): Buffer
  decrypt(bytes: Buffer): string
}
export function vaultId(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(marker)) return undefined
  const row = db.prepare('SELECT id FROM nova_credential_vault WHERE singleton=1').get() as { id: string } | undefined
  if (!row || !isVaultId(row.id)) throw Error('Invalid credential vault metadata')
  return row.id
}
/** Verify every encrypted field before a restore can replace the live profile. */
export function verifyCredentialRecords(db: Database.Database, key: VaultKey) {
  for (const [table, columns] of Object.entries(fields)) {
    for (const column of columns) {
      const scope = table + '.' + column
      for (const row of db
        .prepare('SELECT ' + column + ' AS value FROM ' + table + ' WHERE ' + column + ' IS NOT NULL')
        .iterate() as Iterable<{ value: string }>) {
        if (
          typeof row.value !== 'string' ||
          (!row.value.startsWith(envelopePrefix) && !['[]', '{}', 'null'].includes(row.value))
        )
          throw Error('Invalid protected credential in backup')
        try {
          JSON.parse(decodeField(row.value, scope, key))
        } catch {
          throw Error('Could not verify protected credentials in backup')
        }
      }
    }
  }
}
function fileFor(device: DeviceVault, id: string) {
  if (!isVaultId(id) || !device.available()) throw Error('Secure device key storage is unavailable')
  return path.join(device.root, id + '.oskey')
}
export function loadVaultKey(device: DeviceVault, id: string): VaultKey {
  const file = fileFor(device, id)
  if (!existsSync(file) || statSync(file).size > 65536)
    throw Error('Import the credential recovery file for this backup before restoring it')
  const payload = JSON.parse(device.decrypt(readFileSync(file)))
  const key = Buffer.from(payload.key, 'base64')
  if (payload.id !== id || key.length !== 32) throw Error('Invalid device credential key')
  return { id, key }
}
function verifier(entry: VaultKey) {
  return createHmac('sha256', entry.key)
    .update('nova-credential-vault/' + entry.id)
    .digest('hex')
}
export function verifiedDeviceKey(db: Database.Database, device: DeviceVault, id: string) {
  const key = loadVaultKey(device, id)
  checkDatabaseKey(db, key)
  return key
}
function checkDatabaseKey(db: Database.Database, key: VaultKey) {
  const row = db.prepare('SELECT verifier FROM nova_credential_vault WHERE singleton=1').get() as { verifier: string }
  if (!row || verifier(key) !== row.verifier)
    throw Error('Import the matching credential recovery file before restoring this database')
}
function storeKey(device: DeviceVault, entry: VaultKey) {
  const file = fileFor(device, entry.id)
  mkdirSync(device.root, { recursive: true, mode: 0o700 })
  let repair = false
  if (existsSync(file)) {
    let existing: VaultKey | undefined
    try {
      existing = loadVaultKey(device, entry.id)
    } catch {
      repair = true
    }
    if (existing) {
      if (!timingSafeEqual(existing.key, entry.key)) throw Error('Conflicting device credential key')
      return
    }
  }
  const bytes = device.encrypt(JSON.stringify({ id: entry.id, key: entry.key.toString('base64') }))
  // Confirm the OS key store can unlock its output before it becomes authoritative.
  if (!timingSafeEqual(Buffer.from(JSON.parse(device.decrypt(bytes)).key, 'base64'), entry.key))
    throw Error('Device key verification failed')
  const target = repair ? file + '.' + randomUUID() + '.tmp' : file
  writeFileSync(target, bytes, { flag: 'wx', mode: 0o600, flush: true })
  if (repair) renameSync(target, file)
}
function deriveKey(pass: string, salt: Buffer): Promise<Buffer> {
  if (pass.length < 12 || pass.length > 512) throw Error('Recovery passphrase must be 12–512 characters')
  return new Promise((resolve, reject) =>
    derive(pass, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key)
    )
  )
}
async function readRecovery(text: string, pass: string): Promise<VaultKey> {
  if (text.length > 4096) throw Error('Invalid recovery file')
  const value = JSON.parse(text)
  if (
    value.format !== 'nova-credential-recovery/v1' ||
    typeof value.id !== 'string' ||
    !isVaultId(value.id) ||
    typeof value.salt !== 'string' ||
    typeof value.wrapped !== 'string'
  )
    throw Error('Invalid recovery file')
  const salt = Buffer.from(value.salt, 'base64')
  if (salt.length !== 16) throw Error('Invalid recovery salt')
  const kek = await deriveKey(pass, salt)
  try {
    const key = unseal(value.wrapped, kek, 'nova-recovery/' + value.id)
    if (key.length !== 32) throw Error('Invalid recovery key')
    return { id: value.id, key }
  } finally {
    kek.fill(0)
  }
}
export async function saveRecovery(device: DeviceVault, key: VaultKey, pass: string, file: string) {
  const salt = randomBytes(16),
    kek = await deriveKey(pass, salt)
  try {
    const encoded = JSON.stringify({
      format: 'nova-credential-recovery/v1',
      id: key.id,
      salt: salt.toString('base64'),
      wrapped: seal(key.key, kek, 'nova-recovery/' + key.id)
    })
    writeFileSync(file, encoded, { flag: 'wx', mode: 0o600, flush: true })
    const checked = await readRecovery(readFileSync(file, 'utf8'), pass)
    if (!timingSafeEqual(checked.key, key.key)) throw Error('Recovery verification failed')
    storeKey(device, key)
  } finally {
    kek.fill(0)
  }
}
export async function importRecovery(device: DeviceVault, file: string, pass: string, expected?: Database.Database) {
  if (statSync(file).size > 4096) throw Error('Invalid recovery file')
  const entry = await readRecovery(readFileSync(file, 'utf8'), pass)
  if (expected) {
    if (vaultId(expected) !== entry.id) throw Error('Recovery file belongs to another database')
    checkDatabaseKey(expected, entry)
  }
  storeKey(device, entry)
  return entry.id
}
export async function enableVault(
  db: Database.Database,
  device: DeviceVault,
  pass: string,
  file: string
): Promise<VaultKey> {
  if (!device.available() || vaultId(db)) throw Error('Credential vault unavailable or already enabled')
  const key = { id: randomUUID(), key: randomBytes(32) }
  await saveRecovery(device, key, pass, file)
  db.pragma('secure_delete = ON')
  db.transaction(() => {
    if (vaultId(db)) throw Error('Credential vault already enabled')
    db.exec(
      'CREATE TABLE nova_credential_vault(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, verifier TEXT NOT NULL)'
    )
    for (const [table, columns] of Object.entries(fields)) {
      const present = new Set((db.pragma('table_info(' + table + ')') as { name: string }[]).map((c) => c.name))
      if (columns.some((col) => !present.has(col))) throw Error('Unsupported credential storage schema')
      for (const column of columns) {
        const set = db.prepare('UPDATE ' + table + ' SET ' + column + '=? WHERE rowid=?')
        const scope = table + '.' + column
        for (const row of db
          .prepare('SELECT rowid AS rid, ' + column + ' AS value FROM ' + table + ' WHERE ' + column + ' IS NOT NULL')
          .all() as { rid: number; value: string }[]) {
          if (typeof row.value !== 'string' || row.value.startsWith(envelopePrefix))
            throw Error('Unsupported credential record')
          JSON.parse(row.value)
          const sealed = encodeField(row.value, scope, key)
          if (decodeField(sealed, scope, key) !== row.value) throw Error('Credential verification failed')
          if (sealed !== row.value) set.run(sealed, row.rid)
        }
      }
    }
    db.prepare('INSERT INTO nova_credential_vault(singleton,id,verifier) VALUES(1,?,?)').run(key.id, verifier(key))
  }).immediate()
  setActiveCredentialKey(key)
  return key
}
