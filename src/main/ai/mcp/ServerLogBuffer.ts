export type McpServerLogEntry = {
  /** Only main-process dispatch may attach this metadata. */
  toolCall?: {
    id: string
    name: string
    state: 'started' | 'completed' | 'awaiting_input' | 'failed' | 'cancelled'
    durationMs?: number
  }
  timestamp: number
  level: 'debug' | 'info' | 'warn' | 'error' | 'stderr' | 'stdout'
  message: string
  data?: any
  source?: string
}

/**
 * Lightweight ring buffer for per-server MCP logs.
 */
export class ServerLogBuffer {
  private maxEntries: number
  private logs: Map<string, McpServerLogEntry[]> = new Map()

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries
  }

  append(serverKey: string, entry: McpServerLogEntry) {
    const list = this.logs.get(serverKey) ?? []
    list.push(entry)
    if (list.length > this.maxEntries) {
      list.splice(0, list.length - this.maxEntries)
    }
    this.logs.set(serverKey, list)
  }

  get(serverKey: string): McpServerLogEntry[] {
    return [...(this.logs.get(serverKey) ?? [])]
  }

  remove(serverKey: string) {
    this.logs.delete(serverKey)
  }

  clear() {
    this.logs.clear()
  }
}
