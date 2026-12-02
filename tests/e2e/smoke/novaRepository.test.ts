import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, test } from './fixtures/electron.fixture'

test('reviews real changes, respects native approvals and operates a project-scoped terminal', async ({
  electronApp,
  mainWindow: page
}, info) => {
  test.setTimeout(120000)
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-electron-repo-'))
  const next = await mkdtemp(path.join(os.tmpdir(), 'nova-electron-next-'))
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'core.hooksPath=' + os.devNull,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args
      ],
      { env: { ...process.env, GIT_CONFIG_COUNT: '0' }, encoding: 'utf8' }
    ).trim()
  git('init', '-qb', 'trunk')
  git('config', 'user.name', 'Studio Test')
  git('config', 'user.email', 'studio@example.invalid')
  git('config', 'core.hooksPath', os.devNull)
  const file = 'sample file.md'
  await writeFile(path.join(root, file), 'original\n')
  git('add', file)
  git('commit', '-qm', 'baseline')
  await writeFile(path.join(root, file), 'original\nreview this change\nleave this local\n')
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async () => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  })
  await page.reload()
  const decline = page.getByRole('button', { name: 'Decline', exact: true }),
    home = page.locator('.obs-home:visible h1')
  await expect(home.or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  await expect(home).toBeVisible()
  await electronApp.evaluate(({ dialog }, root) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] })
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  }, root)
  const rail = page.getByRole('navigation', { name: 'Workspaces' })
  await rail.getByRole('button', { name: 'Code', exact: true }).click()
  await rail.getByRole('button', { name: 'Add project folder', exact: true }).first().click()
  const panel = page.locator('.nova-repository:visible')
  await expect(panel.getByRole('heading', { name: path.basename(root) })).toBeVisible()
  await expect(panel.locator('pre')).toContainText('+review this change')
  await panel.getByRole('button', { name: 'Stage file', exact: true }).click()
  await expect(panel.getByRole('status')).toHaveText('Canceled')
  expect(git('diff', '--cached', '--name-only')).toBe('')
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await panel.getByRole('button', { name: 'Select hunks or lines' }).click()
  await panel.getByRole('checkbox', { name: 'Added line 2', exact: true }).click()
  await page.screenshot({ path: info.outputPath('index-line-selection.png') })
  await panel.getByRole('button', { name: 'Stage selected lines (1)' }).click()
  await expect.poll(() => git('show', ':' + file)).toBe('original\nreview this change')
  expect(await readFile(path.join(root, file), 'utf8')).toBe('original\nreview this change\nleave this local\n')
  await panel.getByRole('button', { name: 'Staged', exact: true }).click()
  await panel.getByRole('button', { name: 'Select hunks or lines' }).click()
  await panel.getByRole('checkbox', { name: 'Select entire hunk' }).click()
  await panel.getByRole('button', { name: 'Unstage selected lines (1)' }).click()
  await expect.poll(() => git('show', ':' + file)).toBe('original')
  await panel.getByRole('button', { name: 'Changes', exact: true }).click()
  await panel.getByRole('button', { name: 'Stage file', exact: true }).click()
  await expect.poll(() => git('diff', '--cached', '--name-only')).toBe(file)
  await panel.getByRole('button', { name: 'Staged', exact: true }).click()
  await expect(panel.locator('pre')).toContainText('+review this change')
  await panel.getByRole('button', { name: 'Unstage file' }).click()
  await expect.poll(() => git('diff', '--cached', '--name-only')).toBe('')
  await panel.getByRole('button', { name: 'History', exact: true }).click()
  await expect(panel.locator('pre')).toContainText('baseline')
  await panel.getByRole('textbox', { name: 'New branch name' }).fill('review/desktop')
  await panel.getByRole('button', { name: 'Create branch' }).click()
  await expect.poll(() => git('branch', '--list', 'review/desktop')).toContain('review/desktop')
  await panel.getByRole('button', { name: 'Blame', exact: true }).click()
  await expect(panel.locator('pre')).toContainText('original')
  await panel.getByRole('button', { name: 'Edit file', exact: true }).click()
  const source = panel.getByRole('region', { name: 'Project editor' }).locator('[contenteditable="true"]').first()
  await source.click()
  await page.keyboard.press('End')
  await page.keyboard.type(' saved-by-studio')
  await expect.poll(() => readFile(path.join(root, file), 'utf8')).toContain('saved-by-studio')
  await panel.getByRole('button', { name: 'Changes', exact: true }).click()
  await panel.getByRole('button', { name: 'Stage file', exact: true }).click()
  await expect.poll(() => git('diff', '--cached', '--name-only')).toBe(file)
  await panel.getByRole('button', { name: 'Repository actions', exact: true }).click()
  await panel.getByRole('textbox', { name: 'Commit or stash message' }).fill('Verified desktop edit')
  await panel.getByRole('button', { name: 'Commit staged changes' }).click()
  await expect.poll(() => git('log', '-1', '--format=%s')).toBe('Verified desktop edit')
  const code = page.locator('[data-studio-route="/app/code"]:visible')
  await code.getByRole('button', { name: 'Terminal', exact: true }).click()
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  await code.getByRole('button', { name: 'Start terminal' }).click()
  await expect(code.getByRole('button', { name: 'Start terminal' })).toBeEnabled()
  await expect(code.locator('.xterm')).toHaveCount(0)
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await code.getByRole('button', { name: 'Start terminal' }).click()
  const keyboard = code.locator('.xterm-helper-textarea')
  await expect(keyboard).toBeAttached()
  await keyboard.focus()
  const command =
    process.platform === 'win32' ? "Write-Output ('NOVA_RESULT_' + (31+11))" : "printf 'NOVA_RESULT_%d\\n' $((31+11))"
  await page.keyboard.type(command, { delay: 10 })
  await page.keyboard.press('Enter')
  const live = await page.evaluate(async () => {
    const project = (await window.api.ipcApi.request('workstation.current')) as { ok: true; data: { id: string } }
    const session = (await window.api.ipcApi.request('workstation.terminal.current', { id: project.data.id })) as {
      ok: true
      data: string
    }
    return { id: project.data.id, session: session.data }
  })
  await expect
    .poll(() =>
      page.evaluate(async (handle) => {
        const result = (await window.api.ipcApi.request('workstation.terminal.read', { ...handle, cursor: 0 })) as {
          ok: true
          data: { data: string }
        }
        return result.data.data.includes('NOVA_RESULT_42')
      }, live)
    )
    .toBe(true)
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  const denied = await page.evaluate(
    (handle) =>
      window.api.ipcApi.request('workstation.terminal.write', {
        ...handle,
        paste: true,
        data: 'echo NOVA_DENIED_PASTE\r'
      }),
    live
  )
  expect(denied).toMatchObject({ ok: true, data: false })
  const after = (await page.evaluate(
    (handle) => window.api.ipcApi.request('workstation.terminal.read', { ...handle, cursor: 0 }),
    live
  )) as { ok: boolean; data: { data: string } }
  expect(after.data.data).not.toContain('NOVA_DENIED_PASTE')
  await expect(code.locator('.xterm-rows')).toContainText('NOVA_RESULT_42')
  await panel.getByRole('button', { name: 'Project files', exact: true }).click()
  await expect(panel.getByRole('button', { name: 'Project files', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(code.locator('.xterm-rows')).toContainText('NOVA_RESULT_42')
  const repositoryBounds = await panel.boundingBox()
  const terminalBounds = await code.locator('.nova-repo-terminal').boundingBox()
  expect(repositoryBounds).not.toBeNull()
  expect(terminalBounds).not.toBeNull()
  expect(terminalBounds!.y).toBeGreaterThanOrEqual(repositoryBounds!.y + repositoryBounds!.height - 1)
  await code.getByRole('button', { name: 'Coding tools', exact: true }).click()
  await expect(code.locator('.xterm-rows')).toContainText('NOVA_RESULT_42')
  await code.getByRole('button', { name: 'Project · Git and terminal', exact: true }).click()
  await page.screenshot({ path: info.outputPath('project-terminal.png') })
  await electronApp.evaluate(({ dialog }, next) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [next] })
  }, next)
  await panel.getByRole('button', { name: 'Open project folder' }).click()
  await expect(panel.getByRole('heading', { name: path.basename(next) })).toBeVisible()
  const expired = await page.evaluate(
    async (handle) => window.api.ipcApi.request('workstation.terminal.read', { ...handle, cursor: 0 }),
    live
  )
  expect(expired).toMatchObject({ ok: false })
})
