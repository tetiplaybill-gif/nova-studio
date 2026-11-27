import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { studioProject, type StudioAsset, type StudioProject } from '@shared/ipc/schemas/studioCanvas'
import { orderGraph } from '@shared/utils/studioGraph'

export const mediaTypes: Record<string, StudioAsset['type']> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  mp4: 'video',
  mov: 'video',
  webm: 'video',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  flac: 'audio'
}
export class StudioFiles {
  private saving = false
  constructor(
    private root: string,
    private documentRoot = root
  ) {}
  private async checkDocumentFolder(create: boolean) {
    if (create) await mkdir(this.documentRoot, { recursive: true })
    try {
      if (!(await lstat(this.documentRoot)).isDirectory()) throw Error('Canvas folder must be a real directory')
    } catch (e) {
      if (!create && (e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
  }
  private get assets() {
    return path.join(this.root, 'studio-assets')
  }
  private get document() {
    return path.join(this.documentRoot, 'studio-workspace.nova')
  }
  async import(file: string): Promise<StudioAsset> {
    const ext = path.extname(file).slice(1).toLowerCase(),
      type = mediaTypes[ext]
    const info = await lstat(file)
    if (!type || !info.isFile() || info.size <= 0 || info.size > 1024 ** 3)
      throw Error('Choose a supported local file up to 1 GB')
    await mkdir(this.assets, { recursive: true })
    const key = randomUUID() + '.' + ext
    await copyFile(await realpath(file), path.join(this.assets, key), constants.COPYFILE_EXCL)
    return { key, type, name: path.basename(file).slice(0, 255) }
  }
  async resolve(asset: StudioAsset) {
    const type = mediaTypes[path.extname(asset.key).slice(1).toLowerCase()]
    if (
      !/^[0-9a-f-]{36}\.[a-z0-9]+$/i.test(asset.key) ||
      !type ||
      (asset.type !== type && !(asset.type === 'mask' && type === 'image'))
    )
      throw Error('Invalid asset reference')
    const base = await realpath(this.assets),
      file = path.join(base, asset.key)
    if ((await realpath(file)) !== file || !(await lstat(file)).isFile()) throw Error('Media file changed')
    return file
  }
  async output(
    ext: 'png' | 'mp4' | 'wav',
    name: string,
    produce: (file: string) => Promise<void>,
    type: StudioAsset['type'] = mediaTypes[ext]
  ): Promise<StudioAsset> {
    await mkdir(this.assets, { recursive: true })
    const key = randomUUID() + '.' + ext
    const file = path.join(this.assets, key)
    try {
      await produce(file)
      return { key, name: name + '.' + ext, type }
    } catch (err) {
      await unlink(file).catch(() => {})
      throw err
    }
  }
  async upload(asset: StudioAsset) {
    const file = await this.resolve(asset)
    if ((await stat(file)).size > 20 * 1024 * 1024) throw Error('Uploaded clips and audio must be under 20 MB')
    return { name: asset.key, bytes: Uint8Array.from(await readFile(file)) }
  }
  async frame(asset: StudioAsset) {
    const file = await this.resolve(asset)
    if (asset.type !== 'image' || (await stat(file)).size > 20 * 1024 * 1024)
      throw Error('Frames must be images under 20 MB')
    const ext = path.extname(file).slice(1).replace('jpg', 'jpeg')
    return 'data:image/' + ext + ';base64,' + (await readFile(file)).toString('base64')
  }
  async load() {
    let raw: string
    try {
      await this.checkDocumentFolder(false)
      const info = await lstat(this.document)
      if (!info.isFile() || info.size > 3000000) throw Error('Invalid canvas document')
      raw = await readFile(this.document, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { revision: '', project: null }
      throw err
    }
    return { revision: createHash('sha256').update(raw).digest('hex'), project: studioProject.parse(JSON.parse(raw)) }
  }
  async save(project: StudioProject, previous: string) {
    if (this.saving) throw Error('Save in progress')
    this.saving = true
    try {
      if ((await this.load()).revision !== previous)
        throw Error('Another window saved this canvas. Reopen before editing.')
      orderGraph(project)
      const raw = JSON.stringify(project)
      await this.checkDocumentFolder(true)
      const temp = this.document + '.' + randomUUID() + '.tmp'
      await writeFile(temp, raw, { mode: 0o600, flag: 'wx' })
      await rename(temp, this.document)
      return createHash('sha256').update(raw).digest('hex')
    } finally {
      this.saving = false
    }
  }
}
