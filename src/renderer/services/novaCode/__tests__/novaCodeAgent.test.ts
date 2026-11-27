import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.fn()
const post = vi.fn()
const request = vi.fn()
vi.mock('@data/DataApiService', () => ({
  dataApiService: { get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) }
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: (...a: unknown[]) => request(...a) } }))

import {
  createNovaCodeSession,
  ensureNovaCodeAgent,
  findRecentProjectFolder,
  NovaCodeModelMissingError,
  NovaCodeProviderOffError
} from '../novaCodeAgent'

const helper = { id: 'helper', type: 'claude-code', model: 'nova::deepseek/deepseek-v4-flash', configuration: {} }
const code = { id: 'code', type: 'pi', model: 'nova::x', configuration: { nova_role: 'code' } }

describe('NOVA Code agent', () => {
  beforeEach(() => {
    get.mockReset()
    post.mockReset()
    request.mockReset()
  })

  it('reuses the existing Pi coding agent', async () => {
    get.mockResolvedValue({ items: [helper, code] })
    await expect(ensureNovaCodeAgent(null)).resolves.toBe(code)
    expect(request).not.toHaveBeenCalled()
  })

  it('creates an in-process Pi agent with the default model and asks before acting', async () => {
    get.mockResolvedValue({ items: [helper] })
    request.mockResolvedValue(code)
    await ensureNovaCodeAgent('nova::glm/glm-5')
    expect(request).toHaveBeenCalledWith(
      'ai.agent.create',
      expect.objectContaining({
        type: 'pi',
        model: 'nova::glm/glm-5',
        configuration: expect.objectContaining({ permission_mode: 'default', nova_role: 'code' })
      })
    )
  })

  it('falls back to an existing agent model and fails clearly without one', async () => {
    get.mockResolvedValueOnce({ items: [helper] })
    request.mockResolvedValue(code)
    await ensureNovaCodeAgent(null)
    expect(request.mock.calls[0][1].model).toBe(helper.model)
    get.mockResolvedValueOnce({ items: [] })
    await expect(ensureNovaCodeAgent(null)).rejects.toBeInstanceOf(NovaCodeModelMissingError)
  })

  it('starts the conversation inside the chosen project folder', async () => {
    get.mockResolvedValue({ items: [code] })
    post.mockResolvedValue({ id: 's1' })
    await createNovaCodeSession('ws1', null)
    expect(post).toHaveBeenCalledWith('/agent-sessions', {
      body: { agentId: 'code', name: '', workspace: { type: 'user', workspaceId: 'ws1' } }
    })
  })
})

describe('NOVA Code provider check', () => {
  it('refuses to start when the model provider is switched off', async () => {
    get.mockReset()
    post.mockReset()
    get.mockImplementation(async (path: string) =>
      path === '/agents' ? { items: [code] } : { id: 'nova', isEnabled: false }
    )
    await expect(createNovaCodeSession('ws1', null)).rejects.toBeInstanceOf(NovaCodeProviderOffError)
    expect(post).not.toHaveBeenCalled()
  })
})

describe('recent project folder', () => {
  it('reuses the folder of the latest conversation that ran in a user folder', async () => {
    get.mockReset()
    get.mockResolvedValue({
      items: [
        { id: 'a', workspaceId: 'sys', workspace: { type: 'system' } },
        { id: 'b', workspaceId: 'ws-user', workspace: { type: 'user' } }
      ]
    })
    await expect(findRecentProjectFolder()).resolves.toBe('ws-user')
  })
})
