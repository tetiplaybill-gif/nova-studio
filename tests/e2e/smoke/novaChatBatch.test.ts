import { expect, test } from './fixtures/electron.fixture'

test('organizes real conversations from the sidebar, restores archives and confirms permanent deletion', async ({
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

  const names = ['Prism fixture alpha', 'Prism fixture beta', 'Prism fixture protected']
  const fixture = await page.evaluate(async (names) => {
    const topics: string[] = []
    for (const name of names) {
      const result = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'POST',
        path: '/topics',
        body: { name }
      })
      if (result.status !== 201) throw new Error('Could not create topic')
      topics.push((result.data as { id: string }).id)
    }
    const pin = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/pins',
      body: { entityType: 'topic', entityId: topics[2] }
    })
    if (pin.status !== 201) throw new Error('Could not pin topic')
    return topics
  }, names)

  await nav.getByRole('button', { name: 'Chat', exact: true }).click()
  await nav.getByRole('button', { name: 'New Folder', exact: true }).click()
  const input = nav.getByRole('textbox', { name: 'Folder name' })
  await expect(input).toBeFocused()
  await input.fill('Work queue')
  await input.press('Enter')
  await expect(nav.getByText('Work queue', { exact: true })).toBeVisible()
  await nav.getByRole('button', { name: 'New Folder', exact: true }).click()
  await input.fill('Work queue')
  await input.press('Enter')
  await expect(nav.getByText('A folder with this name already exists.')).toBeVisible()
  await input.press('Escape')

  await nav.getByRole('button', { name: names[2], exact: true }).click()
  const toggle = nav.getByRole('button', { name: 'Select conversations', exact: true })
  await toggle.click()
  const batch = nav.getByRole('group', { name: 'Select conversations' })
  const select = (name: string) => nav.getByRole('checkbox', { name, exact: true })
  await expect(batch.getByRole('button', { name: 'Move to' })).toBeDisabled()
  await select(names[0]).press('Space')
  await select(names[1]).click()
  await expect(select(names[0])).toBeChecked()
  await expect(batch.getByRole('status')).toHaveText('2 selected')
  await expect
    .poll(async () => {
      const [bar, footer] = await Promise.all([batch.boundingBox(), nav.locator('.obs-rail-foot').boundingBox()])
      return bar && footer ? footer.y - (bar.y + bar.height) : Infinity
    })
    .toBeLessThan(22)

  const move = batch.getByRole('button', { name: 'Move to' })
  await move.click()
  await page.getByRole('menuitem', { name: 'Work queue', exact: true }).click()
  const folder = nav.locator('.obs-chat-folder').filter({ hasText: 'Work queue' })
  await expect(folder.getByRole('button', { name: names[0], exact: true })).toBeVisible()
  await expect(folder.getByRole('button', { name: names[1], exact: true })).toBeVisible()
  await expect(nav.getByRole('button', { name: names[2], exact: true })).toHaveAttribute('aria-current', 'true')
  await expect(batch).toHaveCount(0)

  await page.reload()
  await nav.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(folder.getByRole('button', { name: names[0], exact: true })).toBeVisible()
  await folder.getByRole('button', { name: 'Folder options for Work queue' }).click()
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await input.fill('Projects')
  await input.press('Enter')
  const projects = nav.locator('.obs-chat-folder').filter({ hasText: 'Projects' })
  await expect(projects.getByRole('button', { name: names[0], exact: true })).toBeVisible()
  await projects.locator('summary').click()
  await expect(projects.getByRole('button', { name: names[0], exact: true })).toBeHidden()
  await projects.locator('summary').click()

  await toggle.click()
  await select(names[0]).click()
  await batch.getByRole('button', { name: 'Move to' }).click()
  await page.getByRole('menuitem', { name: 'Conversation root', exact: true }).click()
  await expect(projects.getByRole('button', { name: names[0], exact: true })).toHaveCount(0)
  await expect(nav.getByRole('button', { name: names[0], exact: true })).toBeVisible()

  await toggle.click()
  await select(names[1]).click()
  await batch.getByRole('button', { name: 'Archive', exact: true }).click()
  const restore = nav.getByRole('button', { name: 'Restore ' + names[1], exact: true })
  await expect(restore).toBeVisible()
  await expect(projects.getByRole('button', { name: names[1], exact: true })).toHaveCount(0)
  await restore.click()
  await expect(projects.getByRole('button', { name: names[1], exact: true })).toBeVisible()

  await toggle.click()
  await select(names[0]).click()
  await select(names[2]).click()
  await page.screenshot({ path: info.outputPath('conversation-batch.png') })
  const remove = batch.getByRole('button', { name: 'Delete', exact: true })
  await remove.click()
  const dialog = page.getByRole('dialog', { name: 'Permanently delete 2 items?' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(select(names[0])).toBeChecked()
  await remove.click()
  await dialog.getByRole('button', { name: 'Delete Permanently', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(nav.getByRole('button', { name: names[0], exact: true })).toHaveCount(0)
  await expect(nav.getByRole('button', { name: names[2], exact: true })).toBeVisible()
  await expect(page.getByText('Completed 1 · Skipped 1')).toBeVisible()
  const states = await page.evaluate(async (topicIds) => {
    const payload = { path: '/topics', method: 'GET' as const }
    const [active, archived] = await Promise.all([
      window.api.dataApi.request({ id: crypto.randomUUID(), ...payload, params: { ids: topicIds } }),
      window.api.dataApi.request({ id: crypto.randomUUID(), ...payload, params: { ids: topicIds, inTrash: true } })
    ])
    return [active, archived].map((result) => (result.data as { items: { id: string }[] }).items.map(({ id }) => id))
  }, fixture)
  expect(states[0].sort()).toEqual(fixture.slice(1).sort())
  expect(states[1]).toEqual([])

  await projects.getByRole('button', { name: 'Folder options for Projects' }).click()
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  await page
    .getByRole('dialog', { name: 'Delete folder “Projects”?' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click()
  await expect(projects).toHaveCount(0)
  await expect(nav.getByRole('button', { name: names[1], exact: true })).toBeVisible()
})
