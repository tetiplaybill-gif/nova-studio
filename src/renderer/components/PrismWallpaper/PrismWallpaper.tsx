import { useEffect, useRef, useState } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { ipcApi } from '@renderer/ipc'

import './PrismWallpaper.css'

const VIDEO_EXTENSIONS = /\.(mp4|webm|mov)$/i

/**
 * The optional workspace wallpaper (Beta). The file lives in NOVA's own media folder and is
 * streamed from disk through `nova-media://`; a video plays only while the window is visible and
 * focused, and stays on its first frame when motion is reduced.
 */
export function PrismWallpaper() {
  const [file] = usePreference('workstation.wallpaper_file')
  const [veil] = usePreference('workstation.wallpaper_veil')
  const [blur] = usePreference('workstation.wallpaper_blur')
  const [reduceMotion] = usePreference('workstation.reduce_motion')
  const [url, setUrl] = useState<string | null>(null)
  const video = useRef<HTMLVideoElement>(null)
  const isVideo = Boolean(file && VIDEO_EXTENSIONS.test(file))

  useEffect(() => {
    let cancelled = false
    setUrl(null)
    if (!file) return
    void ipcApi
      .request('nova.media.disk_url', { path: file })
      .then((next) => !cancelled && setUrl(next))
      .catch(() => !cancelled && setUrl(null))
    return () => {
      cancelled = true
    }
  }, [file])

  const active = Boolean(url)
  useEffect(() => {
    const root = document.documentElement
    if (active) root.dataset.prismWallpaper = 'on'
    else delete root.dataset.prismWallpaper
    root.style.setProperty('--prism-wallpaper-veil', `${Math.min(95, Math.max(20, veil ?? 72))}%`)
    root.style.setProperty('--prism-wallpaper-blur', `${Math.min(24, Math.max(0, blur ?? 0))}px`)
    return () => {
      delete root.dataset.prismWallpaper
    }
  }, [active, veil, blur])

  useEffect(() => {
    const element = video.current
    if (!element || !isVideo || !url) return
    const sync = () => {
      const visible = document.visibilityState === 'visible' && document.hasFocus()
      if (visible && !reduceMotion) void element.play().catch(() => undefined)
      else element.pause()
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
      element.pause()
    }
  }, [isVideo, reduceMotion, url])

  if (!url) return null
  return (
    <div className="prism-wallpaper" aria-hidden data-testid="prism-wallpaper">
      {isVideo ? (
        <video ref={video} src={url} muted loop playsInline preload="auto" />
      ) : (
        <img src={url} alt="" draggable={false} />
      )}
    </div>
  )
}
