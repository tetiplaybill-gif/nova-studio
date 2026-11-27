import { dataApiService } from '@data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { UniqueModelId } from '@shared/data/types/model'

/** Marks the coding agent NOVA creates for Code mode; kept in the agent's loose configuration blob. */
export const NOVA_CODE_ROLE = 'code'

const INSTRUCTIONS = [
  'You are NOVA Code, a coding agent working inside the user’s project folder in NOVA Studio.',
  'Read the relevant files before changing them, keep edits small and focused, and match the existing style.',
  'Explain what you changed and why. Run the project’s own checks when they exist and report the results honestly.',
  'Ask before destructive operations such as deleting files, rewriting history or installing global software.',
  'For multi-step work, keep a task list with todo_write and update it as you go.',
  'When you finish, end with a short Walkthrough: the files you changed and why, how you verified the result, and anything left to do.'
].join('\n')

export class NovaCodeModelMissingError extends Error {
  constructor() {
    super('No default model is configured for NOVA Code')
  }
}

/** The model's provider is switched off, e.g. the NOVA account on this device is signed out. */
export class NovaCodeProviderOffError extends Error {
  constructor(readonly providerId: string) {
    super(`Provider ${providerId} is not enabled`)
  }
}

async function assertProviderEnabled(model: string | null): Promise<void> {
  const providerId = model?.split('::')[0]
  if (!providerId) return
  const provider = await dataApiService.get(`/providers/${providerId}`).catch(() => null)
  if (provider?.isEnabled === false) throw new NovaCodeProviderOffError(providerId)
}

function isNovaCodeAgent(agent: AgentEntity): boolean {
  return agent.type === 'pi' && agent.configuration?.nova_role === NOVA_CODE_ROLE
}

/** Finds NOVA's in-app coding agent (Pi runtime, runs in-process, nothing to install) or creates it. */
export async function ensureNovaCodeAgent(defaultModelId: string | null): Promise<AgentEntity> {
  const page = await dataApiService.get('/agents', { query: { limit: 100 } })
  const existing = page.items.find(isNovaCodeAgent)
  if (existing) return existing
  const model = (defaultModelId ?? page.items.find((agent) => agent.model)?.model) as UniqueModelId | undefined
  if (!model) throw new NovaCodeModelMissingError()
  return ipcApi.request('ai.agent.create', {
    type: 'pi',
    name: 'NOVA Code',
    description: 'Reads, edits and runs code in your project folder.',
    instructions: INSTRUCTIONS,
    model,
    configuration: { avatar: '⌘', permission_mode: 'default', nova_role: NOVA_CODE_ROLE }
  })
}

/** Resolves the coding agent and confirms its model can run, before any folder is asked for. */
export async function prepareNovaCodeAgent(defaultModelId: string | null): Promise<AgentEntity> {
  const agent = await ensureNovaCodeAgent(defaultModelId)
  await assertProviderEnabled(agent.model)
  return agent
}

/** The user project folder of the most recent conversation, so New conversation can skip the picker. */
export async function findRecentProjectFolder(): Promise<string | undefined> {
  const page = await dataApiService.get('/agent-sessions', { query: { limit: 20 } }).catch(() => null)
  return page?.items.find((session) => session.workspace?.type === AGENT_WORKSPACE_TYPE.USER)?.workspaceId
}

/** Starts a new coding conversation in a registered project folder. */
export async function createNovaCodeSession(
  workspaceId: string,
  defaultModelId: string | null
): Promise<AgentSessionEntity> {
  const agent = await prepareNovaCodeAgent(defaultModelId)
  return dataApiService.post('/agent-sessions', {
    body: { agentId: agent.id, name: '', workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId } }
  })
}
