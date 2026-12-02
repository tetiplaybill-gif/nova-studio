import * as z from 'zod'

import { studioKinds, trackNames } from '@shared/types/studioCanvas'

import { defineRoute } from '../define'

const id = z.uuid()
const scope = z.string().min(1).max(64)
const port = z.enum(['text', 'image', 'video', 'audio', 'mask', 'camera', 'style'])
export type StudioPort = z.infer<typeof port>
const asset = z.object({
  key: z.string().regex(/^[0-9a-f-]{36}\.(png|jpg|jpeg|webp|mp4|mov|webm|wav|mp3|m4a|flac)$/i),
  name: z.string().min(1).max(255),
  type: z.enum(['image', 'video', 'audio', 'mask'])
})
export const studioAssetSchema = asset
export type StudioAsset = z.infer<typeof asset>
export const novelSource = z.object({
  text: z.string().trim().min(1).max(10000),
  split: z.enum(['auto', 'paragraph']),
  maxShots: z.number().int().min(1).max(12)
})
export const shotDescription = z.object({
  summary: z.string().trim().min(1).max(450),
  narration: z.string().trim().max(450).optional(),
  scene: z.string().trim().min(1).max(600),
  characters: z.string().trim().max(550),
  camera: z.string().trim().min(1).max(320)
})
export const storyboardPlan = z.object({
  title: z.string().trim().min(1).max(96),
  castBible: z.string().trim().max(1000).optional(),
  bgmPrompt: z.string().trim().max(400).optional(),
  shots: z
    .array(
      shotDescription.extend({
        imagePrompt: z.string().trim().min(1).max(1200),
        negativePrompt: z.string().trim().max(480),
        videoPrompt: z.string().trim().min(1).max(1200)
      })
    )
    .min(1)
    .max(12)
})
export type NovelSource = z.infer<typeof novelSource>
export type StoryboardPlan = z.infer<typeof storyboardPlan>
const node = z.object({
  id,
  kind: z.enum(studioKinds),
  x: z.number().min(-100000).max(100000),
  y: z.number().min(-100000).max(100000),
  text: z.string().max(4000),
  model: z.string().max(200),
  duration: z.number().int().min(1).max(600),
  voice: z.string().max(128),
  asset: asset.nullable(),
  novel: novelSource.optional(),
  shot: shotDescription.extend({ number: z.number().int().min(1).max(12) }).optional(),
  negativePrompt: z.string().max(480).optional(),
  videoMode: z.enum(['frames', 'text']).optional(),
  template: z.object({ prefix: z.string().max(4096), suffix: z.string().max(4096) }).optional(),
  region: z
    .object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      w: z.number().min(0.01).max(1),
      h: z.number().min(0.01).max(1)
    })
    .optional(),
  padding: z.number().min(0.05).max(0.5).optional(),
  strokes: z
    .array(
      z.object({
        erase: z.boolean(),
        width: z.number().min(0.005).max(0.3),
        points: z
          .array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]))
          .min(1)
          .max(100)
      })
    )
    .max(64)
    .optional(),
  seed: z.number().int().min(0).max(4294967295).nullable()
})
export type CanvasNode = z.infer<typeof node>
const edge = z.object({
  source: id,
  sourcePort: z.literal('alternate').optional(),
  target: id,
  slot: z.enum(['prompt', 'style', 'camera', 'first', 'last', 'input', 'mask', 'other', 'audio'])
})
export type StudioEdge = z.infer<typeof edge>
const seconds = z.number().min(0).max(1800)
const clip = z.object({
  id,
  asset,
  track: z.enum(trackNames),
  start: seconds,
  trim: seconds,
  length: z.number().min(0.1).max(1800),
  speed: z.number().min(0.5).max(2),
  endSpeed: z.number().min(0.5).max(2).optional(),
  fade: z.number().min(0).max(30)
})
export type TimelineClip = z.infer<typeof clip>
export const subtitleCue = z.object({
  start: seconds,
  end: seconds,
  text: z.string().trim().min(1).max(300)
})
export type SubtitleCue = z.infer<typeof subtitleCue>
export const studioProject = z.object({
  version: z.literal(1),
  nodes: z.array(node).max(128),
  edges: z.array(edge).max(512),
  clips: z.array(clip).max(64),
  subtitles: z.array(subtitleCue).max(64).optional(),
  aspect: z.enum(['16:9', '9:16', '1:1']),
  format: z.enum(['mp4', 'mov', 'prores']),
  cast: z.string().max(2000),
  filterId: z.string().min(1).max(240).optional()
})
export type StudioProject = z.infer<typeof studioProject>
export const studioRunNode = z.object({
  id,
  state: z.enum(['queued', 'running', 'cached', 'done', 'failed', 'paused']),
  message: z.string(),
  phase: z.enum(['submitting', 'queued', 'in_progress', 'downloading']).optional(),
  retryable: z.boolean().optional(),
  take: id.optional(),
  fingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  extras: z.array(asset).max(4).optional(),
  asset: asset.optional()
})
export type StudioNodeState = z.infer<typeof studioRunNode>
export const studioSuggestion = z.object({
  message: z.string().min(1).max(2000),
  edits: z.array(z.object({ id, text: z.string().max(4000) })).max(12),
  connections: z.array(edge).max(12)
})
export type StudioSuggestion = z.infer<typeof studioSuggestion>
const jobSnapshot = z.object({
  scope,
  running: z.boolean(),
  paused: z.boolean(),
  nodes: z.array(studioRunNode),
  exporting: z.boolean(),
  exportProgress: z.number(),
  exportResult: z.string()
})
export const studioCanvasRequestSchemas = {
  'studio.storyboard': defineRoute({
    input: z.object({ scope, source: novelSource, model: z.string().min(1).max(200), language: z.enum(['zh', 'en']) }),
    output: storyboardPlan.nullable()
  }),
  'studio.copilot': defineRoute({
    input: z.object({
      scope,
      project: studioProject,
      instruction: z.string().trim().min(1).max(1200),
      active: id.optional()
    }),
    output: studioSuggestion.nullable()
  }),
  'studio.render_assets': defineRoute({ input: z.object({ scope }), output: z.array(asset).max(512) }),
  'studio.local_workflows': defineRoute({ input: z.void(), output: z.array(z.string().max(200)).max(300) }),
  'studio.library': defineRoute({
    input: z.void(),
    output: z
      .array(z.object({ kind: z.enum(['video', 'speech']), id: z.string(), index: z.number().int(), name: z.string() }))
      .max(512)
  }),
  'studio.use_library': defineRoute({
    input: z.object({
      kind: z.enum(['video', 'speech']),
      id: z.string().min(1).max(128),
      index: z.number().int().nonnegative().max(8)
    }),
    output: asset
  }),
  'studio.import': defineRoute({ input: z.void(), output: asset.nullable() }),
  'studio.save_frame': defineRoute({
    input: z.object({
      dataUrl: z
        .string()
        .max(28_000_000)
        .regex(/^data:image\/(png|jpeg|jpg|webp);base64,/),
      name: z.string().trim().min(1).max(180)
    }),
    output: asset
  }),
  'studio.preview': defineRoute({ input: asset, output: z.string().nullable() }),
  'studio.load': defineRoute({
    input: z.void(),
    output: z.object({ scope, project: studioProject.nullable(), revision: z.string() })
  }),
  'studio.save': defineRoute({
    input: z.object({ scope, project: studioProject, revision: z.string().max(64) }),
    output: z.string()
  }),
  'studio.run': defineRoute({
    input: z.object({
      project: studioProject,
      scope,
      revision: z.string().max(64).optional(),
      targets: z.array(id).min(1).max(128).optional(),
      regenerate: id.optional(),
      batchApprove: z.boolean().optional()
    }),
    output: z.boolean()
  }),
  'studio.jobs': defineRoute({ input: z.void(), output: jobSnapshot }),
  'studio.queue': defineRoute({ input: z.void(), output: z.array(jobSnapshot) }),
  'studio.pause_all': defineRoute({ input: z.void(), output: z.void() }),
  'studio.pause': defineRoute({ input: z.void(), output: z.void() }),
  'studio.ffmpeg.info': defineRoute({
    input: z.void(),
    output: z.object({ supported: z.boolean(), version: z.string(), bytes: z.number(), license: z.string() })
  }),
  'studio.ffmpeg.install': defineRoute({ input: z.void(), output: z.boolean() }),
  'studio.ffmpeg': defineRoute({ input: z.void(), output: z.boolean() }),
  'studio.preview_timeline': defineRoute({ input: z.object({ project: studioProject, scope }), output: z.string() }),
  'studio.export': defineRoute({ input: z.object({ project: studioProject, scope }), output: z.boolean() })
} as const
