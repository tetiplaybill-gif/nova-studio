import {
  ArrowRight,
  Camera,
  Clapperboard,
  Copy,
  Expand,
  Film,
  FolderInput,
  Image as ImageIcon,
  Layers,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  StepForward,
  Video,
  Wand2,
  X
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { novaErrorText, useNovaCatalog } from '@renderer/hooks/useNovaMedia'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { NOVA_DEFAULT_MODEL_ID, NOVA_PROVIDER_ID } from '@shared/data/presets/nova'
import type {
  NovelSource,
  StoryboardPlan,
  StudioAsset,
  StudioNodeState,
  StudioProject
} from '@shared/ipc/schemas/studioCanvas'
import { supportsNovaMediaType } from '@shared/types/workstationDefaults'
import { videoEstimateUsd } from '@shared/utils/novaVideo'
import {
  addStoryboard,
  estimateNarrationSeconds,
  pickShotDuration,
  STUDIO_STYLE_PRESETS,
  storyboardParagraphs
} from '@shared/utils/studioGraph'

import { CAMERA_PHRASES, type CameraMove, modelsForMode } from '../video/videoDraft'
import DirectorBoard from './DirectorBoard'
import { FfmpegSetup } from './FfmpegSetup'
import type { AutoRunOptions } from './StoryboardPanel'
import { AssetPreview } from './StudioTimeline'

export type FlowMode = 'story' | 'text2video' | 'frames2video' | 'ingredients2video' | 'image'

export interface FlowSingleRequest {
  mode: 'text2video' | 'frames2video' | 'ingredients2video' | 'image'
  prompt: string
  aspect: StudioProject['aspect']
  modelId: string
  duration: number
  startFrame?: StudioAsset
  endFrame?: StudioAsset
  styleRef?: StudioAsset
}

interface Props {
  project: StudioProject
  scope: string
  assets: StudioAsset[]
  results: StudioNodeState[]
  disabled: boolean
  running: boolean
  autoRunning: boolean
  ffmpegAvailable: boolean
  ffmpegChecked: boolean
  pinnedStartFrame?: StudioAsset
  pinnedEndFrame?: StudioAsset
  pinnedStyleRef?: StudioAsset
  modeSignal?: { mode: FlowMode; seq: number }
  onClearStartFrame: () => void
  onClearEndFrame: () => void
  onClearStyleRef: () => void
  onPinStartFrame: (asset: StudioAsset) => void
  onPinEndFrame: (asset: StudioAsset) => void
  onPinStyleRef: (asset: StudioAsset) => void
  onImportForSlot: (slot: 'start' | 'end' | 'style') => void
  onExtendFromVideo: (asset: StudioAsset) => Promise<void>
  onFfmpegInstalled: () => void
  onAspectChange: (aspect: StudioProject['aspect']) => void
  onAutoRun: (project: StudioProject, novelId: string, targets: string[], options: AutoRunOptions) => Promise<void>
  onBuildGraph: (project: StudioProject, novelId: string) => void
  onRunSingle: (req: FlowSingleRequest) => Promise<void>
  onSelectNode: (id: string) => void
  onRegenerateNode: (nodeId: string) => void
  onRetryFailed: (targetIds: string[]) => void
  onAssemblePreview: (novelId: string) => void
  onAddClipsToTimeline: (assets: StudioAsset[]) => void
  onOpenSceneBuilder: () => void
}

const CAMERA_OPTIONS: ReadonlyArray<{ id: CameraMove; zh: string; en: string }> = [
  { id: 'push_in', zh: '缓慢推镜', en: 'Dolly In' },
  { id: 'pull_out', zh: '缓慢拉镜', en: 'Dolly Out' },
  { id: 'pan_left', zh: '平滑左移', en: 'Pan Left' },
  { id: 'pan_right', zh: '平滑右移', en: 'Pan Right' },
  { id: 'tilt_up', zh: '缓慢上摇', en: 'Tilt Up' },
  { id: 'orbit', zh: '环绕镜头', en: 'Orbit' },
  { id: 'tracking', zh: '跟拍主体', en: 'Tracking' },
  { id: 'crane_up', zh: '摇臂升起', en: 'Crane Up' },
  { id: 'drone', zh: '航拍俯瞰', en: 'Aerial Drone' },
  { id: 'handheld', zh: '手持纪实', en: 'Handheld' },
  { id: 'static', zh: '固定机位', en: 'Static' }
]

const STARTER_PRESETS = [
  {
    mode: 'story' as FlowMode,
    styleId: 'cinematic',
    aspect: '16:9' as StudioProject['aspect'],
    zhTitle: '电影短片 · 故事成片',
    enTitle: 'Cinematic Short · Story to Film',
    zhDesc: '自动拆解分镜、锁定角色、出图配音配乐并合成成片',
    enDesc: 'Auto storyboard, consistent cast, keyframes, voice, BGM & film',
    zhPrompt:
      '雨夜的霓虹街头，撑着红伞的少女在便利店门口停下脚步。她透过蒙着水雾的玻璃窗，看见柜台上摆着一张泛黄的旧合影，转身推门走进温暖的灯光里。',
    enPrompt:
      'On a rainy neon street at night, a girl with a red umbrella stops outside a quiet convenience store. Through the misty window she spots a faded photograph on the counter and pushes open the warm door.'
  },
  {
    mode: 'text2video' as FlowMode,
    styleId: 'ink',
    aspect: '16:9' as StudioProject['aspect'],
    zhTitle: '单镜大片 · 文生视频',
    enTitle: 'Single Shot · Text to Video',
    zhDesc: '一句画面描述 + 运镜控制直接生成电影动态镜头',
    enDesc: 'Turn one vivid shot description + camera control into video',
    zhPrompt:
      '清晨薄雾缭绕的中式庭院，镜头贴着湿润的青石板缓缓向前推进，屋檐下的铜铃在微风中轻轻晃动，金色晨光穿过竹叶洒下斑驳光影。',
    enPrompt:
      'A misty Chinese courtyard at dawn; the camera glides low across wet stone tiles toward a bronze wind chime swaying gently beneath tiled eaves as golden morning light filters through bamboo.'
  },
  {
    mode: 'image' as FlowMode,
    styleId: '3d',
    aspect: '9:16' as StudioProject['aspect'],
    zhTitle: '角色参考图 · 首帧锁定',
    enTitle: 'Character Ingredient · Keyframe',
    zhDesc: '先生成主角或场景参考图，再一键「设为首帧」或「素材生视频」',
    enDesc: 'Generate a consistent character/scene frame, then animate it',
    zhPrompt:
      '一只背着复古探险背包的橘色柴犬站在星空列车窗边向外张望，皮克斯质感 3D 渲染，暖色车厢灯光与窗外发光的蓝色云海形成柔和对比。',
    enPrompt:
      'A Shiba Inu wearing a vintage explorer backpack looking out the window of a starlight train, stylized 3D animation lighting, warm cabin glow against luminous blue clouds outside.'
  }
]

function shortModelName(name: string | undefined): string {
  if (!name) return ''
  const afterColon = name.includes(':') ? name.split(':').slice(1).join(':').trim() : name
  return afterColon.length > 20 ? afterColon.slice(0, 19) + '…' : afterColon
}

export default function FlowWorkspace({
  project,
  scope,
  assets,
  results,
  disabled,
  running,
  autoRunning,
  ffmpegAvailable,
  ffmpegChecked,
  pinnedStartFrame,
  pinnedEndFrame,
  pinnedStyleRef,
  modeSignal,
  onClearStartFrame,
  onClearEndFrame,
  onClearStyleRef,
  onPinStartFrame,
  onPinEndFrame,
  onPinStyleRef,
  onImportForSlot,
  onExtendFromVideo,
  onFfmpegInstalled,
  onAspectChange,
  onAutoRun,
  onBuildGraph,
  onRunSingle,
  onSelectNode,
  onRegenerateNode,
  onRetryFailed,
  onAssemblePreview,
  onAddClipsToTimeline,
  onOpenSceneBuilder
}: Props) {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [flowMode, setFlowMode] = useState<FlowMode>('story')
  const [prompt, setPrompt] = useState('')
  const [split, setSplit] = useState<NovelSource['split']>('auto')
  const [shotCount, setShotCount] = useState(4)
  const [stylePresetId, setStylePresetId] = useState('')
  const [cameraMove, setCameraMove] = useState<CameraMove | ''>('')
  const [lockCharacters, setLockCharacters] = useState(true)
  const [autoSubtitles, setAutoSubtitles] = useState(true)
  const [reviewBeforeRun, setReviewBeforeRun] = useState(true)
  const [textModel, setTextModel] = useState('')
  const [imageModel, setImageModel] = useState('')
  const [videoModel, setVideoModel] = useState('')
  const [speechModel, setSpeechModel] = useState('')
  const [voice, setVoice] = useState('')
  const [includeSpeech, setIncludeSpeech] = useState(true)
  const [musicModel, setMusicModel] = useState('')
  const [musicPrompt, setMusicPrompt] = useState('')
  const [includeMusic, setIncludeMusic] = useState(true)
  const [autoPreview, setAutoPreview] = useState(true)
  const [autoExport, setAutoExport] = useState(false)
  const [selectedDuration, setSelectedDuration] = useState<number>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [framePicker, setFramePicker] = useState<'start' | 'end' | 'style' | null>(null)
  const [lightbox, setLightbox] = useState<{ asset: StudioAsset; prompt: string; title: string } | null>(null)
  const [draft, setDraft] = useState<{ source: NovelSource; plan: StoryboardPlan }>()
  const [pending, setPending] = useState(false)
  const [enhancing, setEnhancing] = useState(false)
  const [extending, setExtending] = useState(false)
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [error, setError] = useState('')
  const latch = useRef(false)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const lastModeSignal = useRef(0)

  // Only switch mode when an explicit external pin/extend action fires (never trap manual tab clicks).
  useEffect(() => {
    if (modeSignal && modeSignal.seq !== lastModeSignal.current) {
      lastModeSignal.current = modeSignal.seq
      setFlowMode(modeSignal.mode)
      setError('')
      composerRef.current?.focus()
    }
  }, [modeSignal])

  const {
    models,
    loading,
    error: catalogError,
    refresh
  } = useNovaCatalog(
    (model) =>
      supportsNovaMediaType(model, 'chat') ||
      supportsNovaMediaType(model, 'image') ||
      supportsNovaMediaType(model, 'video') ||
      supportsNovaMediaType(model, 'speech') ||
      (!!model.outputModalities?.includes('audio') && model.id.startsWith('google/lyria-'))
  )

  const chat = models.filter(
    (model) =>
      supportsNovaMediaType(model, 'chat') &&
      model.inputModalities.includes('text') &&
      model.pricing.prompt !== undefined &&
      model.pricing.completion !== undefined
  )
  const textId =
    chat.find((model) => model.id === textModel)?.id ??
    chat.find((model) => model.id === NOVA_DEFAULT_MODEL_ID)?.id ??
    chat[0]?.id ??
    ''

  const allImageChoices = models.filter(
    (model) =>
      supportsNovaMediaType(model, 'image') &&
      model.inputModalities.includes('text') &&
      (model.pricing.image > 0 || model.pricing.image_output > 0)
  )
  const needsImageInput = flowMode === 'image' && !!pinnedStyleRef
  const imageChoices = needsImageInput
    ? allImageChoices.filter((model) => model.inputModalities.includes('image'))
    : allImageChoices
  const imageId = imageChoices.find((model) => model.id === imageModel)?.id ?? imageChoices[0]?.id ?? ''

  const speechModels = models.filter((model) => supportsNovaMediaType(model, 'speech'))
  const speech = speechModels.find((model) => model.id === speechModel) ?? speechModels[0]
  const voiceChoices = speech?.voices ?? []
  const voiceId = voiceChoices.includes(voice) ? voice : (voiceChoices[0] ?? '')
  const useSpeech = includeSpeech && !!speech?.id
  const musicModels = models.filter(
    (model) => !!model.outputModalities?.includes('audio') && model.id.startsWith('google/lyria-')
  )
  const music = musicModels.find((model) => model.id === musicModel) ?? musicModels[0]
  const useMusic = includeMusic && !!music?.id

  const videoTypeMode = flowMode === 'text2video' ? 'text' : flowMode === 'ingredients2video' ? 'references' : 'frames'
  const allVideos = models.filter((model) => supportsNovaMediaType(model, 'video'))
  const videoChoices = modelsForMode(allVideos, videoTypeMode).filter((model) => {
    const caps = model.video
    if (!caps?.durations.some((seconds) => videoEstimateUsd(caps.skus, { seconds, count: 1 }) !== null)) return false
    if (flowMode === 'ingredients2video' && !model.inputModalities.includes('image')) return false
    return model.inputModalities.includes('text')
  })
  const preferredLastFrameVideo =
    flowMode === 'frames2video' && pinnedEndFrame
      ? (videoChoices.find((m) => m.id === videoModel && m.video?.frames.includes('last_frame')) ??
        videoChoices.find((m) => m.video?.frames.includes('last_frame')))
      : undefined
  const video = preferredLastFrameVideo ?? videoChoices.find((model) => model.id === videoModel) ?? videoChoices[0]
  const supportsLastFrame = !!video?.video?.frames.includes('last_frame')
  const supportedDurations =
    video?.video?.durations.filter((seconds) => videoEstimateUsd(video.video!.skus, { seconds, count: 1 }) !== null) ??
    []
  const duration =
    selectedDuration && supportedDurations.includes(selectedDuration) ? selectedDuration : (supportedDurations[0] ?? 5)

  const nodesPerShot = useSpeech ? 4 : 3
  const edgesPerShot = 4 + (useSpeech ? 1 : 0)
  const extraNodes = 1 + (useMusic ? 1 : 0)
  const extraEdges = useMusic ? 1 : 0
  const maxShotsAllowed = Math.max(
    0,
    Math.min(
      12,
      Math.floor((128 - extraNodes - project.nodes.length) / nodesPerShot),
      Math.floor((512 - extraEdges - project.edges.length) / edgesPerShot)
    )
  )

  const ready = !disabled && !pending && !running && !extending
  const expectedShots = split === 'paragraph' ? storyboardParagraphs(prompt).length : shotCount
  const storyFits = expectedShots > 0 && expectedShots <= maxShotsAllowed

  const imageAssets = assets.filter((entry) => entry.type === 'image')
  const novels = project.nodes.filter((node) => node.kind === 'novel')
  const shotIds = new Set(project.nodes.filter((n) => n.kind === 'shot').map((n) => n.id))
  const storyboardOwned = new Set(
    project.edges
      .filter((edge) => shotIds.has(edge.source) || novels.some((n) => n.id === edge.source))
      .map((edge) => edge.target)
  )
  const stateById = new Map(results.map((entry) => [entry.id, entry]))
  const standaloneNodes = project.nodes
    .filter((node) => (node.kind === 'image' || node.kind === 'video') && !storyboardOwned.has(node.id))
    .toReversed()
  const onTimelineKeys = new Set(project.clips.map((clip) => clip.asset.key))

  function formatError(reason: unknown): string {
    const raw = reason instanceof Error ? reason.message : String(reason)
    if (!zh) return raw
    if (/safety filter|content_filter/i.test(raw))
      return '当前内容触发了模型安全审核，请调整描述或点击下方「模型」切换其他模型。'
    if (/token limit/i.test(raw)) return '分镜输出达到长度上限，请适当减少分镜数或切换更精简的文本模型。'
    if (/Storyboard response incomplete/i.test(raw)) return '模型未完整返回分镜结果，请重试或切换其他文本模型。'
    if (/valid storyboard/i.test(raw)) return '模型返回的分镜格式不完整，请重试或切换其他文本模型。'
    if (/Model cannot accept style images/i.test(raw))
      return '所选模型不支持参考图输入，请在「模型」中选择支持图生图/参考图的模型。'
    if (/Last frame unsupported/i.test(raw))
      return '当前视频模型仅支持首帧，请移除尾帧图或在「模型」中切换支持首尾帧的视频模型。'
    if (/Server Error|unavailable|500|502|503/i.test(raw)) return '服务暂时异常，请稍后重试或切换其他模型。'
    if (/offline|network|fetch/i.test(raw)) return '网络连接异常，请检查网络后重试。'
    return raw
  }

  async function enhanceCurrentPrompt() {
    if (!ready || enhancing || !prompt.trim()) return
    setEnhancing(true)
    setError('')
    try {
      const res = await ipcApi.request('nova.media.enhance_prompt', {
        prompt: prompt.trim(),
        kind: 'video'
      })
      if (!res.ok) {
        setError(novaErrorText(t, res))
        return
      }
      setPrompt(res.data)
      composerRef.current?.focus()
    } catch (reason) {
      setError(formatError(reason))
    } finally {
      setEnhancing(false)
    }
  }

  async function handleExtendVideo(asset: StudioAsset) {
    if (extending || disabled) return
    setExtending(true)
    setError('')
    try {
      await onExtendFromVideo(asset)
      setLightbox(null)
    } catch (reason) {
      setError(formatError(reason))
    } finally {
      setExtending(false)
    }
  }

  function buildAutopilotGraph(source: NovelSource, plan: StoryboardPlan) {
    const stylePreset = STUDIO_STYLE_PRESETS.find((p) => p.id === stylePresetId)
    const chosenImageModel = allImageChoices.find((m) => m.id === imageId)
    const imageSupportsReference = !!chosenImageModel?.inputModalities.includes('image')
    const shotDurations = useSpeech
      ? plan.shots.map((shot) =>
          pickShotDuration(
            estimateNarrationSeconds(shot.narration?.trim() || shot.summary),
            supportedDurations.length ? supportedDurations : [duration],
            duration
          )
        )
      : undefined
    const built = addStoryboard(project, source, plan, {
      image: imageId,
      video: video?.id ?? '',
      duration,
      mode: 'frames',
      speech: useSpeech ? speech.id : undefined,
      voice: useSpeech ? voiceId : undefined,
      music: useMusic ? music.id : undefined,
      musicPrompt: useMusic ? musicPrompt.trim() || stylePreset?.bgmPrompt : undefined,
      stylePrefix: stylePreset?.stylePrompt,
      lockCharacters,
      imageSupportsReference,
      shotDurations
    })
    const next: StudioProject = { ...built, aspect: project.aspect }
    const added = next.nodes.slice(project.nodes.length)
    const novelId = added[0].id
    const targets = added
      .filter(
        (node) => node.kind === 'image' || node.kind === 'video' || node.kind === 'speech' || node.kind === 'music'
      )
      .map((node) => node.id)
    return { next, novelId, targets }
  }

  async function launchDraftAutopilot(source: NovelSource, plan: StoryboardPlan) {
    if (!imageId || !video?.id) return
    const { next, novelId, targets } = buildAutopilotGraph(source, plan)
    setDraft(undefined)
    await onAutoRun(next, novelId, targets, {
      autoPreview: ffmpegAvailable && autoPreview,
      autoExport: ffmpegAvailable && autoExport,
      autoSubtitles
    })
  }

  async function submitComposer() {
    if (!ready || latch.current || !prompt.trim()) return
    const stylePreset = STUDIO_STYLE_PRESETS.find((p) => p.id === stylePresetId)
    const cameraLine = cameraMove && flowMode !== 'image' && flowMode !== 'story' ? CAMERA_PHRASES[cameraMove] : ''
    const styledPrompt = [prompt.trim(), stylePreset?.stylePrompt, cameraLine].filter(Boolean).join('\n')

    if (flowMode === 'story') {
      if (!storyFits || !textId) return
      latch.current = true
      setPending(true)
      setError('')
      setDraft(undefined)
      setSettingsOpen(false)
      const source: NovelSource = { text: prompt.trim(), split, maxShots: expectedShots }
      try {
        const plan = await ipcApi.request('studio.storyboard', {
          scope,
          source,
          model: textId,
          language: zh ? 'zh' : 'en'
        })
        if (!plan) return
        if (reviewBeforeRun || !imageId || !video?.id) {
          setDraft({ source, plan })
          return
        }
        await launchDraftAutopilot(source, plan)
      } catch (reason) {
        setError(formatError(reason))
      } finally {
        latch.current = false
        setPending(false)
      }
      return
    }

    if (flowMode === 'frames2video' && !pinnedStartFrame) {
      setError(zh ? '首尾帧生视频需要先选择或上传一张首帧图。' : 'Pick or upload a start frame image first.')
      return
    }
    if (flowMode === 'ingredients2video' && !pinnedStyleRef) {
      setError(
        zh
          ? '素材生视频需要先选择或上传一张角色/物品/场景参考图。'
          : 'Pick or upload an ingredient reference image first.'
      )
      return
    }
    const chosenModel = flowMode === 'image' ? imageId : (video?.id ?? '')
    if (!chosenModel) {
      setError(
        needsImageInput
          ? zh
            ? '当前账号没有支持参考图输入的图片模型，请清除参考图或检查密钥模型权限。'
            : 'No image model supports reference images. Clear the reference or check key permissions.'
          : zh
            ? '当前账号暂无可用模型，请检查模型目录或密钥权限。'
            : 'No available model for this mode.'
      )
      return
    }

    latch.current = true
    setPending(true)
    setError('')
    setSettingsOpen(false)
    try {
      await onRunSingle({
        mode: flowMode,
        prompt: styledPrompt,
        aspect: project.aspect,
        modelId: chosenModel,
        duration,
        startFrame: flowMode === 'frames2video' ? pinnedStartFrame : undefined,
        endFrame: flowMode === 'frames2video' && supportsLastFrame ? pinnedEndFrame : undefined,
        styleRef: flowMode === 'image' || flowMode === 'ingredients2video' ? pinnedStyleRef : undefined
      })
    } catch (reason) {
      setError(formatError(reason))
    } finally {
      latch.current = false
      setPending(false)
    }
  }

  function updateDraftShot(index: number, patch: Partial<StoryboardPlan['shots'][number]>) {
    setDraft((current) =>
      current
        ? {
            ...current,
            plan: {
              ...current.plan,
              shots: current.plan.shots.map((shot, i) => (i === index ? { ...shot, ...patch } : shot))
            }
          }
        : current
    )
  }

  const hasContent = !!draft || novels.length > 0 || standaloneNodes.length > 0

  const activeModelName =
    flowMode === 'story'
      ? shortModelName(chat.find((m) => m.id === textId)?.name)
      : flowMode === 'image'
        ? shortModelName(imageChoices.find((m) => m.id === imageId)?.name)
        : shortModelName(video?.name)

  const submitDisabled =
    !ready ||
    !prompt.trim() ||
    (flowMode === 'story' && (!storyFits || !textId)) ||
    (flowMode === 'frames2video' && (!pinnedStartFrame || !video?.id)) ||
    (flowMode === 'ingredients2video' && (!pinnedStyleRef || !video?.id)) ||
    (flowMode === 'text2video' && !video?.id) ||
    (flowMode === 'image' && !imageId)

  const submitLabel = pending
    ? zh
      ? '处理中…'
      : 'Working…'
    : flowMode === 'story'
      ? reviewBeforeRun
        ? zh
          ? '拆解分镜'
          : 'Plan Shots'
        : zh
          ? '一键成片'
          : 'Auto Film'
      : flowMode === 'image'
        ? zh
          ? '生成参考图'
          : 'Generate Image'
        : zh
          ? '生成视频'
          : 'Generate Video'

  const placeholder =
    flowMode === 'story'
      ? zh
        ? '粘贴一段小说、剧本或故事创意…（按 ⌘+Enter 拆解分镜并生成全自动动画短片）'
        : 'Paste a story or script… (Cmd/Ctrl+Enter to plan shots & generate film)'
      : flowMode === 'text2video'
        ? zh
          ? '描述一个电影镜头：主体、动作、景别、光影与氛围（右侧可选运镜或点「AI 扩写」）…'
          : 'Describe one cinematic shot: subject, action, lighting & mood…'
        : flowMode === 'frames2video'
          ? zh
            ? '描述从首帧开始发生的动态与运镜（如：镜头缓慢推近，风吹起发丝与窗帘）…'
            : 'Describe the motion and camera movement starting from the start frame…'
          : flowMode === 'ingredients2video'
            ? zh
              ? '描述固定参考素材（角色/商品/场景）在新环境中的动作与剧情…'
              : 'Describe your pinned character/object/scene ingredient acting in a new scene…'
            : zh
              ? '描述要生成的角色或场景参考图（生成后可一键「设为首帧」或「素材生视频」）…'
              : 'Describe a character or scene keyframe image (pin it as a frame or ingredient once generated)…'

  return (
    <div className="flow-workspace">
      <div className="flow-canvas-scroll">
        {catalogError && (
          <div className="flow-banner">
            <span>{novaErrorText(t, catalogError)}</span>
            {catalogError.error === 'no_key' ? (
              <Button
                size="sm"
                variant="default"
                type="button"
                onClick={() => openSettingsTab(`/settings/provider?id=${NOVA_PROVIDER_ID}`)}>
                {t('settings.provider.nova.sign_in')}
              </Button>
            ) : (
              <Button size="sm" variant="outline" type="button" disabled={loading} onClick={() => void refresh()}>
                {t('common.retry')}
              </Button>
            )}
          </div>
        )}

        {draft && (
          <section className="flow-draft-stage" aria-label={zh ? '分镜确认台' : 'Storyboard Review'}>
            <header className="flow-draft-header">
              <div>
                <span className="flow-pill-badge">{zh ? '待确认分镜' : 'Storyboard Draft'}</span>
                <h3>
                  {draft.plan.title} · {draft.plan.shots.length} {zh ? '个镜头' : 'shots'}
                </h3>
                {draft.plan.castBible && (
                  <p className="flow-draft-cast">
                    <strong>{zh ? '角色与画风锁定：' : 'Cast & style lock: '}</strong>
                    {draft.plan.castBible}
                  </p>
                )}
              </div>
              <div className="flow-draft-actions">
                <Button
                  size="sm"
                  type="button"
                  variant="default"
                  disabled={!ready || draft.plan.shots.length > maxShotsAllowed || !imageId || !video?.id}
                  onClick={() => {
                    if (latch.current) return
                    latch.current = true
                    setPending(true)
                    setError('')
                    void launchDraftAutopilot(draft.source, draft.plan)
                      .catch((reason) => setError(formatError(reason)))
                      .finally(() => {
                        latch.current = false
                        setPending(false)
                      })
                  }}>
                  <Sparkles size={14} aria-hidden />
                  {zh ? '确认分镜 · 开始全自动生成' : 'Confirm & Run Autopilot'}
                </Button>
                <Button
                  size="sm"
                  type="button"
                  variant="outline"
                  disabled={!ready || draft.plan.shots.length > maxShotsAllowed}
                  onClick={() => {
                    try {
                      const built = buildAutopilotGraph(draft.source, draft.plan)
                      onBuildGraph(built.next, built.novelId)
                      setDraft(undefined)
                      setError('')
                    } catch (reason) {
                      setError(formatError(reason))
                    }
                  }}>
                  {zh ? '仅生成节点图' : 'Build Nodes Only'}
                </Button>
                <Button size="sm" type="button" variant="ghost" onClick={() => setDraft(undefined)}>
                  {zh ? '关闭草稿' : 'Dismiss'}
                </Button>
              </div>
            </header>

            <div className="flow-draft-grid">
              {draft.plan.shots.map((shot, index) => (
                <article className="flow-draft-card" key={index}>
                  <header className="flow-draft-card-head">
                    <span className="studio-shot-num">{zh ? `镜头 ${index + 1}` : `Shot ${index + 1}`}</span>
                    <span className="flow-draft-camera">{shot.camera}</span>
                  </header>
                  <p className="flow-draft-summary">{shot.summary}</p>
                  <label className="flow-field">
                    <span>{zh ? '配音 / 字幕台词' : 'Narration / Subtitles'}</span>
                    <input
                      type="text"
                      disabled={!ready}
                      maxLength={300}
                      value={shot.narration ?? shot.summary}
                      onChange={(event) => updateDraftShot(index, { narration: event.target.value })}
                    />
                  </label>
                  <label className="flow-field">
                    <span>{zh ? '首帧出图提示词' : 'Keyframe Image Prompt'}</span>
                    <textarea
                      rows={2}
                      disabled={!ready}
                      maxLength={1200}
                      value={shot.imagePrompt}
                      onChange={(event) => updateDraftShot(index, { imagePrompt: event.target.value })}
                    />
                  </label>
                  <label className="flow-field">
                    <span>{zh ? '动画动态提示词' : 'Motion Video Prompt'}</span>
                    <textarea
                      rows={2}
                      disabled={!ready}
                      maxLength={1200}
                      value={shot.videoPrompt}
                      onChange={(event) => updateDraftShot(index, { videoPrompt: event.target.value })}
                    />
                  </label>
                </article>
              ))}
            </div>
          </section>
        )}

        {novels.length > 0 && (
          <DirectorBoard
            project={project}
            results={results}
            zh={zh}
            disabled={disabled || pending || extending}
            running={running || autoRunning}
            onSelectNode={onSelectNode}
            onRegenerate={onRegenerateNode}
            onRetryFailed={onRetryFailed}
            onAssemblePreview={onAssemblePreview}
            onUseAsStartFrame={(asset) => {
              onPinStartFrame(asset)
              setFlowMode('frames2video')
              composerRef.current?.focus()
            }}
            onExtendFromVideo={(asset) => void handleExtendVideo(asset)}
            onOpenAutopilot={() => {
              setFlowMode('story')
              composerRef.current?.focus()
            }}
          />
        )}

        {standaloneNodes.length > 0 && (
          <section className="flow-clips-section" aria-label={zh ? '单镜作品与参考素材' : 'Generated Clips & Frames'}>
            <header className="flow-section-head">
              <div>
                <strong>{zh ? '单镜作品与参考素材 (Ingredients & Clips)' : 'Generated Clips & Ingredients'}</strong>
                <span>
                  {standaloneNodes.length} {zh ? '项' : 'items'}
                </span>
              </div>
              {project.clips.length > 0 && (
                <Button size="sm" variant="outline" type="button" onClick={onOpenSceneBuilder}>
                  <Film size={14} aria-hidden />
                  {zh ? `去剪辑成片 (${project.clips.length})` : `Open SceneBuilder (${project.clips.length})`}
                </Button>
              )}
            </header>
            <div className="studio-director-grid">
              {standaloneNodes.map((node) => {
                const state = stateById.get(node.id)
                const produced = state?.asset ?? node.asset
                const isVideo = node.kind === 'video'
                const inTimeline = produced ? onTimelineKeys.has(produced.key) : false
                const badgeTitle = isVideo
                  ? node.videoMode === 'frames'
                    ? zh
                      ? '首尾帧视频'
                      : 'Frames Video'
                    : node.videoMode === 'text'
                      ? zh
                        ? '文生视频'
                        : 'Text Video'
                      : zh
                        ? '素材生视频'
                        : 'Ingredients Video'
                  : zh
                    ? '参考素材 / 首帧'
                    : 'Ingredient Frame'
                return (
                  <article className="studio-shot-card" key={node.id}>
                    <div className="studio-shot-card-head">
                      <span className="studio-shot-num">{badgeTitle}</span>
                      <span className="studio-shot-status" data-status={state?.state}>
                        {!state
                          ? zh
                            ? '待生成'
                            : 'Pending'
                          : state.state === 'done' || state.state === 'cached'
                            ? zh
                              ? '已完成'
                              : 'Ready'
                            : state.state === 'failed'
                              ? zh
                                ? '失败'
                                : 'Failed'
                              : zh
                                ? '生成中…'
                                : 'Generating…'}
                      </span>
                    </div>
                    <p className="studio-shot-narration">{node.text}</p>
                    <div className="studio-shot-media flow-media-clickable" data-aspect={project.aspect}>
                      {produced ? (
                        <>
                          <AssetPreview asset={produced} />
                          <button
                            type="button"
                            className="flow-media-expand"
                            title={zh ? '大图预览' : 'Expand preview'}
                            aria-label={zh ? '大图预览' : 'Expand preview'}
                            onClick={() => setLightbox({ asset: produced, prompt: node.text, title: badgeTitle })}>
                            <Expand size={13} />
                          </button>
                        </>
                      ) : (
                        <div className="studio-shot-placeholder">
                          {isVideo ? <Video size={18} aria-hidden /> : <ImageIcon size={18} aria-hidden />}
                          <span>
                            {state?.state === 'failed' ? (zh ? '生成失败' : 'Failed') : zh ? '生成中…' : 'Working…'}
                          </span>
                        </div>
                      )}
                    </div>
                    {state?.state === 'failed' && state.message && (
                      <p className="studio-shot-error" role="alert">
                        {state.message}
                      </p>
                    )}
                    <div className="studio-shot-actions">
                      {produced?.type === 'image' && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              onPinStartFrame(produced)
                              setFlowMode('frames2video')
                              composerRef.current?.focus()
                            }}>
                            <Video size={12} aria-hidden />
                            {zh ? '设为首帧' : 'Start Frame'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onPinStyleRef(produced)
                              setFlowMode('ingredients2video')
                              composerRef.current?.focus()
                            }}>
                            <Layers size={12} aria-hidden />
                            {zh ? '素材生视频' : 'Ingredient → Video'}
                          </button>
                        </>
                      )}
                      {produced?.type === 'video' && (
                        <>
                          <button
                            type="button"
                            disabled={disabled || extending}
                            onClick={() => void handleExtendVideo(produced)}
                            title={
                              zh ? '提取此视频最后一帧作为下镜首帧无缝续拍' : 'Capture last frame to continue shot'
                            }>
                            <StepForward size={12} aria-hidden />
                            {extending ? (zh ? '提取中…' : 'Capturing…') : zh ? '尾帧续拍' : 'Extend'}
                          </button>
                          <button
                            type="button"
                            disabled={disabled || inTimeline}
                            onClick={() => onAddClipsToTimeline([produced])}>
                            <Plus size={12} aria-hidden />
                            {inTimeline
                              ? zh
                                ? '已在剪辑轨'
                                : 'In Timeline'
                              : zh
                                ? '加入剪辑轨'
                                : 'Add to SceneBuilder'}
                          </button>
                        </>
                      )}
                      <button type="button" disabled={disabled || running} onClick={() => onRegenerateNode(node.id)}>
                        <RefreshCw size={12} aria-hidden />
                        {zh ? '重绘' : 'Redo'}
                      </button>
                      <button type="button" disabled={disabled} onClick={() => onSelectNode(node.id)}>
                        {zh ? '调参' : 'Edit'}
                      </button>
                    </div>
                  </article>
                )
              })}
            </div>
          </section>
        )}

        {!hasContent && (
          <div className="flow-welcome">
            <div className="flow-welcome-hero">
              <div className="flow-welcome-icon">
                <Clapperboard size={26} strokeWidth={1.6} aria-hidden />
              </div>
              <h2>{zh ? '从一句话开始拍你的 AI 短片' : 'Direct Your AI Film from One Prompt'}</h2>
              <p>
                {zh
                  ? '对标 Google Flow 工作流：故事全自动成片 · 文生视频 · 首尾帧控制 · 素材生视频 · 一键提取尾帧续拍 · SceneBuilder 成片导出。'
                  : 'Google Flow-class studio: Story to Film · Text to Video · Frames to Video · Ingredients to Video · Last-Frame Extend · SceneBuilder.'}
              </p>
            </div>
            <div className="flow-starter-grid">
              {STARTER_PRESETS.map((preset) => (
                <button
                  key={preset.zhTitle}
                  type="button"
                  className="flow-starter-card"
                  disabled={disabled}
                  onClick={() => {
                    setFlowMode(preset.mode)
                    setStylePresetId(preset.styleId)
                    onAspectChange(preset.aspect)
                    setPrompt(zh ? preset.zhPrompt : preset.enPrompt)
                    composerRef.current?.focus()
                  }}>
                  <strong>{zh ? preset.zhTitle : preset.enTitle}</strong>
                  <span>{zh ? preset.zhDesc : preset.enDesc}</span>
                  <em>
                    {zh ? '填入示例' : 'Try example'} <ArrowRight size={12} aria-hidden />
                  </em>
                </button>
              ))}
            </div>
            {ffmpegChecked && !ffmpegAvailable && (
              <div className="flow-welcome-ffmpeg">
                <FfmpegSetup available={ffmpegAvailable} installed={onFfmpegInstalled} zh={zh} />
              </div>
            )}
          </div>
        )}
      </div>

      {lightbox && (
        <div className="flow-lightbox-backdrop" role="dialog" aria-modal="true" onClick={() => setLightbox(null)}>
          <div className="flow-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <header className="flow-popover-head">
              <strong>
                {lightbox.title} · {lightbox.asset.name}
              </strong>
              <button type="button" onClick={() => setLightbox(null)} aria-label={t('common.close')}>
                <X size={14} />
              </button>
            </header>
            <div className="flow-lightbox-media">
              <AssetPreview asset={lightbox.asset} />
            </div>
            {lightbox.prompt && <p className="flow-lightbox-prompt">{lightbox.prompt}</p>}
            <div className="flow-lightbox-actions">
              {lightbox.asset.type === 'video' && (
                <>
                  <Button
                    size="sm"
                    type="button"
                    variant="default"
                    disabled={disabled || extending}
                    onClick={() => void handleExtendVideo(lightbox.asset)}>
                    <StepForward size={14} aria-hidden />
                    {zh ? '提取尾帧无缝续拍' : 'Extend from Last Frame'}
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    disabled={disabled || onTimelineKeys.has(lightbox.asset.key)}
                    onClick={() => {
                      onAddClipsToTimeline([lightbox.asset])
                      setLightbox(null)
                    }}>
                    <Plus size={14} aria-hidden />
                    {onTimelineKeys.has(lightbox.asset.key)
                      ? zh
                        ? '已在剪辑轨'
                        : 'In SceneBuilder'
                      : zh
                        ? '加入剪辑成片轨'
                        : 'Add to SceneBuilder'}
                  </Button>
                </>
              )}
              {lightbox.asset.type === 'image' && (
                <>
                  <Button
                    size="sm"
                    type="button"
                    variant="default"
                    onClick={() => {
                      onPinStartFrame(lightbox.asset)
                      setFlowMode('frames2video')
                      setLightbox(null)
                      composerRef.current?.focus()
                    }}>
                    <Video size={14} aria-hidden />
                    {zh ? '设为首帧生视频' : 'Use as Start Frame'}
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    onClick={() => {
                      onPinStyleRef(lightbox.asset)
                      setFlowMode('ingredients2video')
                      setLightbox(null)
                      composerRef.current?.focus()
                    }}>
                    <Layers size={14} aria-hidden />
                    {zh ? '作为素材生视频' : 'Use as Ingredient'}
                  </Button>
                </>
              )}
              {lightbox.prompt && (
                <Button
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard.writeText(lightbox.prompt)
                    setCopiedPrompt(true)
                    setTimeout(() => setCopiedPrompt(false), 1600)
                  }}>
                  <Copy size={13} aria-hidden />
                  {copiedPrompt ? (zh ? '已复制' : 'Copied') : zh ? '复制提示词' : 'Copy prompt'}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="flow-composer-dock">
        {project.clips.length > 0 && (
          <div className="flow-scenebuilder-pill">
            <span>
              <Film size={13} aria-hidden />
              {zh
                ? `剪辑成片轨已有 ${project.clips.length} 段素材`
                : `${project.clips.length} clip(s) ready in SceneBuilder`}
            </span>
            <button type="button" onClick={onOpenSceneBuilder}>
              {zh ? '前往剪辑成片与导出' : 'Open SceneBuilder'}
              <ArrowRight size={13} aria-hidden />
            </button>
          </div>
        )}

        {error && (
          <p role="alert" className="flow-composer-error">
            {error}
          </p>
        )}

        {settingsOpen && (
          <div className="flow-settings-popover" role="region" aria-label={zh ? '模型与高级选项' : 'Models & options'}>
            <header className="flow-popover-head">
              <strong>{zh ? '模型与创作选项' : 'Models & Production Options'}</strong>
              <button type="button" onClick={() => setSettingsOpen(false)} aria-label={t('common.close')}>
                <X size={14} />
              </button>
            </header>
            <div className="flow-popover-grid">
              {flowMode === 'story' && (
                <label>
                  <span>{zh ? '分镜文本模型' : 'Storyboard Text Model'}</span>
                  <select
                    value={textId}
                    disabled={!ready || !chat.length}
                    onChange={(e) => setTextModel(e.target.value)}>
                    {!chat.length && (
                      <option value="">{loading ? t('common.loading') : zh ? '暂无可用模型' : 'Unavailable'}</option>
                    )}
                    {chat.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {(flowMode === 'story' || flowMode === 'image') && (
                <label>
                  <span>{zh ? '图片生成模型' : 'Image Model'}</span>
                  <select
                    value={imageId}
                    disabled={!ready || !imageChoices.length}
                    onChange={(e) => setImageModel(e.target.value)}>
                    {!imageChoices.length && <option value="">{zh ? '暂无可用模型' : 'Unavailable'}</option>}
                    {imageChoices.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {flowMode !== 'image' && (
                <label>
                  <span>{zh ? '视频生成模型' : 'Video Model'}</span>
                  <select
                    value={video?.id ?? ''}
                    disabled={!ready || !videoChoices.length}
                    onChange={(e) => setVideoModel(e.target.value)}>
                    {!videoChoices.length && <option value="">{zh ? '暂无可用模型' : 'Unavailable'}</option>}
                    {videoChoices.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                        {m.video?.frames.includes('last_frame') && flowMode === 'frames2video'
                          ? zh
                            ? ' (支持首尾帧)'
                            : ' (Start+End)'
                          : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {flowMode === 'story' && speechModels.length > 0 && (
                <label>
                  <span>{zh ? '配音模型' : 'Voice Model'}</span>
                  <select value={speech?.id ?? ''} disabled={!ready} onChange={(e) => setSpeechModel(e.target.value)}>
                    {speechModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {flowMode === 'story' && useSpeech && voiceChoices.length > 0 && (
                <label>
                  <span>{zh ? '配音音色' : 'Voice'}</span>
                  <select value={voiceId} disabled={!ready} onChange={(e) => setVoice(e.target.value)}>
                    {voiceChoices.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {flowMode === 'story' && musicModels.length > 0 && (
                <label>
                  <span>{zh ? 'BGM 模型' : 'BGM Model'}</span>
                  <select value={music?.id ?? ''} disabled={!ready} onChange={(e) => setMusicModel(e.target.value)}>
                    {musicModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {flowMode === 'story' && (
              <div className="flow-popover-checks">
                <label>
                  <input
                    type="checkbox"
                    checked={lockCharacters}
                    onChange={(e) => setLockCharacters(e.target.checked)}
                  />
                  {zh ? '锁定角色与画风一致性' : 'Lock character & style consistency'}
                </label>
                <label>
                  <input type="checkbox" checked={autoSubtitles} onChange={(e) => setAutoSubtitles(e.target.checked)} />
                  {zh ? '自动生成字幕 (.srt)' : 'Auto subtitles (.srt)'}
                </label>
                {speechModels.length > 0 && (
                  <label>
                    <input
                      type="checkbox"
                      checked={includeSpeech}
                      onChange={(e) => setIncludeSpeech(e.target.checked)}
                    />
                    {zh ? '自动生成配音' : 'Auto narration voice'}
                  </label>
                )}
                {musicModels.length > 0 && (
                  <label>
                    <input type="checkbox" checked={includeMusic} onChange={(e) => setIncludeMusic(e.target.checked)} />
                    {zh ? '自动生成 BGM' : 'Auto BGM'}
                  </label>
                )}
                <label>
                  <input
                    type="checkbox"
                    disabled={!ffmpegAvailable}
                    checked={ffmpegAvailable && autoPreview}
                    onChange={(e) => setAutoPreview(e.target.checked)}
                  />
                  {zh ? '完成后自动渲染预览' : 'Auto-render preview'}
                </label>
                <label>
                  <input
                    type="checkbox"
                    disabled={!ffmpegAvailable}
                    checked={ffmpegAvailable && autoExport}
                    onChange={(e) => setAutoExport(e.target.checked)}
                  />
                  {zh ? '完成后自动导出 MP4' : 'Auto-export MP4'}
                </label>
                <label>
                  <select
                    aria-label={zh ? '分镜方式' : 'Split mode'}
                    value={split}
                    onChange={(e) => setSplit(e.target.value as NovelSource['split'])}>
                    <option value="auto">{zh ? '分镜方式：自动拆分' : 'Split: Auto'}</option>
                    <option value="paragraph">{zh ? '分镜方式：按段落拆分' : 'Split: By paragraph'}</option>
                  </select>
                </label>
                {useMusic && (
                  <input
                    type="text"
                    maxLength={240}
                    placeholder={zh ? 'BGM 氛围提示（选填，如：治愈钢琴弦乐）' : 'Optional BGM mood'}
                    value={musicPrompt}
                    onChange={(e) => setMusicPrompt(e.target.value)}
                  />
                )}
              </div>
            )}
          </div>
        )}

        {framePicker && (
          <div className="flow-frame-picker">
            <header className="flow-popover-head">
              <strong>
                {framePicker === 'start'
                  ? zh
                    ? '选择首帧图'
                    : 'Choose Start Frame'
                  : framePicker === 'end'
                    ? zh
                      ? '选择尾帧图'
                      : 'Choose End Frame'
                    : zh
                      ? '选择参考素材（角色 / 物品 / 风格）'
                      : 'Choose Reference Ingredient'}
              </strong>
              <div>
                <button
                  type="button"
                  className="flow-picker-upload"
                  onClick={() => {
                    const slot = framePicker
                    setFramePicker(null)
                    onImportForSlot(slot)
                  }}>
                  <FolderInput size={13} aria-hidden />
                  {zh ? '从本地上传' : 'Upload image'}
                </button>
                <button type="button" onClick={() => setFramePicker(null)} aria-label={t('common.close')}>
                  <X size={14} />
                </button>
              </div>
            </header>
            {imageAssets.length > 0 ? (
              <div className="flow-picker-grid">
                {imageAssets.map((entry) => (
                  <button
                    key={entry.key}
                    type="button"
                    className="flow-picker-item"
                    onClick={() => {
                      if (framePicker === 'start') onPinStartFrame(entry)
                      else if (framePicker === 'end') onPinEndFrame(entry)
                      else onPinStyleRef(entry)
                      setFramePicker(null)
                    }}>
                    <AssetPreview asset={entry} />
                    <span>{entry.name}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="flow-picker-empty">
                {zh
                  ? '项目里还没有图片素材，可点右上角「从本地上传」，或先切到「参考图」模式生成一张。'
                  : 'No images in this project yet. Upload one or generate an ingredient frame first.'}
              </p>
            )}
          </div>
        )}

        <div className="flow-composer-card">
          {(flowMode === 'frames2video' || flowMode === 'ingredients2video' || flowMode === 'image') && (
            <div className="flow-slots-row">
              {flowMode === 'frames2video' && (
                <>
                  <div className="flow-slot-chip" data-filled={!!pinnedStartFrame}>
                    <button type="button" onClick={() => setFramePicker('start')}>
                      {pinnedStartFrame ? (
                        <span className="flow-slot-thumb">
                          <AssetPreview asset={pinnedStartFrame} />
                        </span>
                      ) : (
                        <ImageIcon size={13} aria-hidden />
                      )}
                      <span>
                        {pinnedStartFrame
                          ? `${zh ? '首帧' : 'Start'}: ${pinnedStartFrame.name}`
                          : zh
                            ? '+ 选择首帧图（必选）'
                            : '+ Start Frame (required)'}
                      </span>
                    </button>
                    {pinnedStartFrame && (
                      <button
                        type="button"
                        className="flow-slot-clear"
                        aria-label={zh ? '清除首帧' : 'Clear start frame'}
                        onClick={onClearStartFrame}>
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  <div className="flow-slot-chip" data-filled={!!pinnedEndFrame && supportsLastFrame}>
                    <button
                      type="button"
                      disabled={!supportsLastFrame}
                      title={
                        supportsLastFrame
                          ? zh
                            ? '设置过渡目标尾帧'
                            : 'Pick optional end frame'
                          : zh
                            ? '当前所选视频模型仅支持首帧，可在「模型」切换支持首尾帧的模型'
                            : 'Selected video model supports start frame only'
                      }
                      onClick={() => setFramePicker('end')}>
                      {pinnedEndFrame && supportsLastFrame ? (
                        <span className="flow-slot-thumb">
                          <AssetPreview asset={pinnedEndFrame} />
                        </span>
                      ) : (
                        <ImageIcon size={13} aria-hidden />
                      )}
                      <span>
                        {!supportsLastFrame
                          ? zh
                            ? '当前模型仅支持首帧'
                            : 'Start-frame only model'
                          : pinnedEndFrame
                            ? `${zh ? '尾帧' : 'End'}: ${pinnedEndFrame.name}`
                            : zh
                              ? '+ 尾帧图（可选）'
                              : '+ End Frame (optional)'}
                      </span>
                    </button>
                    {pinnedEndFrame && (
                      <button
                        type="button"
                        className="flow-slot-clear"
                        aria-label={zh ? '清除尾帧' : 'Clear end frame'}
                        onClick={onClearEndFrame}>
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </>
              )}
              {(flowMode === 'ingredients2video' || flowMode === 'image') && (
                <div className="flow-slot-chip" data-filled={!!pinnedStyleRef}>
                  <button type="button" onClick={() => setFramePicker('style')}>
                    {pinnedStyleRef ? (
                      <span className="flow-slot-thumb">
                        <AssetPreview asset={pinnedStyleRef} />
                      </span>
                    ) : (
                      <Layers size={13} aria-hidden />
                    )}
                    <span>
                      {pinnedStyleRef
                        ? `${zh ? '参考素材' : 'Ingredient'}: ${pinnedStyleRef.name}`
                        : flowMode === 'ingredients2video'
                          ? zh
                            ? '+ 选择角色 / 物品 / 场景参考图（必选）'
                            : '+ Character / Object / Scene Ingredient (required)'
                          : zh
                            ? '+ 角色 / 风格参考图（可选）'
                            : '+ Character / Style Ingredient (optional)'}
                    </span>
                  </button>
                  {pinnedStyleRef && (
                    <button
                      type="button"
                      className="flow-slot-clear"
                      aria-label={zh ? '清除参考图' : 'Clear reference'}
                      onClick={onClearStyleRef}>
                      <X size={12} />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flow-input-row">
            <textarea
              ref={composerRef}
              className="flow-composer-input"
              rows={flowMode === 'story' ? 3 : 2}
              maxLength={10000}
              disabled={!ready}
              placeholder={placeholder}
              value={prompt}
              onChange={(event) => {
                setPrompt(event.target.value)
                setError('')
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault()
                  void submitComposer()
                }
              }}
            />
            {flowMode !== 'story' && (
              <button
                type="button"
                className="flow-enhance-btn"
                disabled={!ready || enhancing || !prompt.trim()}
                title={
                  zh ? '用 AI 将简短想法扩写为电影级画面提示词' : 'Expand rough idea into a cinematic prompt with AI'
                }
                onClick={() => void enhanceCurrentPrompt()}>
                <Wand2 size={13} aria-hidden />
                {enhancing ? (zh ? '扩写中…' : 'Expanding…') : zh ? 'AI 扩写' : 'Enhance'}
              </button>
            )}
          </div>

          <div className="flow-composer-footer">
            <div className="flow-mode-pills" role="tablist" aria-label={zh ? '创作模式' : 'Creation mode'}>
              {(
                [
                  ['story', zh ? '故事成片' : 'Story → Film'],
                  ['text2video', zh ? '文生视频' : 'Text → Video'],
                  ['frames2video', zh ? '首尾帧视频' : 'Frames → Video'],
                  ['ingredients2video', zh ? '素材生视频' : 'Ingredients'],
                  ['image', zh ? '参考图' : 'Image']
                ] as const
              ).map(([m, title]) => (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={flowMode === m}
                  className={'flow-mode-pill' + (flowMode === m ? ' is-active' : '')}
                  onClick={() => {
                    setFlowMode(m)
                    setError('')
                    setFramePicker(null)
                  }}>
                  {title}
                </button>
              ))}
            </div>

            <div className="flow-composer-controls">
              <select
                aria-label={zh ? '视觉风格' : 'Visual style'}
                className="flow-mini-select"
                disabled={!ready}
                value={stylePresetId}
                onChange={(e) => {
                  setStylePresetId(e.target.value)
                  const p = STUDIO_STYLE_PRESETS.find((x) => x.id === e.target.value)
                  if (p && !musicPrompt.trim()) setMusicPrompt(p.bgmPrompt)
                }}>
                <option value="">{zh ? '风格：默认' : 'Style: Default'}</option>
                {STUDIO_STYLE_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {zh ? p.zh : p.en}
                  </option>
                ))}
              </select>

              {(flowMode === 'text2video' || flowMode === 'frames2video' || flowMode === 'ingredients2video') && (
                <label className="flow-camera-wrap" title={zh ? '镜头运动控制' : 'Camera motion'}>
                  <Camera size={12} aria-hidden />
                  <select
                    aria-label={zh ? '运镜' : 'Camera'}
                    className="flow-mini-select flow-camera-select"
                    disabled={!ready}
                    value={cameraMove}
                    onChange={(e) => setCameraMove(e.target.value as CameraMove | '')}>
                    <option value="">{zh ? '运镜：自动' : 'Camera: Auto'}</option>
                    {CAMERA_OPTIONS.map((cam) => (
                      <option key={cam.id} value={cam.id}>
                        {zh ? cam.zh : cam.en}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <select
                aria-label={zh ? '画面比例' : 'Aspect ratio'}
                className="flow-mini-select"
                disabled={!ready}
                value={project.aspect}
                onChange={(e) => onAspectChange(e.target.value as StudioProject['aspect'])}>
                <option value="16:9">16:9</option>
                <option value="9:16">9:16</option>
                <option value="1:1">1:1</option>
              </select>

              {flowMode === 'story' && split === 'auto' && maxShotsAllowed > 0 && (
                <select
                  aria-label={zh ? '分镜上限' : 'Max shots'}
                  className="flow-mini-select"
                  disabled={!ready}
                  value={Math.min(shotCount, maxShotsAllowed)}
                  onChange={(e) => setShotCount(Number(e.target.value))}>
                  {[2, 4, 6, 8, 10, 12]
                    .filter((n) => n <= maxShotsAllowed)
                    .map((n) => (
                      <option key={n} value={n}>
                        {n} {zh ? '镜' : 'shots'}
                      </option>
                    ))}
                </select>
              )}

              {flowMode !== 'story' && flowMode !== 'image' && supportedDurations.length > 0 && (
                <select
                  aria-label={zh ? '视频时长' : 'Duration'}
                  className="flow-mini-select"
                  disabled={!ready}
                  value={duration}
                  onChange={(e) => setSelectedDuration(Number(e.target.value))}>
                  {supportedDurations.map((sec) => (
                    <option key={sec} value={sec}>
                      {sec}s
                    </option>
                  ))}
                </select>
              )}

              {flowMode === 'story' && (
                <button
                  type="button"
                  className={'flow-toggle-chip' + (reviewBeforeRun ? ' is-active' : '')}
                  disabled={!ready}
                  onClick={() => setReviewBeforeRun(!reviewBeforeRun)}
                  title={zh ? '先审分镜台词与画面提示词，确认后再出图生视频' : 'Review shots before generating'}>
                  {zh ? '先审分镜' : 'Review'}
                </button>
              )}

              <button
                type="button"
                className={'flow-toggle-chip' + (settingsOpen ? ' is-active' : '')}
                aria-expanded={settingsOpen}
                title={activeModelName || (zh ? '模型与高级选项' : 'Models & options')}
                onClick={() => {
                  setSettingsOpen(!settingsOpen)
                  setFramePicker(null)
                }}>
                <SlidersHorizontal size={13} aria-hidden />
                <span>{activeModelName || (zh ? '模型' : 'Models')}</span>
              </button>

              <button
                type="button"
                className="flow-submit-btn"
                disabled={submitDisabled}
                onClick={() => void submitComposer()}>
                <Sparkles size={14} aria-hidden />
                {submitLabel}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
