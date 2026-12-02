import { ChevronDown, Download, Film } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '@cherrystudio/ui'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { ipcApi } from '@renderer/ipc'
import type { StudioAsset, StudioProject, TimelineClip } from '@shared/ipc/schemas/studioCanvas'
import { listNativeVideoFilters } from '@shared/types/novaExtension'
import { trackNames } from '@shared/types/studioCanvas'
import { splitClip } from '@shared/utils/studioGraph'

import { FfmpegSetup } from './FfmpegSetup'

export function AssetPreview({ asset: { key, name, type } }: { asset: StudioAsset }) {
  const [source, setSource] = useState<{ key: string; url: string } | null>(null)
  useEffect(() => {
    let active = true
    void ipcApi
      .request('studio.preview', { key, name, type })
      .then((url) => {
        if (active) setSource(url ? { key, url } : null)
      })
      .catch(() => {
        if (active) setSource(null)
      })
    return () => {
      active = false
    }
  }, [key, name, type])
  if (!source || source.key !== key) return null
  if (type === 'audio') return <audio controls src={source.url} aria-label={name} />
  if (type === 'video') return <video controls playsInline preload="metadata" src={source.url} aria-label={name} />
  return <img src={source.url} alt={name} />
}

export async function readStudioVideoDuration(asset: StudioAsset): Promise<number> {
  const url = await ipcApi.request('studio.preview', asset)
  if (!url) throw Error(asset.name)
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    const finish = (duration: number) => {
      clearTimeout(timer)
      video.onloadedmetadata = null
      video.onerror = null
      video.removeAttribute('src')
      video.load()
      if (Number.isFinite(duration) && duration >= 0.1 && duration <= 1800) resolve(duration)
      else reject(Error(asset.name))
    }
    const timer = setTimeout(() => finish(NaN), 15000)
    video.preload = 'metadata'
    video.onloadedmetadata = () => finish(video.duration)
    video.onerror = () => finish(NaN)
    video.src = url
  })
}

/** Captures the final visible frame of a generated video clip as a PNG data URL (Google Flow Jump-To / Extend). */
export async function captureStudioVideoLastFrame(asset: StudioAsset): Promise<string> {
  const url = await ipcApi.request('studio.preview', asset)
  if (!url) throw Error(asset.name)
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      video.onloadedmetadata = null
      video.onseeked = null
      video.onerror = null
      video.removeAttribute('src')
      video.load()
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      cleanup()
      reject(Error(message))
    }
    const timer = setTimeout(() => fail('Frame capture timed out'), 15000)
    video.preload = 'auto'
    video.muted = true
    video.playsInline = true
    video.onloadedmetadata = () => {
      const target = Number.isFinite(video.duration) && video.duration > 0.15 ? Math.max(0, video.duration - 0.08) : 0
      try {
        video.currentTime = target
      } catch {
        fail('Cannot seek video')
      }
    }
    video.onseeked = () => {
      if (settled) return
      const w = video.videoWidth || 1280
      const h = video.videoHeight || 720
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        fail('Canvas unavailable')
        return
      }
      ctx.drawImage(video, 0, 0, w, h)
      try {
        const dataUrl = canvas.toDataURL('image/png')
        settled = true
        cleanup()
        resolve(dataUrl)
      } catch {
        fail('Could not encode video frame')
      }
    }
    video.onerror = () => fail('Could not decode video')
    video.src = url
  })
}

export async function readStudioAudioDuration(asset: StudioAsset, fallback = 4): Promise<number> {
  try {
    const url = await ipcApi.request('studio.preview', asset)
    if (!url) return fallback
    return await new Promise((resolve) => {
      const audio = document.createElement('audio')
      const finish = (duration: number) => {
        clearTimeout(timer)
        audio.onloadedmetadata = null
        audio.onerror = null
        audio.removeAttribute('src')
        audio.load()
        resolve(Number.isFinite(duration) && duration >= 0.1 && duration <= 1800 ? duration : fallback)
      }
      const timer = setTimeout(() => finish(NaN), 10000)
      audio.preload = 'metadata'
      audio.onloadedmetadata = () => finish(audio.duration)
      audio.onerror = () => finish(NaN)
      audio.src = url
    })
  } catch {
    return fallback
  }
}
export const timelineKey = (project: StudioProject, scope: string) =>
  JSON.stringify([scope, project.aspect, project.clips, project.subtitles ?? [], project.filterId])

function trackLayout(clips: TimelineClip[]) {
  const ends: number[] = []
  const items = clips
    .toSorted((a, b) => a.start - b.start)
    .map((clip) => {
      const available = ends.findIndex((end) => end <= clip.start)
      const lane = available === -1 ? ends.length : available
      ends[lane] = clip.start + clip.length
      return { clip, lane }
    })
  return { items, lanes: Math.max(1, ends.length) }
}

type Props = {
  scope: string
  installed: () => void
  project: StudioProject
  change: (project: StudioProject) => void
  zh: boolean
  defaultOpen?: boolean
  ffmpeg: boolean
  exporting: boolean
  progress: number
  result: string
  onExport: () => void
  onError: (s: string) => void
  assets: StudioAsset[]
  locked: boolean
  currentTime: number
  onSeek?: (time: number) => void
  onPreview: (preview: { url: string; signature: string }) => void
}
export default function StudioTimeline({
  project: p,
  scope,
  change,
  zh,
  defaultOpen = true,
  ffmpeg,
  installed,
  exporting,
  progress,
  result,
  onExport,
  onError,
  assets,
  locked,
  currentTime,
  onSeek,
  onPreview
}: Props) {
  const { mcpServers } = useMcpServers()
  const filters = listNativeVideoFilters(mcpServers)
  const [open, setOpen] = useState(defaultOpen || p.clips.length > 0)
  useEffect(() => {
    if (p.clips.length > 0) setOpen(true)
  }, [p.clips.length])
  const [selected, setSelected] = useState<string>(),
    [split, setSplit] = useState(1)
  const signature = timelineKey(p, scope)
  const timeStep = Math.max(2, Math.ceil(Math.max(0, ...p.clips.map((clip) => clip.start + clip.length)) / 4))
  const duration = timeStep * 4
  const [preparing, setPreparing] = useState(false)
  async function previewTimeline() {
    setPreparing(true)
    try {
      const url = await ipcApi.request('studio.preview_timeline', { project: p, scope })
      onPreview({ url, signature })
    } catch (e) {
      onError(String(e))
    } finally {
      setPreparing(false)
    }
  }
  const clip = p.clips.find((c) => c.id === selected)
  const put = (c: TimelineClip) => change({ ...p, clips: p.clips.map((x) => (x.id === c.id ? c : x)) })
  function add(asset: StudioAsset, track: TimelineClip['track']) {
    if (locked) return
    if (p.clips.length >= 64) {
      onError(zh ? '时间线已满' : 'Timeline is full')
      return
    }
    if (track === 'Video' || track === 'B-Roll' ? !['image', 'video'].includes(asset.type) : asset.type !== 'audio') {
      onError(zh ? '素材与轨道不匹配' : 'Asset does not match this track')
      return
    }
    const c: TimelineClip = {
      id: crypto.randomUUID(),
      asset,
      track,
      start: Math.max(0, ...p.clips.filter((c) => c.track === track).map((c) => c.start + c.length)),
      trim: 0,
      length: 5,
      speed: 1,
      fade: 0
    }
    change({ ...p, clips: [...p.clips, c] })
    setSelected(c.id)
  }
  const label = (a: string, b: string) => (zh ? a : b)
  return (
    <details className="studio-timeline" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <ChevronDown size={15} aria-hidden />
        {label('剪辑时间线', 'Timeline')}
        <span>
          {p.clips.length > 0
            ? `${p.clips.length} ${label('个片段', 'clips')} · ${currentTime.toFixed(1)} s / ${duration} s`
            : `${currentTime.toFixed(1)} s / ${duration} s`}
        </span>
      </summary>
      <div className="studio-track-list">
        <div className="studio-time-ruler">
          <div className="studio-ruler-lane" aria-hidden="true">
            {[0, 1, 2, 3, 4].map((index) => (
              <span key={index}>{index * timeStep}s</span>
            ))}
          </div>
        </div>
        {trackNames.map((track, i) => {
          const layout = trackLayout(p.clips.filter((c) => c.track === track))
          const isVisual = i < 2
          return (
            <div
              className="studio-track"
              key={track}
              data-track={track}
              onDragOver={(event) => {
                if (!locked && event.dataTransfer.types.includes('text/x-nova-asset')) event.preventDefault()
              }}
              onDrop={(event) => {
                event.preventDefault()
                const item = assets.find((asset) => asset.key === event.dataTransfer.getData('text/x-nova-asset'))
                if (item) add(item, track)
              }}>
              <b>{zh ? ['视频', '补充镜头', '配音', '背景音乐'][i] : track}</b>
              <div className="studio-track-lane" style={{ minHeight: layout.lanes * 25 }}>
                {layout.items.map(({ clip: item, lane }) => (
                  <button
                    key={item.id}
                    type="button"
                    title={item.asset.name + ' · ' + item.start + ' s'}
                    aria-pressed={selected === item.id}
                    style={{
                      insetInlineStart: (item.start / duration) * 100 + '%',
                      width: (item.length / duration) * 100 + '%',
                      top: lane * 25 + 2
                    }}
                    onClick={() => {
                      setSelected(item.id)
                      onSeek?.(item.start)
                    }}>
                    {item.asset.name}
                  </button>
                ))}
                {onSeek && (
                  <i
                    className="studio-playhead"
                    aria-hidden
                    style={{ insetInlineStart: (currentTime / duration) * 100 + '%' }}
                  />
                )}
              </div>
              <select
                aria-label={track}
                disabled={locked}
                value=""
                onChange={(event) => {
                  const asset = assets.find((entry) => entry.key === event.target.value)
                  if (asset) add(asset, track)
                }}>
                <option value="">{label('添加素材', 'Add asset')}</option>
                {assets
                  .filter((asset) => (isVisual ? asset.type !== 'audio' : asset.type === 'audio'))
                  .map((asset) => (
                    <option key={asset.key} value={asset.key}>
                      {asset.name}
                    </option>
                  ))}
              </select>
            </div>
          )
        })}
        {onSeek && (
          <input
            className="studio-seek"
            type="range"
            min="0"
            max={duration}
            step="0.01"
            aria-label={label('播放位置', 'Playback position')}
            value={currentTime}
            onChange={(event) => onSeek(event.target.valueAsNumber)}
          />
        )}
      </div>
      {clip && (
        <fieldset disabled={locked} className="studio-fields studio-clip-fields">
          {(
            [
              ['start', '开始', 'Start', 0, 1800],
              ['trim', '素材入点', 'Source in', 0, 1800],
              ['length', '片段时长', 'Length', 0.1, 1800],
              ['speed', '速度', 'Speed', 0.5, 2],
              ['fade', '淡入淡出', 'Fade', 0, 30]
            ] as const
          ).map(([key, ch, en, min, max]) => (
            <label key={key}>
              {label(ch, en)}
              <input
                type="number"
                min={min}
                max={max}
                step=".1"
                value={clip[key]}
                onChange={(e) => {
                  if (e.target.value && e.target.valueAsNumber >= min && e.target.valueAsNumber <= max)
                    put({ ...clip, [key]: e.target.valueAsNumber })
                }}
              />
            </label>
          ))}
          <label>
            {label('结束速度', 'End speed')}
            <input
              type="number"
              min=".5"
              max="2"
              step=".1"
              value={clip.endSpeed ?? clip.speed}
              onChange={(e) => {
                const v = e.target.valueAsNumber
                if (v >= 0.5 && v <= 2) put({ ...clip, endSpeed: v })
              }}
            />
          </label>
          <label>
            {label('分割点', 'Split at')}
            <input type="number" min=".1" step=".1" value={split} onChange={(e) => setSplit(e.target.valueAsNumber)} />
          </label>
          <button
            onClick={() => {
              try {
                change({ ...p, clips: p.clips.flatMap((c) => (c.id === clip.id ? splitClip(c, split) : [c])) })
              } catch (e) {
                onError(String(e))
              }
            }}>
            {label('分割', 'Split')}
          </button>
          <button onClick={() => change({ ...p, clips: p.clips.filter((c) => c.id !== clip.id) })}>
            {label('移除片段', 'Remove clip')}
          </button>
        </fieldset>
      )}
      <div className="studio-fields studio-output-fields">
        <label>
          {label('画幅', 'Aspect')}
          <select
            aria-label={label('画幅', 'Aspect')}
            disabled={locked}
            value={p.aspect}
            onChange={(e) => change({ ...p, aspect: e.target.value as StudioProject['aspect'] })}>
            {['16:9', '9:16', '1:1'].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        {(filters.length > 0 || p.filterId) && (
          <label>
            {label('扩展滤镜', 'Extension effect')}
            <select
              disabled={locked}
              value={p.filterId ?? ''}
              onChange={(e) => change({ ...p, filterId: e.target.value || undefined })}>
              <option value="">{label('无', 'None')}</option>
              {filters.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {label('格式', 'Format')}
          <select
            aria-label={label('格式', 'Format')}
            disabled={locked}
            value={p.format}
            onChange={(e) => change({ ...p, format: e.target.value as StudioProject['format'] })}>
            {['mp4', 'mov', 'prores'].map((x) => (
              <option key={x} value={x}>
                {x.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
        <Button
          size="sm"
          variant="outline"
          disabled={!ffmpeg || locked || preparing || exporting || !p.clips.length}
          onClick={() => void previewTimeline()}>
          <Film size={15} aria-hidden />
          {preparing
            ? label('正在生成预览', 'Rendering preview') + ' ' + progress + '%'
            : label('生成时间线预览', 'Render timeline preview')}
        </Button>
        <Button size="sm" onClick={onExport} disabled={!ffmpeg || locked || exporting || !p.clips.length}>
          <Download size={15} aria-hidden />
          {exporting ? progress + '%' : label('导出视频', 'Export film')}
        </Button>
        <FfmpegSetup available={ffmpeg} installed={installed} zh={zh} />
        {result && <output>{result}</output>}
      </div>
    </details>
  )
}
