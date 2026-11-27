import * as z from 'zod'

import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

const slug = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
const identity = { name: slug, description: z.string().trim().min(1).max(256) }
const contribution = z.discriminatedUnion('kind', [
  z.strictObject({
    ...identity,
    kind: z.enum(['tool', 'prompt', 'canvas-text']),
    prefix: z.string().max(4096).default(''),
    suffix: z.string().max(4096).default('')
  }),
  z.strictObject({ ...identity, kind: z.literal('commit-check'), rule: z.enum(['conventional', 'short-subject']) }),
  z.strictObject({
    ...identity,
    kind: z.literal('video-filter'),
    effect: z.enum(['monochrome', 'mirror-horizontal', 'mirror-vertical'])
  })
])
const manifest = z
  .strictObject({
    format: z.literal('nova-extension/v1'),
    id: slug,
    title: z.string().trim().min(1).max(96),
    version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/),
    contributions: z.array(contribution).min(1).max(32)
  })
  .refine(
    ({ contributions }) => new Set(contributions.map((c) => c.kind + ':' + c.name)).size === contributions.length,
    {
      message: 'Duplicate extension contribution'
    }
  )

export type NovaExtensionManifest = z.infer<typeof manifest>
export const NATIVE_EXTENSION_PREFIX = '@nova/plugin/'
export const NATIVE_EXTENSION_MAX_BYTES = 64 * 1024

export function readNovaExtension(text: string) {
  if (text.length > NATIVE_EXTENSION_MAX_BYTES || new TextEncoder().encode(text).length > NATIVE_EXTENSION_MAX_BYTES)
    throw new Error('NOVA extension exceeds 64 KiB')
  return manifest.parse(JSON.parse(text))
}

export function createNovaExtensionDto(input: string): CreateMcpServerDto {
  const extension = readNovaExtension(input)
  return {
    name: NATIVE_EXTENSION_PREFIX + extension.id,
    type: 'inMemory',
    installSource: 'manual',
    description: extension.title + ' · ' + extension.version,
    args: [JSON.stringify(extension)],
    isActive: false
  }
}

/** Invalid or inactive local packages never grant a contribution. */
function* activeContributions(servers: readonly McpServer[]) {
  for (const server of servers) {
    if (
      !server.isActive ||
      server.type !== 'inMemory' ||
      !server.name.startsWith(NATIVE_EXTENSION_PREFIX) ||
      server.command ||
      server.baseUrl ||
      server.args?.length !== 1 ||
      Object.keys(server.headers ?? {}).length ||
      Object.keys(server.env ?? {}).length
    )
      continue
    try {
      const ext = readNovaExtension(server.args[0])
      if (server.name !== NATIVE_EXTENSION_PREFIX + ext.id) continue
      for (const c of ext.contributions)
        yield { c, id: server.id + ':' + c.name, title: ext.title + ' · ' + c.description }
    } catch {
      // A previously valid imported package may no longer be readable; other packages remain usable.
    }
  }
}

export function listNativeCanvasTemplates(servers: readonly McpServer[]) {
  return Array.from(activeContributions(servers)).flatMap(({ c, id, title }) =>
    c.kind === 'canvas-text' ? [{ id, title, prefix: c.prefix, suffix: c.suffix }] : []
  )
}

export function listNativeVideoFilters(servers: readonly McpServer[]) {
  return Array.from(activeContributions(servers)).flatMap(({ c, id, title }) =>
    c.kind === 'video-filter' ? [{ id, title, effect: c.effect }] : []
  )
}

export function allowNativeCommit(servers: readonly McpServer[], message: string) {
  const subject = message.split(/\r?\n/, 1)[0].trim()
  for (const { c } of activeContributions(servers)) {
    if (c.kind !== 'commit-check') continue
    if (c.rule === 'short-subject' && [...subject].length > 72) return false
    if (c.rule === 'conventional' && !/^[a-z][a-z0-9-]*(?:\([^()\r\n]+\))?!?: \S/.test(subject)) return false
  }
  return true
}
