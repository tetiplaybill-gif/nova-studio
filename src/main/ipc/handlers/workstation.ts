import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { watch, type FSWatcher } from 'chokidar'
import { app, type BrowserWindow, dialog } from 'electron'

import { application } from '@application'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { mcpServerService } from '@data/services/McpServerService'
import { isExternalCommand, setLocalStdioGrant, stdioConfigFingerprint, stdioHostMode } from '@main/ai/mcp/stdioHost'
import { deviceVault } from '@main/services/credentialVault/device'
import { importRecovery } from '@main/services/credentialVault/profile'
import { resolveStudioFfmpeg } from '@main/services/studio/ffmpegRuntime'
import {
  applyGitReview,
  createGitBranch,
  gitReview,
  gitStatus,
  omitted,
  projectEditorFile,
  scanProject
} from '@main/services/workstation/gitService'
import { ProjectTerminal } from '@main/services/workstation/projectTerminal'
import {
  repositoryRefs,
  runRepositoryAction,
  conflictVersions,
  projectFiles
} from '@main/services/workstation/repositoryActions'
import { InseparableEndOfFile } from '@main/services/workstation/selectedPatch'
import { clearWallpaper, importWallpaper, WALLPAPER_EXTENSIONS } from '@main/services/workstation/wallpaper'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { ProjectAnalysis, workstationRequestSchemas } from '@shared/ipc/schemas/workstation'
import type { IpcHandlersFor, WindowId } from '@shared/ipc/types'

const projects = new Map<
  WindowId,
  { root: string; analysis: ProjectAnalysis; terminal?: ProjectTerminal; dispose: () => void }
>()
const opening = new Set<WindowId>()
function owner(id: WindowId | null) {
  const manager = application.get('WindowManager')
  const window = id && manager.getWindow(id)
  if (!id || !window || window.isDestroyed() || !['main', 'subWindow'].includes(manager.getWindowType(id) ?? ''))
    throw new Error('Workspace window required')
  return { id, window }
}
function grant(sender: WindowId | null, id: string) {
  const who = owner(sender)
  const project = projects.get(who.id)
  if (!project || project.analysis.id !== id) throw Error('Project selection expired')
  return { ...who, project }
}
async function checked(sender: WindowId | null, id: string) {
  const g = grant(sender, id)
  if ((await realpath(g.project.root)) !== g.project.root || grant(sender, id).project !== g.project)
    throw Error('Project location changed')
  return g
}
export async function checkedWorkstationProject(sender: WindowId | null): Promise<{ id: string; root: string } | null> {
  const who = owner(sender)
  const project = projects.get(who.id)
  if (!project) return null
  const valid = await checked(sender, project.analysis.id)
  return { id: valid.project.analysis.id, root: valid.project.root }
}
function terminal(sender: WindowId | null, id: string, session: string) {
  const active = grant(sender, id).project.terminal
  if (!active || active.session !== session) throw Error('Terminal session expired')
  return active
}
const pending = new Set<WindowId>()
async function confirmAction(sender: WindowId | null, id: string, title: string, detail: string) {
  const g = await checked(sender, id)
  if (pending.has(g.id)) throw Error('Another confirmation is open')
  pending.add(g.id)
  try {
    const zh = app.getLocale().startsWith('zh')
    const choice = await dialog.showMessageBox(g.window, {
      type: 'question',
      message: title,
      detail,
      buttons: zh ? ['取消', '允许'] : ['Cancel', 'Allow'],
      cancelId: 0,
      defaultId: 0,
      noLink: true
    })
    await checked(sender, id)
    return choice.response === 1
  } finally {
    pending.delete(g.id)
  }
}
let changingVault = false
const mediaRoot = () => application.getPath('feature.nova_media.data')

/** Scans `root`, replaces the window's current project and starts watching it. */
async function attachProject(id: WindowId, window: BrowserWindow, root: string): Promise<ProjectAnalysis | null> {
  if (path.parse(root).root === root) throw new Error('Select a project folder below the filesystem root')
  const previous = projects.get(id)
  const analysis = await scanProject(root, randomUUID())
  if (window.isDestroyed()) return null
  previous?.dispose()
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: FSWatcher | undefined
  const notify = () => application.get('IpcApiService').send(id, 'workstation.changed', { id: analysis.id })
  try {
    watcher = watch(root, {
      ignoreInitial: true,
      followSymlinks: false,
      depth: 6,
      ignored: (file) => {
        const parts = path.relative(root, file).split(path.sep)
        if (parts.includes('.git'))
          return parts.some((part) => ['objects', 'logs', 'hooks'].includes(part)) || file.endsWith('.lock')
        return parts.some((part) => part.startsWith('.') || omitted.has(part))
      }
    })
    watcher.on('all', () => {
      clearTimeout(timer)
      timer = setTimeout(notify, 220)
    })
    watcher.on('error', () => watcher?.close())
  } catch {
    /* Git state is also refreshed on foreground polling. */
  }
  const dispose = () => {
    projects.get(id)?.terminal?.close()
    clearTimeout(timer)
    void watcher?.close()
    window.removeListener('closed', dispose)
    projects.delete(id)
  }
  window.once('closed', dispose)
  projects.set(id, { root, analysis, dispose })
  notify()
  return analysis
}

export const workstationHandlers: IpcHandlersFor<typeof workstationRequestSchemas> = {
  'workstation.wallpaper_choose': async (_input, ctx) => {
    const { window } = owner(ctx.senderId)
    const choice = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [{ name: 'Image or video', extensions: WALLPAPER_EXTENSIONS }]
    })
    if (choice.canceled || !choice.filePaths[0] || window.isDestroyed()) return null
    return importWallpaper(mediaRoot(), choice.filePaths[0])
  },
  'workstation.wallpaper_clear': async (_input, ctx) => {
    owner(ctx.senderId)
    await clearWallpaper(mediaRoot())
  },
  'workstation.mcp_host': async ({ serverId }, ctx) => {
    owner(ctx.senderId)
    return stdioHostMode(mcpServerService.getById(serverId))
  },
  'workstation.mcp_host_permission': async ({ serverId, allow }, ctx) => {
    const { id, window } = owner(ctx.senderId)
    if (!window.isFocused() || pending.has(id)) throw Error('Open MCP settings to change process permissions')
    const server = mcpServerService.getById(serverId)
    if (!isExternalCommand(server)) throw Error('This server has no external stdio process')
    pending.add(id)
    try {
      if (allow) {
        const zh = app.getLocale().startsWith('zh')
        const choice = await dialog.showMessageBox(window, {
          type: 'warning',
          message: zh
            ? '允许此 MCP 程序以你的系统账号运行？'
            : 'Allow this MCP program to run with your OS account privileges?',
          detail:
            server.name +
            '\n' +
            (server.command ?? '') +
            '\n\n' +
            (zh
              ? '该程序可访问你的文件、网络、环境变量，并启动其他进程。本机授权适用于此启动配置和该命令以后运行的代码。'
              : 'This program can access your files, network and environment and start other processes. This device permission covers the current launch configuration and future code run by its command.'),
          buttons: zh ? ['取消', '授予本机权限'] : ['Cancel', 'Grant local privileges'],
          cancelId: 0,
          defaultId: 0,
          noLink: true
        })
        if (choice.response !== 1) return stdioHostMode(server)
      }
      const current = mcpServerService.getById(serverId)
      if (window.isDestroyed() || stdioConfigFingerprint(server) !== stdioConfigFingerprint(current))
        throw Error('MCP launch configuration changed')
      setLocalStdioGrant(current, allow)
      if (current.isActive) mcpServerService.update(serverId, { isActive: false })
      await application.get('McpRuntimeService').stopServer(serverId)
      return stdioHostMode(current)
    } finally {
      pending.delete(id)
    }
  },
  'workstation.vault_status': async (_input, ctx) => {
    owner(ctx.senderId)
    return application.get('DbService').credentialVaultStatus()
  },
  'workstation.vault_recovery': async ({ operation, passphrase }, ctx) => {
    const { window } = owner(ctx.senderId)
    if (!window.isFocused() || !deviceVault().available()) return 'unavailable'
    if (changingVault) return 'busy'
    changingVault = true
    try {
      const filters = [{ name: 'NOVA recovery', extensions: ['json'] }]
      if (operation === 'protect') {
        const output = await dialog.showSaveDialog(window, { filters, defaultPath: 'nova-credentials-recovery.json' })
        if (output.canceled || !output.filePath || window.isDestroyed()) return 'cancelled'
        await application.get('DbService').protectCredentials(passphrase, output.filePath)
      } else {
        const input = await dialog.showOpenDialog(window, { filters, properties: ['openFile'] })
        if (input.canceled || !input.filePaths[0] || window.isDestroyed()) return 'cancelled'
        await importRecovery(deviceVault(), input.filePaths[0], passphrase)
      }
      return 'completed'
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'file_exists' : 'failed'
    } finally {
      changingVault = false
    }
  },
  'workstation.open': async (input, ctx) => {
    const { id, window } = owner(ctx.senderId)
    if (opening.has(id)) throw new Error('Folder selection in progress')
    opening.add(id)
    try {
      const previous = projects.get(id)
      const choice = await dialog.showOpenDialog(window, {
        properties: ['openDirectory'],
        defaultPath: input?.recentPath || previous?.root
      })
      if (choice.canceled || !choice.filePaths[0] || window.isDestroyed()) return null
      return await attachProject(id, window, await realpath(choice.filePaths[0]))
    } finally {
      opening.delete(id)
    }
  },
  // Re-opens a folder the user already chose with the native picker and registered as an agent
  // workspace. The path comes from the workspace row in main, never from the renderer.
  'workstation.activate': async ({ workspaceId }, ctx) => {
    const { id, window } = owner(ctx.senderId)
    if (opening.has(id)) throw new Error('Folder selection in progress')
    const workspace = agentWorkspaceService.getById(workspaceId)
    if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) throw new Error('Only user project folders can be opened')
    const current = projects.get(id)
    const root = await realpath(workspace.path)
    if (current?.root === root) return current.analysis
    opening.add(id)
    try {
      return await attachProject(id, window, root)
    } finally {
      opening.delete(id)
    }
  },
  'workstation.current': async (_input, ctx) => projects.get(owner(ctx.senderId).id)?.analysis ?? null,
  'workstation.git': async ({ id }, ctx) => {
    const project = projects.get(owner(ctx.senderId).id)
    if (!project || project.analysis.id !== id) throw new Error('Project grant expired')
    if ((await realpath(project.root)) !== project.root) throw new Error('Project location changed')
    return gitStatus(project.root)
  },
  'workstation.review': async ({ id, tab, file }, ctx) => {
    const { project } = await checked(ctx.senderId, id)
    try {
      return await gitReview(project.root, tab, file)
    } catch {
      throw Error('Git review unavailable for this selection')
    }
  },
  'workstation.refs': async ({ id }, ctx) => repositoryRefs((await checked(ctx.senderId, id)).project.root),
  'workstation.files': async ({ id, dir, after }, ctx) =>
    projectFiles((await checked(ctx.senderId, id)).project.root, dir, after),
  'workstation.conflict': async ({ id, file }, ctx) =>
    conflictVersions((await checked(ctx.senderId, id)).project.root, file),
  'workstation.action': async ({ id, action }, ctx) => {
    const g = await checked(ctx.senderId, id)
    const labels = {
      commit: ['提交暂存的更改', 'Commit staged changes'],
      checkout: ['切换本地分支', 'Switch local branch'],
      stash: ['储藏已跟踪文件的更改', 'Stash tracked changes'],
      applyStash: ['应用储藏并保留副本', 'Apply and retain stash'],
      resolve: ['标记冲突已解决', 'Mark conflict resolved']
    }
    return runRepositoryAction(g.project.root, action, (detail) =>
      confirmAction(ctx.senderId, id, labels[action.kind][app.getLocale().startsWith('zh') ? 0 : 1], detail)
    )
  },
  'workstation.editor': async ({ id, file }, ctx) =>
    projectEditorFile((await checked(ctx.senderId, id)).project.root, file),
  'workstation.index': async ({ id, file, unstage, revision, lines }, ctx) => {
    const { project } = await checked(ctx.senderId, id)
    const zh = app.getLocale().startsWith('zh')
    const action = unstage ? (zh ? '撤销暂存' : 'Unstage file') : zh ? '暂存文件' : 'Stage file'
    const scope = lines ? (zh ? '所选变更行数' : 'Selected changed lines') + ' · ' + lines.length : ''
    if (!(await confirmAction(ctx.senderId, id, action, [project.root, file, scope].filter(Boolean).join('\n'))))
      return 'canceled'
    try {
      return (await applyGitReview(project.root, file, unstage, revision, lines)) ? 'done' : 'changed'
    } catch (error) {
      return error instanceof InseparableEndOfFile ? 'eof' : 'changed'
    }
  },
  'workstation.branch': async ({ id, name, head }, ctx) => {
    const { project } = await checked(ctx.senderId, id)
    if (
      !(await confirmAction(
        ctx.senderId,
        id,
        app.getLocale().startsWith('zh') ? '创建 Git 分支' : 'Create Git branch',
        project.root + '\n' + name + ' @ ' + head
      ))
    )
      return 'canceled'
    try {
      await createGitBranch(project.root, name, head)
      return 'done'
    } catch {
      return 'changed'
    }
  },
  'workstation.terminal.current': async ({ id }, ctx) => grant(ctx.senderId, id).project.terminal?.session ?? null,
  'workstation.terminal.open': async ({ id }, ctx) => {
    const { project } = await checked(ctx.senderId, id)
    if (project.terminal) return project.terminal.session
    const zh = app.getLocale().startsWith('zh')
    if (
      !(await confirmAction(
        ctx.senderId,
        id,
        zh ? '允许使用本机终端？' : 'Allow an interactive terminal?',
        project.root +
          '\n' +
          (zh ? '键入的命令将以你的系统账户权限运行。' : 'Typed commands run with your operating system permissions.')
      ))
    )
      return null
    const existing = grant(ctx.senderId, id).project.terminal
    if (existing) return existing.session
    let active: ProjectTerminal
    try {
      active = await ProjectTerminal.open(project.root)
    } catch {
      throw Error('Could not launch native terminal')
    }
    let concurrent: ProjectTerminal | undefined
    try {
      concurrent = grant(ctx.senderId, id).project.terminal
    } catch (error) {
      active.close()
      throw error
    }
    if (concurrent) {
      active.close()
      return concurrent.session
    }
    project.terminal = active
    return active.session
  },
  'workstation.terminal.read': async ({ id, session, cursor }, ctx) => terminal(ctx.senderId, id, session).read(cursor),
  'workstation.terminal.resize': async ({ id, session, cols, rows }, ctx) =>
    terminal(ctx.senderId, id, session).resize(cols, rows),
  'workstation.terminal.write': async ({ id, session, data, paste }, ctx) => {
    const active = terminal(ctx.senderId, id, session)
    const navigationKey = data.charCodeAt(0) === 27 && /^(?:\[[0-9;?]*[A-Za-z~]|O[A-Z])$/.test(data.slice(1))
    if (paste || (data.length > 1 && !navigationKey)) {
      const zh = app.getLocale().startsWith('zh')
      if (
        !(await confirmAction(
          ctx.senderId,
          id,
          zh ? '允许把这段文字发送到终端？' : 'Send this text to the terminal?',
          zh ? '发送字符数 ' + data.length : 'Characters to send ' + data.length
        ))
      )
        return false
    }
    if (terminal(ctx.senderId, id, session) !== active) throw Error('Terminal session expired')
    active.write(data)
    return true
  },
  'workstation.terminal.close': async ({ id, session }, ctx) => {
    const g = grant(ctx.senderId, id)
    terminal(ctx.senderId, id, session).close()
    g.project.terminal = undefined
  },
  'workstation.health': async (_input, ctx) => {
    owner(ctx.senderId)
    return {
      gpu: app.getGPUFeatureStatus().gpu_compositing ?? 'unknown',
      platform: process.platform,
      ffmpeg: !!(await resolveStudioFfmpeg(app.getPath('userData')))
    }
  }
}
