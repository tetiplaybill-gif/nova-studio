import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'

export default function CredentialVaultSettings() {
  const { t } = useTranslation()
  const [status, setStatus] = useState<{ enabled: boolean; available: boolean } | null>(null)
  const [operation, setOperation] = useState<'protect' | 'import'>('protect')
  const [pass, setPass] = useState(''),
    [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState('')
  const label = (key: string) => t('settings.credentialVault.' + key)
  useEffect(() => {
    let mounted = true
    ipcApi
      .request('workstation.vault_status')
      .then((value) => {
        if (mounted) setStatus(value)
      })
      .catch(() => {
        if (mounted) setMessage('unavailable')
      })
    return () => {
      mounted = false
    }
  }, [])
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!status?.available || busy || pass.length < 12 || (operation === 'protect' && confirm !== pass)) return
    setBusy(true)
    setMessage('')
    try {
      const result = await ipcApi.request('workstation.vault_recovery', { operation, passphrase: pass })
      setMessage(result)
      if (result === 'completed') setStatus(await ipcApi.request('workstation.vault_status'))
    } catch {
      setMessage('failed')
    } finally {
      setBusy(false)
      setPass('')
      setConfirm('')
    }
  }
  const inputs = 'w-full rounded-md border border-border bg-background px-3 py-2 text-sm'
  return (
    <section id="setting-data-data-credential-vault" className="m-4 max-w-xl space-y-4">
      <h2 className="text-lg font-semibold">{label('title')}</h2>
      <p className="text-sm">{label('description')}</p>
      <div aria-live="polite" className="rounded-lg border border-border p-3">
        {label(!status ? 'loading' : !status.available ? 'unavailable' : status.enabled ? 'enabled' : 'legacy')}
      </div>
      <form className="space-y-3" onSubmit={submit}>
        <label className="block space-y-1">
          <span>{label('action')}</span>
          <select
            className={inputs}
            value={operation}
            disabled={busy}
            onChange={(e) => {
              setOperation(e.target.value === 'import' ? 'import' : 'protect')
              setPass('')
              setConfirm('')
              setMessage('')
            }}>
            <option value="protect">{label(status?.enabled ? 'export' : 'enable')}</option>
            <option value="import">{label('import')}</option>
          </select>
        </label>
        <p className="text-sm text-muted-foreground">{label(operation === 'protect' ? 'exportHint' : 'importHint')}</p>
        <label className="block space-y-1">
          <span>{label('pass')}</span>
          <input
            className={inputs}
            type="password"
            autoComplete={operation === 'protect' ? 'new-password' : 'current-password'}
            minLength={12}
            maxLength={512}
            required
            value={pass}
            disabled={busy}
            onChange={(e) => setPass(e.target.value)}
          />
        </label>
        {operation === 'protect' && (
          <label className="block space-y-1">
            <span>{label('confirm')}</span>
            <input
              className={inputs}
              type="password"
              autoComplete="new-password"
              required
              maxLength={512}
              value={confirm}
              disabled={busy}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </label>
        )}
        <Button
          type="submit"
          disabled={!status?.available || busy || pass.length < 12 || (operation === 'protect' && confirm !== pass)}>
          {label(busy ? 'working' : 'choose')}
        </Button>
        {message && (
          <p aria-live="polite" role="status">
            {label(message)}
          </p>
        )}
      </form>
    </section>
  )
}
