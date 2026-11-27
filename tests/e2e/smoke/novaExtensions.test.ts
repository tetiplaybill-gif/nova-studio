import en from '../../../src/renderer/i18n/locales/en-us.json'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

test('imports a disabled NOVA package, enables its prompt, and revokes it in the Control Center', async ({
  mainWindow: page
}) => {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async (version) => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.privacy.policy_version', version)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await page
    .getByRole('navigation', { name: 'Workspaces' })
    .getByRole('button', { name: 'Settings', exact: true })
    .click()
  const navigation = page.locator('[data-ui="settings.navigation"]:visible')
  for (const label of [
    en['settings.menuGroups.routing'],
    en['settings.menuGroups.defaults'],
    en['settings.menuGroups.storage'],
    en['settings.menuGroups.compute'],
    en['settings.menuGroups.extensions'],
    en['settings.menuGroups.appearance']
  ]) {
    await expect(navigation.getByText(label, { exact: true })).toBeAttached()
  }
  await navigation.getByRole('button', { name: /MCP$/ }).click()
  const content = page.locator('[data-ui="settings.content"]:visible')
  await content.getByRole('button', { name: 'Add', exact: true }).click()
  const choosing = page.waitForEvent('filechooser')
  await page.getByRole('menuitem', { name: en['settings.mcp.importNativeExtension'] }).click()
  await (
    await choosing
  ).setFiles({
    name: 'note.nova-plugin.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        format: 'nova-extension/v1',
        id: 'test-note',
        title: 'Test note',
        version: '1.0.0',
        contributions: [{ kind: 'prompt', name: 'brief', description: 'Summarize note', prefix: 'Brief: ' }]
      })
    )
  })
  await expect(content.getByText('Test note · 1.0.0', { exact: true })).toBeVisible()
  const power = content.getByRole('switch').first()
  await expect(power).not.toBeChecked()
  await power.click()
  const confirm = page.getByRole('button', { name: en['settings.mcp.protocolInstallWarning.run'], exact: true })
  if (await confirm.isVisible()) await confirm.click()
  await expect(power).toBeChecked()
  const storedId = await page.evaluate(async () => {
    const response = await window.api.dataApi.request({
      id: 'read-local-extension',
      method: 'GET',
      path: '/mcp-servers'
    })
    const installed = (response.data as { items: { id: string; name: string }[] }).items.find(
      (server) => server.name === '@nova/plugin/test-note'
    )
    if (!installed) throw Error('Missing extension')
    return installed.id
  })
  const prompt = () =>
    page.evaluate(async (id) => {
      try {
        return await window.api.ipcApi.request('mcp.server.get_prompt', {
          serverId: id,
          name: 'brief',
          args: { text: 'Hello' }
        })
      } catch {
        return null
      }
    }, storedId)
  await expect.poll(prompt).toMatchObject({ ok: true, data: { messages: [{ content: { text: 'Brief: Hello' } }] } })
  await power.click()
  await expect(power).not.toBeChecked()
  await expect.poll(prompt).toMatchObject({ ok: false })
})
