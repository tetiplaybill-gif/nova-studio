import { Background, Controls, ReactFlow, type Connection, type ReactFlowInstance } from '@xyflow/react'
import {
  CirclePause,
  Clapperboard,
  FolderInput,
  PanelLeft,
  PanelRight,
  Play,
  Save,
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
import { addScript, makeStudioNode, newStudio, orderGraph, outputType } from '@shared/utils/studioGraph'

import CanvasCopilot from './CanvasCopilot'
import DirectorBoard from './DirectorBoard'
import { FfmpegSetup } from './FfmpegSetup'
import StoryboardPanel from './StoryboardPanel'
import StudioLibraryPanel from './StudioLibraryPanel'
import { StudioFlowBlock, type StudioFlowNode } from './studioNodeCatalog'
import StudioNodeInspector from './StudioNodeInspector'
import StudioTimeline, { AssetPreview, readStudioVideoDuration, timelineKey } from './StudioTimeline'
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
      if (initialAutopilot) return 'storyboard'
      const search = window.location.hash.split('?')[1] ?? window.location.search.slice(1)
      return new URLSearchParams(search).get('autopilot') === '1' ? 'storyboard' : null
    })
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [libraryOpen, setLibraryOpen] = useState(!initialAutopilot)
  useEffect(() => {
    if (initialAutopilot) {
      setPanel('storyboard')
      setInspectorOpen(true)
      setLibraryOpen(false)
    }
  }, [initialAutopilot])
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
    setStage(asset ? 'preview' : 'graph')
    setLibraryTab(asset ? 'media' : 'nodes')
    if (asset) setLibraryOpen(true)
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
          <div className="studio-stage-switch">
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
                setLibraryOpen(true)
              }}>
              <Waypoints size={15} aria-hidden />
              {label('节点', 'Nodes')}
            </Button>
          </div>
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
          <Button
            variant="ghost"
            size="sm"
            type="button"
            onClick={() => {
              setPanel(scriptShown ? null : 'manual')
              if (!scriptShown) setInspectorOpen(true)
            }}
            aria-expanded={scriptShown}>
            {label('剧本与风格', 'Script & style')}
          </Button>
          <Button
            variant={storyboardShown ? 'secondary' : 'outline'}
            size="sm"
            type="button"
            aria-expanded={storyboardShown}
            onClick={() => {
              const nextOpen = !storyboardShown
              setPanel(nextOpen ? 'storyboard' : null)
              if (nextOpen) {
                setInspectorOpen(true)
                if (!assets.length && !project.nodes.length) setLibraryOpen(false)
              }
            }}>
            <Sparkles size={14} aria-hidden="true" />
            {storyLabel('title')}
          </Button>
          <Button variant="outline" size="sm" type="button" disabled={!dirty || locked} onClick={() => void save()}>
            <Save size={14} aria-hidden="true" />
            {saving ? label('保存中', 'Saving') : label('保存画布', 'Save canvas')}
          </Button>
          <Button
            className="studio-run"
            size="sm"
            type="button"
            disabled={locked || dirty || busy || !project.nodes.length}
            onClick={() => runNodes()}>
            <Play size={14} aria-hidden="true" />
            {label('运行画布', 'Run canvas')}
          </Button>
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
            onSelectNode={(id) => {
              select(id)
              setSelectedAsset(undefined)
              setStage('graph')
              setInspectorOpen(true)
            }}
          />
        )}
        <section className="studio-stage" aria-label={t('common.preview')}>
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
                      '粘贴一段小说或故事，AI 自动完成分镜拆解、出图、配音、配乐、字幕与 MP4 动画成片。',
                      'Paste a story and let AI handle storyboarding, visuals, narration, BGM, captions, and MP4 rendering.'
                    )}
                  </p>
                  <div className="studio-viewfinder-steps" aria-hidden="true">
                    <span>{label('1. 小说分镜', '1. Storyboard')}</span>
                    <span>{label('2. 首帧出图', '2. Keyframes')}</span>
                    <span>{label('3. 配音 + BGM', '3. Voice & BGM')}</span>
                    <span>{label('4. 动画成片', '4. Animation')}</span>
                  </div>
                  <div className="studio-viewfinder-actions">
                    <Button
                      size="sm"
                      type="button"
                      variant="default"
                      disabled={locked || busy}
                      onClick={() => {
                        setPanel('storyboard')
                        setInspectorOpen(true)
                        if (!assets.length && !project.nodes.length) setLibraryOpen(false)
                      }}>
                      <Sparkles size={15} aria-hidden />
                      {label('一键全自动创作', 'Start AI Autopilot')}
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
                    autoRunning={autoRunning}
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
                    onClose={() => select(undefined)}
                    onRunNodes={runNodes}
                    onChooseAsset={chooseAsset}
                  />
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
        defaultOpen={!initialAutopilot}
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
