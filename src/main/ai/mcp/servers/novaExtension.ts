import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import type { McpServer as ServerSettings } from '@shared/data/types/mcpServer'
import { NATIVE_EXTENSION_PREFIX, readNovaExtension } from '@shared/types/novaExtension'

import type { BuiltinMcpEndpoint } from './factory'

/** The host interprets bounded data. Native extension packages cannot start processes or open files/sockets. */
export function createNovaExtensionEndpoint(settings: ServerSettings): BuiltinMcpEndpoint {
  if (
    settings.type !== 'inMemory' ||
    settings.args?.length !== 1 ||
    settings.command ||
    settings.baseUrl ||
    Object.keys(settings.headers ?? {}).length ||
    Object.keys(settings.env ?? {}).length
  ) {
    throw new Error('Invalid NOVA extension transport')
  }
  const extension = readNovaExtension(settings.args[0])
  if (settings.name !== NATIVE_EXTENSION_PREFIX + extension.id) throw new Error('Extension ID mismatch')
  const schema = z.object({ text: z.string().max(65536) })
  return {
    createServer() {
      const server = new McpServer({ name: settings.name, version: extension.version, title: extension.title })
      for (const item of extension.contributions) {
        if (item.kind !== 'tool' && item.kind !== 'prompt') continue
        const render = (text: string) => item.prefix + text + item.suffix
        if (item.kind === 'prompt') {
          server.registerPrompt(item.name, { description: item.description, argsSchema: schema }, ({ text }) => ({
            messages: [{ role: 'user', content: { type: 'text', text: render(text) } }]
          }))
        } else if (item.kind === 'tool') {
          server.registerTool(
            item.name,
            {
              description: item.description,
              inputSchema: schema,
              annotations: { readOnlyHint: true, openWorldHint: false }
            },
            ({ text }) => ({ content: [{ type: 'text', text: render(text) }] })
          )
        }
      }
      return server
    },
    close: async () => undefined
  }
}
