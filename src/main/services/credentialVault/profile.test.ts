import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { snapshotTo } from '@main/data/db/restore/snapshot'
import { mcpServerTable } from '@main/data/db/schemas/mcpServer'
import { userProviderTable } from '@main/data/db/schemas/userProvider'
import { BackupManager } from '@main/services/LegacyBackupManager'

import { decodeField, seal, unseal, setActiveCredentialKey } from './codec'
import {
  enableVault,
  importRecovery,
  saveRecovery,
  verifiedDeviceKey,
  verifyCredentialRecords,
  vaultId,
  type DeviceVault
} from './profile'

const { selectedDevice } = vi.hoisted(() => ({ selectedDevice: vi.fn<() => DeviceVault>() }))
vi.mock('./device', () => ({ deviceVault: selectedDevice }))

describe('provider and MCP credential vault', () => {
  let dir: string, db: Database.Database, device: DeviceVault, other: DeviceVault, recovery: string
  const login = [{ key: 'fixture-api', id: 'fixture-id' }]
  const env = { EXAMPLE: 'fixture-environment' },
    headers = { Authorization: 'fixture-header' }
  const pass = 'synthetic-recovery-pass'
  function newDevice(name: string): DeviceVault {
    const wrappingKey = randomBytes(32)
    return {
      root: path.join(dir, name),
      available: () => true,
      encrypt: (value) => Buffer.from(seal(Buffer.from(value), wrappingKey, name)),
      decrypt: (value) => unseal(value.toString(), wrappingKey, name).toString()
    }
  }
  beforeEach(() => {
    setActiveCredentialKey(undefined)
    dir = mkdtempSync(path.join(os.tmpdir(), 'nova-vault-test-'))
    db = new Database(path.join(dir, 'profile.sqlite'))
    device = newDevice('local')
    other = newDevice('other')
    recovery = path.join(dir, 'recovery.json')
    db.exec(
      'CREATE TABLE user_provider(provider_id TEXT PRIMARY KEY,api_keys TEXT, auth_config TEXT, endpoint_configs TEXT, provider_settings TEXT); CREATE TABLE mcp_server(id TEXT PRIMARY KEY,env TEXT,headers TEXT,updated_at INTEGER)'
    )
    db.prepare('INSERT INTO user_provider VALUES(?,?,?,?,?)').run(
      'p',
      JSON.stringify(login),
      '{"token":"fixture-auth"}',
      '{"headers":{"x-test":"fixture-endpoint"}}',
      '{"project":"fixture-settings"}'
    )
    db.prepare('INSERT INTO mcp_server(id,env,headers) VALUES(?,?,?)').run(
      'm',
      JSON.stringify(env),
      JSON.stringify(headers)
    )
  })
  afterEach(() => {
    setActiveCredentialKey(undefined)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  it('migrates in one transaction, preserves Drizzle DTOs during edit and restart, and unlocks a backup on a new device', async () => {
    const orm = drizzle({ client: db, casing: 'snake_case' })
    const read = () => orm.select({ keys: userProviderTable.apiKeys }).from(userProviderTable).get()?.keys
    expect(read()).toEqual(login)
    const activated = await enableVault(db, device, pass, recovery)
    setActiveCredentialKey(activated)
    expect(JSON.stringify(db.prepare('SELECT * FROM user_provider').get())).not.toContain('fixture-')
    expect(JSON.stringify(db.prepare('SELECT * FROM mcp_server').get())).not.toContain('fixture-')
    expect(readFileSync(recovery, 'utf8')).not.toContain(activated.key.toString('base64'))
    expect(read()).toEqual(login)
    const readMcp = () =>
      orm.select({ env: mcpServerTable.env, headers: mcpServerTable.headers }).from(mcpServerTable).get()
    expect(readMcp()).toEqual({ env, headers })
    orm
      .update(mcpServerTable)
      .set({ headers: { Example: 'fixture-edit' } })
      .run()
    expect(JSON.stringify(db.prepare('SELECT headers FROM mcp_server').get())).not.toContain('fixture-edit')
    setActiveCredentialKey(undefined)
    expect(read).toThrow()
    db.close()
    db = new Database(path.join(dir, 'profile.sqlite'))
    setActiveCredentialKey(verifiedDeviceKey(db, device, vaultId(db)!))
    const reopened = drizzle({ client: db, casing: 'snake_case' })
    expect(reopened.select({ value: mcpServerTable.headers }).from(mcpServerTable).get()?.value).toEqual({
      Example: 'fixture-edit'
    })
    expect(() => verifiedDeviceKey(db, other, activated.id)).toThrow()
    await expect(importRecovery(other, recovery, 'incorrect-example-password')).rejects.toThrow()
    await importRecovery(other, recovery, pass)
    expect(verifiedDeviceKey(db, other, activated.id).key.equals(activated.key)).toBe(true)
    expect(() =>
      decodeField(
        (db.prepare('SELECT headers FROM mcp_server').get() as { headers: string }).headers,
        'mcp_server.env',
        activated
      )
    ).toThrow()
    verifyCredentialRecords(db, activated)
    db.prepare('UPDATE mcp_server SET env=?').run('NVSECRET1.fixture.bad')
    expect(() => verifyCredentialRecords(db, activated)).toThrow()
    db.prepare('UPDATE nova_credential_vault SET verifier=?').run('invalid')
    expect(() => verifiedDeviceKey(db, other, activated.id)).toThrow(/matching/)
  })
  it('validates actual staged SQLite backups before promotion and also accepts the original plaintext backup', async () => {
    db.exec(
      "CREATE TABLE __drizzle_migrations(hash TEXT,created_at INTEGER); INSERT INTO __drizzle_migrations VALUES('fixture',123)"
    )
    const manager = new BackupManager() as unknown as { validateStagedDatabase(file: string): unknown }
    const oldBackup = path.join(dir, 'old.sqlite')
    snapshotTo(db, oldBackup)
    expect(manager.validateStagedDatabase(oldBackup)).toEqual([{ folderMillis: 123, hash: 'fixture' }])
    const key = await enableVault(db, device, pass, recovery)
    const protectedBackup = path.join(dir, 'protected.sqlite')
    snapshotTo(db, protectedBackup)
    selectedDevice.mockReturnValue(other)
    expect(() => manager.validateStagedDatabase(protectedBackup)).toThrow(/recovery file/)
    await importRecovery(other, recovery, pass)
    expect(manager.validateStagedDatabase(protectedBackup)).toEqual([{ folderMillis: 123, hash: 'fixture' }])
    const tampered = new Database(protectedBackup)
    tampered.prepare('UPDATE mcp_server SET headers=?').run('NVSECRET1.' + key.id + '.corrupt')
    tampered.close()
    expect(() => manager.validateStagedDatabase(protectedBackup)).toThrow(/verify protected/)
    expect(manager.validateStagedDatabase(oldBackup)).toEqual([{ folderMillis: 123, hash: 'fixture' }])
  })
  it('permits another recovery file, repairs an unreadable local wrapper, and preserves an existing recovery file', async () => {
    const activated = await enableVault(db, device, pass, recovery)
    const second = path.join(dir, 'second.json')
    await saveRecovery(device, activated, 'second-recovery-pass', second)
    const before = readFileSync(second)
    await expect(saveRecovery(device, activated, pass, second)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(readFileSync(second)).toEqual(before)
    writeFileSync(path.join(device.root, activated.id + '.oskey'), 'invalid synthetic wrapping record')
    await importRecovery(device, second, 'second-recovery-pass')
    expect(verifiedDeviceKey(db, device, activated.id).key.equals(activated.key)).toBe(true)
  })
  it('leaves the original database intact on unknown legacy contents or unavailable OS storage', async () => {
    db.prepare('UPDATE mcp_server SET headers=?').run('unsupported-old-format')
    await expect(enableVault(db, { ...device, available: () => false }, pass, recovery)).rejects.toThrow()
    await expect(enableVault(db, device, pass, recovery)).rejects.toThrow()
    expect(vaultId(db)).toBeUndefined()
    expect((db.prepare('SELECT api_keys FROM user_provider').get() as { api_keys: string }).api_keys).toEqual(
      JSON.stringify(login)
    )
  })
})
