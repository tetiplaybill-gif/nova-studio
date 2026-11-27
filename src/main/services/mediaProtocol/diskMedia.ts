import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'

import parseRange from 'range-parser'

const mime: Record<string, string> = {
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.opus': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.pcm': 'application/octet-stream'
}
export const DISK_MEDIA_SCHEME = 'nova-media'
export const DISK_MEDIA_DECLARATION = {
  scheme: DISK_MEDIA_SCHEME,
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true }
}
export class DiskMedia {
  private grants = new Map<string, { file: string; root: string; owner: number }>()
  async grant(root: string, file: string, owner: number) {
    const canonical = await realpath(file)
    const base = await realpath(root)
    const parts = path.relative(base, canonical).split(path.sep)
    if (
      parts.length !== 2 ||
      !['videos', 'speech', 'studio-assets', 'wallpaper'].includes(parts[0]) ||
      !mime[path.extname(canonical).toLowerCase()]
    )
      return null
    for (const [id, item] of this.grants)
      if (item.file === canonical && item.owner === owner) return 'nova-media://asset/' + id
    const id = randomUUID()
    this.grants.set(id, { file: canonical, root: base, owner })
    return 'nova-media://asset/' + id
  }
  owner(id: string) {
    return this.grants.get(id)?.owner
  }
  revoke(owner: number) {
    for (const [id, item] of this.grants) if (item.owner === owner) this.grants.delete(id)
  }
  async serve(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const item = this.grants.get(url.pathname.slice(1))
    if (url.hostname !== 'asset' || !item) return new Response(null, { status: 404 })
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
    try {
      if ((await realpath(item.file)) !== item.file) return new Response(null, { status: 404 })
      const file = await open(item.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      let streaming = false
      try {
        const stat = await file.stat()
        if (!stat.isFile()) return new Response(null, { status: 404 })
        const size = stat.size
        const headers = new Headers({
          'Content-Type': mime[path.extname(item.file).toLowerCase()],
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        })
        const range = request.headers.get('range')
        const slices = range ? parseRange(size, range) : undefined
        if (range && (!Array.isArray(slices) || slices.type !== 'bytes' || slices.length !== 1)) {
          headers.set('Content-Range', 'bytes */' + size)
          return new Response(null, { status: 416, headers })
        }
        const part = Array.isArray(slices) ? slices[0] : undefined
        if (part) headers.set('Content-Range', `bytes ${part.start}-${part.end}/${size}`)
        headers.set('Content-Length', String(part ? part.end - part.start + 1 : size))
        const init = { status: part ? 206 : 200, headers }
        if (!size || request.method === 'HEAD') return new Response(null, init)
        const stream = file.createReadStream({ ...part, autoClose: true, signal: request.signal })
        streaming = true
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, init)
      } finally {
        if (!streaming) await file.close()
      }
    } catch {
      return new Response(null, { status: 404 })
    }
  }
}
