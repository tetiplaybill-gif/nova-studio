import type { ReactNode } from 'react'

import { HelpTooltip } from '@cherrystudio/ui'
import { SettingGroup } from '@renderer/components/SettingsPrimitives'
import { cn } from '@renderer/utils/style'

import { sectionHeadingClasses } from './ProviderSettingsPrimitives'

interface ProviderSectionProps {
  id?: string
  title?: ReactNode
  description?: ReactNode
  action?: ReactNode
  children: ReactNode
  className?: string
}

export default function ProviderSection({ id, title, description, action, children, className }: ProviderSectionProps) {
  return (
    <SettingGroup
      id={id}
      className={className}
      heading={
        (title || description || action) && (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              {title && (
                <div className={cn(sectionHeadingClasses, 'flex items-center gap-1.5')}>
                  {title}
                  {description && <HelpTooltip content={description} />}
                </div>
              )}
              {!title && description && <HelpTooltip content={description} />}
            </div>
            {action}
          </div>
        )
      }>
      {children}
    </SettingGroup>
  )
}
