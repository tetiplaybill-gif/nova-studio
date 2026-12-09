import { realpath } from 'node:fs/promises'
import path from 'node:path'

import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { WindowType } from '@main/core/window/types'
import { allowedGitPath, createGitBranch, gitReview, gitStatus } from '@main/services/workstation/gitService'
import { runRepositoryAction } from '@main/services/workstation/repositoryActions'

type Confirm = (detail: string) => Promise<boolean>
const file = z.string().min(1).max(2048).refine(allowedGitPath)
const none = z.strictObject({})
const answer = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }]
})

// The workspace comes from the server-side session. Tools never accept a repository path.
export function registerGitTools(server: McpServer, workspace: string, approve: Confirm) {
  async function root() {
    const canonical = await realpath(workspace)
    if (canonical !== path.resolve(workspace) || canonical === path.parse(canonical).root)
      throw Error('Workspace location changed')
    return canonical
  }

  server.registerTool(
    'git_status',
    { description: 'Read the current workspace branch and changed paths.', inputSchema: none },
    async () => {
      const state = await gitStatus(await root())
      return answer({ ...state, changes: state.changes.filter((change) => allowedGitPath(change.path)) })
    }
  )
  server.registerTool(
    'git_diff',
    {
      description: 'Review one working-tree or staged file in this workspace.',
      inputSchema: z.strictObject({ file, staged: z.boolean().default(false) })
    },
    async ({ file, staged }) => answer((await gitReview(await root(), staged ? 'staged' : 'changes', file)).text)
  )
  server.registerTool(
    'git_log',
    { description: 'Show recent commit graph in this workspace.', inputSchema: none },
    async () => answer((await gitReview(await root(), 'history', '')).text)
  )
  server.registerTool(
    'git_blame',
    { description: 'Show attribution for a workspace text file.', inputSchema: z.strictObject({ file }) },
    async ({ file }) => answer((await gitReview(await root(), 'blame', file)).text)
  )
  server.registerTool(
    'git_commit',
    {
      description: 'Request user confirmation to commit the currently staged snapshot.',
      inputSchema: z.strictObject({ message: z.string().trim().min(1).max(4000) })
    },
    async ({ message }) => {
      return answer(
        await runRepositoryAction(await root(), { kind: 'commit', message }, async (detail) => {
          const approved = await approve('git_commit\n' + detail)
          await root()
          return approved
        })
      )
    }
  )
  server.registerTool(
    'git_branch',
    {
      description: 'Request user confirmation to create a local branch at the current commit.',
      inputSchema: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/) })
    },
    async ({ name }) => {
      const selected = await root()
      const state = await gitStatus(selected)
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(state.head)) throw Error('No commit available')
      if (!(await approve(['git_branch', selected, name, state.head].join('\n')))) return answer('canceled')
      await createGitBranch(await root(), name, state.head)
      return answer('done')
    }
  )
}

export async function confirmAgentGit(detail: string) {
  const { application } = await import('@application')
  const { dialog } = await import('electron')
  const { getAppLanguage } = await import('@main/i18n')
  const window = application
    .get('WindowManager')
    .getWindowsByType(WindowType.Main)
    .find((w) => !w.isDestroyed() && w.isVisible())
  if (!window || confirming) return false
  confirming = true
  try {
    const zh = getAppLanguage().startsWith('zh')
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message: zh ? '允许编程助手更改这个仓库？' : 'Allow this coding agent to change the repository?',
      detail,
      buttons: zh ? ['取消', '允许'] : ['Cancel', 'Allow'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    return response === 1 && !window.isDestroyed()
  } finally {
    confirming = false
  }
}
let confirming = false
