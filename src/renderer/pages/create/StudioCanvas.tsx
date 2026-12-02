import { Background, Controls, ReactFlow, type Connection, type ReactFlowInstance } from '@xyflow/react'
import {
  Check,
  CirclePause,
  Clapperboard,
  Film,
  FolderInput,
  PanelLeft,
  PanelRight,
  Play,
  SlidersHorizontal,
  Sparkles,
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
  StudioProject
} from '@shared/ipc/schemas/studioCanvas'
import { listNativeCanvasTemplates } from '@shared/types/novaExtension'
import { supportsNovaMediaType } from '@shared/types/workstationDefaults'
import { makeStudioNode, newStudio, orderGraph, outputType } from '@shared/utils/studioGraph'

import CanvasCopilot from './CanvasCopilot'
import FlowWorkspace, { type FlowMode, type FlowSingleRequest } from './FlowWorkspace'
import StudioLibraryPanel from './StudioLibraryPanel'
import { StudioFlowBlock, type StudioFlowNode } from './studioNodeCatalog'
import StudioNodeInspector from './StudioNodeInspector'
import StudioTimeline, {
  AssetPreview,
  captureStudioVideoLastFrame,
  readStudioVideoDuration,
  timelineKey
} from './StudioTimeline'
import { useStudioAutopilot } from './useStudioAutopilot'

import './StudioCanvas.css'

const components = { studio: StudioFlowBlock }

export default function StudioCanvas({ initialAutopilot = false }: { initialAutopilot?: boolean }) {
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
  const flow = useRef<ReactFlowInstance<StudioFlowNode> | null>(null)
  const [focusStoryboard, setFocusStoryboard] = useState<string>()
  const storyLabel = (key: string) => t('nova_ui.storyboard.' + key)
  const [selection, select] = useState<string>(),
    [kind, setKind] = useState<CanvasNode['kind']>('text'),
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
  const [busy, setBusy] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [libraryTab, setLibraryTab] = useState<'media' | 'nodes'>('media')
  const [stage, setStage] = useState<'flow' | 'scenebuilder' | 'graph'>('flow')
  const [selectedAsset, setSelectedAsset] = useState<string>()
  const [pinnedStartFrame, setPinnedStartFrame] = useState<StudioAsset>()
  const [pinnedEndFrame, setPinnedEndFrame] = useState<StudioAsset>()
  const [pinnedStyleRef, setPinnedStyleRef] = useState<StudioAsset>()
  const [modeSignal, setModeSignal] = useState<{ mode: FlowMode; seq: number }>()
  const signalMode = (mode: FlowMode) => setModeSignal((cur) => ({ mode, seq: (cur?.seq ?? 0) + 1 }))
  const [film, setFilm] = useState<{ url: string; signature: string }>()
  const [filmTime, setFilmTime] = useState(0)
  const filmElement = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (initialAutopilot) {
      setStage('flow')
      setLibraryOpen(false)
      setInspectorOpen(false)
    }
  }, [initialAutopilot])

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
            setPinnedStartFrame(undefined)
            setPinnedEndFrame(undefined)
            setPinnedStyleRef(undefined)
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

  const command = useCallback(
    async (fn: () => Promise<unknown>) => {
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
    },
    [report]
  )

  const locked = !ready || jobs.running || saving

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
    if (!asset) {
      setStage('graph')
      setLibraryTab('nodes')
      setInspectorOpen(true)
    } else {
      setLibraryOpen(true)
    }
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

  function addStoryboardVideos(videos: StudioAsset[]) {
    if (locked || busy) return
    void command(async () => {
      const current = generation.current
      const existing = new Set(current.clips.filter((clip) => clip.track === 'Video').map((clip) => clip.asset.key))
      const pending = Array.from(new Map(videos.map((entry) => [entry.key, entry])).values()).filter(
        (entry) => !existing.has(entry.key)
      )
      if (!pending.length) return
      if (current.clips.length + pending.length > 64) throw Error(label('时间线已满', 'Timeline is full'))
      const durations = await Promise.all(
        pending.map(async (entry) => {
          try {
            return await readStudioVideoDuration(entry)
          } catch {
            throw Error(t('nova_ui.storyboard.preview_unavailable', { name: entry.name }))
          }
        })
      )
      if (generation.current !== current || activeScope.current !== scope) {
        throw Error(t('nova_ui.storyboard.timeline_changed'))
      }
      let start = Math.max(
        0,
        ...current.clips.filter((clip) => clip.track === 'Video').map((clip) => clip.start + clip.length)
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
      change({ ...current, clips: [...current.clips, ...clips] })
    })
  }

  const runFlowSingle = async (req: FlowSingleRequest) => {
    if (locked || busy) return
    await command(async () => {
      const base = generation.current
      const nextNodes = [...base.nodes]
      const nextEdges = [...base.edges]
      const ensureAssetNode = (targetAsset: StudioAsset): string => {
        const existing = nextNodes.find(
          (n) =>
            n.asset?.key === targetAsset.key ||
            jobs.nodes.some((r) => r.id === n.id && r.asset?.key === targetAsset.key)
        )
        if (existing) return existing.id
        if (nextNodes.length >= 127) throw Error(label('画布节点数已达上限', 'Canvas node limit reached'))
        const idx = nextNodes.length
        const created: CanvasNode = {
          ...makeStudioNode('asset', 40 + (idx % 3) * 260, 40 + Math.floor(idx / 3) * 180),
          asset: targetAsset
        }
        nextNodes.push(created)
        return created.id
      }

      if (nextNodes.length >= 127) throw Error(label('画布节点数已达上限', 'Canvas node limit reached'))
      const idx = nextNodes.length
      let targetNode: CanvasNode
      if (req.mode === 'image') {
        targetNode = {
          ...makeStudioNode('image', 40 + (idx % 3) * 260, 40 + Math.floor(idx / 3) * 180),
          model: req.modelId,
          text: req.prompt
        }
        nextNodes.push(targetNode)
        if (req.styleRef) {
          const refId = ensureAssetNode(req.styleRef)
          nextEdges.push({ source: refId, target: targetNode.id, slot: 'style' })
        }
      } else {
        targetNode = {
          ...makeStudioNode('video', 40 + (idx % 3) * 260, 40 + Math.floor(idx / 3) * 180),
          model: req.modelId,
          text: req.prompt,
          duration: req.duration,
          videoMode: req.mode === 'frames2video' ? 'frames' : req.mode === 'text2video' ? 'text' : undefined
        }
        nextNodes.push(targetNode)
        if (req.mode === 'frames2video' && req.startFrame) {
          const startId = ensureAssetNode(req.startFrame)
          nextEdges.push({ source: startId, target: targetNode.id, slot: 'first' })
          if (req.endFrame) {
            const endId = ensureAssetNode(req.endFrame)
            nextEdges.push({ source: endId, target: targetNode.id, slot: 'last' })
          }
        } else if (req.mode === 'ingredients2video' && req.styleRef) {
          const refId = ensureAssetNode(req.styleRef)
          nextEdges.push({ source: refId, target: targetNode.id, slot: 'style' })
        }
      }

      const next: StudioProject = { ...base, aspect: req.aspect, nodes: nextNodes, edges: nextEdges }
      orderGraph(next)
      setProject(next)
      generation.current = next
      const nextRev = await ipcApi.request('studio.save', { project: next, revision, scope })
      setRevision(nextRev)
      setDirty(false)
      const started = await ipcApi.request('studio.run', {
        project: next,
        scope,
        revision: nextRev,
        targets: [targetNode.id],
        batchApprove: true
      })
      if (started) setJobs((state) => ({ ...state, running: true }))
    })
  }

  const extendFromVideo = async (videoAsset: StudioAsset) => {
    const dataUrl = await captureStudioVideoLastFrame(videoAsset)
    const baseName = videoAsset.name.replace(/\.[^.]+$/, '') + '-last-frame'
    const frameAsset = await ipcApi.request('studio.save_frame', { dataUrl, name: baseName })
    const current = generation.current
    if (current.nodes.length < 128) {
      const i = current.nodes.length
      const nextNode: CanvasNode = {
        ...makeStudioNode('asset', 40 + (i % 3) * 260, 40 + Math.floor(i / 3) * 180),
        asset: frameAsset
      }
      change({ ...current, nodes: [...current.nodes, nextNode] })
    }
    setPinnedStartFrame(frameAsset)
    setPinnedEndFrame(undefined)
    setStage('flow')
    signalMode('frames2video')
  }

  const importForSlot = (slot: 'start' | 'end' | 'style') =>
    void command(async () => {
      const imported = await ipcApi.request('studio.import')
      if (!imported || imported.type !== 'image') return
      const i = project.nodes.length
      if (i < 128) {
        const nextNode = {
          ...makeStudioNode('asset', 40 + (i % 3) * 260, 40 + Math.floor(i / 3) * 180),
          asset: imported
        }
        change({ ...project, nodes: [...project.nodes, nextNode] })
      }
      if (slot === 'start') setPinnedStartFrame(imported)
      else if (slot === 'end') setPinnedEndFrame(imported)
      else setPinnedStyleRef(imported)
    })

  const setJobsRunning = useCallback(() => setJobs((state) => ({ ...state, running: true })), [])
  const { autoRunning, runAutoStoryboard, assembleStoryboard } = useStudioAutopilot({
    project,
    setProject,
    generation,
    scope,
    activeScope,
    revision,
    setRevision,
    setDirty,
    locked,
    busy,
    available,
    jobs,
    setJobsRunning,
    zh,
    command,
    report,
    onSelect: select,
    onSelectAsset: setSelectedAsset,
    onStage: setStage,
    onFocusStoryboard: setFocusStoryboard,
    onFilm: setFilm,
    onFilmTime: setFilmTime
  })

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
    setStage('scenebuilder')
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
            title={label('素材库 / Ingredients', 'Media & Ingredients')}
            aria-label={label('素材库 / Ingredients', 'Media & Ingredients')}
            aria-expanded={libraryOpen}
            onClick={() => setLibraryOpen(!libraryOpen)}>
            <PanelLeft size={15} aria-hidden />
          </Button>
          <div className="studio-stage-switch">
            <Button
              size="sm"
              variant="ghost"
              type="button"
              aria-pressed={stage === 'flow'}
              onClick={() => setStage('flow')}>
              <Sparkles size={14} aria-hidden />
              {label('创作台', 'Flow')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              type="button"
              aria-pressed={stage === 'scenebuilder'}
              onClick={() => setStage('scenebuilder')}>
              <Film size={14} aria-hidden />
              {label('剪辑成片', 'SceneBuilder')}
              {project.clips.length > 0 && <em className="studio-tab-count">{project.clips.length}</em>}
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
              <Waypoints size={14} aria-hidden />
              {label('节点图', 'Nodes')}
            </Button>
          </div>
        </div>
        <div className="studio-actions" role="group" aria-label={label('画布工具', 'Canvas tools')}>
          <span
            className="studio-save-status"
            title={dirty ? label('待保存', 'Unsaved') : label('已自动保存', 'Saved')}>
            <Check size={13} aria-hidden />
            {saving ? label('保存中…', 'Saving…') : dirty ? label('同步中…', 'Syncing…') : label('已保存', 'Saved')}
          </span>
          {stage === 'graph' && (
            <>
              <CanvasCopilot scope={scope} project={project} active={selection} zh={zh} change={change} />
              <Button
                className="studio-run"
                size="sm"
                type="button"
                disabled={locked || dirty || busy || !project.nodes.length}
                onClick={() => runNodes()}>
                <Play size={14} aria-hidden="true" />
                {label('运行全部节点', 'Run graph')}
              </Button>
            </>
          )}
          {(jobs.running || jobs.exporting) && (
            <Button
              variant="destructive"
              size="sm"
              type="button"
              onClick={() => void command(() => ipcApi.request('studio.pause'))}>
              <CirclePause size={14} aria-hidden="true" />
              {label('暂停全部', 'Pause all')}
            </Button>
          )}
          {item && (
            <Button
              size="icon-sm"
              variant="ghost"
              type="button"
              title={label('节点参数', 'Node inspector')}
              aria-label={label('节点参数', 'Node inspector')}
              aria-expanded={inspectorOpen}
              onClick={() => setInspectorOpen(!inspectorOpen)}>
              <PanelRight size={15} aria-hidden />
            </Button>
          )}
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
        data-inspecting={inspectorOpen && !!item}>
        {libraryOpen && (
          <StudioLibraryPanel
            project={project}
            libraryTab={libraryTab}
            setLibraryTab={setLibraryTab}
            library={library}
            assets={assets}
            activeAsset={asset}
            kind={kind}
            setKind={setKind}
            templates={templates}
            selection={selection}
            locked={locked}
            dirty={dirty}
            busy={busy}
            zh={zh}
            command={command}
            onImportMedia={importMedia}
            onAddNode={add}
            onChooseAsset={chooseAsset}
            onPinStartFrame={(entry) => {
              setPinnedStartFrame(entry)
              setStage('flow')
              signalMode('frames2video')
            }}
            onSelectNode={(id) => {
              select(id)
              setSelectedAsset(undefined)
              setStage('graph')
              setInspectorOpen(true)
            }}
          />
        )}
        <section className="studio-stage" aria-label={label('创作主舞台', 'Studio stage')}>
          {stage === 'flow' && (
            <FlowWorkspace
              project={project}
              scope={scope}
              assets={assets}
              results={jobs.nodes}
              disabled={locked || busy}
              running={jobs.running}
              autoRunning={autoRunning}
              ffmpegAvailable={available}
              ffmpegChecked={ffmpegChecked}
              pinnedStartFrame={pinnedStartFrame}
              pinnedEndFrame={pinnedEndFrame}
              pinnedStyleRef={pinnedStyleRef}
              modeSignal={modeSignal}
              onClearStartFrame={() => setPinnedStartFrame(undefined)}
              onClearEndFrame={() => setPinnedEndFrame(undefined)}
              onClearStyleRef={() => setPinnedStyleRef(undefined)}
              onPinStartFrame={setPinnedStartFrame}
              onPinEndFrame={setPinnedEndFrame}
              onPinStyleRef={setPinnedStyleRef}
              onImportForSlot={importForSlot}
              onExtendFromVideo={extendFromVideo}
              onFfmpegInstalled={() => setAvailable(true)}
              onAspectChange={(aspect) => change({ ...project, aspect })}
              onAutoRun={runAutoStoryboard}
              onBuildGraph={(next, novelId) => {
                change(next)
                select(undefined)
                setSelectedAsset(undefined)
                setStage('graph')
                setLibraryTab('nodes')
                setFocusStoryboard(novelId)
              }}
              onRunSingle={runFlowSingle}
              onSelectNode={(id) => {
                select(id)
                setInspectorOpen(true)
              }}
              onRegenerateNode={(nodeId) => runNodes([nodeId], nodeId)}
              onRetryFailed={(targetIds) => runNodes(targetIds, undefined, true)}
              onAssemblePreview={(novelId) =>
                assembleStoryboard(novelId, { autoPreview: available, autoExport: false, autoSubtitles: true }, true)
              }
              onAddClipsToTimeline={addStoryboardVideos}
              onOpenSceneBuilder={() => setStage('scenebuilder')}
            />
          )}

          <div className="studio-flow" hidden={stage !== 'graph'}>
            <ReactFlow<StudioFlowNode>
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
                {label(
                  '在「创作台」生成内容会自动构建节点图，也可从左侧素材库手动添加节点。',
                  'Create in Flow to auto-build nodes, or add nodes from the left panel.'
                )}
              </p>
            )}
          </div>

          {stage === 'scenebuilder' && (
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
                  <strong>{label('剪辑成片 · SceneBuilder', 'SceneBuilder')}</strong>
                  <p>
                    {label(
                      '先在「创作台」生成分镜或视频镜头，再在这里拼装时间线、配音、BGM、字幕并导出 MP4。',
                      'Generate shots or video clips in Flow first, then assemble, preview, and export your MP4 film here.'
                    )}
                  </p>
                  <div className="studio-viewfinder-actions">
                    <Button size="sm" type="button" variant="default" onClick={() => setStage('flow')}>
                      <Sparkles size={15} aria-hidden />
                      {label('返回创作台生成镜头', 'Back to Flow')}
                    </Button>
                    <Button size="sm" type="button" variant="outline" disabled={locked || busy} onClick={importMedia}>
                      <FolderInput size={15} aria-hidden />
                      {label('导入本地视频/图片', 'Import media')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {stage !== 'flow' && (
            <footer className="studio-view-status">
              <span>
                {stage === 'graph'
                  ? label('节点画布', 'Node graph')
                  : filmSource
                    ? label('时间线预览', 'Timeline preview')
                    : (asset?.name ?? label('剪辑成片', 'SceneBuilder'))}
              </span>
              {stage === 'scenebuilder' && <span>{project.aspect}</span>}
            </footer>
          )}
        </section>
        {inspectorOpen && item && (
          <aside className="studio-property-panel" aria-label={label('节点参数', 'Node settings')}>
            <header className="studio-panel-heading">
              <span>
                <SlidersHorizontal size={15} aria-hidden />
                {label('节点参数', 'Inspector')}
              </span>
            </header>
            <div className="studio-property-scroll">
              <StudioNodeInspector
                item={item}
                project={project}
                jobsNodes={jobs.nodes}
                storyMedia={storyMedia}
                models={models}
                localFlows={localFlows}
                setLocalFlows={setLocalFlows}
                locked={locked}
                busy={busy}
                dirty={dirty}
                zh={zh}
                change={change}
                replace={replace}
                command={command}
                report={report}
                onClose={() => {
                  select(undefined)
                  setInspectorOpen(false)
                }}
                onRunNodes={runNodes}
                onChooseAsset={chooseAsset}
              />
            </div>
          </aside>
        )}
      </div>
      {stage !== 'flow' && (
        <StudioTimeline
          scope={scope}
          project={project}
          change={change}
          zh={zh}
          defaultOpen={stage === 'scenebuilder'}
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
            setStage('scenebuilder')
          }}
          onError={report}
          onExport={() => void command(() => ipcApi.request('studio.export', { project, scope }))}
        />
      )}
    </section>
  )
}
