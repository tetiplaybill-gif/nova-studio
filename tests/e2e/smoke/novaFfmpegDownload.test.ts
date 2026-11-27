import { expect, test } from './fixtures/electron.fixture'
import { openWorkspaceTool } from './utils/navigation'
test('downloads a verified FFmpeg into an isolated desktop profile only after confirmation', async ({
  mainWindow: page,
  electronApp
}) => {
  test.skip(
    process.env.NOVA_TEST_FFMPEG_DOWNLOAD !== '1',
    'Opt-in public binary download; requires a machine without system FFmpeg.'
  )
  test.setTimeout(240000)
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
  await openWorkspaceTool(page, 'Studio')
  const download = page.getByRole('button', { name: 'Download FFmpeg' })
  await expect(download).toBeVisible()
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  await download.click()
  await expect(download).toBeEnabled()
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await download.click()
  const license = page.getByText('FFmpeg license', { exact: true })
  await expect(license).toBeVisible({ timeout: 190000 })
  await license.click()
  await expect(page.locator('.studio-timeline pre')).toContainText(/GNU General Public License/i)
  const health = await page.evaluate(() => window.api.ipcApi.request('workstation.health'))
  expect(health).toMatchObject({ ok: true, data: { ffmpeg: true } })
})
