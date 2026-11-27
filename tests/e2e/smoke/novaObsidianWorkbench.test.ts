import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import { MIN_WINDOW_WIDTH } from '../../../src/shared/utils/window'
import { expect, test } from './fixtures/electron.fixture'

test('opens documents from the directory and hands a local draft to the chat composer', async ({
  mainWindow: page,
  electronApp
}, info) => {
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/windows/main/'))
    win?.setSize(1240, 800)
  })
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async () => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  })
  await page.reload()
  const draft = page.getByRole('textbox', { name: 'Chat draft' })
  const decline = page.getByRole('button', { name: 'Decline', exact: true })
  await expect(draft.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  const nav = page.getByRole('navigation', { name: 'Workspaces' })
  const collapse = nav.getByRole('button', { name: 'Collapse sidebar' })
  await collapse.click()
  await expect(nav.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false')
  await nav.getByRole('button', { name: 'Expand sidebar' }).click()
  await nav.getByRole('button', { name: 'Code', exact: true }).click()
  await expect(nav.getByRole('button', { name: 'Code', exact: true })).toHaveAttribute('aria-current', 'page')
  await nav.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(draft).toBeVisible()
  await nav.getByRole('button', { name: 'Forward', exact: true }).click()
  await expect(page.locator('[data-studio-route="/app/code"]:visible')).toBeVisible()
  const resize = page.getByRole('separator', { name: 'Sidebar width' })
  await resize.press('ArrowLeft')
  await expect(resize).toHaveAttribute('aria-valuenow', '244')
  await nav.getByRole('button', { name: 'Home', exact: true }).click()
  await expect(nav.getByRole('button', { name: /Switch to / }).first()).toBeVisible()
  await page.screenshot({ path: info.outputPath('home-desktop.png') })
  await nav.getByRole('button', { name: 'All tools' }).click()
  const filter = page.getByRole('searchbox', { name: 'Filter tools' })
  await expect(filter).toBeFocused()
  await filter.fill('notes')
  await page.getByRole('region', { name: 'Tool directory' }).getByRole('button', { name: 'Notes', exact: true }).click()
  await expect(page.locator('[data-studio-route="/app/notes"]:visible')).toBeVisible()
  await nav.getByRole('button', { name: 'Home', exact: true }).click()
  const pinnedTopic = 'Pinned conversation fixture'
  await page.evaluate(async (name) => {
    const topic = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/topics',
      body: { name }
    })
    if (topic.status !== 201) throw new Error('Could not create topic fixture')
    const pin = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/pins',
      body: { entityType: 'topic', entityId: (topic.data as { id: string }).id }
    })
    if (pin.status !== 201) throw new Error('Could not pin topic fixture')
  }, pinnedTopic)
  await nav.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(nav.getByText('Pinned conversations', { exact: true })).toBeVisible()
  await nav.getByRole('button', { name: 'Search conversations...' }).click()
  const search = nav.getByRole('searchbox', { name: 'Search conversations...' })
  await expect(search).toBeFocused()
  await search.fill('Unmatched query')
  await expect(nav.getByRole('button', { name: pinnedTopic, exact: true })).toHaveCount(0)
  await search.fill('Pinned conversation')
  await expect(nav.getByRole('button', { name: pinnedTopic, exact: true })).toBeVisible()
  await search.press('Escape')
  await expect(search).toHaveCount(0)
  await nav.getByRole('button', { name: pinnedTopic, exact: true }).click()
  await expect(nav.getByRole('button', { name: pinnedTopic, exact: true })).toHaveAttribute('aria-current', 'true')
  await nav.getByRole('button', { name: 'Code', exact: true }).click()
  await expect(nav.getByRole('button', { name: 'Open project folder' })).toBeVisible()
  await expect(nav.getByRole('button', { name: pinnedTopic, exact: true })).toHaveCount(0)
  await nav.getByRole('button', { name: 'Home', exact: true }).click()
  const message = 'Unsaved project notes for the morning review'
  await draft.fill(message)
  await draft.press('Enter')
  const chat = page.locator('[data-ui="chat.view"]:visible')
  await expect(chat).toBeVisible()
  const editor = chat.locator('[contenteditable="true"]:visible,textarea:visible').first()
  await expect
    .poll(async () => editor.evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : el.textContent)))
    .toContain(message)
  await page.screenshot({ path: info.outputPath('chat-draft.png') })
  await page.evaluate(async (mode) => {
    await window.api.preference.set('app.language', 'zh-CN')
    await window.api.preference.set('ui.theme_mode', mode)
  }, ThemeMode.light)
  await page.reload()
  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/home' }))
  await electronApp.evaluate(({ BrowserWindow }, width) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/windows/main/'))
    win?.setSize(width, 680)
  }, MIN_WINDOW_WIDTH)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(MIN_WINDOW_WIDTH)
  await expect(page.locator('.obs-directory-rail')).toHaveCSS('width', '52px')
  await expect(page.getByRole('textbox', { name: '对话草稿' })).toBeVisible()
  await expect(
    page.getByRole('navigation', { name: '工作区' }).getByRole('button', { name: '对话', exact: true })
  ).toBeVisible()
  const compactNav = page.getByRole('navigation', { name: '工作区' })
  await compactNav.getByRole('button', { name: '展开侧栏', exact: true }).click()
  await expect(compactNav.getByRole('button', { name: '折叠侧栏', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true'
  )
  await compactNav.getByRole('button', { name: '对话', exact: true }).click()
  await expect(compactNav.getByText('置顶对话', { exact: true })).toBeVisible()
  await compactNav.getByRole('button', { name: '首页', exact: true }).click()
  await compactNav.getByRole('button', { name: '折叠侧栏', exact: true }).click()
  await expect.poll(() => page.locator('.obs-home:visible').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  await page.screenshot({ path: info.outputPath('home-zh-light.png') })
})
