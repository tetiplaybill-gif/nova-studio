import { execFile } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { demux } from './timeline'
const run = promisify(execFile)
/** Stage a decoded, bounded WAV; the optional installed Demucs CLI never handles an arbitrary project path. */
export async function separateVocals<T>(
  demucs: string,
  ffmpeg: string,
  input: string,
  signal: AbortSignal,
  consume: (v: string, m: string) => Promise<T>
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nova-stems-')),
    wave = path.join(dir, 'input.wav')
  const type = demux[path.extname(input)]
  if (!type) throw Error('Unsupported audio format')
  try {
    await run(
      ffmpeg,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-f',
        type,
        '-i',
        input,
        '-vn',
        '-t',
        '301',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        '-f',
        'wav',
        wave
      ],
      { signal, timeout: 60000, cwd: dir, windowsHide: true }
    )
    if ((await stat(wave)).size > 44100 * 4 * 300 + 8192) throw Error('Use an audio clip of five minutes or less')
    await run(
      demucs,
      [
        '-n',
        'htdemucs',
        '-d',
        'cpu',
        '-j',
        '0',
        '--shifts',
        '0',
        '--two-stems',
        'vocals',
        '--filename',
        '{stem}.{ext}',
        '-o',
        dir,
        wave
      ],
      { signal, timeout: 30 * 60_000, cwd: dir, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
    )
    return await consume(path.join(dir, 'htdemucs', 'vocals.wav'), path.join(dir, 'htdemucs', 'no_vocals.wav'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
