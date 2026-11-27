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
import { videoEstimateUsd } from '@shared/utils/novaVideo'
import { addStoryboard, storyboardParagraphs } from '@shared/utils/studioGraph'

import { modelsForMode } from '../video/videoDraft'

interface Props {
  project: StudioProject
  scope: string
  disabled: boolean
  canRun: boolean
  results: StudioNodeState[]
  onAddVideos: (assets: StudioAsset[]) => void
  onBuild: (project: StudioProject, novelId: string) => void
  onRun: (targets: string[]) => void
}

export default function StoryboardPanel({
  project,
  scope,
  disabled,
  canRun,
  results,
  onAddVideos,
  onBuild,
  onRun
}: Props) {
  const { t, i18n } = useTranslation()
  const [text, setText] = useState('')
  const [split, setSplit] = useState<NovelSource['split']>('auto')
  const [count, setCount] = useState(4)
  const [textModel, setTextModel] = useState('')
  const [imageModel, setImageModel] = useState('')
  const [videoModel, setVideoModel] = useState('')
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
  } = useNovaCatalog((model) => model.type === 'chat' || model.type === 'image' || model.type === 'video')
  const chatModels = models.filter((model) => model.type === 'chat')
  const images = models.filter((model) => model.type === 'image')
  const videos = models.filter((model) => model.type === 'video')
  const chat = chatModels.filter(
    (model) =>
      model.inputModalities.includes('text') &&
      model.pricing.prompt !== undefined &&
      model.pricing.completion !== undefined &&
      (model.endpoints.length === 0 || model.endpoints.some((endpoint) => endpoint.endsWith('/chat/completions')))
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
  const videoChoices = modelsForMode(videos, mode).filter((model) => {
    const caps = model.video
    if (!caps?.durations.some((seconds) => videoEstimateUsd(caps.skus, { seconds, count: 1 }) !== null)) return false
    return model.inputModalities.includes('text')
  })
  const video = videoChoices.find((model) => model.id === videoModel) ?? videoChoices[0]
  const duration =
    video?.video?.durations.find((seconds) => videoEstimateUsd(video.video!.skus, { seconds, count: 1 }) !== null) ?? 5

  const max = Math.max(
    0,
    Math.min(
      12,
      Math.floor((127 - project.nodes.length) / 3),
      Math.floor((512 - project.edges.length) / (mode === 'frames' ? 4 : 3))
    )
  )
  const novels = project.nodes.filter((node) => node.kind === 'novel')
  const novel = novels.find((node) => node.id === selected) ?? novels.at(-1)
  const shotIds = new Set(project.edges.filter((edge) => edge.source === novel?.id).map((edge) => edge.target))
  const shots = project.nodes
    .filter((node) => node.kind === 'shot' && shotIds.has(node.id))
    .toSorted((a, b) => (a.shot?.number ?? 0) - (b.shot?.number ?? 0))
  const media = new Map<string, number>()
  for (const [index, shot] of shots.entries()) {
    for (const edge of project.edges) {
      if (edge.source === shot.id && !media.has(edge.target)) media.set(edge.target, index + 1)
    }
  }
  const imageTargets = project.nodes.filter((node) => node.kind === 'image' && media.has(node.id))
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
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      latch.current = false
      setPending(false)
    }
  }

  return (
    <section className="studio-storyboard" aria-label={T('title')}>
      <h3>{T('title')}</h3>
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
            {' · '}
            {t('nova_ui.create.video')} {videosReady.length}/{videoTargets.length}
          </p>
          {videosReady.length > 0 && (
            <button type="button" disabled={!ready || !canRun || !canAdd} onClick={() => onAddVideos(videosReady)}>
              {canAdd ? T('add_to_timeline') : T('on_timeline')}
            </button>
          )}
        </section>
      )}
      <label>
        {T('excerpt')}
        <textarea
          disabled={!ready}
          maxLength={10000}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setDraft(undefined)
          }}
        />
      </label>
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
      <label>
        {T('text_model')}
        <select value={textId} disabled={!ready || !chat.length} onChange={(event) => setTextModel(event.target.value)}>
          {!chat.length && <option value="">{loading ? t('common.loading') : T('model_unavailable')}</option>}
          {chat.map((model) => (
            <option key={model.id} value={model.id}>
              {model.name}
            </option>
          ))}
        </select>
      </label>
      {catalogError && (
        <>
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
        </>
      )}
      {!!text.trim() && !fits && <p role="status">{t('nova_ui.storyboard.capacity', { count: max })}</p>}
      <button type="button" disabled={!ready || !fits || !text.trim() || !textId} onClick={() => void analyze()}>
        {pending ? T('analyzing') : T('analyze')}
      </button>
      {error && <p role="alert">{error}</p>}
      {draft && (
        <div className="studio-storyboard-draft">
          <h4>
            {draft.plan.title} · {draft.plan.shots.length}
          </h4>
          {draft.plan.shots.map((shot, index) => (
            <details key={index}>
              <summary>
                {index + 1}. {shot.summary}
              </summary>
              <p>{shot.scene}</p>
              {shot.characters && <p>{shot.characters}</p>}
              <p>{shot.camera}</p>
              <p>
                <b>{T('image_prompt')}</b> {shot.imagePrompt}
              </p>
              {shot.negativePrompt && (
                <p>
                  <b>{T('negative_prompt')}</b> {shot.negativePrompt}
                </p>
              )}
              <p>
                <b>{T('video_prompt')}</b> {shot.videoPrompt}
              </p>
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
          <button
            type="button"
            disabled={!ready || draft.plan.shots.length > max}
            onClick={() => {
              try {
                const next = addStoryboard(project, draft.source, draft.plan, {
                  image: imageId,
                  video: video?.id ?? '',
                  duration,
                  mode
                })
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
