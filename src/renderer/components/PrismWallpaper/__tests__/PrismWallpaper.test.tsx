// @vitest-environment jsdom
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

import { PrismWallpaper } from '../PrismWallpaper'

describe('PrismWallpaper', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    request.mockReset()
    delete document.documentElement.dataset.prismWallpaper
  })

  it('renders nothing and leaves surfaces opaque without a wallpaper', () => {
    const { container } = render(<PrismWallpaper />)
    expect(container).toBeEmptyDOMElement()
    expect(request).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.prismWallpaper).toBeUndefined()
  })

  it('streams the owned file through nova-media and turns the glass surfaces on', async () => {
    MockUsePreferenceUtils.setPreferenceValue('workstation.wallpaper_file', '/data/NovaMedia/wallpaper/a.webp')
    request.mockResolvedValue('nova-media://asset/1')
    const { container } = render(<PrismWallpaper />)

    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'nova-media://asset/1'))
    expect(request).toHaveBeenCalledWith('nova.media.disk_url', { path: '/data/NovaMedia/wallpaper/a.webp' })
    expect(document.documentElement.dataset.prismWallpaper).toBe('on')
  })

  it('pauses a video wallpaper when the window loses focus', async () => {
    MockUsePreferenceUtils.setPreferenceValue('workstation.wallpaper_file', '/data/NovaMedia/wallpaper/a.mp4')
    request.mockResolvedValue('nova-media://asset/2')
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const { container } = render(<PrismWallpaper />)
    await waitFor(() => expect(container.querySelector('video')).not.toBeNull())
    expect(play).toHaveBeenCalled()

    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(pause).toHaveBeenCalled()
  })
})
