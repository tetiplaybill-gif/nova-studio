import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

import StreamZip from 'node-stream-zip'

import artifacts from './ffmpegArtifacts.json'

const wheelVersion = '0.8.1'
type Artifact = (typeof artifacts)[keyof typeof artifacts]
export function artifactFor(platform: string = process.platform, arch: string = process.arch): Artifact | null {
  return Object.hasOwn(artifacts, platform + '-' + arch)
    ? artifacts[(platform + '-' + arch) as keyof typeof artifacts]
    : null
}
const execute = promisify(execFile)
class VerifiedBytes extends Transform {
  count = 0
  private hash = createHash('sha256')
  constructor(
    private size: number,
    private digest: string
  ) {
    super()
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    this.count += chunk.length
    if (this.count > this.size) {
      done(Error('Download exceeded the published file size'))
      return
    }
    this.hash.update(chunk)
    done(null, chunk)
  }
  override _flush(done: TransformCallback) {
    done(
      this.count === this.size && this.hash.digest('hex') === this.digest
        ? null
        : Error('FFmpeg SHA-256 verification failed')
    )
  }
}
const known = new Map<string, string>()
function folder(base: string, a: Artifact) {
  return path.join(base, 'runtimes', 'ffmpeg', wheelVersion, a.binarySha256)
}
function name(a: Artifact) {
  return a.entry.endsWith('.exe') ? 'ffmpeg.exe' : 'ffmpeg'
}
export async function installedFfmpeg(base: string, a = artifactFor()) {
  if (!a) return null
  const executable = path.join(folder(base, a), name(a))
  try {
    const s = await lstat(executable)
    if (
      !s.isFile() ||
      s.size !== a.binaryBytes ||
      (await realpath(executable)) !== path.join(await realpath(base), path.relative(base, executable))
    )
      return null
    await access(executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    const key = [s.dev, s.ino, s.size, s.ctimeMs, s.mtimeMs].join(':')
    if (known.get(executable) !== key) {
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(executable)) hash.update(chunk)
      if (hash.digest('hex') !== a.binarySha256) return null
      known.set(executable, key)
    }
    return executable
  } catch {
    return null
  }
}
async function download(base: string, a: Artifact, fetchArchive: typeof fetch) {
  const ready = await installedFfmpeg(base, a)
  if (ready) return ready
  const target = folder(base, a),
    parent = path.dirname(target)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  if ((await realpath(parent)) !== path.join(await realpath(base), path.relative(base, parent)))
    throw Error('Runtime directory changed')
  const stage = await mkdtemp(path.join(parent, '.download-'))
  try {
    const response = await fetchArchive(a.url, {
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(180000)
    })
    if (!response.ok || !response.body) throw Error('Download unavailable')
    const archive = path.join(stage, 'runtime.whl')
    const reader = response.body.getReader()
    async function* chunks() {
      try {
        while (true) {
          const part = await reader.read()
          if (part.done) break
          yield part.value
        }
      } finally {
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    }
    await pipeline(
      Readable.from(chunks()),
      new VerifiedBytes(a.bytes, a.sha256),
      createWriteStream(archive, { flags: 'wx', mode: 0o600 })
    )
    const payload = path.join(stage, 'payload')
    await mkdir(payload, { mode: 0o700 })
    const executable = path.join(payload, name(a))
    const zip = new StreamZip.async({ file: archive })
    try {
      const entry = await zip.entry(a.entry)
      if (!entry || entry.isDirectory || entry.size !== a.binaryBytes) throw Error('Unexpected binary in archive')
      await pipeline(
        await zip.stream(a.entry),
        new VerifiedBytes(a.binaryBytes, a.binarySha256),
        createWriteStream(executable, { flags: 'wx', mode: 0o600 })
      )
      const license = await zip.entryData('imageio_ffmpeg-' + wheelVersion + '.dist-info/licenses/LICENSE')
      await writeFile(path.join(payload, 'IMAGEIO-LICENSE.txt'), license, { flag: 'wx' })
    } finally {
      await zip.close()
    }
    await chmod(executable, 0o700)
    const { stdout } = await execute(executable, ['-hide_banner', '-L'], {
      timeout: 12000,
      maxBuffer: 100000,
      windowsHide: true
    })
    if (!stdout.trim()) throw Error('FFmpeg did not report a license')
    await writeFile(path.join(payload, 'FFMPEG-LICENSE.txt'), stdout, { flag: 'wx' })
    try {
      await rename(payload, target)
    } catch (error) {
      if (!(await installedFfmpeg(base, a))) {
        const existing = await lstat(target).catch(() => null)
        if (
          !existing?.isDirectory() ||
          (await realpath(target)) !== path.join(await realpath(base), path.relative(base, target))
        )
          throw error
        // Repair only the three managed files. A failed replacement leaves unrelated data intact.
        for (const file of ['FFMPEG-LICENSE.txt', 'IMAGEIO-LICENSE.txt', name(a)])
          await rename(path.join(payload, file), path.join(target, file))
      }
    }
    const verified = await installedFfmpeg(base, a)
    if (!verified) throw Error('Installed binary failed verification')
    return verified
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
const installing = new Map<string, Promise<string>>()
export async function installFfmpeg(base: string, fetchArchive: typeof fetch = fetch) {
  const a = artifactFor()
  if (!a) throw Error('Unsupported platform')
  let active = installing.get(base)
  if (!active) {
    active = download(base, a, fetchArchive).finally(() => {
      installing.delete(base)
    })
    installing.set(base, active)
  }
  return active
}
export async function runtimeLicense(base: string) {
  const binary = await installedFfmpeg(base)
  if (!binary) return ''
  const license = path.join(path.dirname(binary), 'FFMPEG-LICENSE.txt')
  const s = await lstat(license).catch(() => null)
  if (
    !s?.isFile() ||
    s.size > 12000 ||
    (await realpath(license)) !== path.join(await realpath(path.dirname(binary)), 'FFMPEG-LICENSE.txt')
  )
    return ''
  return readFile(license, 'utf8')
}

export async function resolveStudioFfmpeg(base: string) {
  const filename = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((p) => path.isAbsolute(p))
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  for (const dir of new Set(dirs)) {
    const file = path.join(dir, filename)
    try {
      const executable = await realpath(file)
      if (!(await lstat(executable)).isFile()) continue
      await access(executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
      return executable
    } catch {
      /* continue through absolute search path */
    }
  }
  return installedFfmpeg(base)
}
