import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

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

import { modelsForMode } from '../video/videoDraft'
import { FfmpegSetup } from './FfmpegSetup'

export interface AutoRunOptions {
  autoPreview: boolean
  autoExport: boolean
  autoSubtitles: boolean
}

interface Props {
  project: StudioProject
  scope: string
  disabled: boolean
  canRun: boolean
  results: StudioNodeState[]
  autoRunning?: boolean
  ffmpegAvailable?: boolean
  onFfmpegInstalled?: () => void
  onAddVideos: (assets: StudioAsset[]) => void
  onBuild: (project: StudioProject, novelId: string) => void
  onRun: (targets: string[]) => void
  onAutoRun?: (project: StudioProject, novelId: string, targets: string[], options: AutoRunOptions) => Promise<void>
}

export default function StoryboardPanel({
  project,
  scope,
  disabled,
  canRun,
  results,
  autoRunning = false,
  ffmpegAvailable = false,
  onFfmpegInstalled,
  onAddVideos,
  onBuild,
  onRun,
  onAutoRun
}: Props) {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [text, setText] = useState('')
  const [split, setSplit] = useState<NovelSource['split']>('auto')
  const [count, setCount] = useState(4)
  const [aspect, setAspect] = useState<StudioProject['aspect']>(project.aspect)
  const [stylePresetId, setStylePresetId] = useState<string>('')
  const [lockCharacters, setLockCharacters] = useState(true)
  const [autoSubtitles, setAutoSubtitles] = useState(true)
  const [reviewBeforeRun, setReviewBeforeRun] = useState(false)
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
  const [mode, setMode] = useState<'frames' | 'text'>('frames')
  const [selected, setSelected] = useState('')
  const [draft, setDraft] = useState<{ source: NovelSource; plan: StoryboardPlan }>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const latch = useRef(false)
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
  const chatModels = models.filter((model) => supportsNovaMediaType(model, 'chat'))
  const images = models.filter((model) => supportsNovaMediaType(model, 'image'))
  const videos = models.filter((model) => supportsNovaMediaType(model, 'video'))
  const speechModels = models.filter((model) => supportsNovaMediaType(model, 'speech'))
  const musicModels = models.filter(
    (model) => !!model.outputModalities?.includes('audio') && model.id.startsWith('google/lyria-')
  )
  const chat = chatModels.filter(
    (model) =>
      model.inputModalities.includes('text') &&
      model.pricing.prompt !== undefined &&
      model.pricing.completion !== undefined
  )
  const textId =
    chat.find((model) => model.id === textModel)?.id ??
    chat.find((model) => model.id === NOVA_DEFAULT_MODEL_ID)?.id ??
    chat[0]?.id ??
    ''
  const imageChoices = images.filter(
    (model) => model.inputModalities.includes('text') && (model.pricing.image > 0 || model.pricing.image_output > 0)
  )
  const imageId = imageChoices.find((model) => model.id === imageModel)?.id ?? imageChoices[0]?.id ?? ''
  const speech = speechModels.find((model) => model.id === speechModel) ?? speechModels[0]
  const voiceChoices = speech?.voices ?? []
  const voiceId = voiceChoices.includes(voice) ? voice : (voiceChoices[0] ?? '')
  const useSpeech = includeSpeech && !!speech?.id
  const music = musicModels.find((model) => model.id === musicModel) ?? musicModels[0]
  const useMusic = includeMusic && !!music?.id
  const videoChoices = modelsForMode(videos, mode).filter((model) => {
    const caps = model.video
    if (!caps?.durations.some((seconds) => videoEstimateUsd(caps.skus, { seconds, count: 1 }) !== null)) return false
    return model.inputModalities.includes('text')
  })
  const video = videoChoices.find((model) => model.id === videoModel) ?? videoChoices[0]
  const duration =
    video?.video?.durations.find((seconds) => videoEstimateUsd(video.video!.skus, { seconds, count: 1 }) !== null) ?? 5

  const nodesPerShot = useSpeech ? 4 : 3
  const edgesPerShot = (mode === 'frames' ? 4 : 3) + (useSpeech ? 1 : 0)
  const extraNodes = 1 + (useMusic ? 1 : 0)
  const extraEdges = useMusic ? 1 : 0
  const max = Math.max(
    0,
    Math.min(
      12,
      Math.floor((128 - extraNodes - project.nodes.length) / nodesPerShot),
      Math.floor((512 - extraEdges - project.edges.length) / edgesPerShot)
    )
  )
  const novels = project.nodes.filter((node) => node.kind === 'novel')
  const novel = novels.find((node) => node.id === selected) ?? novels.at(-1)
  const shotIds = new Set(project.edges.filter((edge) => edge.source === novel?.id).map((edge) => edge.target))
  const shots = project.nodes
    .filter((node) => node.kind === 'shot' && shotIds.has(node.id))
    .toSorted((a, b) => (a.shot?.number ?? 0) - (b.shot?.number ?? 0))
  const musicTargets = project.nodes.filter((node) => node.kind === 'music' && shotIds.has(node.id))
  const media = new Map<string, number>()
  for (const [index, shot] of shots.entries()) {
    for (const edge of project.edges) {
      if (edge.source === shot.id && !media.has(edge.target)) media.set(edge.target, index + 1)
    }
  }
  const imageTargets = project.nodes.filter((node) => node.kind === 'image' && media.has(node.id))
  const speechTargets = project.nodes
    .filter((node) => node.kind === 'speech' && media.has(node.id))
    .toSorted((a, b) => media.get(a.id)! - media.get(b.id)!)
  const videoTargets = project.nodes
    .filter((node) => node.kind === 'video' && media.has(node.id))
    .toSorted((a, b) => media.get(a.id)! - media.get(b.id)!)
  const states = new Map(results.map((entry) => [entry.id, entry]))
  const finished = (id: string, type: StudioAsset['type']) => {
    const entry = states.get(id)
    return entry && (entry.state === 'done' || entry.state === 'cached') && entry.asset?.type === type
      ? entry.asset
      : undefined
  }
  const imageCount = imageTargets.filter((node) => finished(node.id, 'image')).length
  const speechCount = speechTargets.filter((node) => finished(node.id, 'audio')).length
  const musicCount = musicTargets.filter((node) => finished(node.id, 'audio')).length
  const videosReady = videoTargets.flatMap((node) => {
    const result = finished(node.id, 'video')
    return result
      ? [
          {
            ...result,
            name: t('nova_ui.storyboard.shot', { number: media.get(node.id) }) + ' · ' + t('nova_ui.create.video')
          }
        ]
      : []
  })
  const onTimeline = new Set(project.clips.filter((clip) => clip.track === 'Video').map((clip) => clip.asset.key))
  const canAdd = videosReady.some((entry) => !onTimeline.has(entry.key))
  const ready = !disabled && !pending
  const expected = split === 'paragraph' ? storyboardParagraphs(text).length : count
  const fits = expected > 0 && expected <= max
  const T = (key: string) => t('nova_ui.storyboard.' + key)

  function formatStoryboardError(reason: unknown): string {
    const raw = reason instanceof Error ? reason.message : String(reason)
    if (!zh) return raw
    if (/safety filter|content_filter/i.test(raw))
      return '剧情内容触发了当前模型的安全审核，请调整描述或展开「高级设置」切换其他文本模型。'
    if (/token limit/i.test(raw))
      return '分镜输出达到长度上限，请适当减少「分镜上限」或在「高级设置」切换更精简的文本模型。'
    if (/Storyboard response incomplete/i.test(raw))
      return '模型未完整返回分镜结果，请重试或在「高级设置」切换其他文本模型。'
    if (/valid storyboard/i.test(raw)) return '模型返回的分镜格式不完整，请重试或换一个文本模型。'
    if (/Server Error|unavailable|500|502|503/i.test(raw))
      return '服务暂时异常，请稍后重试；若持续报错可在「高级设置」切换其他文本模型。'
    if (/offline|network|fetch/i.test(raw)) return '网络连接异常，请检查网络后重试。'
    return raw
  }

  async function analyze() {
    if (!ready || latch.current || !fits || !text.trim() || !textId) return
    latch.current = true
    setPending(true)
    setError('')
    setDraft(undefined)
    const source: NovelSource = { text: text.trim(), split, maxShots: expected }
    try {
      const plan = await ipcApi.request('studio.storyboard', {
        scope,
        source,
        model: textId,
        language: i18n.language.startsWith('zh') ? 'zh' : 'en'
      })
      if (plan) setDraft({ source, plan })
    } catch (reason) {
      setError(formatStoryboardError(reason))
    } finally {
      latch.current = false
      setPending(false)
    }
  }

  function buildAutopilotGraph(source: NovelSource, plan: StoryboardPlan) {
    const stylePreset = STUDIO_STYLE_PRESETS.find((p) => p.id === stylePresetId)
    const chosenImageModel = imageChoices.find((m) => m.id === imageId)
    const imageSupportsReference = !!chosenImageModel?.inputModalities.includes('image')
    const supportedDurations = video?.video?.durations.filter(
      (seconds) => videoEstimateUsd(video.video!.skus, { seconds, count: 1 }) !== null
    ) ?? [duration]
    const shotDurations = useSpeech
      ? plan.shots.map((shot) =>
          pickShotDuration(
            estimateNarrationSeconds(shot.narration?.trim() || shot.summary),
            supportedDurations,
            duration
          )
        )
      : undefined
    const built = addStoryboard(project, source, plan, {
      image: imageId,
      video: video?.id ?? '',
      duration,
      mode,
      speech: useSpeech ? speech.id : undefined,
      voice: useSpeech ? voiceId : undefined,
      music: useMusic ? music.id : undefined,
      musicPrompt: useMusic ? musicPrompt.trim() || stylePreset?.bgmPrompt : undefined,
      stylePrefix: stylePreset?.stylePrompt,
      lockCharacters,
      imageSupportsReference,
      shotDurations
    })
    const next: StudioProject = { ...built, aspect }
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
    if (!onAutoRun || !imageId || !video?.id) return
    const { next, novelId, targets } = buildAutopilotGraph(source, plan)
    setSelected(novelId)
    setDraft(undefined)
    await onAutoRun(next, novelId, targets, {
      autoPreview: ffmpegAvailable && autoPreview,
      autoExport: ffmpegAvailable && autoExport,
      autoSubtitles
    })
  }

  async function runFullAuto() {
    if (!onAutoRun || !ready || latch.current || !fits || !text.trim() || !textId || !imageId || !video?.id) return
    latch.current = true
    setPending(true)
    setError('')
    setDraft(undefined)
    const source: NovelSource = { text: text.trim(), split, maxShots: expected }
    try {
      const plan = await ipcApi.request('studio.storyboard', {
        scope,
        source,
        model: textId,
        language: zh ? 'zh' : 'en'
      })
      if (!plan) return
      if (reviewBeforeRun) {
        setDraft({ source, plan })
        return
      }
      await launchDraftAutopilot(source, plan)
    } catch (reason) {
      setError(formatStoryboardError(reason))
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

  const activeSummary = [
    lockCharacters ? (zh ? '锁角色' : 'Cast lock') : '',
    autoSubtitles ? (zh ? '字幕' : 'Captions') : '',
    useSpeech ? (zh ? '配音' : 'Voice') : '',
    useMusic ? 'BGM' : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <section className="studio-storyboard" aria-label={T('title')}>
      <h3>{T('title')}</h3>
      {catalogError && (
        <div className="studio-sb-notice">
          <p role="status">{novaErrorText(t, catalogError)}</p>
          {catalogError.error === 'no_key' ? (
            <button type="button" onClick={() => openSettingsTab(`/settings/provider?id=${NOVA_PROVIDER_ID}`)}>
              {t('settings.provider.nova.sign_in')}
            </button>
          ) : (
            <button type="button" disabled={loading} onClick={() => void refresh()}>
              {t('common.retry')}
            </button>
          )}
        </div>
      )}
      {novel && (
        <section className="studio-storyboard-results" aria-label={T('results')}>
          <label>
            {T('batch')}
            <select value={novel.id} onChange={(event) => setSelected(event.target.value)}>
              {novels.map((node) => (
                <option key={node.id} value={node.id}>
                  {node.text}
                </option>
              ))}
            </select>
          </label>
          <p role="status">
            {t('nova_ui.create.image')} {imageCount}/{imageTargets.length}
            {speechTargets.length > 0 ? ` · ${zh ? '配音' : 'Voice'} ${speechCount}/${speechTargets.length}` : ''}
            {musicTargets.length > 0 ? ` · BGM ${musicCount}/${musicTargets.length}` : ''}
            {' · '}
            {t('nova_ui.create.video')} {videosReady.length}/{videoTargets.length}
          </p>
          {autoRunning && (
            <p role="status">
              {zh
                ? 'AI 全自动流水线运行中：出图 → 配音 → BGM → 动画，完成后自动拼入时间线并渲染成片…'
                : 'AI autopilot running: image → voice → BGM → animation, then auto-assembling timeline…'}
            </p>
          )}
          {videosReady.length > 0 && (
            <button type="button" disabled={!ready || !canRun || !canAdd} onClick={() => onAddVideos(videosReady)}>
              {canAdd ? T('add_to_timeline') : T('on_timeline')}
            </button>
          )}
        </section>
      )}
      <div className="studio-sb-section">
        <label>
          <span className="studio-sb-section-title">{T('excerpt')}</span>
          <textarea
            disabled={!ready}
            maxLength={10000}
            placeholder={
              zh
                ? '粘贴一段小说、剧本或一句话故事，AI 将自动完成分镜、出图、配音、配乐与动画…'
                : 'Paste a story or novel excerpt for automatic storyboarding, visuals, voiceover, BGM & animation…'
            }
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setDraft(undefined)
            }}
          />
        </label>
        <div className="studio-sb-inline">
          <label>
            {T('split')}
            <select
              disabled={!ready}
              value={split}
              onChange={(event) => {
                setSplit(event.target.value as NovelSource['split'])
                setDraft(undefined)
              }}>
              <option value="auto">{T('auto')}</option>
              <option value="paragraph">{T('paragraph')}</option>
            </select>
          </label>
          {split === 'auto' && max > 0 && (
            <label>
              {T('shot_limit')}
              <input
                type="number"
                disabled={!ready}
                min={1}
                max={max}
                value={count}
                onChange={(event) => {
                  setCount(event.target.valueAsNumber || 1)
                  setDraft(undefined)
                }}
              />
            </label>
          )}
        </div>
      </div>

      <div className="studio-sb-section">
        <div className="studio-style-presets" role="group" aria-label={zh ? '视觉风格预设' : 'Visual style presets'}>
          <span>{zh ? '视觉风格' : 'Visual style'}</span>
          <div className="studio-style-preset-row">
            {STUDIO_STYLE_PRESETS.map((preset) => {
              const active = stylePresetId === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={'studio-style-chip' + (active ? ' is-active' : '')}
                  disabled={!ready}
                  onClick={() => {
                    const nextId = active ? '' : preset.id
                    setStylePresetId(nextId)
                    if (!active && !musicPrompt.trim()) setMusicPrompt(preset.bgmPrompt)
                  }}>
                  {zh ? preset.zh : preset.en}
                </button>
              )
            })}
          </div>
        </div>
        <div
          className="studio-style-presets"
          role="group"
          aria-label={zh ? '画面比例与平台预设' : 'Aspect ratio preset'}>
          <span>{zh ? '画面比例' : 'Aspect ratio'}</span>
          <div className="studio-style-preset-row">
            {(
              [
                ['16:9', '16:9 横屏电影', '16:9 Cinema'],
                ['9:16', '9:16 竖屏短视频', '9:16 Vertical'],
                ['1:1', '1:1 方形', '1:1 Square']
              ] as const
            ).map(([ratio, cnLabel, enLabel]) => (
              <button
                key={ratio}
                type="button"
                className={'studio-style-chip' + (aspect === ratio ? ' is-active' : '')}
                disabled={!ready}
                onClick={() => setAspect(ratio)}>
                {zh ? cnLabel : enLabel}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="studio-sb-section">
        {!!text.trim() && !fits && <p role="status">{t('nova_ui.storyboard.capacity', { count: max })}</p>}
        {onAutoRun && (
          <button
            type="button"
            className="studio-auto-run-btn"
            disabled={!ready || !fits || !text.trim() || !textId || !imageId || !video?.id}
            onClick={() => void runFullAuto()}>
            {pending || autoRunning
              ? zh
                ? 'AI 全自动生成中…'
                : 'Running AI autopilot…'
              : reviewBeforeRun
                ? zh
                  ? '拆解分镜并先确认台词'
                  : 'Generate Storyboard for Review'
                : zh
                  ? '一键全自动生成动画'
                  : 'Start AI Autopilot'}
          </button>
        )}
        <button type="button" disabled={!ready || !fits || !text.trim() || !textId} onClick={() => void analyze()}>
          {pending ? T('analyzing') : T('analyze')}
        </button>
        {onAutoRun && (
          <label className="studio-auto-voice-toggle">
            <input
              type="checkbox"
              disabled={!ready}
              checked={reviewBeforeRun}
              onChange={(event) => setReviewBeforeRun(event.target.checked)}
            />
            {zh ? '分镜后先确认台词与画面提示词' : 'Review & edit shots before generating'}
          </label>
        )}
        {onAutoRun && !ffmpegAvailable && onFfmpegInstalled && project.nodes.length > 0 && (
          <div className="studio-inline-ffmpeg">
            <FfmpegSetup available={ffmpegAvailable} installed={onFfmpegInstalled} zh={zh} />
          </div>
        )}
      </div>

      <details className="studio-sb-advanced">
        <summary>
          <span>{zh ? '高级设置（模型 / 配音 / BGM / 字幕）' : 'Advanced (Models / Voice / BGM)'}</span>
          {activeSummary && <small>{activeSummary}</small>}
        </summary>
        <div className="studio-sb-advanced-body">
          <label>
            {T('text_model')}
            <select
              value={textId}
              disabled={!ready || !chat.length}
              onChange={(event) => setTextModel(event.target.value)}>
              {!chat.length && <option value="">{loading ? t('common.loading') : T('model_unavailable')}</option>}
              {chat.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
          <label className="studio-auto-voice-toggle">
            <input
              type="checkbox"
              disabled={!ready}
              checked={lockCharacters}
              onChange={(event) => setLockCharacters(event.target.checked)}
            />
            {zh ? '锁定角色与画风一致性（跨镜头统一）' : 'Lock character & style consistency'}
          </label>
          <label className="studio-auto-voice-toggle">
            <input
              type="checkbox"
              disabled={!ready}
              checked={autoSubtitles}
              onChange={(event) => setAutoSubtitles(event.target.checked)}
            />
            {zh
              ? aspect === '9:16'
                ? '自动烧录竖屏安全区字幕（+ .srt）'
                : '自动烧录电影字幕（+ .srt）'
              : aspect === '9:16'
                ? 'Auto portrait safe-zone captions (+ .srt)'
                : 'Auto cinema subtitles (+ .srt)'}
          </label>
          {speechModels.length > 0 && (
            <label className="studio-auto-voice-toggle">
              <input
                type="checkbox"
                disabled={!ready}
                checked={includeSpeech}
                onChange={(event) => setIncludeSpeech(event.target.checked)}
              />
              {zh ? '自动生成分镜配音（入语音轨）' : 'Auto-generate narration voiceover'}
            </label>
          )}
          {useSpeech && (
            <>
              <label>
                {zh ? '配音模型' : 'Voice model'}
                <select disabled={!ready} value={speech.id} onChange={(event) => setSpeechModel(event.target.value)}>
                  {speechModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.name}
                    </option>
                  ))}
                </select>
              </label>
              {voiceChoices.length > 0 && (
                <label>
                  {zh ? '音色' : 'Voice'}
                  <select disabled={!ready} value={voiceId} onChange={(event) => setVoice(event.target.value)}>
                    {voiceChoices.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          {musicModels.length > 0 && (
            <label className="studio-auto-voice-toggle">
              <input
                type="checkbox"
                disabled={!ready}
                checked={includeMusic}
                onChange={(event) => setIncludeMusic(event.target.checked)}
              />
              {zh ? '自动生成 BGM 背景音乐（入 BGM 轨）' : 'Auto-generate BGM soundtrack'}
            </label>
          )}
          {useMusic && (
            <>
              <label>
                {zh ? 'BGM 模型' : 'BGM model'}
                <select disabled={!ready} value={music.id} onChange={(event) => setMusicModel(event.target.value)}>
                  {musicModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {zh ? 'BGM 风格提示（选填）' : 'BGM mood / style (optional)'}
                <input
                  type="text"
                  disabled={!ready}
                  maxLength={300}
                  placeholder={
                    zh ? '如：治愈钢琴弦乐 / 史诗交响 / 赛博电子' : 'e.g. emotional piano strings, cinematic'
                  }
                  value={musicPrompt}
                  onChange={(event) => setMusicPrompt(event.target.value)}
                />
              </label>
            </>
          )}
          {onAutoRun && (
            <>
              <label className="studio-auto-voice-toggle">
                <input
                  type="checkbox"
                  disabled={!ready || !ffmpegAvailable}
                  checked={ffmpegAvailable && autoPreview}
                  onChange={(event) => setAutoPreview(event.target.checked)}
                />
                {zh
                  ? ffmpegAvailable
                    ? '完成后自动渲染成片预览'
                    : '完成后自动渲染预览（需先安装 FFmpeg）'
                  : ffmpegAvailable
                    ? 'Auto-render preview when done'
                    : 'Auto-render preview (install FFmpeg first)'}
              </label>
              <label className="studio-auto-voice-toggle">
                <input
                  type="checkbox"
                  disabled={!ready || !ffmpegAvailable}
                  checked={ffmpegAvailable && autoExport}
                  onChange={(event) => setAutoExport(event.target.checked)}
                />
                {zh ? '完成后自动弹出导出 MP4' : 'Auto-open MP4 export dialog when done'}
              </label>
            </>
          )}
        </div>
      </details>
      {error && (
        <p role="alert" className="studio-sb-error">
          {error}
        </p>
      )}
      {draft && (
        <div className="studio-storyboard-draft">
          <h4>
            {draft.plan.title} · {draft.plan.shots.length}
          </h4>
          {draft.plan.shots.map((shot, index) => (
            <details key={index} open={reviewBeforeRun && index === 0}>
              <summary>
                {index + 1}. {shot.summary}
              </summary>
              <p>{shot.scene}</p>
              {shot.characters && <p>{shot.characters}</p>}
              <p>{shot.camera}</p>
              <label>
                <span>{zh ? '配音 / 字幕台词' : 'Narration / subtitle'}</span>
                <input
                  type="text"
                  disabled={!ready}
                  maxLength={300}
                  value={shot.narration ?? shot.summary}
                  onChange={(event) => updateDraftShot(index, { narration: event.target.value })}
                />
              </label>
              <label>
                <span>{T('image_prompt')}</span>
                <textarea
                  className="studio-draft-prompt"
                  disabled={!ready}
                  maxLength={1200}
                  value={shot.imagePrompt}
                  onChange={(event) => updateDraftShot(index, { imagePrompt: event.target.value })}
                />
              </label>
              {shot.negativePrompt && (
                <p>
                  <b>{T('negative_prompt')}</b> {shot.negativePrompt}
                </p>
              )}
              <label>
                <span>{T('video_prompt')}</span>
                <textarea
                  className="studio-draft-prompt"
                  disabled={!ready}
                  maxLength={1200}
                  value={shot.videoPrompt}
                  onChange={(event) => updateDraftShot(index, { videoPrompt: event.target.value })}
                />
              </label>
            </details>
          ))}
          <label>
            {T('image_model')}
            <select disabled={!ready} value={imageId} onChange={(event) => setImageModel(event.target.value)}>
              {!imageChoices.length && <option value="">{T('model_unavailable')}</option>}
              {imageChoices.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {T('video_mode')}
            <select
              disabled={!ready}
              value={mode}
              onChange={(event) => setMode(event.target.value === 'text' ? 'text' : 'frames')}>
              <option value="frames">{T('image_to_video')}</option>
              <option value="text">{T('text_to_video')}</option>
            </select>
          </label>
          <label>
            {T('video_model')}
            <select disabled={!ready} value={video?.id ?? ''} onChange={(event) => setVideoModel(event.target.value)}>
              {!videoChoices.length && <option value="">{T('model_unavailable')}</option>}
              {videoChoices.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
          {onAutoRun && (
            <button
              type="button"
              className="studio-auto-run-btn"
              disabled={!ready || draft.plan.shots.length > max || !imageId || !video?.id}
              onClick={() => {
                if (latch.current) return
                latch.current = true
                setPending(true)
                setError('')
                void launchDraftAutopilot(draft.source, draft.plan)
                  .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
                  .finally(() => {
                    latch.current = false
                    setPending(false)
                  })
              }}>
              {zh ? '确认分镜并启动全自动生成' : 'Confirm Storyboard & Start Autopilot'}
            </button>
          )}
          <button
            type="button"
            disabled={!ready || draft.plan.shots.length > max}
            onClick={() => {
              try {
                const built = addStoryboard(project, draft.source, draft.plan, {
                  image: imageId,
                  video: video?.id ?? '',
                  duration,
                  mode
                })
                const next: StudioProject = { ...built, aspect }
                const novelId = next.nodes[project.nodes.length].id
                onBuild(next, novelId)
                setSelected(novelId)
                setDraft(undefined)
                setError('')
              } catch (reason) {
                setError(reason instanceof Error ? reason.message : String(reason))
              }
            }}>
            {T('apply')}
          </button>
        </div>
      )}
      {novel && (
        <div className="studio-storyboard-draft">
          <button
            type="button"
            disabled={!canRun || !ready || !imageTargets.length || imageTargets.some((node) => !node.model)}
            onClick={() => onRun(imageTargets.map((node) => node.id))}>
            {T('batch_images')}
          </button>
          <button
            type="button"
            disabled={!canRun || !ready || !videoTargets.length || videoTargets.some((node) => !node.model)}
            onClick={() => onRun(videoTargets.map((node) => node.id))}>
            {T('batch_videos')}
          </button>
          {imageTargets.concat(videoTargets).some((node) => !node.model) && <p>{T('choose_models')}</p>}
        </div>
      )}
    </section>
  )
}
