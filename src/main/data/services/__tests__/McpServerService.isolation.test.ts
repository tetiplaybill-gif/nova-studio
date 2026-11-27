import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it, vi } from 'vitest'

import { mcpServerService } from '../McpServerService'
vi.mock('@main/ai/mcp/stdioHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/ai/mcp/stdioHost')>()
  return { ...actual, hasIsolatedStdioHost: () => false, stdioHostMode: () => 'unavailable' }
})
describe('MCP activation when an isolated host is unavailable', () => {
  setupTestDatabase()
  it('keeps imported or bulk-created local programs off and rejects activation, even with a trusted import flag', () => {
    const config = {
      name: 'fixture-unavailable',
      command: 'fixture',
      isTrusted: true,
      isActive: true,
      type: 'stdio' as const
    }
    const one = mcpServerService.create(config)
    expect(one.isActive).toBe(false)
    expect(() => mcpServerService.update(one.id, { isActive: true })).toThrow(/isolated MCP host/)
    expect(mcpServerService.getById(one.id).isActive).toBe(false)
    expect(mcpServerService.createMany([{ ...config, name: 'fixture-bulk' }])[0].isActive).toBe(false)
    expect(
      mcpServerService.create({
        name: 'remote-fixture',
        type: 'sse',
        baseUrl: 'https://example.invalid',
        isActive: true
      }).isActive
    ).toBe(true)
  })
})
