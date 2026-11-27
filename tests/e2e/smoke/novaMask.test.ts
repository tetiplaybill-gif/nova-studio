import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import sharp from 'sharp'

import { expect, test } from './fixtures/electron.fixture'
import { openWorkspaceTool } from './utils/navigation'
test('paints and erases a mask on a real disk image, then saves vector strokes', async ({
  mainWindow: page,
  electronApp
}) => {
  test.setTimeout(70000)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nova-mask-')),
    image = path.join(dir, 'mask-input.png')
  await sharp({ create: { width: 320, height: 160, channels: 3, background: '#999' } })
    .png()
    .toFile(image)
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
  await electronApp.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, image)
  const setup = await page.evaluate(async () => {
    const a = (await window.api.ipcApi.request('studio.import')) as { data: { key: string } }
    const initial = (await window.api.ipcApi.request('studio.load')) as { data: { scope: string; revision: string } }
    const base = { id: crypto.randomUUID(), x: 20, y: 40, text: '', model: '', duration: 5, voice: '', seed: null }
    const mask = { ...base, id: crypto.randomUUID(), kind: 'mask', asset: null, x: 280 }
    const project = {
      version: 1,
      nodes: [{ ...base, kind: 'asset', asset: a.data }, mask],
      edges: [{ source: base.id, target: mask.id, slot: 'input' }],
      clips: [],
      cast: '',
      aspect: '16:9',
      format: 'mp4'
    }
    return window.api.ipcApi.request('studio.save', {
      scope: initial.data.scope,
      revision: initial.data.revision,
      project
    })
  })
  expect(setup).toMatchObject({ ok: true })
  await openWorkspaceTool(page, 'Studio')
  await page
    .locator('.nova-creative:visible .studio-view-actions')
    .getByRole('button', { name: 'Nodes', exact: true })
    .click()
  await page.locator('.studio-block').filter({ hasText: 'Region mask' }).click()
  const brush = page.locator('svg[aria-label="Draw mask"]')
  await expect(brush).toBeVisible()
  await expect(page.locator('.nova-mask-stage img')).toBeVisible()
  const draw = async () => {
    await brush.scrollIntoViewIfNeeded()
    const box = await brush.boundingBox()
    if (!box) throw Error('Missing mask surface')
    await brush.hover({ position: { x: Math.round(box.width * 0.17), y: Math.round(box.height * 0.22) } })
    await page.mouse.move(box.x + box.width * 0.17, box.y + box.height * 0.22)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.44, box.y + box.height * 0.55, { steps: 8 })
    await page.mouse.up()
  }
  await draw()
  await page.getByRole('button', { name: 'Eraser', exact: true }).click()
  await draw()
  const strokes = () =>
    page.evaluate(async () => {
      const r = (await window.api.ipcApi.request('studio.load')) as {
        data: { project: { nodes: { kind: string; strokes?: { erase: boolean; points: number[][] }[] }[] } }
      }
      return r.data.project.nodes.find((n) => n.kind === 'mask')?.strokes ?? []
    })
  await expect.poll(async () => (await strokes()).map((s) => s.erase)).toEqual([false, true])
  expect((await strokes())[0].points.length).toBeGreaterThan(1)
  await page.getByRole('button', { name: 'Undo stroke' }).click()
  await expect.poll(async () => (await strokes()).length).toBe(1)
})
