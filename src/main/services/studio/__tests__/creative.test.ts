import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import sharp from 'sharp'
import { expect, it } from 'vitest'

import type { StudioAsset, TimelineClip } from '@shared/ipc/schemas/studioCanvas'
import { addScript, makeStudioNode, newStudio, orderGraph, splitClip } from '@shared/utils/studioGraph'

import { StudioFiles } from '../assets'
import { GraphRunner } from '../graphRunner'
import { comfyMaskBytes, expandImage, imageTransform, saveGeneratedImage } from '../imageNodes'
import { timelineArgs } from '../timeline'

it('creates shot DAGs, rejects cycles and invalid ports, and invalidates only dependent cache entries', async () => {
  const graph = addScript(newStudio(), 'Dawn\nDusk')
  expect(orderGraph(graph)).toHaveLength(4)
  const [a, b] = graph.nodes
  expect(() =>
    orderGraph({ ...graph, edges: [...graph.edges, { source: b.id, target: a.id, slot: 'input' }] })
  ).toThrow()
  const m = makeStudioNode('compose', 1, 2),
    n = makeStudioNode('compose', 9, 9)
  expect(() =>
    orderGraph({
      ...newStudio(),
      nodes: [m, n],
      edges: [
        { source: m.id, target: n.id, slot: 'prompt' },
        { source: n.id, target: m.id, slot: 'prompt' }
      ]
    })
  ).toThrow('cycle')
  const runner = new GraphRunner(),
    seen: string[] = []
  const run = () =>
    runner.run(graph, async (n, i) => {
      seen.push(n.id)
      return { text: i.prompt?.text ?? n.text }
    })
  await run()
  await run()
  expect(seen).toHaveLength(4)
  a.text = 'Changed'
  await run()
  expect(seen.slice(4)).toEqual([a.id, b.id])
  expect(runner.nodes.filter((n) => n.state === 'cached')).toHaveLength(2)
})
it('pauses new work, allows submitted work to finish, honors the two-worker ceiling', async () => {
  const g = addScript(newStudio(), 'One\nTwo\nThree'),
    r = new GraphRunner()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const pending = r.run(g, async () => {
    await gate
    return { text: 'ok' }
  })
  expect(r.nodes.filter((n) => n.state === 'running')).toHaveLength(2)
  r.pause()
  release()
  await pending
  expect(r.nodes.filter((n) => n.state === 'paused')).toHaveLength(4)
})
it('writes portable disk references, rejects forged media and stale saves', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-studio-test-')),
    store = new StudioFiles(root),
    source = path.join(root, 'first.png')
  await writeFile(source, 'disk content')
  const a = await store.import(source),
    g = newStudio()
  g.nodes = [{ ...makeStudioNode('asset', 1, 2), asset: a }]
  const version = await store.save(g, '')
  expect((await store.load()).revision).toBe(version)
  await expect(store.save(g, '')).rejects.toThrow('Another window')
  expect(await readFile(await store.resolve(a), 'utf8')).toBe('disk content')
  await expect(store.resolve({ ...a, type: 'audio' })).rejects.toThrow('Invalid')
  await expect(store.resolve({ ...a, key: '../outside' })).rejects.toThrow('Invalid')
  expect(await readFile(path.join(root, 'studio-workspace.nova'), 'utf8')).not.toContain('disk content')
})
it('splits using source speed and refuses mismatched timeline inputs', () => {
  const asset: StudioAsset = { key: randomUUID() + '.png', name: 'Frame', type: 'image' }
  const c: TimelineClip = { id: randomUUID(), asset, track: 'Video', start: 1, trim: 2, length: 6, speed: 1.5, fade: 1 }
  const [, right] = splitClip(c, 2)
  expect([right.start, right.trim, right.length]).toEqual([3, 5, 4])
  const p = newStudio()
  expect(() =>
    timelineArgs({ ...p, clips: [{ ...c, track: 'BGM' }] }, new Map([[asset.key, 'test.png']]), 'o.mp4')
  ).toThrow('match')
})
it('generates true masks, preserves unmasked pixels, wipes previews and resamples the real image', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-raster-test-')),
    red = path.join(root, 'red.png'),
    blue = path.join(root, 'blue.png'),
    mask = path.join(root, 'mask.png'),
    edit = path.join(root, 'edit.png'),
    wipe = path.join(root, 'wipe.png'),
    large = path.join(root, '4k.png')
  for (const [color, file] of [
    ['red', red],
    ['blue', blue]
  ])
    await sharp({ create: { width: 16, height: 10, channels: 3, background: color } })
      .png()
      .toFile(file)
  await imageTransform('mask', red, mask, { x: 0.5, y: 0, w: 0.5, h: 1 })
  await saveGeneratedImage(await readFile(blue), edit, red, mask)
  await imageTransform('compare', red, wipe, { x: 0.5, y: 0, w: 1, h: 1 }, blue)
  for (const file of [edit, wipe]) {
    const rgb = await sharp(file).removeAlpha().raw().toBuffer()
    expect([...rgb.subarray(0, 3)]).toEqual([255, 0, 0])
    expect([...rgb.subarray(30, 33)]).toEqual([0, 0, 255])
  }
  await imageTransform('upscale', red, large, undefined)
  expect((await sharp(large).metadata()).width).toBe(3840)
})
const bin = process.env.NOVA_STUDIO_TEST_FFMPEG
it.skipIf(!bin)(
  'renders four tracks from disk and decodes MP4, MOV and ProRes outputs with real FFmpeg',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'nova-ffmpeg-test-'))
    const ff = (args: string[]) =>
      execFileSync(bin!, ['-hide_banner', '-loglevel', 'error', ...args], {
        timeout: 45000,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    const png = path.join(root, 'red.png'),
      video = path.join(root, 'blue.mp4'),
      wav = path.join(root, 'tone.wav')
    ff(['-f', 'lavfi', '-i', 'color=red:s=96x64', '-frames:v', '1', png])
    ff(['-f', 'lavfi', '-i', 'color=blue:s=96x64:d=1', '-c:v', 'libx264', video])
    ff(['-f', 'lavfi', '-i', 'sine=frequency=600:duration=1', wav])
    const lib = new StudioFiles(root),
      image = await lib.import(png),
      movie = await lib.import(video),
      audio = await lib.import(wav)
    const paths = new Map(
      await Promise.all([image, movie, audio].map(async (a) => [a.key, await lib.resolve(a)] as const))
    )
    const clips: TimelineClip[] = [
      { asset: image, track: 'Video' },
      { asset: movie, track: 'B-Roll' },
      { asset: audio, track: 'Voiceover' },
      { asset: audio, track: 'BGM' }
    ].map((v, i) => ({
      id: randomUUID(),
      asset: v.asset,
      track: v.track as TimelineClip['track'],
      start: i ? 0.2 : 0,
      trim: 0,
      length: i ? 0.4 : 0.8,
      speed: 1,
      ...(i > 0 && { endSpeed: 1.5 }),
      fade: 0.1
    }))
    const proxy = path.join(root, 'preview.mp4')
    const preview = timelineArgs(
      { ...newStudio(), clips, format: 'prores', aspect: '9:16' },
      paths,
      proxy,
      'monochrome',
      true
    )
    ff(preview.args)
    const frame = ff(['-i', proxy, '-frames:v', '1', '-vcodec', 'png', '-f', 'image2pipe', 'pipe:1'])
    const pixels = await sharp(frame).metadata()
    expect([pixels.width, pixels.height]).toEqual([360, 640])
    const sound = ff(['-i', proxy, '-map', '0:a', '-f', 's16le', 'pipe:1'])
    expect(sound.some((v) => v !== 0)).toBe(true)
    for (const [i, format] of (['mp4', 'mov', 'prores'] as const).entries()) {
      const output = path.join(root, format + (i ? '.mov' : '.mp4'))
      const built = timelineArgs(
        { ...newStudio(), clips, format, aspect: (['16:9', '9:16', '1:1'] as const)[i] },
        paths,
        output
      )
      ff(built.args)
      expect((await stat(output)).size).toBeGreaterThan(2000)
      ff(['-i', output, '-map', '0:v', '-map', '0:a', '-f', 'null', '-'])
      const pcm = ff(['-i', output, '-map', '0:a', '-f', 's16le', 'pipe:1'])
      expect(pcm.some((v) => v !== 0)).toBe(true)
    }
  },
  120000
)

it('expands a source and its editable border together, preserves masked pixels and validates both graph output ports', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nova-outpaint-'))
  const file = (name: string) => path.join(dir, name + '.png')
  await sharp({ create: { width: 16, height: 10, channels: 3, background: 'red' } })
    .png()
    .toFile(file('source'))
  await expandImage(file('source'), file('wide'), 0.25, false)
  await expandImage(file('source'), file('mask'), 0.25, true)
  async function pixel(input: Buffer | string, x: number, y: number) {
    const { data, info } = await sharp(input)
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const offset = (y * info.width + x) * 4
    return Array.from(data.subarray(offset, offset + 4))
  }
  const size = await sharp(file('wide')).metadata()
  expect([size.width, size.height]).toEqual([24, 16])
  expect(await pixel(file('wide'), 12, 8)).toEqual([255, 0, 0, 255])
  expect((await pixel(file('wide'), 0, 0))[3]).toBe(0)
  expect((await pixel(file('mask'), 0, 0))[0]).toBe(255)
  expect((await pixel(file('mask'), 12, 8))[0]).toBe(0)
  const alphaMask = Buffer.from(await comfyMaskBytes(file('mask')))
  expect((await pixel(alphaMask, 0, 0))[3]).toBe(0)
  expect((await pixel(alphaMask, 12, 8))[3]).toBe(255)
  const blue = await sharp({ create: { width: 24, height: 16, channels: 3, background: 'blue' } })
    .png()
    .toBuffer()
  await saveGeneratedImage(blue, file('filled'), file('wide'), file('mask'))
  expect(await pixel(file('filled'), 12, 8)).toEqual([255, 0, 0, 255])
  expect(await pixel(file('filled'), 0, 0)).toEqual([0, 0, 255, 255])
  await imageTransform('mask', file('source'), file('brush'), { x: 0, y: 0, w: 1, h: 1 }, undefined, [
    {
      erase: true,
      width: 0.3,
      points: [
        [0.25, 0.5],
        [0.75, 0.5]
      ]
    }
  ])
  expect((await pixel(file('brush'), 8, 5))[0]).toBe(0)
  expect((await pixel(file('brush'), 1, 1))[0]).toBe(255)
  const expand = makeStudioNode('expand', 0, 0),
    generate = makeStudioNode('image', 100, 0)
  const graph = {
    ...newStudio(),
    nodes: [expand, generate],
    edges: [
      { source: expand.id, target: generate.id, slot: 'input' as const },
      { source: expand.id, sourcePort: 'alternate' as const, target: generate.id, slot: 'mask' as const }
    ]
  }
  expect(orderGraph(graph)).toEqual([expand, generate])
  expect(() => orderGraph({ ...graph, edges: [{ ...graph.edges[1], slot: 'input' }] })).toThrow('Incompatible')
})
