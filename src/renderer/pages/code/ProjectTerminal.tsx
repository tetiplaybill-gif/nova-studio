import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import '@xterm/xterm/css/xterm.css'
import { ipcApi } from '@renderer/ipc'

export default function TerminalPane({ id }: { id: string }) {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [session, setSession] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [exit, setExit] = useState<number | null>(null)
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    ipcApi
      .request('workstation.terminal.current', { id })
      .then((value) => {
        if (live) setSession(value)
      })
      .catch(() => {
        if (live) setError(true)
      })
      .finally(() => {
        if (live) setBusy(false)
      })
    return () => {
      live = false
    }
  }, [id])
  useEffect(() => {
    if (!session || !host.current) return
    const div = host.current
    const readPalette = () => {
      const style = getComputedStyle(div)
      return { background: style.backgroundColor, foreground: style.color, cursor: style.borderTopColor }
    }
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      scrollback: 1200,
      allowProposedApi: false,
      minimumContrastRatio: 4.5,
      theme: readPalette()
    })
    const paletteObserver = new MutationObserver(() => {
      term.options.theme = readPalette()
    })
    paletteObserver.observe(document.documentElement, { attributes: true })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(div)
    term.focus()
    let live = true,
      cursor = 0,
      timer: ReturnType<typeof setTimeout> | undefined
    const handle = { id, session }
    const failed = () => {
      if (live) setError(true)
    }
    const resize = () => {
      if (!live || !div.clientWidth || !div.clientHeight) return
      fit.fit()
      void ipcApi
        .request('workstation.terminal.resize', {
          ...handle,
          cols: Math.min(500, Math.max(2, term.cols)),
          rows: Math.min(200, Math.max(1, term.rows))
        })
        .catch(failed)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(div)
    resize()
    let queue = Promise.resolve(),
      pending = 0
    const send = (data: string, paste: boolean) => {
      if (!data) return
      if (data.length > 8192 || pending >= 128) {
        failed()
        return
      }
      pending++
      queue = queue
        .then(async () => {
          if (live) await ipcApi.request('workstation.terminal.write', { ...handle, data, paste })
        })
        .catch(failed)
        .finally(() => {
          pending--
        })
    }
    const keyboard = term.onData((data) => send(data, false))
    const paste = (e: ClipboardEvent) => {
      e.preventDefault()
      e.stopImmediatePropagation()
      send(e.clipboardData?.getData('text/plain') ?? '', true)
    }
    div.addEventListener('paste', paste, true)
    const poll = async () => {
      if (!live) return
      try {
        if (!document.hidden && div.getClientRects().length) {
          const snapshot = await ipcApi.request('workstation.terminal.read', { ...handle, cursor })
          if (!live) return
          cursor = snapshot.cursor
          if (snapshot.reset) term.reset()
          if (snapshot.data) await new Promise<void>((resolve) => term.write(snapshot.data, resolve))
          if (!live) return
          if (snapshot.exit !== null) {
            setExit(snapshot.exit)
            term.options.disableStdin = true
            return
          }
        }
        timer = setTimeout(() => void poll(), document.hidden ? 1200 : 120)
      } catch {
        failed()
      }
    }
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
      keyboard.dispose()
      observer.disconnect()
      paletteObserver.disconnect()
      div.removeEventListener('paste', paste, true)
      term.dispose()
    }
  }, [id, session])
  async function toggle() {
    setBusy(true)
    setError(false)
    try {
      if (session) {
        await ipcApi.request('workstation.terminal.close', { id, session })
        setSession(null)
      } else {
        setExit(null)
        setSession(await ipcApi.request('workstation.terminal.open', { id }))
      }
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label={zh ? '本机终端' : 'Local terminal'}>
      <div className="nova-repo-controls">
        <button disabled={busy} onClick={() => void toggle()}>
          {session ? (zh ? '结束终端' : 'End terminal') : zh ? '启动终端' : 'Start terminal'}
        </button>
        {exit !== null && session && (
          <span role="status">
            {zh ? '退出码' : 'Exit code'} {exit}
          </span>
        )}
      </div>
      {error && (
        <p role="alert">
          {zh ? '终端请求未完成，请检查会话并重试。' : 'Terminal request failed. Check the session and try again.'}
        </p>
      )}
      {session && <div className="nova-repo-terminal" ref={host} />}
    </section>
  )
}
