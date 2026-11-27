import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { useNovaCatalog } from '@renderer/hooks/useNovaMedia'
import { toast } from '@renderer/services/toast'
import { supportsWorkstationRole, workstationRoles, type WorkstationRole } from '@shared/types/workstationDefaults'

export default function WorkstationDefaults() {
  const { t } = useTranslation()
  const [defaults, setDefaults] = usePreference('workstation.model_defaults', { optimistic: false })
  const [saving, setSaving] = useState(false)
  const { models, loading, error, refresh } = useNovaCatalog(() => true)
  const change = async (role: WorkstationRole, id: string) => {
    const next = { ...defaults }
    if (id) next[role] = id
    else delete next[role]
    setSaving(true)
    try {
      await setDefaults(next)
    } catch {
      toast.error(t('settings.models.workstation.saveError'))
    } finally {
      setSaving(false)
    }
  }
  return (
    <section id="setting-model-workstation-defaults" className="mt-5 rounded-xl border border-border bg-card p-4">
      <h2 className="mb-4 font-semibold">{t('settings.models.workstation.title')}</h2>
      {error && (
        <button type="button" className="mb-3 underline" onClick={() => void refresh()}>
          {t('settings.models.workstation.retry')}
        </button>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {workstationRoles.map((role) => {
          const choices = models.filter((model) => supportsWorkstationRole(model, role))
          const selected = defaults[role] ?? ''
          return (
            <label key={role} className="flex min-w-0 flex-col gap-1 text-sm">
              <span>{t('settings.models.workstation.' + role)}</span>
              <select
                value={selected}
                disabled={loading || saving || (!choices.length && !selected)}
                onChange={(e) => void change(role, e.target.value)}
                className="min-h-9 w-full rounded-md border border-border bg-background px-2">
                <option value="">{t('settings.models.workstation.automatic')}</option>
                {selected && !choices.some((m) => m.id === selected) && (
                  <option disabled value={selected}>
                    {selected} · {t('settings.models.workstation.unavailable')}
                  </option>
                )}
                {choices.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.id}
                  </option>
                ))}
              </select>
            </label>
          )
        })}
      </div>
    </section>
  )
}
