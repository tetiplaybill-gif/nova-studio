import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import type { Page } from '@playwright/test'

import { expect, test } from './fixtures/electron.fixture'
import { openWorkspaceTool } from './utils/navigation'

async function openCanvas(page: Page) {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async () => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  })
  await page.reload()
  const home = page.locator('.obs-home:visible h1'),
    decline = page.getByRole('button', { name: 'Decline', exact: true })
  await expect(home.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  const rail = page.getByRole('navigation', { name: 'Workspaces' })
  await openWorkspaceTool(page, 'Studio')
  const canvas = page.locator('.nova-creative:visible')
  await expect(canvas).toBeVisible()
  const nodes = canvas.locator('.studio-view-actions').getByRole('button', { name: 'Nodes', exact: true })
  return { canvas, rail, nodes }
}
test('runs local canvas nodes, restores its on-disk document, and creates storyboard nodes without paying', async ({
  mainWindow: page
}, info) => {
  test.setTimeout(90000)
  const { canvas, rail, nodes } = await openCanvas(page)
  await nodes.click()
  await canvas.getByRole('button', { name: 'Add node', exact: true }).click()
  await canvas.getByLabel('Content', { exact: true }).fill('Unpaid local shot')
  await canvas.getByRole('button', { name: 'Run canvas' }).click()
  await expect(canvas.locator('.studio-inspector output')).toContainText('done Unpaid local shot')
  await canvas.getByRole('button', { name: 'Run canvas' }).click()
  await expect(canvas.locator('.studio-inspector output')).toContainText('cached Unpaid local shot')
  await rail.getByRole('button', { name: 'Render queue' }).click()
  await expect(page.getByRole('dialog').getByText('Cached', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.locator('button[data-workstation-home]:visible').click()
  await openWorkspaceTool(page, 'Studio')
  await nodes.click()
  await expect(canvas.locator('.studio-block')).toHaveCount(1)
  await canvas.getByRole('button', { name: 'Script & style' }).click()
  await canvas.getByLabel('Script · one shot per line').fill('Wide shot of a lake\nClose-up of reeds')
  await canvas.getByRole('button', { name: 'Create shots' }).click()
  // Offscreen graph nodes are intentionally culled. Verify the actual saved nodes and edges.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const r = (await window.api.ipcApi.request('studio.load')) as {
          ok: boolean
          data?: { project?: { nodes: unknown[]; edges: unknown[] } }
        }
        return [r.data?.project?.nodes.length, r.data?.project?.edges.length]
      })
    )
    .toEqual([5, 2])
  await page.screenshot({ path: info.outputPath('creative-canvas.png') })
})
test('plays, pauses, and invalidates the compiled multitrack proxy from the timeline', async ({
  mainWindow: page,
  electronApp
}) => {
  test.setTimeout(90000)
  const bin = process.env.NOVA_STUDIO_TEST_FFMPEG
  test.skip(!bin, 'Requires a verified test FFmpeg executable')
  await electronApp.evaluate((_, dir) => {
    process.env.PATH = dir + (process.platform === 'win32' ? ';' : ':') + process.env.PATH
  }, path.dirname(bin!))
  const { canvas, nodes } = await openCanvas(page)
  await nodes.click()
  await canvas.getByLabel('Node type').selectOption('sfx')
  await canvas.getByRole('button', { name: 'Add node', exact: true }).click()
  await canvas.getByRole('button', { name: 'Run canvas' }).click()
  const bgm = canvas.getByRole('combobox', { name: 'BGM', exact: true })
  await expect.poll(() => bgm.locator('option').count()).toBeGreaterThan(1)
  await bgm.selectOption({ index: 1 })
  await canvas.getByRole('button', { name: 'Render timeline preview' }).click()
  const film = canvas.locator('.studio-viewer').getByLabel('Timeline preview', { exact: true })
  await expect(film).toBeVisible()
  await expect.poll(() => film.evaluate((e) => (e as HTMLVideoElement).videoWidth)).toBe(640)
  await film.evaluate(async (el) => {
    const v = el as HTMLVideoElement
    v.muted = true
    await v.play()
  })
  await expect.poll(() => film.evaluate((el) => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0)
  await film.evaluate((el) => (el as HTMLVideoElement).pause())
  await canvas.getByRole('slider', { name: 'Playback position' }).fill('1')
  await expect.poll(() => film.evaluate((el) => (el as HTMLVideoElement).currentTime)).toBeCloseTo(1, 1)
  await canvas.getByRole('combobox', { name: 'Aspect', exact: true }).selectOption('1:1')
  await expect(film).toHaveCount(0)
})

test('previews and places a local image in the creative workspace, including at narrow widths', async ({
  mainWindow: page,
  electronApp
}) => {
  test.setTimeout(60000)
  const name = 'summer-hillside.webp'
  const image = path.resolve('resources/data/painting-templates/images', name)
  await electronApp.evaluate(({ BrowserWindow, dialog }, file) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL().includes('/windows/main/'))
      ?.setSize(1240, 800)
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, image)
  const { canvas } = await openCanvas(page)
  await canvas.getByRole('button', { name: 'Import media', exact: true }).click()
  const preview = canvas.locator('.studio-viewer img')
  await expect(preview).toBeVisible()
  await expect.poll(() => preview.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const asset = canvas.locator('.studio-library-items').getByRole('button', { name, exact: true })
  const track = canvas.locator('[data-track="Video"]')
  await expect(asset).toHaveAttribute('draggable', 'true')
  await asset.dragTo(track.locator('.studio-track-lane'))
  const clip = track.getByRole('button', { name, exact: true })
  await expect(clip).toBeVisible()
  await clip.click()
  await canvas.getByLabel('Start', { exact: true }).fill('2')
  await expect(clip).toHaveAttribute('title', name + ' · 2 s')

  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL().includes('/windows/main/'))
      ?.setSize(640, 690)
  })
  await expect(preview).toBeVisible()
  await expect(clip).toBeVisible()
  const route = (target: string) =>
    page.evaluate((uri) => window.api.ipcApi.request('navigation.open_route_in_main', { path: uri }), target)
  await route('/app/paintings')
  await expect(page.locator('.creative-image-room:visible')).toBeVisible()
  await route('/app/video')
  await expect(page.locator('.creative-video-viewer:visible')).toBeVisible()
})

test('turns a novel into linked images and videos, then restores its real media after reload', async ({
  mainWindow: page,
  electronApp
}) => {
  test.setTimeout(100000)
  const ffmpeg = process.env.NOVA_STUDIO_TEST_FFMPEG
  test.skip(!ffmpeg, 'Requires the verified test FFmpeg fixture')
  const image = await readFile('resources/data/painting-templates/images/storyboard-sketch.webp')
  const clip = execFileSync(ffmpeg!, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=96x64:d=0.4',
    '-c:v',
    'libx264',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1'
  ])
  await electronApp.evaluate(
    ({ dialog }, media) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
      const original = globalThis.fetch
      let imageRequests = 0
      globalThis.fetch = async (target, init) => {
        const url = new URL(String(target))
        if (url.host !== 'api.cdkai.cc') return original(target, init)
        const request = JSON.parse(String(init?.body ?? '{}'))
        if (url.pathname === '/v1/models') {
          if (url.searchParams.get('available_only') !== '1') throw Error('Expected the account-specific catalogue')
          return Response.json({
            data: [
              {
                id: 'fixture/text',
                name: 'Storyboard Text',
                type: 'chat',
                endpoints: ['/v1/chat/completions'],
                architecture: { input_modalities: ['text'] },
                pricing: { prompt: 0.000001, completion: 0.000001 }
              },
              {
                id: 'fixture/image',
                name: 'Storyboard Image',
                type: 'chat',
                endpoints: ['/v1/chat/completions', '/v1/images'],
                architecture: { input_modalities: ['text'], output_modalities: ['text', 'image'] },
                pricing: { image: 0.01 }
              },
              {
                id: 'fixture/video',
                name: 'Storyboard Video',
                type: 'chat',
                endpoints: ['/v1/chat/completions', '/v1/videos'],
                architecture: { input_modalities: ['text', 'image'], output_modalities: ['text', 'video'] },
                pricing: { video: { usd_per_second: 0.01 } },
                video: { supported_durations: [5], supported_frame_images: ['first_frame'] }
              }
            ]
          })
        }
        if (
          url.pathname === '/v1/chat/completions' &&
          request.model === 'fixture/text' &&
          request.messages?.[1]?.content?.includes('the river was hidden by fog')
        ) {
          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: 'Fog crossing',
                    shots: [
                      {
                        summary: 'A courier approaches the bridge',
                        scene: 'Fog covers a stone bridge',
                        characters: 'A courier with a lamp',
                        camera: 'Track forward at water level',
                        imagePrompt: 'A warm lamp against the blue fog',
                        negativePrompt: 'Logos',
                        videoPrompt: 'Track the courier toward the bridge'
                      }
                    ]
                  })
                }
              }
            ]
          })
        }
        if (
          url.pathname === '/v1/images' &&
          request.model === 'fixture/image' &&
          request.prompt.includes('Avoid: Logos')
        ) {
          if (++imageRequests === 1) return Response.json({ error: { message: 'Fixture rate limit' } }, { status: 429 })
          return Response.json({ data: [{ b64_json: media.image }] })
        }
        if (
          url.pathname === '/v1/videos' &&
          request.model === 'fixture/video' &&
          request.prompt.includes('Track the courier') &&
          request.frame_images?.[0]?.frame_type === 'first_frame' &&
          request.frame_images[0].image_url?.url?.startsWith('data:image/png;base64,')
        ) {
          return Response.json({ id: 'story-clip', status: 'in_progress' })
        }
        if (url.pathname === '/v1/videos/story-clip') return Response.json({ status: 'completed' })
        if (url.pathname === '/v1/videos/story-clip/content') {
          return new Response(Buffer.from(media.clip, 'base64'), { headers: { 'content-type': 'video/mp4' } })
        }
        return Response.json({ error: { message: 'Unexpected storyboard test request' } }, { status: 400 })
      }
    },
    { image: image.toString('base64'), clip: clip.toString('base64') }
  )

  await page.waitForFunction(() => Boolean(window.api?.dataApi))
  const saved = await page.evaluate(async () =>
    window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/providers/nova/api-keys',
      body: { key: 'local-fiction-fixture-only', label: 'NOVA Studio' }
    })
  )
  expect(saved.status).toBeGreaterThanOrEqual(200)
  expect(saved.status).toBeLessThan(300)
  const { canvas } = await openCanvas(page)
  await canvas.getByRole('button', { name: 'Novel storyboard', exact: true }).click()
  const storyboard = canvas.getByRole('region', { name: 'Novel storyboard', exact: true })
  await storyboard.getByLabel('Novel excerpt').fill('At dawn the river was hidden by fog. A courier raised a lamp.')
  await storyboard.getByRole('button', { name: 'Analyze excerpt' }).click()
  await expect(storyboard.getByText('A courier approaches the bridge')).toBeVisible()
  await storyboard.getByRole('button', { name: 'Add shots to canvas' }).click()
  await canvas.locator('.react-flow__controls-fitview').click()

  const images = storyboard.getByRole('button', { name: 'Generate storyboard images' })
  const videos = storyboard.getByRole('button', { name: 'Generate storyboard videos' })
  const imageNode = canvas.locator('.studio-block[data-output="image"]')
  const videoNode = canvas.locator('.studio-block[data-output="video"]')
  await images.click()
  await expect(imageNode).toHaveAttribute('data-status', 'failed')
  await videos.click()
  await expect(videoNode).toHaveAttribute('data-status', /^(done|cached)$/, { timeout: 35000 })
  const library = canvas.locator('.studio-library')
  await library.getByRole('button', { name: 'Media', exact: true }).click()
  await library.getByRole('button', { name: 'image.png', exact: true }).click()
  const viewer = canvas.locator('.studio-viewer')
  await expect
    .poll(() => viewer.locator('img').evaluate((element) => (element as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0)
  await library.getByRole('button', { name: /\.mp4$/ }).click()
  const player = viewer.locator('video')
  await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).videoWidth)).toBe(96)
  // The video element must keep playing across at least two job snapshots.
  const playback = await player.evaluate(async (element) => {
    const video = element as HTMLVideoElement
    video.muted = true
    video.loop = true
    await video.play()
    await new Promise((resolve) => setTimeout(resolve, 2800))
    const playing = video.isConnected && !video.paused && video.readyState >= 2
    video.pause()
    return playing
  })
  expect(playback).toBe(true)
  if (!(await storyboard.isVisible()))
    await canvas.getByRole('button', { name: 'Novel storyboard', exact: true }).click()
  const results = storyboard.getByRole('region', { name: 'Storyboard results', exact: true })
  await expect(results.getByRole('status')).toContainText('Image 1/1 · Video 1/1')
  await results.getByRole('button', { name: 'Add videos to timeline', exact: true }).click()
  await expect(results.getByRole('button', { name: 'Added to timeline', exact: true })).toBeDisabled()
  const stored = async () =>
    page.evaluate(async () => {
      const result = (await window.api.ipcApi.request('studio.load')) as {
        ok: boolean
        data?: { project?: { clips: Array<{ track: string; start: number; length: number }> } }
      }
      if (!result.ok) throw Error('Unable to read the storyboard')
      return result.data?.project?.clips
    })
  await expect.poll(async () => (await stored())?.length).toBe(1)
  const [placed] = (await stored())!
  expect(placed.track).toBe('Video')
  expect(placed.start).toBe(0)
  expect(placed.length).toBeCloseTo(0.4, 1)
  await page.reload()
  await openWorkspaceTool(page, 'Studio')
  await canvas.locator('.studio-view-actions').getByRole('button', { name: 'Nodes', exact: true }).click()
  await canvas.locator('.react-flow__controls-fitview').click()
  await expect(imageNode).toHaveAttribute('data-status', /^(done|cached)$/)
  await expect(videoNode).toHaveAttribute('data-status', /^(done|cached)$/)
})
