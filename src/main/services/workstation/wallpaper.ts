import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'

/** Subfolder of the NOVA media root that `nova-media://` may stream wallpapers from. */
export const WALLPAPER_FOLDER = 'wallpaper'
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const VIDEO = new Set(['.mp4', '.webm', '.mov'])
export const WALLPAPER_MAX_BYTES = 300 * 1024 * 1024
export const WALLPAPER_EXTENSIONS = [...IMAGE, ...VIDEO].map((ext) => ext.slice(1))

export type WallpaperKind = 'image' | 'video'
export type WallpaperImport =
  | { ok: true; path: string; kind: WallpaperKind; name: string }
  | { ok: false; error: 'unsupported' | 'too_large' }

export function wallpaperKind(file: string): WallpaperKind | null {
  const ext = path.extname(file).toLowerCase()
  return IMAGE.has(ext) ? 'image' : VIDEO.has(ext) ? 'video' : null
}

/**
 * Copies the chosen file into the app-owned wallpaper folder, so the renderer only ever streams a
 * file NOVA owns, and removes the previous wallpaper copy.
 */
export async function importWallpaper(root: string, source: string): Promise<WallpaperImport> {
  const kind = wallpaperKind(source)
  if (!kind) return { ok: false, error: 'unsupported' }
  const info = await stat(source)
  if (!info.isFile()) return { ok: false, error: 'unsupported' }
  if (info.size > WALLPAPER_MAX_BYTES) return { ok: false, error: 'too_large' }
  const folder = path.join(root, WALLPAPER_FOLDER)
  await mkdir(folder, { recursive: true })
  const target = path.join(folder, `${randomUUID()}${path.extname(source).toLowerCase()}`)
  await copyFile(source, target)
  for (const entry of await readdir(folder)) {
    const file = path.join(folder, entry)
    if (file !== target) await rm(file, { force: true, recursive: true })
  }
  return { ok: true, path: target, kind, name: path.basename(source) }
}

export async function clearWallpaper(root: string): Promise<void> {
  await rm(path.join(root, WALLPAPER_FOLDER), { force: true, recursive: true })
}
