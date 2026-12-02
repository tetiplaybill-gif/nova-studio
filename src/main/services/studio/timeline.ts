import path from 'node:path'

import type { StudioProject, SubtitleCue } from '@shared/ipc/schemas/studioCanvas'

export const demux: Record<string, string> = {
  '.png': 'png_pipe',
  '.jpg': 'jpeg_pipe',
  '.jpeg': 'jpeg_pipe',
  '.webp': 'webp_pipe',
  '.mp4': 'mov',
  '.mov': 'mov',
  '.m4a': 'mov',
  '.webm': 'matroska',
  '.wav': 'wav',
  '.mp3': 'mp3',
  '.flac': 'flac'
}
const dec = (v: number) => Number(v.toFixed(5)).toString()

function srtStamp(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3600000)
  const m = Math.floor((ms % 3600000) / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  const rem = ms % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`
}

export function formatSrt(subtitles: readonly SubtitleCue[]): string {
  return subtitles
    .filter((cue) => cue.end > cue.start && cue.text.trim())
    .toSorted((a, b) => a.start - b.start)
    .map(
      (cue, idx) =>
        `${idx + 1}\n${srtStamp(cue.start)} --> ${srtStamp(cue.end)}\n${cue.text.replace(/\r?\n/g, ' ').trim()}\n`
    )
    .join('\n')
}

function escapeSubtitlesPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
}

export function timelineArgs(
  project: StudioProject,
  files: Map<string, string>,
  output: string,
  effect?: 'monochrome' | 'mirror-horizontal' | 'mirror-vertical',
  preview = false,
  subtitlePath?: string
): { args: string[]; seconds: number } {
  if (!project.clips.length) throw Error('Timeline is empty')
  const ordered = [...project.clips].sort(
    (a, b) => Number(a.track === 'B-Roll') - Number(b.track === 'B-Roll') || a.start - b.start
  )
  const seconds = Math.max(...ordered.map((c) => c.start + c.length))
  if (seconds > 1800) throw Error('Timeline exceeds 30 minutes')
  const [width, height] = project.aspect === '16:9' ? [1280, 720] : project.aspect === '9:16' ? [720, 1280] : [960, 960]
  const w = preview ? width / 2 : width,
    h = preview ? height / 2 : height
  const format = preview ? 'mp4' : project.format
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-n']
  const vf = [
    'color=c=black:s=' + w + 'x' + h + ':r=30:d=' + dec(seconds) + '[v0]',
    'anullsrc=r=48000:cl=stereo,atrim=duration=' + dec(seconds) + '[silence]'
  ]
  let pictures = 0
  const voiceSounds: string[] = []
  const bgmSounds: string[] = []
  const hasVoiceover = ordered.some((c) => c.track === 'Voiceover')
  for (const [i, c] of ordered.entries()) {
    const file = files.get(c.asset.key),
      ext = path.extname(c.asset.key).toLowerCase()
    if (!file || !demux[ext]) throw Error('Invalid media input')
    const visual = c.track === 'Video' || c.track === 'B-Roll'
    if (visual ? !['image', 'video'].includes(c.asset.type) : c.asset.type !== 'audio')
      throw Error('Asset does not match track')
    args.push('-threads', '2', '-protocol_whitelist', 'file,pipe', '-f', demux[ext])
    if (c.asset.type === 'image') args.push('-loop', '1', '-framerate', '30')
    const endSpeed = c.endSpeed ?? c.speed
    args.push('-ss', dec(c.trim), '-t', dec((c.length * (c.speed + endSpeed)) / 2), '-i', file)
    let input = '[' + i + (visual ? ':v]' : ':a]'),
      speed = c.speed
    // Use short constant-speed slices to ramp both audio and video over the same source intervals.
    if (Math.abs(endSpeed - c.speed) > 0.001) {
      const count = Math.min(16, Math.max(2, Math.floor(c.length * 4))),
        segment = c.length / count
      const labels = Array.from({ length: count }, (_, j) => '[r' + i + 'x' + j + ']')
      vf.push(input + (visual ? 'split' : 'asplit') + '=' + count + labels.join(''))
      let start = 0
      for (let j = 0; j < count; j++) {
        const rate = c.speed + ((endSpeed - c.speed) * (j + 0.5)) / count
        const end = start + rate * segment
        vf.push(
          labels[j] +
            (visual ? 'trim' : 'atrim') +
            '=start=' +
            dec(start) +
            ':end=' +
            dec(end) +
            (visual ? ',setpts=(PTS-STARTPTS)/' + dec(rate) + ',fps=30' : ',asetpts=PTS-STARTPTS,atempo=' + dec(rate)) +
            '[q' +
            i +
            'x' +
            j +
            ']'
        )
        start = end
      }
      input = '[ramp' + i + ']'
      speed = 1
      vf.push(
        labels.map((_, j) => '[q' + i + 'x' + j + ']').join('') +
          'concat=n=' +
          count +
          ':v=' +
          (visual ? '1:a=0' : '0:a=1') +
          input
      )
    }
    const fade = Math.min(c.fade, c.length / 2),
      fin = dec(fade),
      fout = dec(c.length - fade)
    if (visual) {
      const f =
        input +
        'setpts=(PTS-STARTPTS)/' +
        dec(speed) +
        ',fps=30,scale=' +
        w +
        ':' +
        h +
        ':force_original_aspect_ratio=decrease,pad=' +
        w +
        ':' +
        h +
        ':(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuva420p'
      vf.push(
        f +
          (fade ? ',fade=t=in:st=0:d=' + fin + ':alpha=1,fade=t=out:st=' + fout + ':d=' + fin + ':alpha=1' : '') +
          ',setpts=PTS+' +
          dec(c.start) +
          '/TB[p' +
          i +
          ']'
      )
      vf.push(
        '[v' +
          pictures +
          '][p' +
          i +
          "]overlay=eof_action=pass:repeatlast=0:enable='between(t," +
          dec(c.start) +
          ',' +
          dec(c.start + c.length) +
          ")'[v" +
          (pictures + 1) +
          ']'
      )
      pictures++
    } else {
      const bgmGain = c.track === 'BGM' && hasVoiceover ? ',volume=0.22' : ''
      vf.push(
        input +
          'asetpts=PTS-STARTPTS,atempo=' +
          dec(speed) +
          ',atrim=duration=' +
          dec(c.length) +
          (fade ? ',afade=t=in:d=' + fin + ',afade=t=out:st=' + fout + ':d=' + fin : '') +
          bgmGain +
          ',adelay=' +
          Math.round(c.start * 1000) +
          ':all=1[a' +
          i +
          ']'
      )
      if (c.track === 'BGM') bgmSounds.push('[a' + i + ']')
      else voiceSounds.push('[a' + i + ']')
    }
  }
  if (voiceSounds.length > 0 && bgmSounds.length > 0) {
    // Auto-duck BGM cleanly underneath Voiceover using sidechain compression + -13dB bed level.
    vf.push(
      '[silence]' +
        voiceSounds.join('') +
        'amix=inputs=' +
        (voiceSounds.length + 1) +
        ':duration=first:normalize=0,asplit=2[vo_main][vo_sc]'
    )
    vf.push(
      bgmSounds.length > 1
        ? bgmSounds.join('') + 'amix=inputs=' + bgmSounds.length + ':duration=longest:normalize=0[bgm_bus]'
        : bgmSounds[0] + 'anull[bgm_bus]'
    )
    vf.push('[bgm_bus][vo_sc]sidechaincompress=threshold=0.03:ratio=4:attack=30:release=350[bgm_duck]')
    vf.push('[vo_main][bgm_duck]amix=inputs=2:duration=first:normalize=0,alimiter=latency=1[audio]')
  } else {
    const sounds = ['[silence]', ...voiceSounds, ...bgmSounds]
    vf.push(sounds.join('') + 'amix=inputs=' + sounds.length + ':duration=first:normalize=0,alimiter=latency=1[audio]')
  }
  let videoOut = '[v' + pictures + ']'
  if (effect) {
    const filter = { monochrome: 'hue=s=0', 'mirror-horizontal': 'hflip', 'mirror-vertical': 'vflip' }[effect]
    if (!filter) throw Error('Unsupported effect')
    vf.push(videoOut + filter + '[filtered]')
    videoOut = '[filtered]'
  }
  if (subtitlePath) {
    const portrait = project.aspect === '9:16'
    const fontSize = portrait ? (preview ? 13 : 16) : preview ? 15 : 22
    const marginV = portrait ? (preview ? 54 : 64) : preview ? 16 : 28
    const marginH = portrait ? 24 : 20
    vf.push(
      `${videoOut}subtitles='${escapeSubtitlesPath(subtitlePath)}':force_style='FontSize=${fontSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,MarginV=${marginV},MarginL=${marginH},MarginR=${marginH}'[subbed]`
    )
    videoOut = '[subbed]'
  }
  args.push(
    '-filter_complex_threads',
    '1',
    '-filter_complex',
    vf.join(';'),
    '-map',
    videoOut,
    '-map',
    '[audio]',
    '-threads',
    '2'
  )
  if (preview) args.push('-preset', 'veryfast', '-crf', '26')
  if (format === 'prores')
    args.push('-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le', '-c:a', 'pcm_s16le')
  else args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart')
  args.push('-t', dec(seconds), '-f', format === 'mp4' ? 'mp4' : 'mov', output)
  return { args, seconds }
}
