import { expect, test } from './fixtures/electron.fixture'
import { openWorkspaceTool } from './utils/navigation'

test('signed-out Voice workspace keeps paid actions and camera gated, and recovers after switching workspaces', async ({
  mainWindow: page,
  electronApp
}, info) => {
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
  const rail = page.getByRole('navigation', { name: 'Workspaces' })
  await openWorkspaceTool(page, 'Voice')
  await expect(page.getByRole('heading', { name: 'Voice conversation' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start metered session' })).toBeDisabled()
  await expect(page.getByText('Microphone off', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Provider account', exact: true })).toBeVisible()
  // Deny the native camera prompt. This path cannot capture an image or call a model.
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  await page.bringToFront()
  const approved = await page.evaluate(async () => window.api.ipcApi.request('ai.voice.context.camera'))
  expect(approved).toMatchObject({ ok: true, data: false })
  await page.getByText('Live duplex', { exact: true }).first().click()
  await expect(page.getByRole('heading', { name: 'Live duplex' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start metered session' })).toBeDisabled()
  await expect(page.locator('input[type=password]:visible')).toHaveCount(1)
  await page.getByText('Batch transcription', { exact: true }).first().click()
  await expect(page.getByRole('button', { name: 'Process remaining items' })).toBeDisabled()
  await page
    .locator('input[type=file]:visible')
    .setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('test') })
  await expect(page.getByRole('alert')).toContainText('100 supported audio files')
  await page.getByText('Speaker dialogue', { exact: true }).first().click()
  await expect(page.getByRole('button', { name: 'Process remaining items' })).toBeDisabled()
  await page.getByText('Custom voices', { exact: true }).first().click()
  await expect(page.getByRole('heading', { name: 'Custom voices' })).toBeVisible()
  await rail.getByRole('button', { name: 'Home', exact: true }).click()
  await openWorkspaceTool(page, 'Voice')
  await page.getByText('Voice conversation', { exact: true }).first().click()
  await expect(page.getByText('Microphone off', { exact: true })).toBeVisible()
  await page.screenshot({ path: info.outputPath('voice-workspace.png') })
})
