import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearWallpaper, importWallpaper, WALLPAPER_FOLDER, wallpaperKind } from '../wallpaper'

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-wallpaper-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('wallpaper import', () => {
  it('copies the chosen file into the owned folder and keeps only the newest copy', async () => {
    const root = path.join(dir, 'media')
    const first = path.join(dir, 'beach.JPG')
    const second = path.join(dir, 'loop.mp4')
    await fs.writeFile(first, 'jpeg')
    await fs.writeFile(second, 'mp4')

    const a = await importWallpaper(root, first)
    const b = await importWallpaper(root, second)

    expect(a).toMatchObject({ ok: true, kind: 'image', name: 'beach.JPG' })
    expect(b).toMatchObject({ ok: true, kind: 'video', name: 'loop.mp4' })
    const files = await fs.readdir(path.join(root, WALLPAPER_FOLDER))
    expect(files).toHaveLength(1)
    expect(b.ok && path.dirname(b.path)).toBe(path.join(root, WALLPAPER_FOLDER))
    expect(b.ok && (await fs.readFile(b.path, 'utf8'))).toBe('mp4')
    expect(await fs.readFile(second, 'utf8')).toBe('mp4')
  })

  it('refuses other file types and removes the folder on clear', async () => {
    const root = path.join(dir, 'media')
    const script = path.join(dir, 'run.sh')
    await fs.writeFile(script, 'echo')
    expect(await importWallpaper(root, script)).toEqual({ ok: false, error: 'unsupported' })
    expect(wallpaperKind('x.webp')).toBe('image')
    expect(wallpaperKind('x.gif')).toBeNull()

    await fs.mkdir(path.join(root, WALLPAPER_FOLDER), { recursive: true })
    await clearWallpaper(root)
    await expect(fs.stat(path.join(root, WALLPAPER_FOLDER))).rejects.toThrow()
  })
})
