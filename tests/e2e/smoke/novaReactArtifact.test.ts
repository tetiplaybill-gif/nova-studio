import type { WebviewTag } from 'electron'

import { expect, test } from './fixtures/electron.fixture'

test('runs an opted-in TSX message locally in a guest and removes it on Stop', async ({ mainWindow: page }) => {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async () => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
  })
  const topic = await page.evaluate(async () => {
    const local = async (path: string, body: unknown) => {
      const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method: 'POST', path, body })
      if (response.error) throw new Error(response.error.message)
      return response.data as { id: string }
    }
    const assistant = await local('/assistants', { name: 'Local artifact check' })
    const topic = await local('/topics', { name: 'TSX artifact', assistantId: assistant.id })
    const markdown = [
      '```tsx',
      'import React, { useState } from "react"',
      'export default function App() { const [n, set] = useState<number>(1); return <button id="count" onClick={() => set(n + 1)}>{n}</button> }',
      '```'
    ].join('\n')
    await local('/topics/' + topic.id + '/messages', {
      role: 'assistant',
      status: 'success',
      data: { parts: [{ type: 'text', text: markdown }] }
    })
    return topic.id
  })
  await page.reload()
  const decline = page.getByRole('button', { name: 'Decline', exact: true })
  await expect(page.getByRole('heading', { name: 'Mission Control' }).or(decline).first()).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  await page.evaluate(
    (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/chat?topicId=${id}` }),
    topic
  )
  const guest = page.getByTestId('interactive-html-webview')
  await expect(guest).toHaveCount(0)
  await page.getByRole('button', { name: 'Run React preview' }).click()
  const query = (expression: string) =>
    guest.evaluate((view, expression) => (view as WebviewTag).executeJavaScript(expression), expression)
  await expect.poll(() => query("document.getElementById('count')?.innerText").catch(() => null)).toBe('1')
  await query("document.getElementById('count').click()")
  await expect.poll(() => query("document.getElementById('count')?.innerText")).toBe('2')
  expect(await query('[typeof window.api, typeof require, typeof process]')).toEqual([
    'undefined',
    'undefined',
    'undefined'
  ])
  await page.getByRole('button', { name: 'Stop React preview' }).click()
  await expect(guest).toHaveCount(0)
})
