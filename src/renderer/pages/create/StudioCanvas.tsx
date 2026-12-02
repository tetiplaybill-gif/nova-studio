import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Connection,
  type Node,
  type NodeProps,
  type ReactFlowInstance
} from '@xyflow/react'
import {
  CirclePause,
  Clapperboard,
  Files,
  FolderInput,
  Image,
  ListTree,
  PanelLeft,
  PanelRight,
  Play,
  Plus,
  Save,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  Waypoints
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'

import '@xyflow/react/dist/style.css'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { useNovaCatalog } from '@renderer/hooks/useNovaMedia'
import { ipcApi } from '@renderer/ipc'
import type {
  CanvasNode,
  StudioAsset,
  StudioEdge,
  StudioNodeState,
  StudioProject,
  SubtitleCue
} from '@shared/ipc/schemas/studioCanvas'
import { listNativeCanvasTemplates } from '@shared/types/novaExtension'
import { studioKinds } from '@shared/types/studioCanvas'
import { supportsNovaMediaType } from '@shared/types/workstationDefaults'
import {
  addSeedMatrix,
  addScript,
  makeStudioNode,
  newStudio,
  orderGraph,
  outputType,
  slots
} from '@shared/utils/studioGraph'

import CanvasCopilot from './CanvasCopilot'
import DirectorBoard from './DirectorBoard'
import { FfmpegSetup } from './FfmpegSetup'
import RegionPreview from './RegionPreview'
import StoryboardPanel, { type AutoRunOptions } from './StoryboardPanel'
import StudioTimeline, {
  AssetPreview,
  readStudioAudioDuration,
  readStudioVideoDuration,
  timelineKey
} from './StudioTimeline'

import './StudioCanvas.css'

const names = {
  text: ['提示词', 'Prompt'],
  novel: ['小说原文', 'Novel excerpt'],
  shot: ['分镜', 'Shot'],
  asset: ['磁盘素材', 'Disk asset'],
  style: ['风格', 'Style'],
  camera: ['镜头指令', 'Camera direction'],
  compose: ['合并提示词', 'Compose prompt'],
  video: ['生成视频', 'Generate video'],
  speech: ['合成语音', 'Synthesize speech'],
  route: ['切换输入', 'Switch input'],
  image: ['生成 / 编辑图片', 'Generate / edit image'],
  mask: ['区域遮罩', 'Region mask'],
  upscale: ['4K 重采样', '4K resample'],
  edges: ['轮廓提取', 'Edge map'],
  interpolate: ['60fps 补帧', '60fps interpolation'],
  enhance: ['AI 提示词润色', 'AI prompt enhancement'],
  compare: ['对比擦除', 'A/B wipe'],
  restyle: ['视频风格重绘', 'Video restyle'],
  lipSync: ['口型同步', 'Lip sync'],
  music: ['音乐 / BGM', 'Music / BGM'],
  localWorkflow: ['本地 ComfyUI 工作流', 'Local ComfyUI workflow'],
  sfx: ['本地音效合成', 'Local sound effect'],
  stems: ['本地人声分轨', 'Local vocal separation'],
  expand: ['扩图底板与遮罩', 'Outpaint base & mask']
}
const socketNames = {
  prompt: '提示词',
  style: '风格',
  camera: '镜头',
  first: '首帧',
  last: '尾帧',
  input: '输入',
  other: '对照',
  mask: '遮罩',
  audio: '音频'
}
type FlowNode = Node<
  { item: CanvasNode; zh: boolean; state?: StudioNodeState; lod: boolean; output?: string; storyboard?: boolean },
  'studio'
>
function Block({ data, selected }: NodeProps<FlowNode>) {
  const { t } = useTranslation()
  const { item, zh, state, lod, storyboard } = data
  const detail = storyboard ? item.text : item.asset?.name || item.model || item.text.slice(0, 42)
  return (
    <div
      className={'studio-block' + (selected ? ' is-selected' : '')}
      data-output={data.output}
      data-status={state?.state}>
      <strong>
        {item.kind === 'novel'
          ? t('nova_ui.storyboard.excerpt')
          : item.shot
            ? t('nova_ui.storyboard.shot', { number: item.shot.number })
            : names[item.kind][zh ? 0 : 1]}
      </strong>
      {!lod && <small title={detail}>{storyboard ? detail : (state?.state ?? detail)}</small>}
      {Object.keys(slots[item.kind]).map((k, i) => (
        <div className="studio-port" key={k}>
          <Handle type="target" position={Position.Left} id={k} style={{ top: 55 + i * 19 }} />
          {!lod && (zh ? socketNames[k as keyof typeof socketNames] : k)}
        </div>
      ))}
      {(item.kind === 'expand' || item.kind === 'stems') && (
        <div className="studio-port" style={{ textAlign: 'right' }}>
          {item.kind === 'expand' ? (zh ? '扩图遮罩' : 'Border mask') : zh ? '伴奏' : 'Instrumental'}
          <Handle type="source" position={Position.Right} id="alternate" style={{ top: '86%' }} />
        </div>
      )}
      {!lod && storyboard && state && (
        <p className="studio-node-state" title={state.message}>
          {t('nova_ui.storyboard.' + (state.phase ?? state.state))}
        </p>
      )}
      {!lod && storyboard && state?.asset && (
        <div className="studio-node-media nodrag nopan">
          <AssetPreview asset={state.asset} />
        </div>
      )}
      <Handle type="source" position={Position.Right} id="out" title={data.output} />
    </div>
  )
}
const components = { studio: Block }
export default function StudioCanvas() {
  const [lodPercent] = usePreference('workstation.lod_percent')
  const { t, i18n } = useTranslation(),
    zh = i18n.language.startsWith('zh')
  const label = (cn: string, en: string) => (zh ? cn : en)
  const [project, setProject] = useState<StudioProject>(newStudio),
    [ready, setReady] = useState(false),
    [dirty, setDirty] = useState(false),
    [saving, setSaving] = useState(false),
    [revision, setRevision] = useState(''),
    [scope, setScope] = useState('')
  const activeScope = useRef('')
  const commandActive = useRef(false)
  const flow = useRef<ReactFlowInstance<FlowNode> | null>(null)
  const [focusStoryboard, setFocusStoryboard] = useState<string>()
  const [autoPipeline, setAutoPipeline] = useState<{
    novelId: string
    started: boolean
    autoPreview: boolean
    autoExport: boolean
    autoSubtitles: boolean
  } | null>(null)
  const storyLabel = (key: string) => t('nova_ui.storyboard.' + key)
  const [selection, select] = useState<string>(),
    [kind, setKind] = useState<CanvasNode['kind']>('text'),
    [script, setScript] = useState(''),
    [error, setError] = useState(''),
    [lod, setLod] = useState(false),
    [available, setAvailable] = useState(false),
    [ffmpegChecked, setFfmpegChecked] = useState(false)
  const [jobs, setJobs] = useState<{
    running: boolean
    paused: boolean
    nodes: StudioNodeState[]
    exporting: boolean
    exportProgress: number
    exportResult: string
  }>({ running: false, paused: false, nodes: [], exporting: false, exportProgress: 0, exportResult: '' })
  const [localFlows, setLocalFlows] = useState<string[]>([])
  const [savedMedia, setSavedMedia] = useState<StudioAsset[]>([])
  const [library, setLibrary] = useState<{ kind: 'video' | 'speech'; id: string; index: number; name: string }[]>([])
  const [busy, setBusy] = useState(false),
    [panel, setPanel] = useState<'manual' | 'storyboard' | null>(() => {
      const search = window.location.hash.split('?')[1] ?? window.location.search.slice(1)
      return new URLSearchParams(search).get('autopilot') === '1' ? 'storyboard' : null
    })
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [libraryOpen, setLibraryOpen] = useState(true)
  const [libraryTab, setLibraryTab] = useState<'media' | 'nodes'>('media')
  const [stage, setStage] = useState<'preview' | 'director' | 'graph'>('preview')
  const [selectedAsset, setSelectedAsset] = useState<string>()
  const [film, setFilm] = useState<{ url: string; signature: string }>()
  const [filmTime, setFilmTime] = useState(0)
  const filmElement = useRef<HTMLVideoElement>(null)
  const scriptShown = panel === 'manual' && inspectorOpen
  const storyboardShown = panel === 'storyboard' && inspectorOpen
  const { mcpServers } = useMcpServers()
  const templates = listNativeCanvasTemplates(mcpServers)
  const { models } = useNovaCatalog(
    (m) =>
      supportsNovaMediaType(m, 'video') ||
      supportsNovaMediaType(m, 'speech') ||
      supportsNovaMediaType(m, 'image') ||
      !!m.outputModalities?.includes('audio')
  )
  const item = project.nodes.find((n) => n.id === selection)
  const report = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), [])
  const change = (next: StudioProject) => {
    if (!ready || saving || jobs.running) return
    setProject(next)
    setDirty(true)
    setError('')
  }
  const replace = (node: CanvasNode) =>
    change({ ...project, nodes: project.nodes.map((n) => (n.id === node.id ? node : n)) })
  useEffect(() => {
    let active = true
    void ipcApi
      .request('studio.load')
      .then((r) => {
        if (active) {
          setProject(r.project ?? newStudio())
          setScope(r.scope)
          activeScope.current = r.scope
          setRevision(r.revision)
          setReady(true)
        }
      })
      .catch(report)
    void ipcApi
      .request('studio.library')
      .then((r) => {
        if (active) setLibrary(r)
      })
      .catch(report)
    void ipcApi
      .request('studio.ffmpeg')
      .then((v) => {
        if (active) {
          setAvailable(v)
          setFfmpegChecked(true)
        }
      })
      .catch(report)
    return () => {
      active = false
    }
  }, [report])
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const r = await ipcApi.request('studio.jobs')
        if (active && activeScope.current && activeScope.current !== r.scope) {
          const data = await ipcApi.request('studio.load')
          if (active) {
            activeScope.current = data.scope
            setScope(data.scope)
            setProject(data.project ?? newStudio())
            setRevision(data.revision)
            setDirty(false)
            select(undefined)
            setSelectedAsset(undefined)
            setSavedMedia([])
            setFilm(undefined)
            setFilmTime(0)
            setError('')
          }
        }
        if (active) setJobs(r)
      } catch (e) {
        if (active) report(e)
      } finally {
        if (active) timer = setTimeout(poll, 1200)
      }
    }
    void poll()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [report])
  useEffect(() => {
    if (!scope || jobs.running) return
    let active = true
    void ipcApi
      .request('studio.render_assets', { scope })
      .then((entries) => {
        if (active) setSavedMedia(entries)
      })
      .catch(report)
    return () => {
      active = false
    }
  }, [jobs.running, scope, report])
  // Always serialize automatic saves against the last acknowledged revision.
  const savingRef = useRef(false),
    generation = useRef(project)
  generation.current = project
  const save = useCallback(async () => {
    if (!ready || !dirty || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      const rev = await ipcApi.request('studio.save', { project, revision, scope })
      setRevision(rev)
      if (generation.current === project) setDirty(false)
    } catch (e) {
      report(e)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [ready, dirty, project, revision, scope, report])
  useEffect(() => {
    if (!dirty) return
    const timer = setTimeout(() => void save(), 500)
    return () => clearTimeout(timer)
  }, [dirty, save])
  const saveRef = useRef(save)
  saveRef.current = save
  useEffect(
    () => () => {
      void saveRef.current()
    },
    []
  )
  const attach = (connection: Connection) => {
    if (!connection.source || !connection.target || !connection.targetHandle) return
    const next = {
      ...project,
      edges: [
        ...project.edges,
        {
          source: connection.source,
          target: connection.target,
          ...(connection.sourceHandle === 'alternate' && { sourcePort: 'alternate' as const }),
          slot: connection.targetHandle as StudioEdge['slot']
        }
      ]
    }
    try {
      orderGraph(next)
      change(next)
    } catch (e) {
      report(e)
    }
  }
  async function command(fn: () => Promise<unknown>) {
    if (commandActive.current) return
    commandActive.current = true
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      report(e)
    } finally {
      commandActive.current = false
      setBusy(false)
    }
  }
  function runNodes(targets?: string[], regenerate?: string, batchApprove?: boolean) {
    if (locked || dirty) return
    void command(async () => {
      if (!(await ipcApi.request('studio.run', { project, scope, revision, targets, regenerate, batchApprove })))
        throw Error(storyLabel('already_running'))
      setJobs((state) => ({ ...state, running: true }))
    })
  }
  const add = (newKind: CanvasNode['kind'], asset?: StudioAsset, template?: CanvasNode['template']) => {
    const i = project.nodes.length
    if (i >= 128) {
      report('Canvas limit: 128')
      return
    }
    const next = {
      ...makeStudioNode(newKind, 40 + (i % 3) * 260, 40 + Math.floor(i / 3) * 180),
      asset: asset ?? null,
      template
    }
    change({ ...project, nodes: [...project.nodes, next] })
    select(next.id)
    setFilm(undefined)
    setFilmTime(0)
    setSelectedAsset(asset?.key)
    setStage(asset ? 'preview' : 'graph')
    setLibraryTab(asset ? 'media' : 'nodes')
    setInspectorOpen(true)
  }
  const assets = Array.from(
    new Map(
      [
        ...project.nodes.map((n) => n.asset),
        ...jobs.nodes
          .filter((record) => project.nodes.some((node) => node.id === record.id))
          .flatMap((record) => [record.asset, ...(record.extras ?? [])]),
        ...project.clips.map((c) => c.asset),
        ...savedMedia
      ]
        .filter((a): a is StudioAsset => !!a)
        .map((a) => [a.key, a])
    ).values()
  )
  const nodeStatus = jobs.nodes.find((n) => n.id === selection),
    preview = nodeStatus?.asset ?? item?.asset
  const matches = (m: (typeof models)[number]) =>
    item?.kind === 'music'
      ? !!m.outputModalities?.includes('audio') && m.id.startsWith('google/lyria-')
      : item?.kind === 'restyle'
        ? supportsNovaMediaType(m, 'video') && m.inputModalities.includes('video') && /video-edit|aleph/i.test(m.id)
        : item?.kind === 'lipSync'
          ? supportsNovaMediaType(m, 'video') && /avatar/i.test(m.id)
          : item &&
            (item.kind === 'video' || item.kind === 'image' || item.kind === 'speech') &&
            supportsNovaMediaType(m, item.kind) &&
            (item.videoMode !== 'frames' || !!m.video?.frames.includes('first_frame'))
  const inputAsset = (slot: StudioEdge['slot']) => {
    const edge = project.edges.find((e) => e.target === item?.id && e.slot === slot)
    const result = jobs.nodes.find((n) => n.id === edge?.source)
    if (edge?.sourcePort === 'alternate') return result?.extras?.[0]
    return result?.asset ?? project.nodes.find((n) => n.id === edge?.source)?.asset
  }
  const original = inputAsset('input')
  const model = models.find((m) => m.id === item?.model && matches(m))
  const locked = !ready || jobs.running || saving
  function addStoryboardVideos(videos: StudioAsset[]) {
    if (locked || dirty || busy) return
    void command(async () => {
      const existing = new Set(project.clips.filter((clip) => clip.track === 'Video').map((clip) => clip.asset.key))
      const pending = Array.from(new Map(videos.map((entry) => [entry.key, entry])).values()).filter(
        (entry) => !existing.has(entry.key)
      )
      if (!pending.length) return
      if (project.clips.length + pending.length > 64) throw Error(label('时间线已满', 'Timeline is full'))
      const durations = await Promise.all(
        pending.map(async (entry) => {
          try {
            return await readStudioVideoDuration(entry)
          } catch {
            throw Error(t('nova_ui.storyboard.preview_unavailable', { name: entry.name }))
          }
        })
      )
      if (generation.current !== project || activeScope.current !== scope) {
        throw Error(t('nova_ui.storyboard.timeline_changed'))
      }
      let start = Math.max(
        0,
        ...project.clips.filter((clip) => clip.track === 'Video').map((clip) => clip.start + clip.length)
      )
      const clips = pending.map((entry, index) => {
        const length = durations[index]
        if (start > 1800) throw Error(label('时间线已满', 'Timeline is full'))
        const clip = {
          id: crypto.randomUUID(),
          asset: entry,
          track: 'Video' as const,
          start,
          length,
          trim: 0,
          speed: 1,
          fade: 0
        }
        start += length
        return clip
      })
      change({ ...project, clips: [...project.clips, ...clips] })
    })
  }
  async function runAutoStoryboard(next: StudioProject, novelId: string, targets: string[], options: AutoRunOptions) {
    if (locked || busy) return
    await command(async () => {
      setProject(next)
      generation.current = next
      select(undefined)
      setSelectedAsset(undefined)
      setStage('director')
      setFocusStoryboard(novelId)
      const nextRev = await ipcApi.request('studio.save', { project: next, revision, scope })
      setRevision(nextRev)
      setDirty(false)
      const started = await ipcApi.request('studio.run', {
        project: next,
        scope,
        revision: nextRev,
        targets,
        batchApprove: true
      })
      if (!started) return
      setJobs((state) => ({ ...state, running: true }))
      setAutoPipeline({
        novelId,
        started: true,
        autoPreview: options.autoPreview,
        autoExport: options.autoExport,
        autoSubtitles: options.autoSubtitles
      })
    })
  }
  const assembleStoryboard = useCallback(
    (novelId: string, options: AutoRunOptions, replaceExisting = false) => {
      const childOfNovel = new Set(project.edges.filter((edge) => edge.source === novelId).map((edge) => edge.target))
      const shots = project.nodes
        .filter((node) => node.kind === 'shot' && childOfNovel.has(node.id))
        .toSorted((a, b) => (a.shot?.number ?? 0) - (b.shot?.number ?? 0))
      const states = new Map(jobs.nodes.map((entry) => [entry.id, entry]))
      const doneAsset = (id: string, type: StudioAsset['type']) => {
        const entry = states.get(id)
        const a = entry && (entry.state === 'done' || entry.state === 'cached') ? entry.asset : undefined
        return a?.type === type ? a : undefined
      }
      const baseClips = replaceExisting ? [] : project.clips
      const existingVideo = new Set(baseClips.filter((c) => c.track === 'Video').map((c) => c.asset.key))
      const existingVoice = new Set(baseClips.filter((c) => c.track === 'Voiceover').map((c) => c.asset.key))
      const existingBgm = new Set(baseClips.filter((c) => c.track === 'BGM').map((c) => c.asset.key))
      const pairs: Array<{ shotNum: number; subtitle: string; video?: StudioAsset; voice?: StudioAsset }> = []
      for (const [index, shot] of shots.entries()) {
        const childIds = project.edges.filter((e) => e.source === shot.id).map((e) => e.target)
        const vNode = project.nodes.find((n) => n.kind === 'video' && childIds.includes(n.id))
        const sNode = project.nodes.find((n) => n.kind === 'speech' && childIds.includes(n.id))
        const vAsset = vNode ? doneAsset(vNode.id, 'video') : undefined
        const sAsset = sNode ? doneAsset(sNode.id, 'audio') : undefined
        const v = vAsset && !existingVideo.has(vAsset.key) ? vAsset : undefined
        const s = sAsset && !existingVoice.has(sAsset.key) ? sAsset : undefined
        if (v || s) {
          pairs.push({
            shotNum: index + 1,
            subtitle: shot.shot?.narration?.trim() || shot.text.trim(),
            video: v
              ? { ...v, name: `${t('nova_ui.storyboard.shot', { number: index + 1 })} · ${t('nova_ui.create.video')}` }
              : undefined,
            voice: s ? { ...s, name: `${zh ? '镜头' : 'Shot'} ${index + 1} · ${zh ? '配音' : 'Voice'}` } : undefined
          })
        }
      }
      const musicNode = project.nodes.find((node) => node.kind === 'music' && childOfNovel.has(node.id))
      const bgmAssetRaw = musicNode ? doneAsset(musicNode.id, 'audio') : undefined
      const bgmAsset =
        bgmAssetRaw && !existingBgm.has(bgmAssetRaw.key)
          ? { ...bgmAssetRaw, name: zh ? 'AI 背景音乐 · BGM' : 'AI Soundtrack · BGM' }
          : undefined
      if (!pairs.length && !bgmAsset) return
      void command(async () => {
        const baseVideoStart = Math.max(
          0,
          ...baseClips.filter((c) => c.track === 'Video').map((c) => c.start + c.length)
        )
        let videoStart = baseVideoStart
        let voiceStart = Math.max(0, ...baseClips.filter((c) => c.track === 'Voiceover').map((c) => c.start + c.length))
        const addedClips = [...baseClips]
        const nextSubtitles: SubtitleCue[] = replaceExisting ? [] : [...(project.subtitles ?? [])]
        for (const pair of pairs) {
          // Ensure consecutive voiceovers never overlap if a prior narration exceeded its video clip.
          const slotStart = Math.max(pair.video ? videoStart : voiceStart, voiceStart)
          let shotLen = 5
          if (pair.video) {
            try {
              shotLen = await readStudioVideoDuration(pair.video)
            } catch {
              shotLen = 5
            }
            if (addedClips.length < 64 && slotStart <= 1800) {
              addedClips.push({
                id: crypto.randomUUID(),
                asset: pair.video,
                track: 'Video',
                start: slotStart,
                length: shotLen,
                trim: 0,
                speed: 1,
                fade: 0
              })
              videoStart = slotStart + shotLen
            }
          }
          let voiceLen = 0
          if (pair.voice && addedClips.length < 64 && slotStart <= 1800) {
            voiceLen = await readStudioAudioDuration(pair.voice, Math.min(shotLen, 4))
            addedClips.push({
              id: crypto.randomUUID(),
              asset: pair.voice,
              track: 'Voiceover',
              start: slotStart,
              length: voiceLen,
              trim: 0,
              speed: 1,
              fade: 0
            })
            voiceStart = slotStart + voiceLen
          }
          if (options.autoSubtitles && pair.subtitle && nextSubtitles.length < 64) {
            const cueLen = voiceLen > 0 ? voiceLen : shotLen
            if (slotStart + cueLen <= 1800 && cueLen >= 0.2) {
              nextSubtitles.push({
                start: slotStart,
                end: slotStart + cueLen,
                text: pair.subtitle.slice(0, 300)
              })
            }
          }
        }
        if (bgmAsset && addedClips.length < 64) {
          const bgmFullLen = await readStudioAudioDuration(bgmAsset, 30)
          const targetEnd = Math.max(videoStart - baseVideoStart, voiceStart - baseVideoStart, 5)
          const bgmLen = Math.min(bgmFullLen, targetEnd)
          if (baseVideoStart <= 1800 && bgmLen >= 0.1) {
            addedClips.push({
              id: crypto.randomUUID(),
              asset: bgmAsset,
              track: 'BGM',
              start: baseVideoStart,
              length: bgmLen,
              trim: 0,
              speed: 1,
              fade: Math.min(1, bgmLen / 4)
            })
          }
        }
        if (activeScope.current !== scope) return
        const next: StudioProject = {
          ...project,
          clips: addedClips,
          subtitles: nextSubtitles.length ? nextSubtitles : project.subtitles
        }
        setProject(next)
        generation.current = next
        const nextRev = await ipcApi.request('studio.save', { project: next, revision, scope })
        setRevision(nextRev)
        setDirty(false)
        setStage('preview')
        if (options.autoPreview && available && next.clips.some((c) => c.track === 'Video' || c.track === 'B-Roll')) {
          try {
            const url = await ipcApi.request('studio.preview_timeline', { project: next, scope })
            if (activeScope.current === scope) {
              setFilm({ url, signature: timelineKey(next, scope) })
              setFilmTime(0)
            }
          } catch (previewError) {
            report(previewError)
          }
        }
        if (options.autoExport && available && next.clips.length > 0 && activeScope.current === scope) {
          await ipcApi.request('studio.export', { project: next, scope })
        }
      })
    },
    [available, jobs.nodes, project, report, revision, scope, t, zh]
  )
  useEffect(() => {
    if (!autoPipeline?.started || jobs.running) return
    const { novelId, autoPreview, autoExport, autoSubtitles } = autoPipeline
    setAutoPipeline(null)
    assembleStoryboard(novelId, { autoPreview, autoExport, autoSubtitles }, false)
  }, [assembleStoryboard, autoPipeline, jobs.running])
  const storyShots = new Set(project.nodes.filter((node) => node.kind === 'shot').map((node) => node.id))
  const storyMedia = new Set(project.edges.filter((edge) => storyShots.has(edge.source)).map((edge) => edge.target))
  useEffect(() => {
    if (!focusStoryboard || stage !== 'graph') return
    const novel = project.nodes.find((node) => node.id === focusStoryboard)
    if (novel && flow.current) void flow.current.setViewport({ x: 18, y: 18 - novel.y * 0.68, zoom: 0.68 })
    setFocusStoryboard(undefined)
  }, [focusStoryboard, project.nodes, stage])

  const asset =
    assets.find((entry) => entry.key === selectedAsset) ??
    preview ??
    assets.find((entry) => entry.type !== 'audio') ??
    assets[0]
  const filmSource = film?.signature === timelineKey(project, scope) ? film.url : undefined

  function seek(time: number) {
    const video = filmElement.current
    if (video && Number.isFinite(video.duration)) {
      video.currentTime = Math.min(video.duration, Math.max(0, time))
      setFilmTime(video.currentTime)
    }
  }

  function chooseAsset(entry: StudioAsset) {
    setSelectedAsset(entry.key)
    setFilm(undefined)
    setFilmTime(0)
    setStage('preview')
    const node =
      project.nodes.find((record) => record.asset?.key === entry.key) ??
      project.nodes.find((record) =>
        jobs.nodes.some((result) => result.id === record.id && result.asset?.key === entry.key)
      )
    select(node?.id)
  }

  const importMedia = () =>
    void command(async () => {
      const imported = await ipcApi.request('studio.import')
      if (imported) add('asset', imported)
    })

  return (
    <section className="nova-creative" aria-label={label('创作画布', 'Canvas')}>
      <header className="studio-toolbar">
        <div className="studio-view-actions" role="group" aria-label={t('common.preview')}>
          <Button
            size="icon-sm"
            variant="ghost"
            type="button"
            title={t('library.title')}
            aria-label={t('library.title')}
            aria-expanded={libraryOpen}
            onClick={() => setLibraryOpen(!libraryOpen)}>
            <PanelLeft size={15} aria-hidden />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            aria-pressed={stage === 'preview'}
            onClick={() => setStage('preview')}>
            <Clapperboard size={15} aria-hidden />
            {t('common.preview')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            aria-pressed={stage === 'director'}
            onClick={() => setStage('director')}>
            <Sparkles size={15} aria-hidden />
            {label('导演板', 'Director')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            aria-pressed={stage === 'graph'}
            onClick={() => {
              setStage('graph')
              setLibraryTab('nodes')
            }}>
            <Waypoints size={15} aria-hidden />
            {label('节点', 'Nodes')}
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            type="button"
            title={t('common.settings')}
            aria-label={t('common.settings')}
            aria-expanded={inspectorOpen}
            onClick={() => setInspectorOpen(!inspectorOpen)}>
            <PanelRight size={15} aria-hidden />
          </Button>
        </div>
        <div className="studio-actions" role="group" aria-label={label('画布工具', 'Canvas tools')}>
          <CanvasCopilot scope={scope} project={project} active={selection} zh={zh} change={change} />
          <button
            onClick={() => {
              setPanel(scriptShown ? null : 'manual')
              if (!scriptShown) setInspectorOpen(true)
            }}
            aria-expanded={scriptShown}>
            {label('剧本与风格', 'Script & style')}
          </button>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={storyboardShown}
            onClick={() => {
              setPanel(storyboardShown ? null : 'storyboard')
              if (!storyboardShown) setInspectorOpen(true)
            }}>
            {storyLabel('title')}
          </Button>
          <Button variant="outline" size="sm" disabled={!dirty || locked} onClick={() => void save()}>
            <Save size={14} aria-hidden="true" />
            {saving ? label('保存中', 'Saving') : label('保存画布', 'Save canvas')}
          </Button>
          <Button
            className="studio-run"
            size="sm"
            disabled={locked || dirty || busy || !project.nodes.length}
            onClick={() => runNodes()}>
            <Play size={14} aria-hidden="true" />
            {label('运行画布', 'Run canvas')}
          </Button>
          <button
            disabled={!jobs.running && !jobs.exporting}
            onClick={() => void command(() => ipcApi.request('studio.pause'))}>
            <CirclePause size={14} aria-hidden="true" />
            {label('暂停全部', 'Pause all')}
          </button>
        </div>
      </header>
      {error && (
        <p className="studio-error" role="alert">
          {error}
        </p>
      )}
      <div
        className="studio-work"
        data-library={libraryOpen}
        data-inspector={inspectorOpen}
        data-inspecting={!!panel || !!item}>
        {libraryOpen && (
          <aside className="studio-library" aria-label={t('library.title')}>
            <header className="studio-panel-heading">
              <span>
                <Files size={15} aria-hidden />
                {t('library.title')}
              </span>
              <Button
                size="icon-sm"
                variant="ghost"
                type="button"
                disabled={locked || busy}
                title={label('导入素材', 'Import media')}
                aria-label={label('导入素材', 'Import media')}
                onClick={importMedia}>
                <FolderInput size={15} aria-hidden />
              </Button>
            </header>
            <div className="studio-library-tabs" role="group" aria-label={t('library.title')}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-pressed={libraryTab === 'media'}
                onClick={() => setLibraryTab('media')}>
                {label('素材', 'Media')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-pressed={libraryTab === 'nodes'}
                onClick={() => setLibraryTab('nodes')}>
                <ListTree size={14} aria-hidden />
                {label('节点', 'Nodes')}
              </Button>
            </div>
            <div className="studio-library-scroll">
              <div className="studio-library-items" hidden={libraryTab !== 'media'}>
                {library.length > 0 && (
                  <select
                    disabled={locked || busy}
                    aria-label={label('生成历史素材', 'Generated media library')}
                    value=""
                    onChange={(e) => {
                      const src = library[Number(e.target.value)]
                      if (src)
                        void command(async () => {
                          const a = await ipcApi.request('studio.use_library', {
                            kind: src.kind,
                            id: src.id,
                            index: src.index
                          })
                          add('asset', a)
                        })
                    }}>
                    <option value="">{label('生成历史素材', 'Generated media library')}</option>
                    {library.map((s, i) => (
                      <option key={s.kind + s.id + ':' + s.index} value={i}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                )}
                {assets.map((entry) => {
                  const MediaIcon = entry.type === 'audio' ? Volume2 : entry.type === 'video' ? Clapperboard : Image
                  return (
                    <Button
                      key={entry.key}
                      variant="ghost"
                      size="sm"
                      type="button"
                      draggable={!locked && !dirty}
                      onDragStart={(event) => {
                        event.dataTransfer.setData('text/x-nova-asset', entry.key)
                        event.dataTransfer.effectAllowed = 'copy'
                      }}
                      title={entry.name}
                      aria-pressed={asset?.key === entry.key}
                      onClick={() => chooseAsset(entry)}>
                      <MediaIcon size={15} aria-hidden />
                      <span>{entry.name}</span>
                    </Button>
                  )
                })}
              </div>
              <div className="studio-library-items" hidden={libraryTab !== 'nodes'}>
                <select
                  aria-label={label('节点类型', 'Node type')}
                  value={kind}
                  onChange={(e) => setKind(e.target.value as CanvasNode['kind'])}>
                  {studioKinds
                    .filter((x) => x !== 'asset')
                    .map((x) => (
                      <option key={x} value={x}>
                        {names[x][zh ? 0 : 1]}
                      </option>
                    ))}
                </select>
                <button disabled={locked} onClick={() => add(kind)}>
                  <Plus size={14} aria-hidden="true" />
                  {label('添加节点', 'Add node')}
                </button>
                {templates.length > 0 && (
                  <select
                    aria-label={label('扩展模板', 'Extension templates')}
                    disabled={locked}
                    value=""
                    onChange={(e) => {
                      const t = templates.find((t) => t.id === e.target.value)
                      if (t) add('compose', undefined, { prefix: t.prefix, suffix: t.suffix })
                    }}>
                    <option value="">{label('扩展模板', 'Extension templates')}</option>
                    {templates.map((t) => (
                      <option value={t.id} key={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                )}
                {project.nodes.map((node) => (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    key={node.id}
                    aria-pressed={node.id === selection}
                    title={node.asset?.name || node.text || names[node.kind][zh ? 0 : 1]}
                    onClick={() => {
                      select(node.id)
                      setSelectedAsset(undefined)
                      setStage('graph')
                      setInspectorOpen(true)
                    }}>
                    <Waypoints size={14} aria-hidden />
                    <span>{node.asset?.name || names[node.kind][zh ? 0 : 1]}</span>
                  </Button>
                ))}
              </div>
            </div>
          </aside>
        )}
        <section className="studio-stage" aria-label={t('common.preview')}>
          <div className="studio-flow" hidden={stage !== 'graph'}>
            <ReactFlow<FlowNode>
              nodeTypes={components}
              onInit={(instance) => {
                flow.current = instance
              }}
              nodes={project.nodes.map((n) => ({
                id: n.id,
                type: 'studio',
                position: { x: n.x, y: n.y },
                selected: n.id === selection,

                data: {
                  item: n,
                  zh,
                  lod,
                  state: jobs.nodes.find((s) => s.id === n.id),
                  output: outputType(n, project),
                  storyboard: storyMedia.has(n.id) || n.kind === 'shot' || n.kind === 'novel'
                }
              }))}
              edges={project.edges.map((e) => ({
                id: e.target + ':' + e.slot,
                source: e.source,
                target: e.target,
                sourceHandle: e.sourcePort ?? 'out',
                targetHandle: e.slot
              }))}
              onConnect={attach}
              nodesConnectable={!locked}
              nodesDraggable={!locked}
              deleteKeyCode={null}
              onNodeClick={(_, n) => {
                select(n.id)
                setSelectedAsset(undefined)
                setInspectorOpen(true)
              }}
              onNodeDragStop={(_, n) =>
                change({
                  ...project,
                  nodes: project.nodes.map((v) => (v.id === n.id ? { ...v, x: n.position.x, y: n.position.y } : v))
                })
              }
              onMove={(_, v) => setLod(v.zoom < Math.min(60, Math.max(30, lodPercent ?? 30)) / 100)}
              onEdgeDoubleClick={(_, e) =>
                change({ ...project, edges: project.edges.filter((v) => v.target + ':' + v.slot !== e.id) })
              }
              onlyRenderVisibleElements
              minZoom={0.1}
              maxZoom={2}
              defaultViewport={{ x: 12, y: 12, zoom: 0.9 }}>
              <Background />
              <Controls showInteractive={false} />
            </ReactFlow>
            {!project.nodes.length && (
              <p className="studio-empty">
                <Waypoints size={26} aria-hidden="true" />
                {label('添加第一个节点，或将剧本转换为分镜。', 'Add the first node or turn a script into shots.')}
              </p>
            )}
          </div>
          {stage === 'director' && (
            <DirectorBoard
              project={project}
              results={jobs.nodes}
              zh={zh}
              disabled={locked || busy}
              running={jobs.running}
              onSelectNode={(id) => {
                select(id)
                setInspectorOpen(true)
              }}
              onRegenerate={(nodeId) => runNodes([nodeId], nodeId)}
              onRetryFailed={(targetIds) => runNodes(targetIds, undefined, true)}
              onAssemblePreview={(novelId) =>
                assembleStoryboard(novelId, { autoPreview: available, autoExport: false, autoSubtitles: true }, true)
              }
              onOpenAutopilot={() => {
                setPanel('storyboard')
                setInspectorOpen(true)
              }}
            />
          )}
          {stage === 'preview' && (
            <div className="studio-viewer" data-aspect={project.aspect}>
              {filmSource ? (
                <video
                  className="studio-film-preview"
                  ref={filmElement}
                  key={filmSource}
                  controls
                  preload="metadata"
                  aria-label={label('时间线预览', 'Timeline preview')}
                  src={filmSource}
                  onTimeUpdate={(event) => setFilmTime(event.currentTarget.currentTime)}
                />
              ) : asset ? (
                <AssetPreview asset={asset} />
              ) : (
                <div className="studio-viewfinder">
                  <Clapperboard size={30} strokeWidth={1.4} aria-hidden />
                  <strong>{label('AI 全自动创作工作台', 'AI Autopilot Studio')}</strong>
                  <p>
                    {label(
                      '输入小说或故事，AI 自动完成分镜、出图、配音、动画生成并自动拼入时间线。',
                      'Paste a story and let AI run storyboard, images, narration, animation, and timeline assembly.'
                    )}
                  </p>
                  <div className="studio-viewfinder-actions">
                    <Button
                      size="sm"
                      type="button"
                      variant="default"
                      disabled={locked || busy}
                      onClick={() => {
                        setPanel('storyboard')
                        setInspectorOpen(true)
                      }}>
                      <Sparkles size={15} aria-hidden />
                      {label(
                        '一键全自动：小说 → 出图 → 配音 → BGM → 动画',
                        'Autopilot: Novel → Image → Voice → BGM → Animation'
                      )}
                    </Button>
                    {!libraryOpen && (
                      <Button size="sm" type="button" variant="outline" disabled={locked || busy} onClick={importMedia}>
                        <FolderInput size={15} aria-hidden />
                        {label('导入素材', 'Import media')}
                      </Button>
                    )}
                  </div>
                  {ffmpegChecked && !available && (
                    <div className="studio-viewfinder-ffmpeg">
                      <FfmpegSetup available={available} installed={() => setAvailable(true)} zh={zh} />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          <footer className="studio-view-status">
            <span>
              {stage === 'graph'
                ? label('节点画布', 'Node graph')
                : stage === 'director'
                  ? label('AI 导演故事板', 'AI Director Storyboard')
                  : filmSource
                    ? label('时间线预览', 'Timeline preview')
                    : (asset?.name ?? t('common.preview'))}
            </span>
            {stage === 'preview' && <span>{project.aspect}</span>}
          </footer>
        </section>
        {inspectorOpen && (panel || item) && (
          <aside className="studio-property-panel" aria-label={t('common.settings')}>
            <header className="studio-panel-heading">
              <span>
                <SlidersHorizontal size={15} aria-hidden />
                {t('common.settings')}
              </span>
            </header>
            <div className="studio-property-scroll">
              <>
                {panel === 'storyboard' && (
                  <StoryboardPanel
                    key={scope}
                    project={project}
                    scope={scope}
                    disabled={locked || busy}
                    canRun={!dirty && !locked && !busy}
                    results={jobs.nodes}
                    autoRunning={!!autoPipeline?.started && jobs.running}
                    ffmpegAvailable={available}
                    onFfmpegInstalled={() => setAvailable(true)}
                    onAddVideos={addStoryboardVideos}
                    onBuild={(next, novelId) => {
                      change(next)
                      select(undefined)
                      setSelectedAsset(undefined)
                      setStage('graph')
                      setLibraryTab('nodes')
                      setFocusStoryboard(novelId)
                    }}
                    onRun={runNodes}
                    onAutoRun={runAutoStoryboard}
                  />
                )}
                {panel === 'manual' && (
                  <div className="studio-script">
                    <label>
                      {label('固定角色与风格', 'Cast & style bible')}
                      <textarea
                        disabled={locked}
                        maxLength={2000}
                        value={project.cast}
                        onChange={(e) => change({ ...project, cast: e.target.value })}
                      />
                    </label>
                    <label>
                      {label('剧本 · 每行一个镜头', 'Script · one shot per line')}
                      <textarea value={script} onChange={(e) => setScript(e.target.value)} />
                    </label>
                    <button
                      disabled={locked || !script.trim()}
                      onClick={() => {
                        try {
                          change(addScript(project, script))
                          setStage('graph')
                          setLibraryTab('nodes')
                          setScript('')
                        } catch (e) {
                          report(e)
                        }
                      }}>
                      {label('生成分镜', 'Create shots')}
                    </button>
                  </div>
                )}
                {item && (
                  <div className="studio-inspector">
                    <header>
                      <b>{names[item.kind][zh ? 0 : 1]}</b>
                      <button onClick={() => select(undefined)} aria-label={label('关闭', 'Close')}>
                        ×
                      </button>
                    </header>
                    {item.kind !== 'asset' &&
                      item.kind !== 'route' &&
                      item.kind !== 'novel' &&
                      item.kind !== 'shot' && (
                        <label>
                          {item.kind === 'image' && storyMedia.has(item.id)
                            ? storyLabel('image_prompt')
                            : item.kind === 'video' && storyMedia.has(item.id)
                              ? storyLabel('video_prompt')
                              : label('内容', 'Content')}
                          <textarea
                            disabled={locked}
                            maxLength={4000}
                            value={item.text}
                            onChange={(e) => replace({ ...item, text: e.target.value })}
                          />
                        </label>
                      )}
                    {item.novel && (
                      <label>
                        {storyLabel('excerpt')}
                        <textarea readOnly value={item.novel.text} />
                      </label>
                    )}
                    {item.shot && (
                      <div className="studio-shot-detail">
                        <strong>{item.shot.summary}</strong>
                        <p>{item.shot.scene}</p>
                        {item.shot.characters && <p>{item.shot.characters}</p>}
                        <p>{item.shot.camera}</p>
                      </div>
                    )}
                    {item.kind === 'image' && (item.negativePrompt !== undefined || storyMedia.has(item.id)) && (
                      <label>
                        {storyLabel('negative_prompt')}
                        <textarea
                          disabled={locked}
                          maxLength={480}
                          value={item.negativePrompt ?? ''}
                          onChange={(event) => replace({ ...item, negativePrompt: event.target.value })}
                        />
                      </label>
                    )}
                    {['speech', 'video', 'image', 'lipSync', 'restyle', 'music'].includes(item.kind) && (
                      <label>
                        {label('模型', 'Model')}
                        <select
                          disabled={locked}
                          value={item.model}
                          onChange={(e) => {
                            const m = models.find((m) => m.id === e.target.value)
                            replace({
                              ...item,
                              model: e.target.value,
                              voice: m?.voices[0] ?? '',
                              duration: m?.video?.durations[0] ?? 5,
                              seed: null
                            })
                          }}>
                          <option value="">{label('选择模型', 'Choose model')}</option>
                          {models.filter(matches).map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {(item.kind === 'route' || item.kind === 'sfx' || item.kind === 'camera') && (
                      <label>
                        {item.kind === 'route' ? label('输出来源', 'Output source') : label('预设', 'Preset')}
                        <select
                          disabled={locked}
                          value={
                            item.kind === 'camera' ? item.text : item.voice || (item.kind === 'sfx' ? 'chime' : 'A')
                          }
                          onChange={(e) =>
                            replace({
                              ...item,
                              ...(item.kind === 'camera' ? { text: e.target.value } : { voice: e.target.value })
                            })
                          }>
                          {(item.kind === 'route'
                            ? ['A', 'B']
                            : item.kind === 'sfx'
                              ? ['chime', 'click', 'sweep', 'impact']
                              : [
                                  '',
                                  'Pan left',
                                  'Pan right',
                                  'Tilt up',
                                  'Tilt down',
                                  'Zoom in',
                                  'Zoom out',
                                  'Orbit clockwise',
                                  'Orbit counterclockwise'
                                ]
                          ).map((v) => (
                            <option key={v} value={v}>
                              {v || label('自定义', 'Custom')}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {(item.kind === 'localWorkflow' || (item.kind === 'video' && model?.video?.seed)) && (
                      <button
                        disabled={locked}
                        onClick={() => {
                          try {
                            change(addSeedMatrix(project, item.id))
                          } catch (e) {
                            report(e)
                          }
                        }}>
                        {label('创建 4 个种子变体', 'Create 4 seed variants')}
                      </button>
                    )}
                    {item.kind === 'expand' && (
                      <label>
                        {label('边缘扩展', 'Border expansion')} {Math.round((item.padding ?? 0.25) * 100)}%
                        <input
                          type="range"
                          min=".05"
                          max=".5"
                          step=".05"
                          disabled={locked}
                          value={item.padding ?? 0.25}
                          onChange={(e) => replace({ ...item, padding: e.target.valueAsNumber })}
                        />
                      </label>
                    )}
                    {item.kind === 'localWorkflow' && (
                      <>
                        <button
                          disabled={busy || locked}
                          onClick={() =>
                            void command(async () => setLocalFlows(await ipcApi.request('studio.local_workflows')))
                          }>
                          {label('读取本地工作流', 'Discover local workflows')}
                        </button>
                        <label>
                          {label('工作流', 'Workflow')}
                          <select
                            value={item.model}
                            disabled={locked}
                            onChange={(e) => replace({ ...item, model: e.target.value })}>
                            <option value="">{label('选择已安装工作流', 'Choose installed workflow')}</option>
                            {[...new Set([item.model, ...localFlows])].filter(Boolean).map((f) => (
                              <option key={f}>{f}</option>
                            ))}
                          </select>
                        </label>
                      </>
                    )}
                    {model?.video && item.kind === 'video' && (
                      <label>
                        {label('时长（秒）', 'Duration (s)')}
                        <select
                          value={item.duration}
                          disabled={locked}
                          onChange={(e) => replace({ ...item, duration: +e.target.value })}>
                          {model.video.durations.map((n) => (
                            <option key={n}>{n}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    {model?.video?.seed && (
                      <label>
                        {label('固定种子', 'Fixed seed')}
                        <input
                          disabled={locked}
                          type="number"
                          min="0"
                          max="4294967295"
                          value={item.seed ?? ''}
                          onChange={(e) =>
                            replace({ ...item, seed: e.target.value === '' ? null : e.target.valueAsNumber })
                          }
                        />
                      </label>
                    )}
                    {item.kind === 'speech' && model && (
                      <label>
                        {label('声音', 'Voice')}
                        <select
                          value={item.voice}
                          disabled={locked}
                          onChange={(e) => replace({ ...item, voice: e.target.value })}>
                          {model.voices.map((v) => (
                            <option key={v}>{v}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    {original && (item.kind === 'compare' || item.kind === 'mask') && (
                      <RegionPreview
                        item={item}
                        source={original}
                        other={inputAsset('other') ?? undefined}
                        change={replace}
                        disabled={locked}
                      />
                    )}
                    {(item.kind === 'compare' || item.kind === 'mask') && (
                      <fieldset>
                        <legend>
                          {item.kind === 'mask' ? label('遮罩选区', 'Mask region') : label('擦除分界', 'Wipe')}
                        </legend>
                        {(item.kind === 'mask' ? (['x', 'y', 'w', 'h'] as const) : (['x'] as const)).map((k) => {
                          const r =
                            item.region ??
                            (item.kind === 'mask' ? { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } : { x: 0.5, y: 0, w: 1, h: 1 })
                          return (
                            <label key={k}>
                              {k.toUpperCase()} · {Math.round(r[k] * 100)}%
                              <input
                                type="range"
                                min={k === 'w' || k === 'h' ? 0.01 : 0}
                                max={1}
                                step={0.01}
                                value={r[k]}
                                disabled={locked}
                                onChange={(e) => replace({ ...item, region: { ...r, [k]: e.target.valueAsNumber } })}
                              />
                            </label>
                          )
                        })}
                      </fieldset>
                    )}
                    {(item.kind === 'interpolate' || item.kind === 'sfx') && (
                      <label>
                        {label('处理时长上限（秒）', 'Process up to (s)')}
                        <input
                          type="number"
                          min={1}
                          max={600}
                          value={item.duration}
                          onChange={(e) => {
                            const v = e.target.valueAsNumber
                            if (v >= 1 && v <= (item.kind === 'sfx' ? 12 : 600)) replace({ ...item, duration: v })
                          }}
                        />
                      </label>
                    )}
                    {(item.kind === 'image' || item.kind === 'video') && (
                      <div className="studio-node-actions">
                        <button
                          type="button"
                          disabled={locked || busy || dirty || !item.model || nodeStatus?.retryable === false}
                          onClick={() => runNodes([item.id])}>
                          {nodeStatus?.state === 'failed' || nodeStatus?.state === 'paused'
                            ? t('common.retry')
                            : storyLabel('run_node')}
                        </button>
                        {nodeStatus?.asset && (
                          <button
                            type="button"
                            disabled={locked || busy || dirty || !item.model || nodeStatus.retryable === false}
                            onClick={() => runNodes([item.id], item.id)}>
                            {storyLabel('regenerate')}
                          </button>
                        )}
                        {preview && (
                          <button type="button" onClick={() => chooseAsset(preview)}>
                            {t('common.preview')}
                          </button>
                        )}
                      </div>
                    )}
                    {nodeStatus && (
                      <output>
                        {storyMedia.has(item.id) ? storyLabel(nodeStatus.phase ?? nodeStatus.state) : nodeStatus.state}{' '}
                        {nodeStatus.message}
                      </output>
                    )}
                    <button
                      disabled={locked}
                      onClick={() => {
                        change({
                          ...project,
                          nodes: project.nodes.filter((n) => n.id !== item.id),
                          edges: project.edges.filter((e) => e.target !== item.id && e.source !== item.id)
                        })
                        select(undefined)
                      }}>
                      {label('移除节点', 'Remove node')}
                    </button>
                  </div>
                )}
              </>
            </div>
          </aside>
        )}
      </div>
      <StudioTimeline
        scope={scope}
        project={project}
        change={change}
        zh={zh}
        ffmpeg={available}
        installed={() => setAvailable(true)}
        exporting={jobs.exporting}
        progress={jobs.exportProgress}
        result={jobs.exportResult}
        assets={assets}
        locked={locked}
        currentTime={filmSource ? filmTime : 0}
        onSeek={filmSource ? seek : undefined}
        onPreview={(next) => {
          setFilm(next)
          setFilmTime(0)
          setStage('preview')
        }}
        onError={report}
        onExport={() => void command(() => ipcApi.request('studio.export', { project, scope }))}
      />
    </section>
  )
}
