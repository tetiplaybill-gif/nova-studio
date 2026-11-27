import { type ComponentPropsWithoutRef, type CSSProperties, type Ref } from 'react'

import './prismVial.css'

import { cn } from '@renderer/utils/style'

import { getContextUsageColor, normalizeContextUsagePercentage } from './contextUsageColor'

interface ContextUsageMeterProps extends Omit<ComponentPropsWithoutRef<'span'>, 'children'> {
  ref?: Ref<HTMLSpanElement>
  label: string
  percentage: number
  isBusy?: boolean
}

export function ContextUsageMeter({
  ref,
  label,
  percentage,
  isBusy = false,
  className,
  style,
  tabIndex = 0,
  ...props
}: ContextUsageMeterProps) {
  const normalizedPercentage = normalizeContextUsagePercentage(percentage)
  const color = getContextUsageColor(normalizedPercentage)

  return (
    <span
      {...props}
      ref={ref}
      role="meter"
      tabIndex={tabIndex}
      aria-label={`${label} ${normalizedPercentage}%`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={normalizedPercentage}
      aria-busy={isBusy || undefined}
      className={cn('prism-context-vial', className)}
      style={
        {
          ...style,
          '--context-usage-color': color,
          '--context-usage-progress': `${normalizedPercentage}%`
        } as CSSProperties
      }>
      <span aria-hidden className="prism-context-glass">
        <span className="prism-context-liquid" />
      </span>
    </span>
  )
}
