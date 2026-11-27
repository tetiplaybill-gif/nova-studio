import { writeFile } from 'node:fs/promises'

import { expect, test } from './fixtures/electron.fixture'
import { openWorkspaceTool } from './utils/navigation'
test('culls and simplifies a 120-node canvas while panning and zooming', async ({ mainWindow: page }, info) => {
  test.setTimeout(80000)
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async () => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  })
  await page.reload()
  const home = page.getByRole('heading', { name: 'Mission Control' }),
    decline = page.getByRole('button', { name: 'Decline', exact: true })
  await expect(home.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  const stored = await page.evaluate(async () => {
    const initial = (await window.api.ipcApi.request('studio.load')) as {
      ok: boolean
      data: { scope: string; revision: string }
    }
    const project = {
      version: 1,
      nodes: Array.from({ length: 120 }, (_, i) => ({
        id: crypto.randomUUID(),
        x: (i % 15) * 280,
        y: Math.floor(i / 15) * 160,
        kind: 'text',
        text: 'Shot ' + i,
        model: '',
        duration: 5,
        voice: '',
        asset: null,
        seed: null
      })),
      edges: [],
      clips: [],
      cast: '',
      aspect: '16:9',
      format: 'mp4'
    }
    return window.api.ipcApi.request('studio.save', {
      project,
      scope: initial.data.scope,
      revision: initial.data.revision
    })
  })
  expect(stored).toMatchObject({ ok: true })
  await openWorkspaceTool(page, 'Studio')
  await page
    .locator('.nova-creative:visible .studio-view-actions')
    .getByRole('button', { name: 'Nodes', exact: true })
    .click()
  const canvas = page.locator('.studio-flow:visible'),
    blocks = canvas.locator('.studio-block'),
    zoomIn = canvas.locator('.react-flow__controls-zoomin'),
    zoomOut = canvas.locator('.react-flow__controls-zoomout')
  await expect(blocks.first()).toBeVisible()
  for (let i = 0; i < 12 && (await zoomIn.isEnabled()); i++) await zoomIn.click()
  await expect.poll(() => blocks.count()).toBeLessThan(120)
  await expect(blocks.locator('small').first()).toBeVisible()
  for (let i = 0; i < 18 && (await zoomOut.isEnabled()); i++) await zoomOut.click()
  await expect(blocks.first()).toBeVisible()
  await expect(blocks.locator('small')).toHaveCount(0)
  const box = await canvas.boundingBox()
  if (!box) throw Error('Canvas missing')
  const timings = page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const values: number[] = []
        let last = 0
        const tick = (time: number) => {
          if (last) values.push(time - last)
          last = time
          if (values.length < 100) requestAnimationFrame(tick)
          else resolve(values)
        }
        requestAnimationFrame(tick)
      })
  )
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.8)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.65, { steps: 30 })
  await page.mouse.up()
  const frames = (await timings).sort((a, b) => a - b)
  const report = { nodes: 120, frames: frames.length, p50ms: frames[49], p95ms: frames[94], maxMs: frames.at(-1) }
  await writeFile(info.outputPath('frame-sample.json'), JSON.stringify(report) + '\n')
  expect(report.p50ms).toBeGreaterThan(0)
})
