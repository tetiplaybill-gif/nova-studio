import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import type { McpServer } from '@shared/data/types/mcpServer'

export default function StdioHostAccess({ server }: { server: McpServer }) {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const [mode, setMode] = useState<'trusted' | 'isolated' | 'unavailable' | null>(null)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false)
  useEffect(() => {
    let alive = true
    setMode(null)
    setError(false)
    void (async () => {
      try {
        const value = await ipcApi.request('workstation.mcp_host', { serverId: server.id })
        if (alive) setMode(value)
      } catch {
        if (alive) setError(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [server.id, server.updatedAt])
  async function change() {
    setBusy(true)
    setError(false)
    try {
      setMode(
        await ipcApi.request('workstation.mcp_host_permission', { serverId: server.id, allow: mode !== 'trusted' })
      )
      await invalidate('/mcp-servers')
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2">
      <p aria-live="polite">{t('settings.mcp.host.' + (mode ?? 'loading'))}</p>
      <Button type="button" size="sm" variant="outline" disabled={!mode || busy} onClick={() => void change()}>
        {t('settings.mcp.host.' + (mode === 'trusted' ? 'revoke' : 'request'))}
      </Button>
      {error && <p role="alert">{t('settings.mcp.host.error')}</p>}
    </div>
  )
}
