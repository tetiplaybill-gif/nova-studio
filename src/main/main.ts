/**
 * Electron main-process entry — preboot → bootstrap → running.
 *
 * DO NOT add new code here. If you feel the need to, you almost certainly
 * misunderstand the startup timing or service architecture. New services
 * belong in the lifecycle system (see core/lifecycle/); non-removable
 * preboot steps belong in core/preboot/; removable capabilities that must
 * execute at preboot time belong in their nature-home (e.g. services/)
 * and are invoked from here. This file is glue — it should only shrink.
 */

// BootConfig must load before any other import (configures userData path)

import '@main/data/bootConfig'
import { application } from '@application'
import { serviceList } from '@main/core/application/serviceRegistry'
// Preboot phase — order matters. See core/preboot/README.md.
import { prepareBackupRestoreSession } from '@main/core/preboot/backupRestoreGate'
import { configureChromiumFlags } from '@main/core/preboot/chromiumFlags'
import { initCrashTelemetry } from '@main/core/preboot/crashTelemetry'
import { requireSingleInstance } from '@main/core/preboot/singleInstance'
import { runStartupMigrator } from '@main/core/preboot/StartupMigrator'
import { resolveUserDataLocation } from '@main/core/preboot/userDataLocation'
import { installCherryServiceBlock } from '@main/core/security/cherryServiceBlocklist'
import { MINI_APP_SCHEME_DECLARATION } from '@main/features/miniApp/runtime/protocol'
import { initSentry } from '@main/services/errorReporting'
import { CHERRY_MEDIA_SCHEME_DECLARATION, DISK_MEDIA_DECLARATION } from '@main/services/mediaProtocol'
import { configureRemoteDebugging } from '@main/services/remoteDebugging'
import { getApplicationId } from '@main/utils/appEdition'

// should be the first to resolveUserDataLocation()
resolveUserDataLocation()
// NOVA Studio: refuse main-process requests to Cherry Studio's services before any service starts,
// through Electron's net.fetch and Node's global fetch alike.
installCherryServiceBlock(net)
installCherryServiceBlock(globalThis)
requireSingleInstance()
configureChromiumFlags()
configureRemoteDebugging()
initCrashTelemetry()
// Freeze the path registry — bootstrap() asserts this completed.
application.initPathRegistry()
const isolatedRestoreSession = prepareBackupRestoreSession()
initSentry()
// Privileged schemes must be declared before the app is ready, and only ONCE per
// process — startApp() itself awaits app.whenReady(), so this cannot move in there.
protocol.registerSchemesAsPrivileged([
  DISK_MEDIA_DECLARATION,
  CHERRY_MEDIA_SCHEME_DECLARATION,
  MINI_APP_SCHEME_DECLARATION
])

import { app, net, protocol } from 'electron'

import { loggerService } from '@logger'

import { registerIpc } from './ipc'
import { versionService } from './services/VersionService'

const logger = loggerService.withContext('MainEntry')

const startApp = async () => {
  if ((await runStartupMigrator(isolatedRestoreSession)) === 'handled') return

  // The toolkit uses the executable path in development, which can exceed Windows' AUMID limit.
  // Establish the edition identity before bootstrap creates windows or notifications.
  if (process.platform === 'win32') {
    app.setAppUserModelId(`${getApplicationId()}${app.isPackaged ? '' : '.Development'}`)
  }

  // Start lifecycle (BeforeReady runs parallel with app.whenReady)
  application.registerAll(serviceList)
  const bootstrapPromise = application.bootstrap()

  await app.whenReady()
  // Wait for lifecycle bootstrap (all core services are now ready)
  await bootstrapPromise

  // Record current version for upgrade-path tracking
  versionService.recordCurrentVersion()

  // Legacy monolithic IPC registration — causes timing coupling between
  // bootstrap and IPC readiness. TODO(v2): decompose into per-service
  // ipcHandle/ipcOn inside lifecycle services.
  await registerIpc()
}

// Top-level safety net: bootstrap() handles known fatal errors internally
// (ServiceInitError → dialog → exit/relaunch), so this catch only fires
// for unexpected errors that escape the normal handling path.
startApp().catch((error) => {
  logger.error('Fatal startup error:', error)
  application.forceExit(1)
})
