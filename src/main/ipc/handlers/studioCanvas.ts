import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

import { app, dialog } from 'electron'
import which from 'which'

import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { getAppLanguage } from '@main/i18n'
import { decodeImageDataUrl } from '@main/services/nova/novaMediaFormat'
import { NovaApiError } from '@main/services/nova/NovaMediaService'
import { StudioFiles, mediaTypes } from '@main/services/studio/assets'
import { streamWaveToDisk } from '@main/services/studio/audioStream'
import { artifactFor, installFfmpeg, resolveStudioFfmpeg, runtimeLicense } from '@main/services/studio/ffmpegRuntime'
import {
  GraphRunner,
  StudioUnconfirmedSubmission,
  type StudioInputs,
  type StudioValue
} from '@main/services/studio/graphRunner'
import { comfyMaskBytes, expandImage, imageTransform, saveGeneratedImage } from '@main/services/studio/imageNodes'
import { localWorkflows, runLocalWorkflow } from '@main/services/studio/localWorkflow'
import { extractJsonObject, readStoryboard, storyboardRequest } from '@main/services/studio/planStoryboard'
import { StudioRenderCache } from '@main/services/studio/renderCache'
import { synthesizeEffect } from '@main/services/studio/soundEffects'
import { separateVocals } from '@main/services/studio/stems'
import { demux, formatSrt, timelineArgs } from '@main/services/studio/timeline'
import { NOVA_DEFAULT_MODEL_ID } from '@shared/data/presets/nova'
import {
  studioSuggestion,
  type CanvasNode,
  type studioCanvasRequestSchemas,
  type StudioProject,
  type StudioNodeState
} from '@shared/ipc/schemas/studioCanvas'
import type { IpcHandlersFor, WindowId } from '@shared/ipc/types'
import { listNativeVideoFilters } from '@shared/types/novaExtension'
import { defaultNovaTextModel, supportsNovaMediaType } from '@shared/types/workstationDefaults'
import { videoEstimateUsd } from '@shared/utils/novaVideo'
import { applySuggestion, graphForTargets, orderGraph, slots } from '@shared/utils/studioGraph'

import { checkedWorkstationProject } from './workstation'

let library: StudioFiles | undefined
const files = () => (library ??= new StudioFiles(application.getPath('feature.nova_media.data')))
const documents = new Map<string, StudioFiles>()
async function canvasWorkspace(sender: WindowId | null, expected?: string) {
  const project = await checkedWorkstationProject(sender)
  const key = project ? createHash('sha256').update(project.root).digest('hex') : 'personal'
  if (expected !== undefined && key !== expected)
    throw Error('Canvas project changed. Reopen the canvas before continuing.')
  if (!project) return { key, store: files() }
  const libraryRoot = application.getPath('feature.nova_media.data')
  let dir = path.join(project.root, '.nova')
  try {
    const info = await lstat(dir)
    if (!info.isDirectory()) dir = path.join(libraryRoot, 'project-canvases', key)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  let store = documents.get(dir)
  if (!store) {
    store = new StudioFiles(libraryRoot, dir)
    documents.set(dir, store)
  }
  return { key, store }
}
const media = () => application.get('NovaMediaService')
export const systemFfmpeg = () => resolveStudioFfmpeg(app.getPath('userData'))
function owner(id: WindowId | null) {
  const wm = application.get('WindowManager'),
    win = id && wm.getWindow(id)
  if (!id || !win || win.isDestroyed() || !['main', 'subWindow'].includes(wm.getWindowType(id) ?? ''))
    throw Error('Studio window required')
  return { id, win }
}
const activeRuns = new Map<string, GraphRunner>()
let approvalQueue = Promise.resolve()

const sessions = new Map<
  string,
  {
    runner: GraphRunner
    exporting: boolean
    child?: ChildProcess
    progress: number
    result: string
    previewPath?: string
    cancelEpoch?: number
  }
>()
function session(who: ReturnType<typeof owner>, scope: string) {
  const key = who.id + ':' + scope
  let state = sessions.get(key)
  if (!state) {
    state = {
      runner: new GraphRunner(
        new StudioRenderCache(path.join(application.getPath('feature.nova_media.data'), 'studio-cache', scope), files())
      ),
      exporting: false,
      progress: 0,
      result: ''
    }
    const current = state
    sessions.set(key, current)
    who.win.once('closed', () => {
      current.runner.clear()
      current.cancelEpoch = (current.cancelEpoch ?? 0) + 1
      current.child?.kill()
      if (current.previewPath) void unlink(current.previewPath).catch(() => {})
      sessions.delete(key)
    })
  }
  return state
}
function jobSnapshot(scope: string, s: ReturnType<typeof session>) {
  const runner = activeRuns.get(scope) ?? s.runner
  return {
    scope,
    running: runner.running,
    paused: runner.paused,
    nodes: runner.nodes,
    exporting: s.exporting,
    exportProgress: s.progress,
    exportResult: s.result
  }
}
function ownedJobs(ownerId: WindowId) {
  const prefix = ownerId + ':'
  return Array.from(sessions)
    .filter(
      ([key, s]) => key.startsWith(prefix) && (s.runner.nodes.length || s.runner.running || s.exporting || s.result)
    )
    .map(([key, s]) => [key.slice(prefix.length), s] as const)
}
function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
async function execute(
  who: ReturnType<typeof owner>,
  project: StudioProject,
  node: CanvasNode,
  inputs: StudioInputs,
  signal: AbortSignal,
  cache: StudioRenderCache,
  key: string,
  scope: string,
  phase: (value: StudioNodeState['phase']) => void,
  approvedCaps?: ReadonlyMap<string, number>
): Promise<StudioValue> {
  signal.throwIfAborted()
  if (node.kind === 'novel') return { text: '' }
  if (node.kind === 'shot' && node.shot)
    return { text: [node.shot.scene, node.shot.characters, node.shot.camera].filter(Boolean).join('\n') }
  if (node.kind === 'asset') {
    if (!node.asset) throw Error('Import media first')
    await files().resolve(node.asset)
    return { asset: node.asset, text: '' }
  }
  if (node.kind === 'route') {
    const selected = node.voice === 'B' ? inputs.other : inputs.input
    if (!selected) throw Error('Connect the selected input')
    return selected
  }
  const source = inputs.input?.asset
  if (node.kind === 'sfx')
    return {
      text: '',
      asset: await files().output('wav', node.voice || 'chime', (out) =>
        synthesizeEffect(out, node.voice || 'chime', node.duration, node.seed ?? 0)
      )
    }
  if (node.kind === 'stems') {
    if (!source) throw Error('Connect an audio source')
    const bin = await which('demucs', { nothrow: true }),
      ff = await systemFfmpeg()
    if (!bin || !ff) throw Error('Install Demucs and FFmpeg to separate vocals locally')
    const zh = getAppLanguage().startsWith('zh')
    const choice = await dialog.showMessageBox(who.win, {
      type: 'question',
      message: zh ? '使用 Demucs 分离人声与伴奏？' : 'Separate voice and accompaniment with Demucs?',
      detail: zh
        ? '首次运行可能下载 htdemucs 权重，处理使用本机 CPU。'
        : 'First use can download htdemucs weights. Audio is processed on this CPU.',
      buttons: zh ? ['取消', '分离'] : ['Cancel', 'Separate'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (choice.response !== 1 || signal.aborted || who.win.isDestroyed()) throw Error('Cancelled')
    return separateVocals(bin, ff, await files().resolve(source), signal, async (v, m) => ({
      text: '',
      asset: await files().import(v),
      extras: [await files().import(m)]
    }))
  }
  if (node.kind === 'expand') {
    if (!source) throw Error('Connect a source image')
    const input = await files().resolve(source),
      padding = node.padding ?? 0.25
    const image = await files().output('png', 'outpaint-base', (out) => expandImage(input, out, padding, false))
    const mask = await files().output('png', 'outpaint-mask', (out) => expandImage(input, out, padding, true), 'mask')
    return { text: '', asset: image, extras: [mask] }
  }
  if (node.kind === 'localWorkflow') {
    const data = source ? await files().upload(source) : undefined
    const sourceInput = data
      ? { mediaType: 'image/' + path.extname(data.name).slice(1).replace('jpg', 'jpeg'), bytes: data.bytes }
      : undefined
    const sources = sourceInput ? [sourceInput] : []
    if (inputs.mask?.asset) {
      if (!sourceInput) throw Error('Connect a source image before a local mask')
      sources.push({ mediaType: 'image/png', bytes: await comfyMaskBytes(await files().resolve(inputs.mask.asset)) })
    }
    const out = await runLocalWorkflow(
      node.model,
      [inputs.prompt?.text, node.text].filter(Boolean).join('\n'),
      node.seed,
      sources,
      signal,
      async (kinds) => {
        if (who.win.isDestroyed() || signal.aborted) return false
        const zh = getAppLanguage().startsWith('zh')
        const confirm = await dialog.showMessageBox(who.win, {
          type: 'question',
          message: zh ? '运行本地 ComfyUI 工作流？' : 'Run local ComfyUI workflow?',
          detail:
            node.model +
            '\n' +
            kinds.join(', ') +
            '\n' +
            (zh
              ? '使用本机算力。已安装的预处理器可能下载模型权重。'
              : 'Uses local compute. Installed preprocessors may download model weights.'),
          buttons: zh ? ['取消', '运行'] : ['Cancel', 'Run'],
          defaultId: 0,
          cancelId: 0,
          noLink: true
        })
        return confirm.response === 1 && !signal.aborted && !who.win.isDestroyed()
      }
    )
    return { text: '', asset: await files().output('png', 'comfy', (file) => saveGeneratedImage(out, file)) }
  }
  if (node.kind === 'style') return { text: node.text, asset: source }
  const styleFrame = inputs.style?.asset
  if (node.kind === 'upscale' || node.kind === 'edges' || node.kind === 'mask' || node.kind === 'compare') {
    if (!source) throw Error('Connect a source image')
    const sourceFile = await files().resolve(source),
      kind = node.kind
    const second = inputs.other?.asset ? await files().resolve(inputs.other.asset) : undefined
    return {
      text: '',
      asset: await files().output(
        'png',
        kind,
        (out) => imageTransform(kind, sourceFile, out, node.region, second, node.strokes),
        kind === 'mask' ? 'mask' : 'image'
      )
    }
  }
  if (node.kind === 'interpolate') {
    if (!source) throw Error('Connect a video')
    const file = await files().resolve(source),
      bin = await systemFfmpeg()
    if (!bin) throw Error('System FFmpeg required')
    return {
      text: '',
      asset: await files().output('mp4', '60fps', async (out) => {
        await promisify(execFile)(
          bin,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-n',
            '-protocol_whitelist',
            'file,pipe',
            '-threads',
            '2',
            '-f',
            source.key.endsWith('.webm') ? 'matroska' : 'mov',
            '-i',
            file,
            '-t',
            String(node.duration),
            '-vf',
            'scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,minterpolate=fps=60',
            '-threads',
            '2',
            '-filter_threads',
            '1',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
            out
          ],
          { signal, timeout: 15 * 60 * 1000, maxBuffer: 16384, windowsHide: true }
        )
      })
    }
  }
  const content =
    node.kind === 'compose' && node.template
      ? [node.template.prefix, inputs.prompt?.text ?? '', node.text, node.template.suffix].filter(Boolean).join('\n')
      : [inputs.prompt?.text, node.text].filter(Boolean).join('\n')
  const prompt = [
    content,
    inputs.style?.text,
    inputs.camera?.text,
    ['video', 'image'].includes(node.kind) ? project.cast : '',
    node.kind === 'image' && node.negativePrompt?.trim() ? 'Avoid: ' + node.negativePrompt.trim() : ''
  ]
    .filter(Boolean)
    .join('\n')
  if (
    node.kind !== 'video' &&
    node.kind !== 'speech' &&
    node.kind !== 'image' &&
    node.kind !== 'enhance' &&
    node.kind !== 'lipSync' &&
    node.kind !== 'restyle' &&
    node.kind !== 'music'
  )
    return { text: prompt }
  if ((node.kind !== 'lipSync' && !prompt.trim()) || prompt.length > 8000)
    throw Error('A prompt up to 8000 characters is required')
  const requested = await cache.pending(key)
  if (requested?.job) return resumeVideo(who, requested.job, cache, key, phase, signal)
  if (requested)
    throw new StudioUnconfirmedSubmission(
      'The previous request may have been billed. Check your NOVA usage before submitting a new node. / 本次请求可能已计费，请核对账单后再新建节点。'
    )
  const catalog = await media().catalog()
  if (!catalog.ok) throw Error(catalog.message ?? catalog.error)
  const model =
    node.kind === 'enhance'
      ? defaultNovaTextModel(catalog.data, NOVA_DEFAULT_MODEL_ID)
      : catalog.data.find((m) =>
          node.kind === 'music'
            ? m.id === node.model && m.outputModalities?.includes('audio') && m.id.startsWith('google/lyria-')
            : m.id === node.model &&
              supportsNovaMediaType(m, node.kind === 'image' || node.kind === 'speech' ? node.kind : 'video')
        )
  if (!model) throw Error('Select an available model')
  const caps = model.video
  let price: number | null = null
  let firstFrame: string | undefined,
    lastFrame: string | undefined,
    original: string | undefined,
    mask: string | undefined
  const references: string[] = []
  let sourceVideo: Awaited<ReturnType<StudioFiles['upload']>> | undefined, audio: typeof sourceVideo
  if (styleFrame) {
    if (node.kind === 'image' && !model.inputModalities.includes('image'))
      throw Error('Model cannot accept style images')
    references.push(await files().frame(styleFrame))
  }
  if (node.kind === 'video') {
    if (node.videoMode === 'frames' && (!inputs.first?.asset || inputs.first.asset.type !== 'image'))
      throw Error('Connect a generated image to the first-frame input')
    if (node.videoMode === 'text' && (inputs.first?.asset || inputs.last?.asset || references.length))
      throw Error('Text-to-video requires a text-only input. Disconnect its frame or reference inputs.')
    if (!caps?.durations.includes(node.duration)) throw Error('Select a supported duration')
    if (node.seed !== null && !caps.seed) throw Error('Model does not accept a seed')
    if (inputs.first?.asset) {
      if (!caps.frames.includes('first_frame')) throw Error('First frame unsupported')
      firstFrame = await files().frame(inputs.first.asset)
    }
    if (inputs.last?.asset) {
      if (!caps.frames.includes('last_frame')) throw Error('Last frame unsupported')
      lastFrame = await files().frame(inputs.last.asset)
    }
    if (references.length && (firstFrame || lastFrame))
      throw Error('This API accepts reference images or pinned frames in one request')
    if (references.length && !model.inputModalities.includes('image')) throw Error('Model cannot accept style images')
    price = videoEstimateUsd(caps.skus, { seconds: node.duration, count: 1 })
  } else if (node.kind === 'restyle' || node.kind === 'lipSync') {
    if (!caps) throw Error('Missing video capabilities')
    const clip = node.kind === 'restyle' ? source : inputs.audio?.asset
    if (!clip) throw Error('Connect a source clip')
    const bin = await systemFfmpeg()
    if (!bin) throw Error('FFmpeg is required to measure the source before quoting')
    const file = await files().resolve(clip)
    const demuxer = demux[path.extname(clip.key)]
    if (!demuxer) throw Error('Unsupported source format')
    const probe = await promisify(execFile)(
      bin,
      [
        '-nostdin',
        '-hide_banner',
        '-protocol_whitelist',
        'file,pipe',
        '-f',
        demuxer,
        '-i',
        file,
        '-t',
        '0',
        '-f',
        'null',
        '-'
      ],
      { timeout: 15000, maxBuffer: 64000, signal, windowsHide: true }
    )
    const stamp = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr)
    const seconds = stamp ? Number(stamp[1]) * 3600 + Number(stamp[2]) * 60 + Number(stamp[3]) : 0
    if (seconds <= 0 || seconds > 600) throw Error('Cannot quote source duration')
    if (node.kind === 'restyle') {
      if (!/video-edit|aleph/i.test(model.id) || !model.inputModalities.includes('video'))
        throw Error('Select an editing model')
      sourceVideo = await files().upload(clip)
    } else {
      if (!/avatar/i.test(model.id) || !inputs.first?.asset)
        throw Error('Select an avatar model and connect a portrait')
      firstFrame = await files().frame(inputs.first.asset)
      audio = await files().upload(clip)
    }
    price = videoEstimateUsd(caps.skus, { seconds: Math.ceil(seconds), count: 1 })
  } else if (node.kind === 'music') {
    const perSong = model.pricing.per_song ?? model.pricing.request
    if (perSong !== undefined && perSong > 0) price = perSong + (model.pricing.prompt ?? 0) * Buffer.byteLength(prompt)
  } else if (node.kind === 'speech') {
    if (!model.voices.includes(node.voice)) throw Error('Select a supported voice')
    // NOVA ApiBilling estimates speech from input characters and predicted output seconds.
    const chars = Array.from(prompt).length,
      { prompt: charRate, completion: secondRate } = model.pricing
    if (charRate !== undefined || secondRate !== undefined)
      price = chars * (charRate ?? 0) + (Math.floor(chars / 12) + 1) * (secondRate ?? 0)
  } else if (node.kind === 'image') {
    if (source && !model.inputModalities.includes('image')) throw Error('Model does not support image input')
    if (inputs.mask?.asset && !source) throw Error('Connect a source image before applying a mask')
    if (source) {
      references.unshift(await files().frame(source))
      original = await files().resolve(source)
    }
    if (inputs.mask?.asset) mask = await files().resolve(inputs.mask.asset)
    const each =
      model.pricing.image > 0
        ? model.pricing.image
        : model.pricing.image_output > 0
          ? 8000 * model.pricing.image_output
          : null
    if (each !== null)
      price =
        each +
        (model.pricing.prompt ?? 0) *
          (64 + Math.ceil((Buffer.byteLength(prompt) + references.reduce((n, v) => n + v.length, 0)) / 3))
  } else {
    const { prompt: inputRate, completion: outputRate } = model.pricing
    if (inputRate !== undefined && outputRate !== undefined)
      price = inputRate * (Buffer.byteLength(prompt) + 256) + outputRate * 600
  }
  if (price === null || !Number.isFinite(price) || price < 0) throw Error('No compatible price quote for this model')
  if (who.win.isDestroyed() || signal.aborted) throw Error('Paused')
  const preApprovedCap = approvedCaps?.get(node.id)
  if (preApprovedCap === undefined || price > preApprovedCap) {
    const zh = getAppLanguage().startsWith('zh')
    const approval = approvalQueue.then(async () => {
      if (who.win.isDestroyed() || signal.aborted) return false
      await canvasWorkspace(who.id, scope)
      const response = await dialog.showMessageBox(who.win, {
        type: 'question',
        message: zh ? '运行付费创作节点？' : 'Run metered creation node?',
        detail:
          model.name + ' · ' + (zh ? '预估' : 'Estimate') + ' $' + price.toFixed(6) + ' USD\n' + prompt.slice(0, 300),
        buttons: zh ? ['取消', '生成'] : ['Cancel', 'Generate'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      return response.response === 1
    })
    approvalQueue = approval.then(
      () => {},
      () => {}
    )
    if (!(await approval) || who.win.isDestroyed() || signal.aborted) throw Error('Cancelled')
  }
  await canvasWorkspace(who.id, scope)
  signal.throwIfAborted()
  phase('submitting')
  if (['music', 'image', 'speech', 'enhance'].includes(node.kind)) await cache.dispatch(key, null)
  if (node.kind === 'music') {
    const response = await media().studioMusic(model.id, prompt)
    return { text: '', asset: await files().output('wav', 'music', (out) => streamWaveToDisk(response, out)) }
  }
  if (node.kind === 'image') {
    try {
      const bytes = await media().generateStudioImage(model.id, prompt, references)
      return {
        text: '',
        asset: await files().output('png', 'image', (out) => saveGeneratedImage(bytes, out, original, mask))
      }
    } catch (error) {
      if (
        error instanceof NovaApiError &&
        (error.code === 'no_key' || [400, 402, 404, 422, 429].includes(error.status ?? 0))
      ) {
        await cache.clearDispatch(key)
        throw error
      }
      throw new StudioUnconfirmedSubmission(
        'Image submission could not be confirmed. Check NOVA usage before resubmitting.'
      )
    }
  }
  if (node.kind === 'enhance') {
    const result = await media().enhancePrompt(prompt, 'video', model.id)
    if (!result.ok) throw Error(result.message ?? result.error)
    return { text: result.data }
  }
  if (node.kind === 'speech') {
    const result = await media().synthesize({
      model: model.id,
      modelName: model.name,
      voice: node.voice,
      text: prompt,
      speed: 1,
      format: 'wav'
    })
    if (!result.ok) throw Error(result.message ?? result.error)
    return { text: '', asset: await files().import(result.data.path) }
  }
  const result = await media().createVideos(
    {
      mode:
        node.kind === 'lipSync'
          ? 'avatar'
          : node.kind === 'restyle'
            ? 'edit'
            : firstFrame || lastFrame
              ? 'frames'
              : references.length
                ? 'references'
                : 'text',
      model: model.id,
      modelName: model.name,
      prompt,
      duration: node.kind === 'video' ? node.duration : undefined,
      firstFrame,
      lastFrame,
      references,
      sourceVideo,
      audio,
      seed: node.kind === 'video' ? (node.seed ?? undefined) : undefined,
      estimateUsd: price
    },
    (id) => cache.dispatch(key, id)
  )
  if (!result.ok) {
    if (['no_key', 'insufficient_balance', 'not_found', 'rate_limited'].includes(result.error))
      await cache.clearDispatch(key)
    else if (await cache.pending(key))
      throw new StudioUnconfirmedSubmission(
        'Video submission could not be confirmed. Check NOVA usage before resubmitting.'
      )
    throw Error(result.message ?? result.error)
  }
  const id = result.data[0]?.id
  if (!id) throw new StudioUnconfirmedSubmission('No video job was returned. Check NOVA usage before resubmitting.')
  return resumeVideo(who, id, cache, key, phase, signal)
}

async function resumeVideo(
  who: ReturnType<typeof owner>,
  id: string,
  cache: StudioRenderCache,
  key: string,
  phase: (value: StudioNodeState['phase']) => void,
  signal: AbortSignal
): Promise<StudioValue> {
  for (;;) {
    signal.throwIfAborted()
    const job = media()
      .listVideos()
      .find((entry) => entry.id === id)
    if (!job) throw new StudioUnconfirmedSubmission('Video job unavailable. Check NOVA usage before resubmitting.')
    if (job.status === 'completed' && job.files[0]) return { text: '', asset: await files().import(job.files[0]) }
    if (job.status === 'completed') throw Error('Completed video is missing its output file')
    if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'expired') {
      if (!job.remoteId)
        throw new StudioUnconfirmedSubmission('Previous video submission could not be confirmed. Check NOVA usage.')
      await cache.clearDispatch(key)
      throw Error(job.error ?? job.status)
    }
    if (who.win.isDestroyed()) throw Error('Job continues in Video history')
    phase(job.status === 'pending' ? 'queued' : job.status)
    await delay(2000, undefined, { signal })
  }
}

const subtitleFilterCache = new Map<string, boolean>()

async function ffmpegSupportsSubtitles(bin: string): Promise<boolean> {
  const cached = subtitleFilterCache.get(bin)
  if (cached !== undefined) return cached
  try {
    const { stdout } = await promisify(execFile)(bin, ['-hide_banner', '-filters'], {
      timeout: 8000,
      maxBuffer: 256 * 1024,
      windowsHide: true
    })
    const ok = /\bsubtitles\b/.test(stdout)
    subtitleFilterCache.set(bin, ok)
    return ok
  } catch {
    subtitleFilterCache.set(bin, false)
    return false
  }
}

async function prepareRender(
  project: StudioProject,
  output: string,
  preview: boolean,
  bin?: string,
  paths = new Map<string, string>()
) {
  for (const c of project.clips) if (!paths.has(c.asset.key)) paths.set(c.asset.key, await files().resolve(c.asset))
  const effect = project.filterId
    ? listNativeVideoFilters(mcpServerService.list({ isActive: true, type: 'inMemory' }).items).find(
        (f) => f.id === project.filterId
      )?.effect
    : undefined
  if (project.filterId && !effect) throw Error('Export filter extension was disabled')
  let subtitlePath: string | undefined
  if (bin && project.subtitles?.length && (await ffmpegSupportsSubtitles(bin))) {
    const srt = formatSrt(project.subtitles)
    if (srt.trim()) {
      const tmpSrt = path.join(os.tmpdir(), `nova-subtitles-${randomUUID()}.srt`)
      await writeFile(tmpSrt, srt, 'utf8')
      subtitlePath = tmpSrt
    }
  }
  const cleanup = async () => {
    if (subtitlePath) await unlink(subtitlePath).catch(() => {})
  }
  try {
    return { ...timelineArgs(project, paths, output, effect, preview, subtitlePath), cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
function renderTimeline(
  bin: string,
  { args, seconds }: ReturnType<typeof timelineArgs>,
  s: ReturnType<typeof session>
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    s.child = child
    let errors = '',
      buffer = ''
    child.stderr.on('data', (v) => {
      errors = (errors + String(v)).slice(-2000)
    })
    child.stdout.on('data', (v) => {
      buffer = (buffer + String(v)).slice(-16384)
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line)
        if (m) s.progress = Math.min(99, Math.round((Number(m[1]) / 1e6 / seconds) * 100))
      }
    })
    child.on('error', (e) => {
      errors = errorText(e)
    })
    child.once('close', (code) => (code === 0 ? resolve() : reject(Error(errors || 'Render interrupted'))))
  })
}
const planning = new Set<WindowId>()

export const studioCanvasHandlers: IpcHandlersFor<typeof studioCanvasRequestSchemas> = {
  'studio.storyboard': async ({ source, model: modelId, language, scope }, ctx) => {
    const who = owner(ctx.senderId)
    await canvasWorkspace(who.id, scope)
    if (planning.has(who.id)) throw Error('Storyboard analysis is already running')
    planning.add(who.id)
    try {
      const request = storyboardRequest(source, language)
      const catalog = await media().catalog()
      const model = catalog.ok
        ? catalog.data.find(
            (entry) =>
              entry.id === modelId &&
              supportsNovaMediaType(entry, 'chat') &&
              entry.inputModalities.includes('text') &&
              (entry.endpoints.length === 0 ||
                entry.endpoints.some((endpoint) => endpoint.endsWith('/chat/completions')))
          )
        : undefined
      const inputTokens = Buffer.byteLength(request.input + request.instruction) + 128
      const effectiveMaxTokens = model?.maxOutputTokens
        ? Math.min(request.maxTokens, model.maxOutputTokens)
        : request.maxTokens
      if (
        !model ||
        model.pricing.prompt === undefined ||
        model.pricing.completion === undefined ||
        (model.contextWindow && model.contextWindow < inputTokens + effectiveMaxTokens)
      )
        throw Error('Choose a text model with published prices and enough context for this passage.')
      const cost =
        model.pricing.prompt * inputTokens +
        model.pricing.completion * effectiveMaxTokens +
        (model.pricing.request ?? 0)
      if (!Number.isFinite(cost) || cost < 0) throw Error('Storyboard price unavailable')
      const zh = language === 'zh'
      if (who.win.isDestroyed()) return null
      const approval = await dialog.showMessageBox(who.win, {
        type: 'question',
        message: zh ? '将小说片段发送给模型拆解分镜？' : 'Send the novel excerpt to the model for storyboarding?',
        detail: model.name + ' · ' + (zh ? '预估' : 'Estimate') + ' $' + cost.toFixed(6) + ' USD',
        buttons: zh ? ['取消', '拆解分镜'] : ['Cancel', 'Analyze'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      if (approval.response !== 1 || who.win.isDestroyed()) return null
      await canvasWorkspace(who.id, scope)
      const text = await media().studioStoryboard(model.id, request.instruction, request.input, effectiveMaxTokens)
      await canvasWorkspace(who.id, scope)
      return readStoryboard(text, source, request.limit)
    } finally {
      planning.delete(who.id)
    }
  },
  'studio.copilot': async ({ project, instruction, active, scope }, ctx) => {
    const who = owner(ctx.senderId)
    orderGraph(project)
    const catalog = await media().catalog()
    const model = catalog.ok ? defaultNovaTextModel(catalog.data, NOVA_DEFAULT_MODEL_ID) : undefined
    if (!model || model.pricing.prompt === undefined || model.pricing.completion === undefined)
      throw Error('Copilot price unavailable')
    const context = JSON.stringify({
      instruction,
      active,
      nodes: project.nodes.map((n) => ({ id: n.id, kind: n.kind, text: n.text.slice(0, 300), inputs: slots[n.kind] })),
      edges: project.edges,
      cast: project.cast,
      clips: project.clips.map((c) => ({ track: c.track, start: c.start, length: c.length }))
    })
    if (context.length > 18000) throw Error('Canvas context exceeds copilot limit')
    const cost = model.pricing.prompt * (Buffer.byteLength(context) + 480) + model.pricing.completion * 600
    if (!Number.isFinite(cost) || cost < 0) throw Error('Copilot price unavailable')
    const zh = getAppLanguage().startsWith('zh')
    const approval = await dialog.showMessageBox(who.win, {
      type: 'question',
      message: zh ? '向创作助手发送画布内容？' : 'Send canvas context to the copilot?',
      detail:
        model.name +
        ' · ' +
        (zh ? '预估' : 'Estimate') +
        ' $' +
        cost.toFixed(6) +
        ' USD\n' +
        (zh
          ? '发送节点文字、连线、角色设定和剪辑时间。'
          : 'Sends node text, connections, cast notes and clip timings.'),
      buttons: zh ? ['取消', '发送'] : ['Cancel', 'Send'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (approval.response !== 1 || who.win.isDestroyed()) return null
    await canvasWorkspace(ctx.senderId, scope)
    const text = await media().studioCopilot(context, model.id)
    const suggestion = studioSuggestion.parse(JSON.parse(extractJsonObject(text)))
    applySuggestion(project, suggestion)
    return suggestion
  },
  'studio.render_assets': async ({ scope }, ctx) => {
    const who = owner(ctx.senderId)
    await canvasWorkspace(who.id, scope)
    return session(who, scope).runner.disk!.listAssets()
  },
  'studio.local_workflows': async (_, ctx) => {
    owner(ctx.senderId)
    return localWorkflows()
  },
  'studio.library': async (_, ctx) => {
    owner(ctx.senderId)
    const videos = media()
      .listVideos()
      .filter((j) => j.status === 'completed')
      .flatMap((j) =>
        j.files.slice(0, 8).map((_, index) => ({
          created: j.createdAt,
          kind: 'video' as const,
          id: j.id,
          index,
          name: j.request.modelName + ' · ' + (j.request.prompt.slice(0, 55) || j.id)
        }))
      )
    const voices = media()
      .listSpeech()
      .map((j) => ({
        created: j.createdAt,
        kind: 'speech' as const,
        id: j.id,
        index: 0,
        name: j.modelName + ' · ' + j.text.slice(0, 55)
      }))
    return [...videos, ...voices].sort((a, b) => b.created - a.created).slice(0, 512)
  },
  'studio.use_library': async ({ kind, id, index }, ctx) => {
    owner(ctx.senderId)
    const file =
      kind === 'speech' && index === 0
        ? media()
            .listSpeech()
            .find((j) => j.id === id)?.path
        : kind === 'video'
          ? media()
              .listVideos()
              .find((j) => j.id === id && j.status === 'completed')?.files[index]
          : undefined
    if (!file) throw Error('Source media is unavailable')
    return files().import(file)
  },
  'studio.load': async (_, ctx) => {
    const who = owner(ctx.senderId)
    const { key, store } = await canvasWorkspace(who.id)
    const document = await store.load()
    if (document.project && !activeRuns.has(key)) await session(who, key).runner.restore(document.project)
    return { ...document, scope: key }
  },
  'studio.save': async ({ project, revision, scope }, ctx) => {
    owner(ctx.senderId)
    return (await canvasWorkspace(ctx.senderId, scope)).store.save(project, revision)
  },
  'studio.import': async (_, ctx) => {
    const { win } = owner(ctx.senderId)
    const picked = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Media', extensions: Object.keys(mediaTypes) }]
    })
    return !picked.canceled && picked.filePaths[0] && !win.isDestroyed() ? files().import(picked.filePaths[0]) : null
  },
  'studio.save_frame': async ({ dataUrl, name }, ctx) => {
    owner(ctx.senderId)
    const image = decodeImageDataUrl(dataUrl)
    if (!image || image.bytes.byteLength === 0 || image.bytes.byteLength > 20 * 1024 * 1024) {
      throw Error('Invalid frame image')
    }
    const safeName =
      name
        .replace(/[^a-zA-Z0-9_\u4e00-\u9fff -]/g, '')
        .trim()
        .slice(0, 80) || 'frame'
    return files().output('png', safeName, (out) => writeFile(out, image.bytes))
  },
  'studio.preview': async (asset, ctx) => {
    const { win } = owner(ctx.senderId)
    return application.get('MediaProtocolService').diskUrl(await files().resolve(asset), win.webContents)
  },
  'studio.ffmpeg.info': async (_, ctx) => {
    owner(ctx.senderId)
    const a = artifactFor()
    return {
      supported: !!a,
      version: a?.entry.split('-v').at(-1)?.replace('.exe', '') ?? '',
      bytes: a?.bytes ?? 0,
      license: await runtimeLicense(app.getPath('userData'))
    }
  },
  'studio.ffmpeg.install': async (_, ctx) => {
    const { win } = owner(ctx.senderId)
    const a = artifactFor()
    if (!a) throw Error('Unsupported platform')
    if (await systemFfmpeg()) return true
    const zh = getAppLanguage().startsWith('zh')
    const choice = await dialog.showMessageBox(win, {
      type: 'question',
      message: zh ? '下载用于本地导出的 FFmpeg？' : 'Download FFmpeg for local exports?',
      detail: [
        a.entry.split('/').at(-1),
        Math.ceil(a.bytes / 1048576) + ' MiB · PyPI / imageio-ffmpeg 0.8.1',
        'FFmpeg: GNU General Public License · imageio-ffmpeg: BSD 2-Clause',
        'https://ffmpeg.org/legal.html',
        'SHA-256: ' + a.sha256
      ].join('\n'),
      buttons: zh ? ['取消', '下载'] : ['Cancel', 'Download'],
      cancelId: 0,
      defaultId: 0,
      noLink: true
    })
    if (choice.response !== 1 || win.isDestroyed()) return false
    await installFfmpeg(app.getPath('userData'))
    return true
  },
  'studio.ffmpeg': async (_, ctx) => {
    owner(ctx.senderId)
    return !!(await systemFfmpeg())
  },
  'studio.run': async ({ project, scope, targets, regenerate, revision, batchApprove }, ctx) => {
    const who = owner(ctx.senderId)
    const workspace = await canvasWorkspace(who.id, scope)
    if (!project.nodes.length || activeRuns.has(scope)) return false
    if (targets && revision === undefined) throw Error('Save the canvas before running selected nodes')
    if (revision !== undefined) {
      const latest = await workspace.store.load()
      if (latest.revision !== revision || !latest.project || JSON.stringify(latest.project) !== JSON.stringify(project))
        throw Error('The canvas changed. Reopen or save it before generating.')
    }
    if (who.win.isDestroyed()) return false
    await canvasWorkspace(who.id, scope)
    if (activeRuns.has(scope)) return false
    if (
      regenerate &&
      (!targets?.includes(regenerate) ||
        !project.nodes.some(
          (node) => node.id === regenerate && ['image', 'video', 'speech', 'music'].includes(node.kind)
        ))
    )
      throw Error('Select a media node to regenerate')
    const planned = orderGraph(graphForTargets(project, targets))
    let approvedCaps: Map<string, number> | undefined
    if (batchApprove) {
      const catalog = await media().catalog()
      if (!catalog.ok) throw Error(catalog.message ?? catalog.error)
      const byId = new Map(project.nodes.map((n) => [n.id, n]))
      const existingStates = new Map(session(who, scope).runner.nodes.map((entry) => [entry.id, entry]))
      const caps = new Map<string, number>()
      const counts = { image: 0, speech: 0, video: 0, music: 0 }
      let totalUsd = 0
      for (const node of planned) {
        if (!['image', 'speech', 'video', 'music'].includes(node.kind)) continue
        const prev = existingStates.get(node.id)
        if (regenerate !== node.id && prev && (prev.state === 'done' || prev.state === 'cached') && prev.asset) {
          continue
        }
        const model = catalog.data.find((m) =>
          node.kind === 'music'
            ? m.id === node.model && m.outputModalities?.includes('audio') && m.id.startsWith('google/lyria-')
            : m.id === node.model &&
              supportsNovaMediaType(m, node.kind === 'image' || node.kind === 'speech' ? node.kind : 'video')
        )
        if (!model) continue
        const promptEdge = project.edges.find((e) => e.target === node.id && e.slot === 'prompt')
        const upstreamText = promptEdge ? (byId.get(promptEdge.source)?.text ?? '') : ''
        const estPrompt = [
          upstreamText,
          node.text,
          ['video', 'image'].includes(node.kind) ? project.cast : '',
          node.kind === 'image' && node.negativePrompt?.trim() ? 'Avoid: ' + node.negativePrompt.trim() : ''
        ]
          .filter(Boolean)
          .join('\n')
        let est: number | null = null
        if (node.kind === 'video' && model.video) {
          est = videoEstimateUsd(model.video.skus, { seconds: node.duration, count: 1 })
        } else if (node.kind === 'image') {
          const each =
            model.pricing.image > 0
              ? model.pricing.image
              : model.pricing.image_output > 0
                ? 8000 * model.pricing.image_output
                : null
          if (each !== null) {
            est = each + (model.pricing.prompt ?? 0) * (64 + Math.ceil(Buffer.byteLength(estPrompt) / 3))
          }
        } else if (node.kind === 'speech') {
          const chars = Array.from(estPrompt).length
          const { prompt: charRate, completion: secondRate } = model.pricing
          if (charRate !== undefined || secondRate !== undefined) {
            est = chars * (charRate ?? 0) + (Math.floor(chars / 12) + 1) * (secondRate ?? 0)
          }
        } else if (node.kind === 'music') {
          const perSong = model.pricing.per_song ?? model.pricing.request
          if (perSong !== undefined && perSong > 0) {
            est = perSong + (model.pricing.prompt ?? 0) * Buffer.byteLength(estPrompt)
          }
        }
        if (est !== null && Number.isFinite(est) && est >= 0) {
          // Small buffer for minor prompt-byte differences while keeping an explicit cap.
          const cap = est * 1.15 + 0.0005
          caps.set(node.id, cap)
          totalUsd += est
          counts[node.kind as keyof typeof counts]++
        }
      }
      if (caps.size > 0) {
        const zh = getAppLanguage().startsWith('zh')
        const summaryParts: string[] = []
        if (counts.image) summaryParts.push(zh ? `${counts.image} 张图片` : `${counts.image} image(s)`)
        if (counts.speech) summaryParts.push(zh ? `${counts.speech} 段配音` : `${counts.speech} voice(s)`)
        if (counts.video) summaryParts.push(zh ? `${counts.video} 段动画视频` : `${counts.video} video(s)`)
        if (counts.music) summaryParts.push(zh ? `${counts.music} 首 BGM` : `${counts.music} BGM track(s)`)
        const approval = approvalQueue.then(async () => {
          if (who.win.isDestroyed()) return false
          await canvasWorkspace(who.id, scope)
          const response = await dialog.showMessageBox(who.win, {
            type: 'question',
            message: zh ? '一键全自动运行多个付费节点？' : 'Run full-auto metered creation batch?',
            detail: zh
              ? `本次将自动生成：${summaryParts.join(' · ')}\n合计预估：$${totalUsd.toFixed(4)} USD（确认一次后将全自动完成，不再逐个弹窗）`
              : `This batch will generate: ${summaryParts.join(' · ')}\nEstimated total: $${totalUsd.toFixed(4)} USD (runs hands-free after one confirmation).`,
            buttons: zh ? ['取消', '确认并全自动生成'] : ['Cancel', 'Approve & Run All'],
            defaultId: 0,
            cancelId: 0,
            noLink: true
          })
          return response.response === 1
        })
        approvalQueue = approval.then(
          () => {},
          () => {}
        )
        if (!(await approval) || who.win.isDestroyed() || activeRuns.has(scope)) return false
        await canvasWorkspace(who.id, scope)
        approvedCaps = caps
      }
    }
    const { runner } = session(who, scope)
    activeRuns.set(scope, runner)
    void runner
      .run(
        project,
        (node, inputs, signal, key, phase) =>
          execute(who, project, node, inputs, signal, runner.disk!, key, scope, phase, approvedCaps),
        application.get('PreferenceService').get('workstation.render_workers'),
        { targets, regenerate }
      )
      .catch((error) => {
        if (runner.nodes.length === 0)
          runner.nodes = (targets ?? project.nodes.map((node) => node.id)).map((id) => ({
            id,
            state: 'failed',
            message: errorText(error)
          }))
      })
      .finally(() => {
        activeRuns.delete(scope)
      })
    return true
  },
  'studio.jobs': async (_, ctx) => {
    const who = owner(ctx.senderId)
    const { key, store } = await canvasWorkspace(who.id)
    const state = session(who, key)
    if (!activeRuns.has(key) && !state.runner.nodes.length) {
      const doc = await store.load()
      if (doc.project && !activeRuns.has(key)) await state.runner.restore(doc.project)
    }
    return jobSnapshot(key, state)
  },
  'studio.queue': async (_, ctx) => ownedJobs(owner(ctx.senderId).id).map(([scope, job]) => jobSnapshot(scope, job)),
  'studio.pause_all': async (_, ctx) => {
    for (const [, job] of ownedJobs(owner(ctx.senderId).id)) {
      job.cancelEpoch = (job.cancelEpoch ?? 0) + 1
      job.runner.pause()
      job.child?.kill()
    }
  },
  'studio.pause': async (_, ctx) => {
    const s = session(owner(ctx.senderId), (await canvasWorkspace(ctx.senderId)).key)
    s.cancelEpoch = (s.cancelEpoch ?? 0) + 1
    s.runner.pause()
    s.child?.kill()
  },
  'studio.preview_timeline': async ({ project, scope }, ctx) => {
    const who = owner(ctx.senderId),
      s = session(who, (await canvasWorkspace(ctx.senderId, scope)).key)
    if (s.exporting) throw Error('Another timeline render is active')
    s.exporting = true
    s.progress = 0
    s.result = ''
    const epoch = s.cancelEpoch
    try {
      const bin = await systemFfmpeg()
      if (!bin) throw Error('FFmpeg is unavailable')
      const asset = await files().output('mp4', 'timeline-preview', async (dest) => {
        const render = await prepareRender(project, dest, true, bin)
        try {
          if (who.win.isDestroyed() || epoch !== s.cancelEpoch) throw Error('Preview cancelled')
          await renderTimeline(bin, render, s)
        } finally {
          await render.cleanup()
        }
      })
      const dest = await files().resolve(asset)
      if (who.win.isDestroyed() || epoch !== s.cancelEpoch) {
        await unlink(dest).catch(() => {})
        throw Error('Preview cancelled')
      }
      const old = s.previewPath
      s.previewPath = dest
      if (old) await unlink(old).catch(() => {})
      const url = await application.get('MediaProtocolService').diskUrl(dest, who.win.webContents)
      if (!url) throw Error('Preview unavailable')
      s.progress = 100
      return url
    } finally {
      s.exporting = false
      s.child = undefined
    }
  },
  'studio.export': async ({ project, scope }, ctx) => {
    const who = owner(ctx.senderId),
      s = session(who, (await canvasWorkspace(ctx.senderId, scope)).key)
    if (s.exporting) return false
    s.exporting = true
    s.progress = 0
    s.result = ''
    const epoch = s.cancelEpoch
    let dispatched = false
    try {
      const bin = await systemFfmpeg()
      if (!bin) throw Error('FFmpeg is unavailable')
      const ext = project.format === 'mp4' ? 'mp4' : 'mov'
      const save = await dialog.showSaveDialog(who.win, {
        defaultPath: 'NOVA.' + ext,
        filters: [{ name: project.format, extensions: [ext] }]
      })
      if (save.canceled || !save.filePath || who.win.isDestroyed()) return false
      if (path.extname(save.filePath).toLowerCase() !== '.' + ext) throw Error('Incorrect output extension')
      const dest = save.filePath,
        tmp = path.join(path.dirname(dest), '.nova-render-' + randomUUID() + '.' + ext)
      const render = await prepareRender(project, tmp, false, bin)
      if (who.win.isDestroyed() || epoch !== s.cancelEpoch) {
        await render.cleanup()
        return false
      }
      const running = renderTimeline(bin, render, s)
      dispatched = true
      void running
        .then(async () => {
          await rename(tmp, dest)
          if (project.subtitles?.length) {
            const srt = formatSrt(project.subtitles)
            if (srt.trim()) {
              const srtDest = dest.replace(/\.(mp4|mov)$/i, '.srt')
              if (srtDest !== dest) await writeFile(srtDest, srt, 'utf8').catch(() => {})
            }
          }
        })
        .then(() => {
          s.progress = 100
          s.result = dest
        })
        .catch(async (e) => {
          s.result = errorText(e)
          await unlink(tmp).catch(() => {})
        })
        .finally(async () => {
          await render.cleanup()
          s.exporting = false
          s.child = undefined
        })
      return true
    } finally {
      if (!dispatched) s.exporting = false
    }
  }
}
