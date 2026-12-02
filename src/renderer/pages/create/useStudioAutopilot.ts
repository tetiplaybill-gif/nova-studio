import { useCallback, useEffect, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { useTranslation } from 'react-i18next'

import { ipcApi } from '@renderer/ipc'
import type { StudioAsset, StudioNodeState, StudioProject, SubtitleCue } from '@shared/ipc/schemas/studioCanvas'

import type { AutoRunOptions } from './StoryboardPanel'
import { readStudioAudioDuration, readStudioVideoDuration, timelineKey } from './StudioTimeline'

interface AutopilotParams {
  project: StudioProject
  setProject: Dispatch<SetStateAction<StudioProject>>
  generation: MutableRefObject<StudioProject>
  scope: string
  activeScope: MutableRefObject<string>
  revision: string
  setRevision: Dispatch<SetStateAction<string>>
  setDirty: Dispatch<SetStateAction<boolean>>
  locked: boolean
  busy: boolean
  available: boolean
  jobs: {
    running: boolean
    nodes: StudioNodeState[]
  }
  setJobsRunning: () => void
  zh: boolean
  command: (fn: () => Promise<unknown>) => Promise<void>
  report: (e: unknown) => void
  onSelect: (id: string | undefined) => void
  onSelectAsset: (key: string | undefined) => void
  onStage: (stage: 'flow' | 'scenebuilder' | 'graph') => void
  onFocusStoryboard: (novelId: string) => void
  onFilm: (film: { url: string; signature: string } | undefined) => void
  onFilmTime: (time: number) => void
}

export function useStudioAutopilot({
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
  onSelect,
  onSelectAsset,
  onStage,
  onFocusStoryboard,
  onFilm,
  onFilmTime
}: AutopilotParams) {
  const { t } = useTranslation()
  const [autoPipeline, setAutoPipeline] = useState<{
    novelId: string
    started: boolean
    autoPreview: boolean
    autoExport: boolean
    autoSubtitles: boolean
  } | null>(null)

  const runAutoStoryboard = async (
    next: StudioProject,
    novelId: string,
    targets: string[],
    options: AutoRunOptions
  ) => {
    if (locked || busy) return
    await command(async () => {
      setProject(next)
      generation.current = next
      onSelect(undefined)
      onSelectAsset(undefined)
      onStage('flow')
      onFocusStoryboard(novelId)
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
      setJobsRunning()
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
        onStage('scenebuilder')
        if (options.autoPreview && available && next.clips.some((c) => c.track === 'Video' || c.track === 'B-Roll')) {
          try {
            const url = await ipcApi.request('studio.preview_timeline', { project: next, scope })
            if (activeScope.current === scope) {
              onFilm({ url, signature: timelineKey(next, scope) })
              onFilmTime(0)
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
    [
      activeScope,
      available,
      command,
      generation,
      jobs.nodes,
      onFilm,
      onFilmTime,
      onStage,
      project,
      report,
      revision,
      scope,
      setDirty,
      setProject,
      setRevision,
      t,
      zh
    ]
  )

  useEffect(() => {
    if (!autoPipeline?.started || jobs.running) return
    const { novelId, autoPreview, autoExport, autoSubtitles } = autoPipeline
    setAutoPipeline(null)
    assembleStoryboard(novelId, { autoPreview, autoExport, autoSubtitles }, false)
  }, [assembleStoryboard, autoPipeline, jobs.running])

  return {
    autoRunning: !!autoPipeline?.started && jobs.running,
    runAutoStoryboard,
    assembleStoryboard
  }
}
