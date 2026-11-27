import * as z from 'zod'

import { defineRoute } from '../define'

const files = z.object({
  code: z.number(),
  image: z.number(),
  video: z.number(),
  audio: z.number(),
  document: z.number()
})
const project = z.object({
  id: z.string(),
  name: z.string(),
  root: z.string(),
  files,
  visited: z.number(),
  partial: z.boolean()
})
const git = z.object({
  state: z.enum(['ready', 'not_repository', 'unavailable']),
  branch: z.string(),
  head: z.string(),
  changes: z.array(z.object({ path: z.string(), index: z.string(), worktree: z.string() })),
  truncated: z.boolean()
})
export type ProjectAnalysis = z.infer<typeof project>
export type GitWorkspaceState = z.infer<typeof git>
const grant = z.object({ id: z.string().uuid() })
const file = z.string().min(1).max(2048)
const handle = grant.extend({ session: z.string().uuid() })
const review = z.object({
  text: z.string(),
  revision: z.string(),
  writable: z.boolean(),
  truncated: z.boolean(),
  partial: z.boolean().optional()
})
export type GitReview = z.infer<typeof review>
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const action = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commit'), message: z.string().trim().min(1).max(4000) }),
  z.object({ kind: z.literal('checkout'), branch: z.string().min(1).max(240), oid }),
  z.object({ kind: z.literal('stash'), message: z.string().trim().min(1).max(200) }),
  z.object({ kind: z.literal('applyStash'), oid }),
  z.object({ kind: z.literal('resolve'), file })
])
const references = z.object({
  branches: z.array(z.object({ name: z.string(), oid })),
  stashes: z.array(z.object({ name: z.string(), oid }))
})
const actionOutcome = z.enum([
  'busy',
  'done',
  'canceled',
  'stale',
  'noChanges',
  'hookRejected',
  'dirty',
  'inProgress',
  'protected',
  'identity',
  'conflict',
  'unavailable'
])
export type RepositoryAction = z.infer<typeof action>
export type RepositoryOutcome = z.infer<typeof actionOutcome>
export type RepositoryRefs = z.infer<typeof references>
const wallpaperImport = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), path: z.string(), kind: z.enum(['image', 'video']), name: z.string() }),
  z.object({ ok: z.literal(false), error: z.enum(['unsupported', 'too_large']) })
])
export type WallpaperImportResult = z.infer<typeof wallpaperImport>
export const workstationRequestSchemas = {
  'workstation.wallpaper_choose': defineRoute({ input: z.void(), output: wallpaperImport.nullable() }),
  'workstation.wallpaper_clear': defineRoute({ input: z.void(), output: z.void() }),
  'workstation.mcp_host': defineRoute({
    input: z.object({ serverId: z.string().min(1).max(255) }),
    output: z.enum(['isolated', 'trusted', 'unavailable'])
  }),
  'workstation.mcp_host_permission': defineRoute({
    input: z.object({ serverId: z.string().min(1).max(255), allow: z.boolean() }),
    output: z.enum(['isolated', 'trusted', 'unavailable'])
  }),
  'workstation.vault_status': defineRoute({
    input: z.void(),
    output: z.object({ enabled: z.boolean(), available: z.boolean() })
  }),
  'workstation.vault_recovery': defineRoute({
    input: z.object({ operation: z.enum(['protect', 'import']), passphrase: z.string().min(12).max(512) }),
    output: z.enum(['completed', 'cancelled', 'unavailable', 'file_exists', 'failed', 'busy'])
  }),
  'workstation.open': defineRoute({
    input: z.object({ recentPath: z.string().max(4096).optional() }).optional(),
    output: project.nullable()
  }),
  /** Re-opens a registered project folder (an agent workspace the user picked earlier) without a dialog. */
  'workstation.activate': defineRoute({
    input: z.object({ workspaceId: z.string().min(1).max(200) }),
    output: project.nullable()
  }),
  'workstation.current': defineRoute({ input: z.void(), output: project.nullable() }),
  'workstation.git': defineRoute({ input: z.object({ id: z.string().uuid() }), output: git }),
  'workstation.review': defineRoute({
    input: grant.extend({ tab: z.enum(['changes', 'staged', 'history', 'blame']), file: z.string().max(2048) }),
    output: review
  }),
  'workstation.refs': defineRoute({ input: grant, output: references }),
  'workstation.action': defineRoute({ input: grant.extend({ action }), output: actionOutcome }),
  'workstation.conflict': defineRoute({
    input: grant.extend({ file }),
    output: z.object({ base: z.string().nullable(), ours: z.string().nullable(), theirs: z.string().nullable() })
  }),
  'workstation.files': defineRoute({
    input: grant.extend({
      dir: z.string().max(2048),
      after: z.object({ name: z.string().max(255), directory: z.boolean() }).optional()
    }),
    output: z.object({
      entries: z.array(z.object({ name: z.string(), directory: z.boolean() })),
      truncated: z.boolean()
    })
  }),
  'workstation.editor': defineRoute({ input: grant.extend({ file }), output: z.string() }),
  'workstation.index': defineRoute({
    input: grant.extend({
      file,
      unstage: z.boolean(),
      lines: z.array(z.number().int().min(0).max(65536)).min(1).max(32768).optional(),
      revision: z.string().regex(/^[a-f0-9]{64}$/)
    }),
    output: z.enum(['done', 'canceled', 'changed', 'eof'])
  }),
  'workstation.branch': defineRoute({
    input: grant.extend({
      name: z.string().min(1).max(128),
      head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
    }),
    output: z.enum(['done', 'canceled', 'changed'])
  }),
  'workstation.terminal.current': defineRoute({ input: grant, output: z.string().nullable() }),
  'workstation.terminal.open': defineRoute({ input: grant, output: z.string().nullable() }),
  'workstation.terminal.read': defineRoute({
    input: handle.extend({ cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }),
    output: z.object({ data: z.string(), cursor: z.number(), reset: z.boolean(), exit: z.number().nullable() })
  }),
  'workstation.terminal.write': defineRoute({
    input: handle.extend({ data: z.string().min(1).max(8192), paste: z.boolean() }),
    output: z.boolean()
  }),
  'workstation.terminal.resize': defineRoute({
    input: handle.extend({ cols: z.number().int().min(2).max(500), rows: z.number().int().min(1).max(200) }),
    output: z.void()
  }),
  'workstation.terminal.close': defineRoute({ input: handle, output: z.void() }),
  'workstation.health': defineRoute({
    input: z.void(),
    output: z.object({ gpu: z.string(), platform: z.string(), ffmpeg: z.boolean() })
  })
}
export type WorkstationEvents = { 'workstation.changed': { id: string } }
