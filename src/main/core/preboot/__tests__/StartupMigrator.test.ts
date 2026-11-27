import { beforeEach, describe, expect, it, vi } from 'vitest'

import { runDataReset } from '@main/services/dataReset'
import { runUserDataRelocation } from '@main/services/userDataRelocation'

import { runBackupRestoreGate } from '../backupRestoreGate'
import { runLegacyUpgradeGate } from '../legacyUpgradeGate'
import { runStartupMigrator } from '../StartupMigrator'

vi.mock('@main/services/dataReset', () => ({ runDataReset: vi.fn() }))
vi.mock('@main/services/userDataRelocation', () => ({ runUserDataRelocation: vi.fn() }))
vi.mock('../backupRestoreGate', () => ({ runBackupRestoreGate: vi.fn() }))
vi.mock('../legacyUpgradeGate', () => ({ runLegacyUpgradeGate: vi.fn() }))

describe('startup migration gates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(runUserDataRelocation).mockResolvedValue('skipped')
    vi.mocked(runBackupRestoreGate).mockResolvedValue('skipped')
    vi.mocked(runLegacyUpgradeGate).mockResolvedValue('skipped')
  })

  it('initializes normal services only after relocation, restore and bridge classification', async () => {
    expect(await runStartupMigrator(true)).toBe('ready')
    expect(runBackupRestoreGate).toHaveBeenCalledWith(true)
    expect(runDataReset).toHaveBeenCalledBefore(vi.mocked(runUserDataRelocation))
    expect(runUserDataRelocation).toHaveBeenCalledBefore(vi.mocked(runBackupRestoreGate))
    expect(runBackupRestoreGate).toHaveBeenCalledBefore(vi.mocked(runLegacyUpgradeGate))
  })

  it('stops before restored or relocated data can be classified against stale paths', async () => {
    vi.mocked(runUserDataRelocation).mockResolvedValueOnce('handled')
    expect(await runStartupMigrator(false)).toBe('handled')
    expect(runBackupRestoreGate).not.toHaveBeenCalled()
    vi.mocked(runBackupRestoreGate).mockResolvedValueOnce('handled')
    expect(await runStartupMigrator(false)).toBe('handled')
    expect(runLegacyUpgradeGate).not.toHaveBeenCalled()
  })

  it('blocks normal initialization while the legacy bridge handles a profile or cannot read it', async () => {
    vi.mocked(runLegacyUpgradeGate).mockResolvedValueOnce('handled')
    expect(await runStartupMigrator(false)).toBe('handled')
    vi.mocked(runLegacyUpgradeGate).mockRejectedValueOnce(new Error('profile unavailable'))
    await expect(runStartupMigrator(false)).rejects.toThrow('profile unavailable')
  })
})
