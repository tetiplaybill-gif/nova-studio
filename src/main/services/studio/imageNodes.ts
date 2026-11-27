import { open } from 'node:fs/promises'

import sharp from 'sharp'

import type { CanvasNode } from '@shared/ipc/schemas/studioCanvas'

const decoder = { limitInputPixels: 24_000_000, failOn: 'error' } as const
async function raster(input: string | Buffer) {
  let header: Buffer
  if (typeof input === 'string') {
    const fd = await open(input, 'r')
    try {
      header = Buffer.alloc(12)
      await fd.read(header, 0, 12, 0)
    } finally {
      await fd.close()
    }
  } else header = input.subarray(0, 12)
  const image =
    header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    (header[0] === 255 && header[1] === 216 && header[2] === 255) ||
    (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP')
  if (!image) throw Error('Choose a raster PNG, JPEG or WebP image')
  return sharp(input, decoder)
}
export async function imageTransform(
  kind: 'mask' | 'edges' | 'upscale' | 'compare',
  source: string,
  out: string,
  region: CanvasNode['region'],
  second?: string,
  strokes: CanvasNode['strokes'] = []
) {
  const input = await raster(source),
    meta = await input.metadata()
  if (!meta.width || !meta.height) throw Error('Missing image dimensions')
  const w = meta.width,
    h = meta.height
  if (kind === 'upscale') {
    await input.resize({ width: 3840, height: 3840, fit: 'inside', kernel: 'lanczos3' }).png().toFile(out)
    return
  }
  if (kind === 'edges') {
    await input
      .grayscale()
      .convolve({ width: 3, height: 3, kernel: [-1, -1, -1, -1, 8, -1, -1, -1, -1], scale: 1 })
      .png()
      .toFile(out)
    return
  }
  if (kind === 'compare') {
    if (!second) throw Error('Connect two images')
    const cut = Math.max(0, Math.min(w, Math.round(w * (region?.x ?? 0.5))))
    if (cut === w) {
      await input.png().toFile(out)
      return
    }
    const b = await (await raster(second)).resize(w, h, { fit: 'cover' }).png().toBuffer()
    const stripe = await sharp(b)
      .extract({ left: cut, top: 0, width: w - cut, height: h })
      .png()
      .toBuffer()
    await input
      .composite([{ input: stripe, left: cut, top: 0 }])
      .png()
      .toFile(out)
    return
  }
  const r = region ?? { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
  const left = Math.min(w - 1, Math.round(r.x * w)),
    top = Math.min(h - 1, Math.round(r.y * h))
  const width = Math.max(1, Math.min(w - left, Math.round(w * r.w))),
    height = Math.max(1, Math.min(h - top, Math.round(h * r.h)))
  const paths = (strokes ?? []).map((line) => {
    const points = line.points.map(([x, y]) => [Math.round(x * w), Math.round(y * h)].join(','))
    const color = line.erase ? 'black' : 'white',
      size = Math.max(1, line.width * Math.min(w, h))
    if (points.length === 1)
      return (
        '<circle cx="' +
        line.points[0][0] * w +
        '" cy="' +
        line.points[0][1] * h +
        '" r="' +
        size / 2 +
        '" fill="' +
        color +
        '"/>'
      )
    return (
      '<polyline fill="none" stroke="' +
      color +
      '" stroke-width="' +
      size +
      '" stroke-linecap="round" stroke-linejoin="round" points="' +
      points.join(' ') +
      '"/>'
    )
  })
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    w +
    '" height="' +
    h +
    '"><rect width="100%" height="100%" fill="black"/><rect x="' +
    left +
    '" y="' +
    top +
    '" width="' +
    width +
    '" height="' +
    height +
    '" fill="white"/>' +
    paths.join('') +
    '</svg>'
  await sharp(Buffer.from(svg), decoder).png().toFile(out)
}
export async function saveGeneratedImage(bytes: Buffer, out: string, source?: string, mask?: string) {
  const result = await raster(bytes)
  if (!mask) {
    await result.png().toFile(out)
    return
  }
  if (!source) throw Error('Masked edits need a source image')
  const original = await raster(source),
    meta = await original.metadata()
  if (!meta.width || !meta.height) throw Error('Missing source dimensions')
  const { width, height } = meta
  const alpha = await (await raster(mask)).resize(width, height, { fit: 'fill' }).extractChannel('red').raw().toBuffer()
  const pixels = await result
    .resize(width, height, { fit: 'fill' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer()
  for (let p = 0; p < alpha.length; p++) pixels[p * 4 + 3] = Math.round((pixels[p * 4 + 3] * alpha[p]) / 255)
  const edit = await sharp(pixels, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()
  await original
    .composite([{ input: edit }])
    .png()
    .toFile(out)
}

export async function expandImage(source: string, destination: string, padding: number, mask: boolean) {
  const input = await raster(source),
    meta = await input.metadata()
  if (!meta.width || !meta.height) throw Error('Missing image dimensions')
  const px = Math.max(1, Math.round(meta.width * padding)),
    py = Math.max(1, Math.round(meta.height * padding))
  if ((meta.width + 2 * px) * (meta.height + 2 * py) > 24_000_000) throw Error('Expanded canvas exceeds 24 megapixels')
  const original = mask
    ? sharp({ create: { width: meta.width, height: meta.height, channels: 3, background: 'black' } })
    : input.ensureAlpha()
  await original
    .extend({ top: py, bottom: py, left: px, right: px, background: mask ? '#fff' : { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toFile(destination)
}
export async function comfyMaskBytes(path: string) {
  const image = await raster(path)
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  for (let i = 0; i < data.length; i += 4) data[i + 3] = 255 - data[i]
  return Uint8Array.from(
    await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
      .png()
      .toBuffer()
  )
}
