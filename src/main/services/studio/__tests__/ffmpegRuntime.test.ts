import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { expect, it, vi } from 'vitest'

import { artifactFor, installedFfmpeg, installFfmpeg, runtimeLicense } from '../ffmpegRuntime'

it('pins distinct published archives and binaries for each supported target', () => {
  for (const [platform, arch] of [
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['win32', 'x64']
  ]) {
    const a = artifactFor(platform, arch)!
    expect(new URL(a.url).hostname).toBe('files.pythonhosted.org')
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(a.binarySha256).toMatch(/^[0-9a-f]{64}$/)
    expect(a.bytes).toBeGreaterThan(1000000)
  }
  expect(artifactFor('linux', 'arm64')).toBe(null)
})
it.skipIf(!artifactFor())('refuses truncated archives and never exposes a partial runtime', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-ffmpeg-corrupt-'))
  await expect(installFfmpeg(root, async () => new Response('broken'))).rejects.toThrow(/SHA-256/)
  expect(await installedFfmpeg(root)).toBeNull()
  expect(await readdir(path.join(root, 'runtimes', 'ffmpeg', '0.8.1'))).toEqual([])
})
const archive = process.env.NOVA_STUDIO_FFMPEG_WHEEL_FIXTURE
it.skipIf(!archive || !artifactFor())(
  'installs once, executes the actual native binary, exposes license and detects modified bytes',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nova-ffmpeg-runtime-'))
    const get = vi.fn(async () => new Response(new Uint8Array(await readFile(archive!))))
    const [bin, again] = await Promise.all([installFfmpeg(root, get), installFfmpeg(root, get)])
    expect(bin).toBe(again)
    expect(get).toHaveBeenCalledTimes(1)
    expect(await installedFfmpeg(root)).toBe(bin)
    expect(await runtimeLicense(root)).toMatch(/general public license/i)
    expect((await promisify(execFile)(bin, ['-version'])).stdout).toMatch(/ffmpeg version 9/)
    expect(await readFile(path.join(path.dirname(bin), 'IMAGEIO-LICENSE.txt'), 'utf8')).toContain('BSD')
    await writeFile(bin, 'damaged synthetic installation')
    expect(await installedFfmpeg(root)).toBeNull()
    await installFfmpeg(root, get)
    expect(await installedFfmpeg(root)).toBe(bin)
  },
  20000
)
