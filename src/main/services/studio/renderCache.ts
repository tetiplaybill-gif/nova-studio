import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import {
  studioAssetSchema,
  studioRunNode,
  type StudioAsset,
  type StudioNodeState
} from '@shared/ipc/schemas/studioCanvas'

import type { StudioFiles } from './assets'
import type { StudioValue } from './graphRunner'

const entry = z.object({
  textRef: z.boolean(),
  asset: studioAssetSchema.optional(),
  extras: z.array(studioAssetSchema).max(4).optional(),
  digests: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(5)
})
const receipt = z.object({ submitted: z.number(), job: z.uuid().nullable() })
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'
export class StudioRenderCache {
  private digests = new Map<string, { stat: string; sha: string }>()
  constructor(
    private directory: string,
    private files: StudioFiles
  ) {}
  private file(key: string, ext: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid cache fingerprint')
    return path.join(this.directory, key + ext)
  }
  async digest(asset: StudioAsset) {
    const file = await this.files.resolve(asset),
      info = await lstat(file, { bigint: true })
    const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
    const old = this.digests.get(file)
    if (old?.stat === stamp) return old.sha
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    const after = await lstat(file, { bigint: true })
    if (info.size !== after.size || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs)
      throw Error('Asset changed during rendering')
    const sha = hash.digest('hex')
    this.digests.set(file, { stat: stamp, sha })
    if (this.digests.size > 512) this.digests.delete(this.digests.keys().next().value!)
    return sha
  }
  private async atomic(file: string, bytes: string) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const temp = file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' })
      await rename(temp, file)
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
  async read(key: string): Promise<StudioValue | undefined> {
    const file = this.file(key, '.json')
    try {
      const meta = entry.parse(JSON.parse(await readFile(file, 'utf8')))
      const assets = [...(meta.asset ? [meta.asset] : []), ...(meta.extras ?? [])]
      const sums = await Promise.all(assets.map((a) => this.digest(a)))
      if (sums.length !== meta.digests.length || sums.some((s, i) => s !== meta.digests[i])) return
      const text = meta.textRef ? await readFile(this.file(key, '.txt'), 'utf8') : ''
      return { text, ...(meta.asset && { asset: meta.asset }), ...(meta.extras && { extras: meta.extras }) }
    } catch (e) {
      if (missing(e) || e instanceof SyntaxError || e instanceof z.ZodError) return
      throw e
    }
  }
  async save(key: string, v: StudioValue) {
    if (v.text.length > 32000) throw Error('Node text exceeds cache limit')
    const assets = [...(v.asset ? [v.asset] : []), ...(v.extras ?? [])]
    if (v.text) await this.atomic(this.file(key, '.txt'), v.text)
    await this.atomic(
      this.file(key, '.json'),
      JSON.stringify({
        textRef: !!v.text,
        asset: v.asset,
        extras: v.extras,
        digests: await Promise.all(assets.map((a) => this.digest(a)))
      })
    )
    if (assets.length)
      await Promise.all(
        assets.map((asset) => this.atomic(path.join(this.directory, asset.key + '.asset'), JSON.stringify(asset)))
      )
    if (!(await this.pending(key))?.job) await this.clearDispatch(key)
  }

  async listAssets(): Promise<StudioAsset[]> {
    const entries = await readdir(this.directory).catch((error) => {
      if (missing(error)) return []
      throw error
    })
    const items = await Promise.all(
      entries
        .filter((name) => /^[0-9a-f-]{36}\.[a-z0-9]+\.asset$/.test(name))
        .slice(0, 512)
        .map(async (name) => {
          try {
            const asset = studioAssetSchema.parse(JSON.parse(await readFile(path.join(this.directory, name), 'utf8')))
            if (name !== asset.key + '.asset') return
            await this.files.resolve(asset)
            return asset
          } catch {
            return
          }
        })
    )
    return items.filter((asset) => asset !== undefined)
  }
  private nodeFile(id: string) {
    if (!z.uuid().safeParse(id).success) throw Error('Invalid canvas node ID')
    return path.join(this.directory, id + '.state')
  }
  async readNode(id: string): Promise<StudioNodeState | undefined> {
    try {
      const saved = studioRunNode.parse(JSON.parse(await readFile(this.nodeFile(id), 'utf8')))
      if (saved.id !== id) return
      if (saved.state === 'running' || saved.state === 'queued') {
        saved.state = 'paused'
        delete saved.phase
        saved.message = ''
      }
      if (saved.asset) {
        const available = await this.files.resolve(saved.asset).then(
          () => true,
          () => false
        )
        if (!available) {
          delete saved.asset
          if (saved.state === 'done' || saved.state === 'cached') {
            saved.state = 'failed'
            saved.message = 'Output file is unavailable'
          }
        }
      }
      if (saved.extras) {
        const extras = await Promise.all(
          saved.extras.map((entry) =>
            this.files.resolve(entry).then(
              () => entry,
              () => null
            )
          )
        )
        saved.extras = extras.filter((entry) => entry !== null)
      }
      return saved
    } catch (error) {
      if (missing(error) || error instanceof SyntaxError || error instanceof z.ZodError) return
      throw error
    }
  }
  async saveNode(state: StudioNodeState) {
    await this.atomic(this.nodeFile(state.id), JSON.stringify(studioRunNode.parse(state)))
  }
  async clearDispatch(key: string) {
    await unlink(this.file(key, '.dispatch')).catch((error) => {
      if (!missing(error)) throw error
    })
  }
  async pending(key: string) {
    try {
      return receipt.parse(JSON.parse(await readFile(this.file(key, '.dispatch'), 'utf8')))
    } catch (e) {
      if (missing(e)) return null
      throw e
    }
  }
  /** Write before the first billable network call. Exclusive creation also protects a second app window. */
  async dispatch(key: string, job: string | null) {
    await mkdir(this.directory, { mode: 0o700, recursive: true })
    const fd = await open(this.file(key, '.dispatch'), 'wx', 0o600)
    try {
      await fd.writeFile(JSON.stringify({ submitted: Date.now(), job }))
      await fd.sync()
    } finally {
      await fd.close()
    }
  }
}
