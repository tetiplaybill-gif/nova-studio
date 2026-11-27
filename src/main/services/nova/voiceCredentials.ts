import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'

import { safeStorage } from 'electron'

import { application } from '@application'

export const VOICE_CONNECTORS = {
  openai: { origin: 'https://api.openai.com', name: 'OpenAI' },
  elevenlabs: { origin: 'https://api.elevenlabs.io', name: 'ElevenLabs' }
} as const
export type VoiceConnector = keyof typeof VOICE_CONNECTORS
const credentialFile = (connector: VoiceConnector) => application.getPath('app.userdata', `nova-voice-${connector}.bin`)
function assertEncryption() {
  if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text')
    throw new Error('OS credential encryption unavailable')
}
export const hasVoiceKey = (connector: VoiceConnector) => existsSync(credentialFile(connector))
export function readVoiceKey(connector: VoiceConnector) {
  assertEncryption()
  const file = credentialFile(connector)
  if (statSync(file).size > 65536) throw new Error('Invalid encrypted voice credential')
  return safeStorage.decryptString(readFileSync(file))
}
export async function saveVoiceKey(connector: VoiceConnector, value: string) {
  assertEncryption()
  const file = credentialFile(connector)
  const temp = file + '.' + randomUUID()
  try {
    await writeFile(temp, safeStorage.encryptString(value), { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}
export async function forgetVoiceKey(connector: VoiceConnector) {
  await rm(credentialFile(connector), { force: true })
}
