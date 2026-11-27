import path from 'node:path'

import { app, safeStorage } from 'electron'

import type { DeviceVault } from './profile'

export function deviceVault(): DeviceVault {
  return {
    root: path.join(app.getPath('userData'), 'Credential Keys'),
    available: () =>
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
    encrypt: (value) => safeStorage.encryptString(value),
    decrypt: (value) => safeStorage.decryptString(value)
  }
}
