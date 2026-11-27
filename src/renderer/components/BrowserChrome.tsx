import { Globe } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'

import { WebviewNavigation } from './WebviewNavigation'

type Props = ComponentProps<typeof WebviewNavigation> & {
  banner?: ReactNode
  children: ReactNode
}

export function BrowserChrome({ banner, children, ...navigation }: Props) {
  const { t } = useTranslation()
  return (
    <ToolWorkbench
      surface="browser.view"
      title={t('settings.browser.title')}
      icon={Globe}
      actions={<WebviewNavigation {...navigation} />}>
      {banner}
      <div className="optical-browser-document">{children}</div>
    </ToolWorkbench>
  )
}
