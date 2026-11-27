import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { expect, test } from './fixtures/electron.fixture'

test('organizes single conversations and reads and exports an archived conversation without restoring it', async ({
  mainWindow: page,
  electronApp
}, info) => {
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().includes('/windows/main/'))
      ?.setSize(1240, 800)
  })
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async () => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  })
  await page.reload()
  const nav = page.getByRole('navigation', { name: 'Workspaces' })
  const decline = page.getByRole('button', { name: 'Decline', exact: true })
  await expect(nav.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()

  const content = '交付笔记 · genuine archived content'
  const topicId = await page.evaluate(async (text) => {
    const topic = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      path: '/topics',
      method: 'POST',
      body: { name: 'Initial name' }
    })
    if (topic.status !== 201) throw new Error('Fixture topic creation failed')
    const id = (topic.data as { id: string }).id
    const message = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: `/topics/${id}/messages`,
      body: { role: 'user', data: { parts: [{ type: 'text', text, state: 'done' }] } }
    })
    if (message.status !== 201) throw new Error('Fixture message creation failed')
    return id
  }, content)

  await nav.getByRole('button', { name: 'Chat', exact: true }).click()
  const initial = nav.getByRole('button', { name: 'Initial name', exact: true })
  await expect(
    nav.locator('.obs-chat-time-section').filter({ hasText: 'Today' }).getByRole('button', {
      name: 'Initial name',
      exact: true
    })
  ).toBeVisible()
  await initial.click()
  await initial.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Rename', exact: true })
  await rename.getByRole('textbox', { name: 'Rename' }).fill('Project field notes')
  await rename.getByRole('button', { name: 'Save', exact: true }).click()
  const row = nav.getByRole('button', { name: 'Project field notes', exact: true })
  await expect(row).toHaveAttribute('aria-current', 'true')

  await nav.getByRole('button', { name: 'New Folder' }).click()
  const folderInput = nav.getByRole('textbox', { name: 'Folder name' })
  await folderInput.fill('Delivery')
  await folderInput.press('Enter')
  const folder = nav.locator('.obs-chat-folder').filter({ hasText: 'Delivery' })
  await expect(folder).toBeVisible()
  await row.dragTo(folder.locator('summary'))
  await expect(folder.getByRole('button', { name: 'Project field notes', exact: true })).toBeVisible()
  const recent = nav.locator('summary').filter({ hasText: 'Recent' })
  await row.dragTo(recent)
  await expect(folder.getByRole('button', { name: 'Project field notes', exact: true })).toHaveCount(0)
  const pinned = nav.locator('details').filter({ has: page.locator('summary', { hasText: 'Pinned conversations' }) })
  await row.dragTo(pinned.locator('summary'))
  await expect(pinned.getByRole('button', { name: 'Project field notes', exact: true })).toBeVisible()

  const more = nav.getByRole('button', { name: 'More · Project field notes' })
  await more.click()
  await expect(page.getByRole('menuitem', { name: 'Delete Permanently', exact: true })).toBeDisabled()
  await page.getByRole('menuitem', { name: 'Unpin Conversation' }).click()
  await expect(pinned.getByRole('button', { name: 'Project field notes', exact: true })).toHaveCount(0)
  await more.click()
  const move = page.getByRole('menuitem', { name: 'Move to', exact: true })
  await move.press('ArrowRight')
  await page.getByRole('menuitem', { name: 'Delivery', exact: true }).click()
  await expect(folder.getByRole('button', { name: 'Project field notes', exact: true })).toBeVisible()

  await more.click()
  await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
  await expect(folder.getByRole('button', { name: 'Project field notes', exact: true })).toHaveCount(0)
  await row.click()
  const preview = page.getByRole('dialog', { name: 'Project field notes' })
  await expect(preview.getByText(content, { exact: true })).toBeVisible()
  await expect(preview.getByRole('textbox')).toHaveCount(0)

  const scope = await page.evaluate(async (id) => {
    const path = `/topics/${id}/messages`
    const regular = await window.api.dataApi.request({ id: crypto.randomUUID(), path, method: 'GET' })
    const write = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      path,
      method: 'POST',
      body: { role: 'user', data: { parts: [{ type: 'text', text: 'must not be written', state: 'done' }] } }
    })
    return [regular.status, write.status]
  }, topicId)
  expect(scope).toEqual([404, 404])

  const destination = info.outputPath('archived-topic.md')
  await mkdir(dirname(destination), { recursive: true })
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    dialog.showSaveDialogSync = () => filePath
  }, destination)
  await preview.getByRole('button', { name: 'Export as Markdown' }).click()
  await expect.poll(() => readFile(destination, 'utf8').catch(() => '')).toContain(content)
  await page.screenshot({ path: info.outputPath('archive-preview.png') })
  await preview.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(preview).toBeHidden()
  await expect(folder.getByRole('button', { name: 'Project field notes', exact: true })).toBeVisible()

  await folder.getByRole('button', { name: 'Folder options for Delivery' }).click()
  await page.getByRole('menuitem', { name: 'New Chat', exact: true }).click()
  await expect(folder.getByRole('button', { name: 'Untitled chat', exact: true })).toHaveAttribute(
    'aria-current',
    'true'
  )
})
