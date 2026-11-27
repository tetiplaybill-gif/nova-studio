import { runDataReset } from '@main/services/dataReset'
import { runUserDataRelocation } from '@main/services/userDataRelocation'

import { runBackupRestoreGate } from './backupRestoreGate'
import { runLegacyUpgradeGate } from './legacyUpgradeGate'

// Only the existing profile bridge owns v1 credentials, custom providers and conversation conversion.
// A handled gate must stop startup before DbService can seed a fresh profile over an interrupted import.
export async function runStartupMigrator(isolatedRestore: boolean): Promise<'handled' | 'ready'> {
  runDataReset()
  if ((await runUserDataRelocation()) === 'handled') return 'handled'
  if ((await runBackupRestoreGate(isolatedRestore)) === 'handled') return 'handled'
  if ((await runLegacyUpgradeGate()) === 'handled') return 'handled'
  return 'ready'
}
