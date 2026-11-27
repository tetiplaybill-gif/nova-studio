import '@renderer/assets/styles/utilityWorkbench.css'
import ClipboardCheck from 'lucide-react/dist/esm/icons/clipboard-check'
import ClipboardCopy from 'lucide-react/dist/esm/icons/clipboard-copy'
import ClipboardX from 'lucide-react/dist/esm/icons/clipboard-x'
import MessageSquareHeart from 'lucide-react/dist/esm/icons/message-square-heart'
import type { FC, Ref } from 'react'
import { memo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import AppLogo from '@renderer/assets/images/logo.png'
import { cn } from '@renderer/utils/style'
import { SELECTION_BUILTIN_ACTION_ID, type SelectionAction } from '@shared/types/selection'

import SelectionActionIcon from './SelectionActionIcon'

const COPY_ICON_CLASS_NAME = 'absolute inset-0 size-4 transition-[color,opacity,transform] duration-300'

/**
 * ActionIcons is a component that renders the action icons
 */
const ActionIcons: FC<{
  actionItems: SelectionAction[]
  isCompact: boolean
  handleAction: (action: SelectionAction) => void
  copyIconStatus: 'normal' | 'success' | 'fail'
  copyIconAnimation: 'none' | 'enter' | 'exit'
  unavailableReasons?: Partial<Record<string, string>>
}> = memo(({ actionItems, isCompact, handleAction, copyIconStatus, copyIconAnimation, unavailableReasons }) => {
  const { t } = useTranslation()

  const renderCopyIcon = useCallback(() => {
    const shouldShowStatus = copyIconStatus !== 'normal'

    return (
      <>
        <ClipboardCopy
          className={cn(
            'btn-icon',
            COPY_ICON_CLASS_NAME,
            copyIconAnimation === 'enter' && shouldShowStatus && 'scale-0 opacity-0',
            copyIconAnimation !== 'enter' && 'scale-100 opacity-100'
          )}
        />
        {copyIconStatus === 'success' && (
          <ClipboardCheck
            className={cn(
              'btn-icon text-primary',
              COPY_ICON_CLASS_NAME,
              copyIconAnimation === 'enter' && 'scale-100 opacity-100',
              copyIconAnimation !== 'enter' && 'scale-0 opacity-0'
            )}
          />
        )}
        {copyIconStatus === 'fail' && (
          <ClipboardX
            className={cn(
              'btn-icon text-error',
              COPY_ICON_CLASS_NAME,
              copyIconAnimation === 'enter' && 'scale-100 opacity-100',
              copyIconAnimation !== 'enter' && 'scale-0 opacity-0'
            )}
          />
        )}
      </>
    )
  }, [copyIconAnimation, copyIconStatus])

  const renderActionButton = useCallback(
    (action: SelectionAction) => {
      const displayName = action.isBuiltIn ? t(action.name) : action.name
      const unavailableReason = unavailableReasons?.[action.id]

      return (
        <button
          type="button"
          key={action.id}
          onClick={unavailableReason ? undefined : () => handleAction(action)}
          title={isCompact ? displayName : undefined}
          aria-label={displayName}
          aria-disabled={unavailableReason ? true : undefined}
          aria-description={unavailableReason}
          className={cn(
            'group m-0 flex h-full cursor-pointer! flex-row items-center justify-center gap-0.5 rounded-none border-0 bg-transparent px-2 py-0 shadow-none transition-colors duration-100 [-webkit-app-region:no-drag]',
            'last:rounded-r-[10px] last:py-0 last:pr-3 last:pl-2',
            unavailableReason ? 'cursor-default!' : 'hover:bg-accent'
          )}>
          <span
            className={cn(
              'relative flex size-4 items-center justify-center bg-transparent',
              unavailableReason
                ? '[&_svg]:text-foreground-disabled'
                : ['[&_svg]:text-card-foreground', 'group-hover:[&_svg]:text-primary']
            )}>
            {action.isBuiltIn && action.id === SELECTION_BUILTIN_ACTION_ID.COPY ? (
              renderCopyIcon()
            ) : (
              <SelectionActionIcon
                name={action.icon}
                className="btn-icon absolute inset-0 size-full bg-transparent transition-colors duration-100"
                fallback={() => (
                  <MessageSquareHeart className="btn-icon absolute inset-0 size-full bg-transparent transition-colors duration-100" />
                )}
              />
            )}
            {unavailableReason && isCompact && (
              <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warning" />
            )}
          </span>
          {!isCompact &&
            (unavailableReason ? (
              // The toolbar window keeps its width while shown, so both labels share one cell sized to the longer.
              <span className="btn-title m-0 grid max-w-[120px] bg-transparent text-sm leading-[1.1] whitespace-nowrap">
                <span className="[grid-area:1/1] overflow-hidden text-ellipsis text-foreground-disabled group-hover:invisible">
                  {displayName}
                </span>
                <span className="invisible [grid-area:1/1] overflow-hidden text-ellipsis text-warning group-hover:visible">
                  {unavailableReason}
                </span>
              </span>
            ) : (
              <span
                className={cn(
                  'btn-title m-0 max-w-[120px] overflow-hidden bg-transparent text-sm leading-[1.1] text-ellipsis whitespace-nowrap text-card-foreground transition-colors duration-100',
                  'group-hover:text-primary'
                )}>
                {displayName}
              </span>
            ))}
        </button>
      )
    },
    [handleAction, isCompact, t, renderCopyIcon, unavailableReasons]
  )

  return <>{actionItems?.map(renderActionButton)}</>
})

interface SelectionToolbarViewProps {
  actionItems: SelectionAction[]
  isCompact: boolean
  handleAction: (action: SelectionAction) => void
  copyIconStatus: 'normal' | 'success' | 'fail'
  copyIconAnimation: 'none' | 'enter' | 'exit'
  /** Localized reasons keyed by action id; those actions render disabled. */
  unavailableReasons?: Partial<Record<string, string>>
  /**
   * Whether the logo carries the OS `[-webkit-app-region:drag]` region. The
   * real toolbar window needs it to move the frameless window; the settings
   * preview must NOT be draggable, so it omits this (defaults to false).
   */
  draggable?: boolean
  ref?: Ref<HTMLDivElement>
}

/**
 * SelectionToolbarView is the presentational chrome of the selection toolbar,
 * shared by the toolbar window and the settings preview. It is stateless: all
 * preference reads, IPC, copy-icon state, and window-size reporting live in the
 * caller and are threaded in via props.
 */
const SelectionToolbarView = ({
  actionItems,
  isCompact,
  handleAction,
  copyIconStatus,
  copyIconAnimation,
  unavailableReasons,
  draggable = false,
  ref
}: SelectionToolbarViewProps) => {
  const { t } = useTranslation()
  return (
    <div
      data-ui="selection.toolbar"
      role="toolbar"
      aria-label={t('selection.settings.actions.title')}
      ref={ref}
      className="prism-selection-commandbar"
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        const index = buttons.indexOf(event.target as HTMLButtonElement)
        if (index < 0) return
        event.preventDefault()
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? buttons.length - 1
              : (index + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length
        buttons[next]?.focus()
      }}>
      <span aria-hidden="true" className={cn('prism-selection-grip', draggable && '[-webkit-app-region:drag]')}>
        <img src={AppLogo} className="size-[20px] object-contain" draggable={false} alt="" />
      </span>
      <div className="prism-selection-actions">
        <ActionIcons
          actionItems={actionItems}
          isCompact={isCompact}
          handleAction={handleAction}
          copyIconStatus={copyIconStatus}
          copyIconAnimation={copyIconAnimation}
          unavailableReasons={unavailableReasons}
        />
      </div>
    </div>
  )
}

export default SelectionToolbarView
