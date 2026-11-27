import { expect, it, vi } from 'vitest'

import type { McpServer } from '@shared/data/types/mcpServer'
import { createNovaExtensionDto, listNativeCanvasTemplates, readNovaExtension } from '@shared/types/novaExtension'

import { createInProcessMcpConnection } from '../../connections/InProcessMcpConnection'
import { mcpTransportKind } from '../../mcpTransportKind'
import { createNovaExtensionEndpoint } from '../novaExtension'

const pack = {
  format: 'nova-extension/v1',
  id: 'notes',
  title: 'Notes',
  version: '1.0.0',
  contributions: [
    { kind: 'tool', name: 'frame', description: 'Frame text', prefix: '[', suffix: ']' },
    { kind: 'prompt', name: 'summary', description: 'Summarize', prefix: 'Summarize: ' },
    { kind: 'canvas-text', name: 'shot', description: 'Scene', prefix: 'Scene: ' }
  ]
}
const stored = (active: boolean): McpServer => ({
  ...createNovaExtensionDto(JSON.stringify(pack)),
  id: 'id',
  isActive: active
})
it('imports disabled and exposes only enabled local canvas contributions', () => {
  expect(createNovaExtensionDto(JSON.stringify(pack)).isActive).toBe(false)
  expect(
    listNativeCanvasTemplates([stored(false), { ...stored(true), type: 'stdio' }, { ...stored(true), args: ['{}'] }])
  ).toEqual([])
  expect(listNativeCanvasTemplates([stored(true)])).toEqual([
    { id: 'id:shot', title: 'Notes · Scene', prefix: 'Scene: ', suffix: '' }
  ])
})
it('rejects undeclared capabilities, executable content and unbounded or duplicate definitions', () => {
  for (const invalid of [
    { ...pack, command: 'node' },
    { ...pack, scopes: ['network'] },
    { ...pack, contributions: [...pack.contributions, pack.contributions[0]] },
    { ...pack, contributions: [{ ...pack.contributions[0], code: '42' }] },
    { ...pack, title: 'x'.repeat(65537) }
  ]) {
    expect(() => readNovaExtension(JSON.stringify(invalid))).toThrow()
  }
  const poisoned = { ...stored(true), type: 'stdio' as const, command: 'node' }
  expect(mcpTransportKind(poisoned)).toBe('inMemory')
  expect(() => createNovaExtensionEndpoint(poisoned)).toThrow()
})
it('negotiates schemas and invokes a real local tool and prompt without a provider', async () => {
  const connection = await createInProcessMcpConnection({
    appVersion: 'test',
    endpoint: createNovaExtensionEndpoint(stored(true)),
    connectTimeoutMs: 10000,
    events: {
      toolsChanged: vi.fn(),
      promptsChanged: vi.fn(),
      resourcesChanged: vi.fn(),
      resourceUpdated: vi.fn(),
      log: vi.fn()
    }
  })
  const options = { signal: new AbortController().signal, timeoutMs: 5000 }
  try {
    expect((await connection.listTools('refresh')).map((t) => t.name)).toEqual(['frame'])
    expect(await connection.callTool('frame', { text: 'Hello' }, options)).toMatchObject({
      content: [{ text: '[Hello]' }]
    })
    expect(await connection.getPrompt('summary', { text: 'Hello' }, options)).toMatchObject({
      messages: [{ content: { text: 'Summarize: Hello' } }]
    })
  } finally {
    await connection.close()
  }
})
