import { useTranslation } from 'react-i18next'

import type { McpServer } from '@shared/data/types/mcpServer'
import { readNovaExtension } from '@shared/types/novaExtension'

export function NativeExtensionDetails({ server }: { server: McpServer }) {
  const { t } = useTranslation()
  let manifest
  try {
    manifest = readNovaExtension(server.args?.[0] ?? '')
  } catch {
    return <p role="alert">{t('settings.mcp.invalidNativeExtension')}</p>
  }
  return (
    <section className="space-y-3 text-sm">
      <h3 className="font-semibold">
        {manifest.title} · {manifest.version}
      </h3>
      <p>{t('settings.mcp.scope.declarative')}</p>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {manifest.contributions.map((c) => (
          <li key={c.kind + ':' + c.name} className="grid gap-1 p-3">
            <strong>{c.description}</strong>
            <span>
              {t('settings.mcp.native.' + c.kind)} · <code>{c.name}</code>
            </span>
            {'rule' in c && <code>{c.rule}</code>}
            {'effect' in c && <code>{c.effect}</code>}
            {'prefix' in c && (
              <pre className="whitespace-pre-wrap break-words text-muted-foreground">
                {c.prefix}
                {'{text}'}
                {c.suffix}
              </pre>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
