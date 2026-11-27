import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import { DiskMedia } from '../diskMedia'

it('streams bounded ranges, rejects outside files, and releases a window grant', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-media-'))
  const dir = path.join(root, 'videos')
  await mkdir(dir)
  const file = path.join(dir, 'scene.mp4')
  await writeFile(file, Buffer.from('abcdef'))
  const disk = new DiskMedia()
  const url = await disk.grant(root, file, 42)
  expect(url).toBeTruthy()
  if (!url) throw Error()
  expect(disk.owner(new URL(url).pathname.slice(1))).toBe(42)
  const response = await disk.serve(new Request(url, { headers: { Range: 'bytes=2-4' } }))
  expect(response.status).toBe(206)
  expect(response.headers.get('Content-Range')).toBe('bytes 2-4/6')
  expect(await response.text()).toBe('cde')
  expect((await disk.serve(new Request(url, { headers: { Range: 'bytes=99-' } }))).status).toBe(416)
  const outside = path.join(root, 'unrelated.mp4')
  await writeFile(outside, 'private')
  const link = path.join(dir, 'link.mp4')
  await symlink(outside, link)
  expect(await disk.grant(root, link, 42)).toBeNull()
  disk.revoke(42)
  expect((await disk.serve(new Request(url))).status).toBe(404)
})
