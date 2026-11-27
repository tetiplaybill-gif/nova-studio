import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import * as React from 'react'

import { cn } from '../../../lib/utils'
import { Button } from '../../primitives/button'
import { Dialog, DialogContent, DialogTitle } from '../../primitives/dialog'
import { ImagePreviewToolbar } from './image-preview-toolbar'
import { ImagePreviewViewport } from './image-preview-viewport'
import {
  DEFAULT_IMAGE_PREVIEW_LABELS,
  type ImagePreviewAction,
  type ImagePreviewActionErrorHandler,
  type ImagePreviewItem,
  type ImagePreviewLabels
} from './types'
import { useImagePreviewTransform } from './use-image-preview-transform'

export interface ImagePreviewDialogProps {
  actions?: ImagePreviewAction[]
  activeIndex?: number
  className?: string
  contentClassName?: string
  defaultActiveIndex?: number
  imageClassName?: string
  items: ImagePreviewItem[]
  labels?: Partial<ImagePreviewLabels>
  onActiveIndexChange?: (index: number) => void
  onActionError?: ImagePreviewActionErrorHandler
  onOpenChange: (open: boolean) => void
  open: boolean
  overlayClassName?: string
  toolbarActions?: ImagePreviewAction[]
}

const clampIndex = (index: number, length: number) => {
  if (length <= 0) {
    return 0
  }
  return Math.min(length - 1, Math.max(0, index))
}

export function ImagePreviewDialog({
  actions = [],
  activeIndex,
  className,
  contentClassName,
  defaultActiveIndex = 0,
  imageClassName,
  items,
  labels,
  onActiveIndexChange,
  onActionError,
  onOpenChange,
  open,
  overlayClassName,
  toolbarActions = []
}: ImagePreviewDialogProps) {
  const mergedLabels = React.useMemo(() => ({ ...DEFAULT_IMAGE_PREVIEW_LABELS, ...labels }), [labels])
  const [uncontrolledIndex, setUncontrolledIndex] = React.useState(defaultActiveIndex)
  const transformControls = useImagePreviewTransform()
  const { reset } = transformControls
  const currentIndex = clampIndex(activeIndex ?? uncontrolledIndex, items.length)
  const item = items[currentIndex]
  const hasMultipleItems = items.length > 1

  React.useEffect(() => {
    if (open) {
      reset()
    }
  }, [currentIndex, open, reset])

  React.useEffect(() => {
    if (activeIndex == null) {
      setUncontrolledIndex((current) => clampIndex(current, items.length))
    }
  }, [activeIndex, items.length])

  const setActiveIndex = React.useCallback(
    (nextIndex: number) => {
      const clampedIndex = clampIndex(nextIndex, items.length)
      if (activeIndex == null) {
        setUncontrolledIndex(clampedIndex)
      }
      onActiveIndexChange?.(clampedIndex)
    },
    [activeIndex, items.length, onActiveIndexChange]
  )

  const showPrevious = React.useCallback(() => {
    setActiveIndex(Math.max(0, currentIndex - 1))
  }, [currentIndex, setActiveIndex])

  const showNext = React.useCallback(() => {
    setActiveIndex(Math.min(items.length - 1, currentIndex + 1))
  }, [currentIndex, items.length, setActiveIndex])

  const close = React.useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])

  if (!item) {
    return null
  }

  const actionContext = {
    close,
    index: currentIndex,
    items,
    resetTransform: reset,
    transform: transformControls.transform
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        motion="fade-scale"
        className={cn(
          'fixed top-0 left-0 z-[80] h-screen w-screen max-w-none translate-x-0 translate-y-0 overflow-hidden rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none',
          className
        )}
        data-testid="image-preview-dialog"
        onKeyDown={(event) => {
          if (!hasMultipleItems) {
            return
          }
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            showPrevious()
          }
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            showNext()
          }
        }}
        overlayClassName={cn('bg-black/70', overlayClassName)}
        showCloseButton={false}>
        <section className="flex h-full min-h-0 w-full flex-col bg-background text-foreground">
          <header className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 pt-[var(--image-preview-titlebar-height,0px)]">
            <DialogTitle className="min-w-0 flex-1 truncate py-3 text-sm font-semibold">
              {mergedLabels.dialogTitle ?? mergedLabels.close}
            </DialogTitle>
            {hasMultipleItems && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {currentIndex + 1} / {items.length}
              </span>
            )}
            {hasMultipleItems && (
              <Button
                aria-label={mergedLabels.previous}
                className="size-8 text-muted-foreground disabled:opacity-30"
                disabled={currentIndex === 0}
                onClick={showPrevious}
                size="icon"
                type="button"
                variant="outline">
                <ChevronLeft className="size-5" />
              </Button>
            )}
            {hasMultipleItems && (
              <Button
                aria-label={mergedLabels.next}
                className="size-8 text-muted-foreground disabled:opacity-30"
                disabled={currentIndex === items.length - 1}
                onClick={showNext}
                size="icon"
                type="button"
                variant="outline">
                <ChevronRight className="size-5" />
              </Button>
            )}
            <Button
              aria-label={mergedLabels.close}
              className="size-8 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={close}
              size="icon"
              type="button"
              variant="ghost">
              <X className="size-5" />
            </Button>
          </header>
          <div
            className={cn(
              'relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-8',
              contentClassName
            )}
            onClick={(event) => {
              if (event.target === event.currentTarget) close()
            }}>
            <ImagePreviewViewport
              actionContext={actionContext}
              actions={actions}
              imageClassName={imageClassName}
              item={item}
              onActionError={onActionError}
              onBackdropClick={close}
              transformControls={transformControls}
            />
          </div>
          <footer className="flex shrink-0 items-center justify-center overflow-x-auto border-t border-border bg-card px-2 py-2">
            <ImagePreviewToolbar
              actions={toolbarActions}
              context={actionContext}
              item={item}
              labels={mergedLabels}
              onActionError={onActionError}
              transformControls={transformControls}
            />
          </footer>
        </section>
      </DialogContent>
    </Dialog>
  )
}
