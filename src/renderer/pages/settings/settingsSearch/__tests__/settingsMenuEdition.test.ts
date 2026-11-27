import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())

describe('settings menu edition', () => {
  it.each(['global', 'cn'])('shows personal information in the %s edition', async (edition) => {
    vi.resetModules()
    vi.stubGlobal('__APP_EDITION__', edition)

    const { settingsMenu } = await import('@renderer/components/settingsMenu')

    expect(new Set(settingsMenu.map((entry) => entry.groupKey)).size).toBe(6)
    expect(new Set(settingsMenu.map((entry) => entry.route)).size).toBe(settingsMenu.length)
    expect(settingsMenu.some(({ route }) => route === '/settings/profile')).toBe(true)
    expect(settingsMenu.some(({ route }) => route === '/settings/scheduled-tasks')).toBe(false)
    // Its phone app is Cherry Studio's own.
    expect(settingsMenu.some(({ route }) => route === '/settings/device-connections')).toBe(false)
  })
})
