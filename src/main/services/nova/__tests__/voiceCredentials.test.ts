import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { forgetVoiceKey, hasVoiceKey, readVoiceKey, saveVoiceKey } from '../voiceCredentials'

const storage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(),
  getSelectedStorageBackend: vi.fn(),
  encryptString: vi.fn(),
  decryptString: vi.fn()
}))
const file = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ safeStorage: storage }))
vi.mock('@application', () => ({
  application: { getPath: (_key: string, name: string) => path.join(file.directory, name) }
}))
beforeEach(async () => {
  file.directory = await mkdtemp(path.join(tmpdir(), 'nova-test-voice-key-'))
  storage.isEncryptionAvailable.mockReturnValue(true)
  storage.getSelectedStorageBackend.mockReturnValue('keychain')
  storage.encryptString.mockReturnValue(Buffer.from([3, 9, 7]))
  storage.decryptString.mockReturnValue('test-fixture')
})
afterEach(async () => {
  vi.clearAllMocks()
  if (file.directory) await rm(file.directory, { force: true, recursive: true })
})
it('saves ciphertext with owner-only access, never another vendor credential', async () => {
  await saveVoiceKey('openai', 'test-fixture')
  expect(hasVoiceKey('openai')).toBe(true)
  expect(hasVoiceKey('elevenlabs')).toBe(false)
  const names = await readdir(file.directory)
  expect(names).toEqual(['nova-voice-openai.bin'])
  expect(await readFile(path.join(file.directory, names[0]))).toEqual(Buffer.from([3, 9, 7]))
  if (process.platform !== 'win32') expect((await stat(path.join(file.directory, names[0]))).mode & 0o777).toBe(0o600)
  expect(readVoiceKey('openai')).toBe('test-fixture')
  await forgetVoiceKey('openai')
  expect(hasVoiceKey('openai')).toBe(false)
})
it('rejects plaintext backend without writing any credential', async () => {
  storage.getSelectedStorageBackend.mockReturnValue('basic_text')
  await expect(saveVoiceKey('elevenlabs', 'test-fixture')).rejects.toThrow('OS credential encryption unavailable')
  expect(await readdir(file.directory)).toEqual([])
})
