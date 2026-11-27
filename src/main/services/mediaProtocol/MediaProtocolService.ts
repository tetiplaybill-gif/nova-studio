import { randomUUID } from 'node:crypto'

import { protocol, session } from 'electron'
import parseRange from 'range-parser'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { CHERRY_SERVICE_URL_PATTERNS, isCherryServiceUrl } from '@main/core/security/cherryServiceBlocklist'
import { isAppRendererUrl } from '@main/core/security/validateSender'

import { DiskMedia, DISK_MEDIA_SCHEME } from './diskMedia'
import { CHERRY_MEDIA_SCHEME, MEDIA_KINDS, type MediaEntry, type MediaKind } from './types'

const logger = loggerService.withContext('MediaProtocolService')

/**
 * Serves in-memory binary media to renderer processes over `cherry-media://`.
 *
 * Callers pair every `store()` with a `remove()` — nothing reclaims entries
 * automatically, by design. A single full-screen capture is tens of MB, so one
 * missed `remove()` pins real memory; the guard against that is a test asserting
 * the store is empty once a session ends, not a timer guessing how long a
 * session should have lasted.
 *
 * NOT to be merged into `services/protocol/ProtocolService` — that one registers
 * the app as an OS handler for `cherrystudio://` deep links (external → app),
 * whereas this one answers in-process renderer requests for our own bytes. The
 * scheme registration also has to happen before `app.whenReady()`, which that
 * service's phase cannot express.
 */
@Injectable('MediaProtocolService')
@ServicePhase(Phase.WhenReady)
export class MediaProtocolService extends BaseService {
  private disk = new DiskMedia()
  private owners = new WeakSet<Electron.WebContents>()
  async diskUrl(file: string, sender: Electron.WebContents) {
    if (sender.isDestroyed()) return null
    if (!this.owners.has(sender)) {
      this.owners.add(sender)
      const id = sender.id
      sender.once('destroyed', () => this.disk.revoke(id))
    }
    const id = sender.id
    const url = await this.disk.grant(application.getPath('feature.nova_media.data'), file, id).catch(() => null)
    if (sender.isDestroyed()) {
      this.disk.revoke(id)
      return null
    }
    return url
  }
  private stores = new Map<MediaKind, Map<string, MediaEntry>>()

  protected async onInit(): Promise<void> {
    // `protocol.handle` requires an app-ready process, hence Phase.WhenReady.
    protocol.handle(DISK_MEDIA_SCHEME, (request) => this.disk.serve(request))
    this.registerDisposable(() => protocol.unhandle(DISK_MEDIA_SCHEME))
    protocol.handle(CHERRY_MEDIA_SCHEME, (request) => this.handleRequest(request))
    // Electron keeps one onBeforeRequest listener per session, so this one also refuses requests to
    // Cherry Studio's own services (see cherryServiceBlocklist).
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: [`${CHERRY_MEDIA_SCHEME}://*/*`, `${DISK_MEDIA_SCHEME}://*/*`, ...CHERRY_SERVICE_URL_PATTERNS] },
      (details, callback) => {
        if (isCherryServiceUrl(details.url)) {
          callback({ cancel: true })
          return
        }
        const url = new URL(details.url)
        if (url.protocol === DISK_MEDIA_SCHEME + ':') {
          callback({
            cancel:
              !details.frame ||
              details.frame !== details.frame.top ||
              !isAppRendererUrl(details.frame.url) ||
              details.webContentsId !== this.disk.owner(url.pathname.slice(1))
          })
          return
        }
        const entry = this.stores.get(url.hostname as MediaKind)?.get(url.pathname.slice(1))
        const access = entry?.access
        callback({
          cancel: Boolean(
            access &&
            (details.webContentsId !== access.webContentsId ||
              !details.frame ||
              details.frame !== details.frame.top ||
              !isAppRendererUrl(details.frame.url))
          )
        })
      }
    )
    this.registerDisposable(() => session.defaultSession.webRequest.onBeforeRequest(null))
    this.registerDisposable(() => protocol.unhandle(CHERRY_MEDIA_SCHEME))
    this.registerDisposable(() => this.stores.clear())
    logger.info('Media protocol handler registered', { scheme: CHERRY_MEDIA_SCHEME })
  }

  /**
   * Store a buffer and return its id. The caller owns the entry's lifetime and
   * must pair this with `remove()` — nothing reclaims it automatically.
   */
  store(kind: MediaKind, data: Buffer, mimeType: string, access?: MediaEntry['access']): string {
    const id = randomUUID()
    let kindStore = this.stores.get(kind)
    if (!kindStore) {
      kindStore = new Map()
      this.stores.set(kind, kindStore)
    }
    kindStore.set(id, { data, mimeType, access })
    return id
  }

  /** Remove an entry. Returns whether it existed. */
  remove(kind: MediaKind, id: string): boolean {
    return this.stores.get(kind)?.delete(id) ?? false
  }

  /** Build the URL a renderer loads to read a stored entry. */
  getUrl(kind: MediaKind, id: string): string {
    return `${CHERRY_MEDIA_SCHEME}://${kind}/${id}`
  }

  private handleRequest(request: Request): Response {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    const url = new URL(request.url)
    const kind = url.hostname

    if (!MEDIA_KINDS.has(kind)) {
      return new Response('Unknown media kind', { status: 400 })
    }

    // pathname is "/{id}" — strip the leading slash
    const id = url.pathname.slice(1)
    if (!id) {
      return new Response('Missing media id', { status: 400 })
    }

    const entry = this.stores.get(kind as MediaKind)?.get(id)
    if (!entry) {
      return new Response('Not found', { status: 404 })
    }

    const headers = new Headers({
      'Content-Type': entry.mimeType,
      'Content-Length': String(entry.data.length),
      'Cache-Control': 'no-store'
    })
    let data = entry.data
    let status = 200
    if (kind === 'audio') {
      headers.set('Accept-Ranges', 'bytes')
      const range = request.headers.get('Range')
      if (range && request.method === 'GET') {
        const ranges = parseRange(data.length, range, { combine: true })
        if (ranges === -1) {
          return new Response(null, {
            status: 416,
            headers: {
              'Content-Range': `bytes */${data.length}`,
              'Cache-Control': 'no-store'
            }
          })
        }
        if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
          const { start, end } = ranges[0]
          headers.set('Content-Range', `bytes ${start}-${end}/${data.length}`)
          data = data.subarray(start, end + 1)
          headers.set('Content-Length', String(data.length))
          status = 206
        }
      }
    }
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(data), { status, headers })
  }
}
