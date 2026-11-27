import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, test } from './fixtures/electron.fixture'
import { openWorkspaceTool } from './utils/navigation'

test('switches pillars and refreshes real repository changes without an inference request', async ({
  electronApp,
  mainWindow: page
}, info) => {
  test.setTimeout(120000)
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async () => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  })
  await page.reload()
  const decline = page.getByRole('button', { name: 'Decline', exact: true })
  const home = page.getByRole('heading', { name: 'Mission Control' })
  await expect(home.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  await expect(home).toBeVisible()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(page.locator('.nova-mesh:visible')).toHaveCSS('animation-name', 'none')
  const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'))
  const videos = path.join(profile, 'Data', 'NovaMedia', 'videos')
  await mkdir(videos, { recursive: true })
  const clip = path.join(videos, 'range-test.mp4')
  await writeFile(clip, 'abcdef')
  const range = await page.evaluate(async (file) => {
    const envelope = (await window.api.ipcApi.request('nova.media.disk_url', { path: file })) as {
      ok: boolean
      data: string
    }
    if (!envelope.ok || !envelope.data) throw Error('Missing disk grant')
    const response = await fetch(envelope.data, { headers: { Range: 'bytes=2-4' } })
    return [response.status, await response.text()]
  }, clip)
  expect(range).toEqual([206, 'cde'])
  const folder = await mkdtemp(path.join(os.tmpdir(), 'nova-ui-git-'))
  execFileSync('git', ['init', '-q', '-b', 'workstation-test', folder], {
    env: { ...process.env, GIT_CONFIG_COUNT: '0' }
  })
  await writeFile(path.join(folder, 'example.ts'), 'export {}')
  await electronApp.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, folder)
  await page.getByText('Projects and workflows', { exact: true }).click()
  await page.getByRole('button', { name: 'Open folder', exact: true }).click()
  await expect(page.getByText('workstation-test · 1 changes')).toBeVisible()
  await writeFile(path.join(folder, 'another.ts'), '// change')
  await expect(page.getByText('workstation-test · 2 changes')).toBeVisible({ timeout: 9000 })
  await page.screenshot({ path: info.outputPath('mission-control.png') })
  const rail = page.getByRole('navigation', { name: 'Workspaces' })
  for (const [name, route] of [
    ['Chat', 'chat'],
    ['Code', 'code']
  ]) {
    await rail.getByRole('button', { name, exact: true }).click()
    await expect(rail.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator(`[data-studio-route="/app/${route}"]:visible`)).toBeVisible()
    await expect(page.locator('.obs-home:visible .obs-aura:visible')).toHaveCount(0)
  }
  const expand = rail.getByRole('button', { name: 'Expand sidebar', exact: true })
  if (await expand.isVisible()) await expand.click()
  await rail.getByRole('button', { name: path.basename(folder), exact: true }).click()
  await expect(
    page.locator('.nova-repository:visible').getByRole('heading', { name: path.basename(folder) })
  ).toBeVisible()
  for (const [name, route] of [
    ['Studio', 'create'],
    ['Voice', 'audio'],
    ['Extensions', 'marketplace']
  ]) {
    await openWorkspaceTool(page, name)
    await expect(page.locator(`[data-studio-route="/app/${route}"]:visible`)).toBeVisible()
  }
  await rail.getByRole('button', { name: 'Home', exact: true }).click()
  const add = page.locator('[data-launchpad-button]:visible')
  await add.click()
  await expect(page.locator('.obs-home:visible')).toHaveCount(1)
  await expect(home).toBeVisible()
})
