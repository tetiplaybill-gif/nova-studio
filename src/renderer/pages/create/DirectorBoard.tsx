import { Clapperboard, Film, Image, Music, RefreshCw, Sparkles, StepForward, Video, Volume2 } from 'lucide-react'

import { Button } from '@cherrystudio/ui'
import type { StudioAsset, StudioNodeState, StudioProject } from '@shared/ipc/schemas/studioCanvas'

import { AssetPreview } from './StudioTimeline'

interface Props {
  project: StudioProject
  results: StudioNodeState[]
  zh: boolean
  disabled: boolean
  running: boolean
  onSelectNode: (id: string) => void
  onRegenerate: (nodeId: string) => void
  onRetryFailed: (targetIds: string[]) => void
  onAssemblePreview: (novelId: string) => void
  onUseAsStartFrame?: (asset: StudioAsset) => void
  onExtendFromVideo?: (asset: StudioAsset) => void
  onOpenAutopilot: () => void
}

function statusBadge(state: StudioNodeState | undefined, zh: boolean): string {
  if (!state) return zh ? '待生成' : 'Pending'
  if (state.state === 'done' || state.state === 'cached') return zh ? '已完成' : 'Ready'
  if (state.state === 'failed') return zh ? '失败' : 'Failed'
  if (state.state === 'paused') return zh ? '已暂停' : 'Paused'
  if (state.state === 'queued') return zh ? '排队中' : 'Queued'
  if (state.phase === 'downloading') return zh ? '下载中' : 'Downloading'
  if (state.phase === 'submitting') return zh ? '提交中' : 'Submitting'
  return zh ? '生成中…' : 'Generating…'
}

export default function DirectorBoard({
  project,
  results,
  zh,
  disabled,
  running,
  onSelectNode,
  onRegenerate,
  onRetryFailed,
  onAssemblePreview,
  onUseAsStartFrame,
  onExtendFromVideo,
  onOpenAutopilot
}: Props) {
  const novels = project.nodes.filter((node) => node.kind === 'novel')
  const novel = novels.at(-1)
  if (!novel) {
    return (
      <div className="studio-director-empty">
        <Clapperboard size={32} strokeWidth={1.4} aria-hidden />
        <strong>{zh ? '导演故事板' : 'Director Storyboard'}</strong>
        <p>
          {zh
            ? '先输入小说或故事启动一键全自动，这里会以分镜卡片展示每个镜头的画面、配音、BGM 与动画进度，并支持单镜重绘。'
            : 'Start AI autopilot with a story to review each shot’s image, voiceover, BGM, and animation here, with one-click single-shot regeneration.'}
        </p>
        <Button size="sm" type="button" variant="default" disabled={disabled} onClick={onOpenAutopilot}>
          <Sparkles size={15} aria-hidden />
          {zh ? '打开 AI 全自动导演' : 'Open AI Autopilot'}
        </Button>
      </div>
    )
  }

  const states = new Map(results.map((entry) => [entry.id, entry]))
  const childOfNovel = new Set(project.edges.filter((edge) => edge.source === novel.id).map((edge) => edge.target))
  const shots = project.nodes
    .filter((node) => node.kind === 'shot' && childOfNovel.has(node.id))
    .toSorted((a, b) => (a.shot?.number ?? 0) - (b.shot?.number ?? 0))
  const musicNode = project.nodes.find((node) => node.kind === 'music' && childOfNovel.has(node.id))
  const musicState = musicNode ? states.get(musicNode.id) : undefined
  const musicAsset = musicState?.asset ?? musicNode?.asset

  let imgDone = 0,
    voiceDone = 0,
    vidDone = 0,
    imgTotal = 0,
    voiceTotal = 0,
    vidTotal = 0
  const failedIds: string[] = []
  const collectFailed = (nodeId: string | undefined, state: StudioNodeState | undefined) => {
    if (!nodeId || !state) return
    if ((state.state === 'failed' || state.state === 'paused') && state.retryable !== false) {
      failedIds.push(nodeId)
    }
  }

  const cards = shots.map((shot, index) => {
    const childIds = new Set(project.edges.filter((edge) => edge.source === shot.id).map((edge) => edge.target))
    const imageNode = project.nodes.find((n) => n.kind === 'image' && childIds.has(n.id))
    const speechNode = project.nodes.find((n) => n.kind === 'speech' && childIds.has(n.id))
    const videoNode = project.nodes.find((n) => n.kind === 'video' && childIds.has(n.id))
    const imageState = imageNode ? states.get(imageNode.id) : undefined
    const speechState = speechNode ? states.get(speechNode.id) : undefined
    const videoState = videoNode ? states.get(videoNode.id) : undefined
    if (imageNode) {
      imgTotal++
      if (imageState?.asset || imageNode.asset) imgDone++
      collectFailed(imageNode.id, imageState)
    }
    if (speechNode) {
      voiceTotal++
      if (speechState?.asset || speechNode.asset) voiceDone++
      collectFailed(speechNode.id, speechState)
    }
    if (videoNode) {
      vidTotal++
      if (videoState?.asset || videoNode.asset) vidDone++
      collectFailed(videoNode.id, videoState)
    }
    return {
      shot,
      number: shot.shot?.number ?? index + 1,
      imageNode,
      speechNode,
      videoNode,
      imageState,
      speechState,
      videoState,
      imageAsset: imageState?.asset ?? imageNode?.asset,
      speechAsset: speechState?.asset ?? speechNode?.asset,
      videoAsset: videoState?.asset ?? videoNode?.asset
    }
  })
  collectFailed(musicNode?.id, musicState)

  return (
    <div className="studio-director-board">
      <header className="studio-director-header">
        <div>
          <strong>{novel.text}</strong>
          <p role="status">
            {zh ? '图片' : 'Image'} {imgDone}/{imgTotal}
            {voiceTotal > 0 ? ` · ${zh ? '配音' : 'Voice'} ${voiceDone}/${voiceTotal}` : ''}
            {musicNode ? ` · BGM ${musicAsset ? 1 : 0}/1` : ''}
            {' · '}
            {zh ? '动画' : 'Video'} {vidDone}/{vidTotal}
            {failedIds.length > 0 ? ` · ${zh ? '失败' : 'Failed'} ${failedIds.length}` : ''}
            {running ? (zh ? ' · 全自动生成中…' : ' · Autopilot running…') : ''}
          </p>
        </div>
        <div className="studio-director-header-actions">
          {failedIds.length > 0 && (
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={disabled || running}
              onClick={() => onRetryFailed(failedIds)}>
              <RefreshCw size={14} aria-hidden />
              {zh ? `一键重试失败项 (${failedIds.length})` : `Retry Failed (${failedIds.length})`}
            </Button>
          )}
          <Button
            size="sm"
            type="button"
            variant="default"
            disabled={disabled || running || (vidDone === 0 && voiceDone === 0)}
            onClick={() => onAssemblePreview(novel.id)}>
            <Film size={14} aria-hidden />
            {zh ? '更新入轨并渲染预览' : 'Assemble & Render Preview'}
          </Button>
          <Button size="sm" type="button" variant="outline" disabled={disabled} onClick={onOpenAutopilot}>
            <Sparkles size={14} aria-hidden />
            {zh ? '新建故事' : 'New Story'}
          </Button>
        </div>
      </header>

      <div className="studio-director-grid">
        {cards.map((card) => (
          <article className="studio-shot-card" key={card.shot.id}>
            <div className="studio-shot-card-head">
              <span className="studio-shot-num">{zh ? `镜头 ${card.number}` : `Shot ${card.number}`}</span>
              <span className="studio-shot-status" data-status={card.videoState?.state ?? card.imageState?.state}>
                {statusBadge(card.videoState ?? card.imageState, zh)}
              </span>
            </div>
            <p className="studio-shot-narration">{card.shot.shot?.narration || card.shot.text}</p>
            {card.shot.shot?.camera && <small className="studio-shot-meta">{card.shot.shot.camera}</small>}

            <div className="studio-shot-media" data-aspect={project.aspect}>
              {card.videoAsset ? (
                <AssetPreview asset={card.videoAsset} />
              ) : card.imageAsset ? (
                <AssetPreview asset={card.imageAsset} />
              ) : (
                <div className="studio-shot-placeholder">
                  <Image size={18} aria-hidden />
                  <span>{statusBadge(card.imageState, zh)}</span>
                </div>
              )}
            </div>

            {card.speechAsset && (
              <div className="studio-shot-audio">
                <AssetPreview asset={card.speechAsset} />
              </div>
            )}

            {(card.imageState?.state === 'failed' ||
              card.speechState?.state === 'failed' ||
              card.videoState?.state === 'failed') && (
              <p className="studio-shot-error" role="alert">
                {card.videoState?.message || card.imageState?.message || card.speechState?.message}
              </p>
            )}

            <div className="studio-shot-actions">
              {card.imageNode && (
                <button
                  type="button"
                  disabled={disabled || running}
                  onClick={() => onRegenerate(card.imageNode!.id)}
                  title={zh ? '重新生成本镜首帧图' : 'Regenerate image'}>
                  <RefreshCw size={12} aria-hidden />
                  {zh ? '重绘图片' : 'Redo img'}
                </button>
              )}
              {card.speechNode && (
                <button
                  type="button"
                  disabled={disabled || running}
                  onClick={() => onRegenerate(card.speechNode!.id)}
                  title={zh ? '重新合成配音' : 'Regenerate voiceover'}>
                  <Volume2 size={12} aria-hidden />
                  {zh ? '重配音' : 'Redo voice'}
                </button>
              )}
              {card.videoNode && (
                <button
                  type="button"
                  disabled={disabled || running}
                  onClick={() => onRegenerate(card.videoNode!.id)}
                  title={zh ? '重新生成本镜动画视频' : 'Regenerate animation'}>
                  <Film size={12} aria-hidden />
                  {zh ? '重生动画' : 'Redo video'}
                </button>
              )}
              {card.videoAsset && onExtendFromVideo && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onExtendFromVideo(card.videoAsset!)}
                  title={
                    zh ? '提取本镜视频最后一帧作为下镜首帧无缝续拍' : 'Capture last frame as start frame for next shot'
                  }>
                  <StepForward size={12} aria-hidden />
                  {zh ? '尾帧续拍' : 'Extend'}
                </button>
              )}
              {card.imageAsset && onUseAsStartFrame && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onUseAsStartFrame(card.imageAsset!)}
                  title={zh ? '将此首帧固定到底部「首尾帧生视频」栏续拍新镜头' : 'Pin keyframe as start frame in Flow'}>
                  <Video size={12} aria-hidden />
                  {zh ? '设为首帧' : 'Use frame'}
                </button>
              )}
              <button
                type="button"
                disabled={disabled}
                onClick={() => onSelectNode((card.videoNode ?? card.imageNode ?? card.shot).id)}>
                {zh ? '调参' : 'Edit'}
              </button>
            </div>
          </article>
        ))}

        {musicNode && (
          <article className="studio-shot-card studio-bgm-card">
            <div className="studio-shot-card-head">
              <span className="studio-shot-num">
                <Music size={13} aria-hidden /> {zh ? '背景音乐 BGM' : 'Soundtrack BGM'}
              </span>
              <span className="studio-shot-status" data-status={musicState?.state}>
                {statusBadge(musicState, zh)}
              </span>
            </div>
            <p className="studio-shot-narration">{musicNode.text}</p>
            {musicAsset ? (
              <div className="studio-shot-audio">
                <AssetPreview asset={musicAsset} />
              </div>
            ) : (
              <div className="studio-shot-placeholder">
                <Music size={18} aria-hidden />
                <span>{statusBadge(musicState, zh)}</span>
              </div>
            )}
            <div className="studio-shot-actions">
              <button type="button" disabled={disabled || running} onClick={() => onRegenerate(musicNode.id)}>
                <RefreshCw size={12} aria-hidden />
                {zh ? '重生 BGM' : 'Redo BGM'}
              </button>
              <button type="button" disabled={disabled} onClick={() => onSelectNode(musicNode.id)}>
                {zh ? '调参' : 'Edit'}
              </button>
            </div>
          </article>
        )}
      </div>
    </div>
  )
}
