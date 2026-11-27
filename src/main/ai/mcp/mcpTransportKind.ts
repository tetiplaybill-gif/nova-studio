import type { McpServer } from '@shared/data/types/mcpServer'
import { NATIVE_EXTENSION_PREFIX } from '@shared/types/novaExtension'

import { hasInMemoryImplementation } from './servers/factory'

export function mcpTransportKind(server: McpServer): 'inMemory' | 'url' | 'stdio' | 'invalid' {
  if (server.name.startsWith(NATIVE_EXTENSION_PREFIX)) return 'inMemory'
  if (server.type === 'inMemory' && hasInMemoryImplementation(server.name)) return 'inMemory'
  if (server.baseUrl) return 'url'
  if (server.command) return 'stdio'
  return 'invalid'
}
