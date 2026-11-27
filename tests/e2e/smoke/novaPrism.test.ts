import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import { expect, test } from './fixtures/electron.fixture'

test('surface palette follows appearance settings across the shell, page and reload', async ({
  mainWindow: page
}, info) => {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async (mode) => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('ui.theme_mode', mode)
  }, ThemeMode.light)
  await page.reload()
  const home = page.getByRole('heading', { name: 'Mission Control' })
  const decline = page.getByRole('button', { name: 'Decline', exact: true })
  await expect(home.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  const openAppearance = async () => {
    await page.evaluate(() =>
      window.api.ipcApi.request('navigation.open_route_in_main', { path: '/settings/appearance' })
    )
  }
  await openAppearance()
  const warm = page.getByRole('button', { name: /Warm · Alabaster/ })
  const surface = page.locator('[data-ui="app.content"]')
  await expect(surface).toHaveCSS('background-color', 'rgb(244, 247, 251)')
  await warm.click()
  await expect(surface).toHaveCSS('background-color', 'rgb(246, 244, 238)')
  await page.screenshot({ path: info.outputPath('appearance-alabaster.png') })
  await page.evaluate((mode) => window.api.preference.set('ui.theme_mode', mode), ThemeMode.dark)
  await expect(surface).toHaveCSS('background-color', 'rgb(20, 20, 19)')
  await page.reload()
  await openAppearance()
  await expect(warm).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: /Cool · Crystal/ }).click()
  await expect(surface).toHaveCSS('background-color', 'rgb(14, 14, 17)')
  await page.screenshot({ path: info.outputPath('appearance-obsidian.png') })
})
