import { ChevronLeft, ChevronRight, ListTree } from 'lucide-react'
import {
  type FC,
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type UIEvent as ReactUIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { isMac } from '@renderer/utils/platform'
import { classNames } from '@renderer/utils/style'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useMessageParts } from '../blocks/MessagePartsContext'
import type { AnchorMessage } from '../types'

interface MessageLineProps {
  /** Topology only — see `AnchorMessage`. MessageList projects onto it so this
   * prop survives a streaming chunk unchanged and `memo` below can bail. */
  messages: readonly AnchorMessage[]
  /** Message under the viewport-top reading line; highlights its turn's tick. */
  activeMessageId?: string | null
  /** 0–1 gutter ratio controlling only the hit strip's width (8–32px). */
  railOpacity?: number
  /** Older turns exist beyond the loaded pages — fade the strip's top as a
   * "more above" hint. The mount-time value also fixes the strip's alignment
   * for the whole rail lifetime (bottom-anchored vs centred), so finishing the
   * last page load never shifts the visible ticks. */
  hasOlder?: boolean
  /** Parts for every message outside the mutable streaming tail. Passing this
   * snapshot instead of reading PartsContext here keeps the rail out of the
   * streaming render path — only the live preview leaf subscribes to chunks. */
  historyPartsByMessageId: Record<string, CherryMessagePart[]>
  /** Messages that must read their current parts from PartsContext. */
  liveMessageIds: readonly string[]
  scrollToMessageId?: (messageId: string) => void
}

/** One conversation turn: a user question plus the replies that follow it. */
interface AnchorTurn {
  /** Turn start message — the scroll target. */
  anchorId: string
  userMessageId?: string
  assistantMessageId?: string
  memberIds: string[]
}

const TICK_BASE_WIDTH = 6
/** The hovered tick leads the wave without towering over it. */
const TICK_PEAK_WIDTH = 20
/** Neighbouring ticks swell towards the peak so the wave reads as one shape. */
const TICK_WAVE_BONUS = 10
const HOVER_FALLOFF_DISTANCE = 56
/** Beyond this distance from the nearest tick, nothing is focused and no card shows. */
const FOCUS_MAX_DISTANCE = 24
/** Keep the preview card's center away from the rail's vertical edges. */
const PREVIEW_EDGE_INSET = 56
const PREVIEW_MAX_CHARS = 240
/** Below this usable height the rail is cramped, so hide it. */
const RAIL_MIN_HEIGHT_PX = 220
/** Fixed minimum gap kept above the first and below the last tick — the ticks
 * never enter this zone, and it stays put while the strip scrolls. */
const RAIL_MIN_EDGE_MARGIN_PX = 24
/** Constant spacing between ticks. It never varies with the turn count (few → a
 * centred cluster); once the ticks outgrow the rail it scrolls instead. */
const RAIL_TICK_PITCH_PX = 10
/** Length of the fade applied to whichever end still has ticks scrolled past it. */
const RAIL_FADE_PX = 44
const EMPTY_MESSAGE_PARTS: CherryMessagePart[] = []
const TURN_SHORTCUT_HINT = isMac ? '⌥↑ ⌥↓' : 'Alt+↑ Alt+↓'

/** Typing targets keep Alt+Arrow for their own caret movement. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return (
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
  )
}

const tickTransitionClassName =
  'transition-[width,height,background-color] duration-150 ease-[cubic-bezier(0.25,1,0.5,1)] [will-change:width]'

const MessageAnchorLine = memo(function MessageAnchorLine({
  messages,
  activeMessageId,
  railOpacity = 1,
  hasOlder = false,
  historyPartsByMessageId,
  liveMessageIds,
  scrollToMessageId
}: MessageLineProps) {
  const { t } = useTranslation()
  const liveMessageIdSet = useMemo(() => new Set(liveMessageIds), [liveMessageIds])

  const wrapperRef = useRef<HTMLDivElement>(null)
  const railScrollRef = useRef<HTMLDivElement>(null)
  const latestClientYRef = useRef<number | null>(null)
  const animationFrameRef = useRef<number | null>(null)

  /** Rail height in px; drives every tick position so they never depend on DOM reads. */
  const [railHeight, setRailHeight] = useState(0)
  const [overviewOpen, setOverviewOpen] = useState(false)
  const [overviewPage, setOverviewPage] = useState(0)
  const [overviewQuery, setOverviewQuery] = useState('')
  /** The rail's own scroll offset (only moves when the user wheels the rail itself). */
  const [scrollTop, setScrollTop] = useState(0)
  /** Cursor Y relative to the rail's top; null when not hovering. */
  const [mouseY, setMouseY] = useState<number | null>(null)
  /** Anchor id of the tick holding keyboard focus; shows the same preview card
   * as hover. Stored by identity, not array position: a prepended history page
   * shifts every index while React keeps the focused button by key, so an
   * index would silently point at the wrong turn (and blur would fail to
   * clear the preview, comparing the stale index against the shifted one). */
  const [keyboardAnchorId, setKeyboardAnchorId] = useState<string | null>(null)
  /** Hide the rail only when its measured wrapper height is too short to be usable. */
  const tooShort = railHeight > 0 && railHeight < RAIL_MIN_HEIGHT_PX
  const visible = !tooShort
  // The 8px base fits the existing right padding; extra width tracks the gutter
  // so the hit strip stays outside the message content even in narrow columns.
  const hitStripWidth = 8 + Math.round(railOpacity * 24)

  const turns = useMemo<AnchorTurn[]>(() => {
    const result: AnchorTurn[] = []
    let current: AnchorTurn | null = null
    /** Whether the current turn's preview assistant sits on the active branch. */
    let assistantOnActiveBranch = false
    for (const message of messages) {
      if (message.isContextBoundary) continue
      if (message.role === 'user') {
        current = { anchorId: message.id, userMessageId: message.id, memberIds: [message.id] }
        assistantOnActiveBranch = false
        result.push(current)
        continue
      }
      if (!current) {
        current = { anchorId: message.id, memberIds: [] }
        assistantOnActiveBranch = false
        result.push(current)
      }
      current.memberIds.push(message.id)
      // Preview the reply the body actually renders: regenerated/multi-model
      // turns carry off-path siblings (isActiveBranch false), so prefer the
      // first active-branch assistant and fall back to the first one only when
      // no member carries the flag.
      if (message.role === 'assistant' && !assistantOnActiveBranch) {
        if (message.isActiveBranch) {
          current.assistantMessageId = message.id
          assistantOnActiveBranch = true
        } else if (!current.assistantMessageId) {
          current.assistantMessageId = message.id
        }
      }
    }
    return result
  }, [messages])

  // The focused tick's current position, re-derived on every prepend/append so
  // the preview and blur cleanup follow the turn, not a stale slot. A focused
  // anchor that left the list (branch switch) yields no keyboard focus.
  const keyboardIndex = useMemo(() => {
    if (keyboardAnchorId === null) return null
    const index = turns.findIndex((turn) => turn.anchorId === keyboardAnchorId)
    return index >= 0 ? index : null
  }, [keyboardAnchorId, turns])

  const turnIndexByMessageId = useMemo(() => {
    const map = new Map<string, number>()
    turns.forEach((turn, index) => turn.memberIds.forEach((id) => map.set(id, index)))
    return map
  }, [turns])

  const activeTurnIndex =
    activeMessageId != null ? (turnIndexByMessageId.get(activeMessageId) ?? turns.length - 1) : turns.length - 1

  // Tick geometry — CONSTANT pitch, so spacing never varies with the turn count.
  // viewport = railHeight − 2·edgeMargin (the space between the fixed margins).
  // • ticks fit      → centred within the viewport, wider margins.
  // • ticks overflow → the strip scrolls inside the fixed margins.
  // The margins live OUTSIDE the scroll area, so they never move while scrolling,
  // and every query (nearest tick, wave, card) is arithmetic against `scrollTop`.
  const geometry = useMemo(() => {
    const count = turns.length
    const viewport = Math.max(0, railHeight - RAIL_MIN_EDGE_MARGIN_PX * 2)
    const content = count * RAIL_TICK_PITCH_PX
    const free = Math.max(0, viewport - content)
    const padTop = free / 2
    const padBottom = free - padTop
    // Center of tick `index` in rail coordinates: fixed margin + top pad +
    // its slot, projected into the viewport by the strip's own scroll offset.
    const centerOf = (index: number) =>
      RAIL_MIN_EDGE_MARGIN_PX + padTop + index * RAIL_TICK_PITCH_PX + RAIL_TICK_PITCH_PX / 2 - scrollTop
    return { padTop, padBottom, centerOf }
  }, [turns.length, railHeight, scrollTop])

  // Nearest tick to the cursor, only when the cursor is genuinely near one.
  const pointerFocusedIndex = useMemo(() => {
    if (mouseY === null || turns.length === 0 || railHeight === 0) return null
    const raw = Math.round((mouseY - geometry.centerOf(0)) / RAIL_TICK_PITCH_PX)
    const index = Math.min(Math.max(raw, 0), turns.length - 1)
    return Math.abs(mouseY - geometry.centerOf(index)) <= FOCUS_MAX_DISTANCE ? index : null
  }, [mouseY, turns.length, railHeight, geometry])
  const focusedIndex = pointerFocusedIndex ?? keyboardIndex

  const flushMouseMove = useCallback(() => {
    animationFrameRef.current = null
    const wrapper = wrapperRef.current
    const clientY = latestClientYRef.current
    if (!wrapper || clientY === null) return
    setMouseY(clientY - wrapper.getBoundingClientRect().top)
  }, [])

  // Pointer moves fire far faster than paint, and each one re-renders every
  // tick — coalesce them so at most one layout read and one render happen per
  // frame, always against the latest cursor position.
  const handleMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      latestClientYRef.current = event.clientY
      if (animationFrameRef.current !== null) return
      animationFrameRef.current = requestAnimationFrame(flushMouseMove)
    },
    [flushMouseMove]
  )

  const clearPointerState = useCallback(() => {
    latestClientYRef.current = null
    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current)
      animationFrameRef.current = null
    }
    setMouseY(null)
  }, [])

  // The rail scrolls independently of the conversation and never auto-follows
  // reading, so a tick's on-screen position is stable until the user scrolls
  // the rail itself. Mirror that offset into state so the card and wave track it.
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const ticks = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-message-anchor-tick]'))
    const current = ticks.indexOf(document.activeElement as HTMLElement)
    if (current < 0) return
    const next =
      event.key === 'ArrowUp'
        ? current - 1
        : event.key === 'ArrowDown'
          ? current + 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? ticks.length - 1
              : null
    if (next === null) return
    event.preventDefault()
    ticks[Math.min(Math.max(next, 0), ticks.length - 1)]?.focus()
  }

  const handleScroll = (event: ReactUIEvent<HTMLDivElement>) => setScrollTop(event.currentTarget.scrollTop)

  // Height-based hiding must clear the wave and preview before the rail returns.
  useEffect(() => {
    if (!visible) clearPointerState()
  }, [clearPointerState, visible])

  useEffect(
    () => () => {
      if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current)
    },
    []
  )

  // Alt+Up / Alt+Down step between turns from anywhere in the conversation,
  // except while typing, where the platform keeps word/paragraph movement.
  useEffect(() => {
    if (!visible || turns.length === 0 || !scrollToMessageId) return
    const handleTurnShortcut = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      if (isEditableTarget(event.target)) return
      // A conversation in a background tab stays mounted but has no layout box.
      if (!wrapperRef.current || wrapperRef.current.getClientRects().length === 0) return
      event.preventDefault()
      const step = event.key === 'ArrowUp' ? -1 : 1
      const next = Math.min(Math.max(activeTurnIndex + step, 0), turns.length - 1)
      if (next !== activeTurnIndex) scrollToMessageId(turns[next].anchorId)
    }
    window.addEventListener('keydown', handleTurnShortcut)
    return () => window.removeEventListener('keydown', handleTurnShortcut)
  }, [activeTurnIndex, scrollToMessageId, turns, visible])

  const normalizedQuery = overviewQuery.trim().toLocaleLowerCase()
  const filteredTurns = useMemo(() => {
    if (!normalizedQuery) return null
    return turns
      .map((turn, index) => ({ turn, number: index + 1 }))
      .filter(({ turn }) =>
        getTextPreview(historyPartsByMessageId[turn.userMessageId ?? turn.anchorId] ?? EMPTY_MESSAGE_PARTS)
          .toLocaleLowerCase()
          .includes(normalizedQuery)
      )
  }, [historyPartsByMessageId, normalizedQuery, turns])

  const hasRail = turns.length > 0

  // Keep the strip's reading anchor stable across async page loads:
  // • on entry, start at the bottom — the user enters at the newest turn;
  // • when older turns prepend, offset the scroll so visible ticks stay put
  //   (the browser clamp lands exactly right when the strip just overflowed);
  // • when new turns append while pinned to the bottom, stay pinned.
  const scrollAnchorRef = useRef<{ firstId: string | null; count: number; entered: boolean }>({
    firstId: null,
    count: 0,
    entered: false
  })
  useLayoutEffect(() => {
    const el = railScrollRef.current
    const anchor = scrollAnchorRef.current
    const firstId = turns[0]?.anchorId ?? null
    if (el) {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
      const added = turns.length - anchor.count
      if (!anchor.entered) {
        el.scrollTop = maxScroll
        anchor.entered = true
      } else if (added > 0 && firstId !== anchor.firstId) {
        el.scrollTop += added * RAIL_TICK_PITCH_PX
      } else if (added > 0 && maxScroll - el.scrollTop <= added * RAIL_TICK_PITCH_PX + 1) {
        el.scrollTop = maxScroll
      }
      setScrollTop(el.scrollTop)
    }
    anchor.firstId = firstId
    anchor.count = turns.length
  }, [turns, railHeight])

  // Track the rail height so tick geometry stays exact across window/composer
  // resizes, and hide the rail once it is too short to be usable. Layout effect
  // keyed on hasRail: messages load asynchronously, so on first run the rail is
  // often not rendered yet (wrapper null) — the effect must re-run once it
  // mounts, and measure before paint or the ticks flash top-aligned.
  useLayoutEffect(() => {
    if (!hasRail) return
    const wrapper = wrapperRef.current
    if (!wrapper || typeof ResizeObserver === 'undefined') return
    const update = () => setRailHeight(wrapper.getBoundingClientRect().height)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(wrapper)
    return () => observer.disconnect()
  }, [hasRail])

  if (!hasRail) return null

  const isHovering = mouseY !== null
  const focusedTurn = focusedIndex !== null ? turns[focusedIndex] : null
  const cardTop =
    focusedIndex !== null
      ? Math.min(
          Math.max(geometry.centerOf(focusedIndex), PREVIEW_EDGE_INSET),
          Math.max(railHeight - PREVIEW_EDGE_INSET, PREVIEW_EDGE_INSET)
        )
      : 0

  const waveBonus = (index: number) => {
    if (mouseY === null) return 0
    const falloff = Math.max(0, 1 - Math.abs(geometry.centerOf(index) - mouseY) / HOVER_FALLOFF_DISTANCE)
    return TICK_WAVE_BONUS * falloff ** 1.5
  }

  // Fade whichever end still has ticks scrolled past it, signalling "there's
  // more" like Codex. Derived from the model — no DOM reads.
  const railViewport = Math.max(0, railHeight - RAIL_MIN_EDGE_MARGIN_PX * 2)
  const maxScroll = Math.max(0, turns.length * RAIL_TICK_PITCH_PX - railViewport)
  // hasOlder keeps the top fade on as a "more above" hint even at rest.
  const fadeTop = scrollTop > 1 || hasOlder
  const fadeBottom = scrollTop < maxScroll - 1
  const railMask =
    fadeTop || fadeBottom
      ? `linear-gradient(to bottom, ${fadeTop ? 'transparent' : 'black'} 0%, black ${fadeTop ? RAIL_FADE_PX : 0}px, black calc(100% - ${fadeBottom ? RAIL_FADE_PX : 0}px), ${fadeBottom ? 'transparent' : 'black'} 100%)`
      : undefined

  const pageSize = 30
  const pageCount = Math.ceil(turns.length / pageSize)
  const pageEnd = turns.length - Math.min(overviewPage, pageCount - 1) * pageSize
  const pageStart = Math.max(0, pageEnd - pageSize)

  return (
    <>
      <div
        ref={wrapperRef}
        className={classNames(
          // Keep the tick hit strip clear of the shared overlay scrollbar.
          'group absolute top-2.5 right-4 bottom-8 z-20 select-none',
          !visible && 'pointer-events-none'
        )}
        // inert keeps the hidden rail out of the Tab order and the accessibility
        // tree — an invisible layer must not take keyboard focus.
        inert={!visible}
        role="navigation"
        aria-label={t('chat.navigation.anchor.label')}
        style={{ width: hitStripWidth }}
        onMouseMove={handleMouseMove}
        onMouseLeave={clearPointerState}>
        <div
          ref={railScrollRef}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          className={classNames(
            // The scroll viewport is inset by the fixed edge margins (top/bottom),
            // so those margins sit OUTSIDE the scroll and never move while the strip
            // scrolls. Ticks fill the viewport (centred when few) and scroll only
            // once they overflow it. It never auto-follows the conversation.
            'absolute inset-x-0 flex flex-col items-end overflow-y-auto transition-opacity duration-150 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
          )}
          style={{
            top: RAIL_MIN_EDGE_MARGIN_PX,
            bottom: RAIL_MIN_EDGE_MARGIN_PX,
            // Resting ticks stay visible at every width; hover lifts the dimming.
            opacity: visible ? (isHovering ? 1 : 0.7) : 0,
            maskImage: railMask,
            WebkitMaskImage: railMask
          }}>
          <div
            className="flex w-full flex-col items-end"
            style={{ paddingTop: geometry.padTop, paddingBottom: geometry.padBottom }}>
            {turns.map((turn, index) => {
              const isActive = index === activeTurnIndex
              const isFocused = index === focusedIndex
              // The active turn is marked by color only — every tick keeps the same
              // length at rest; length changes belong to the hover wave.
              const width = isHovering
                ? isFocused
                  ? TICK_PEAK_WIDTH
                  : TICK_BASE_WIDTH + waveBonus(index)
                : TICK_BASE_WIDTH
              const emphasized = focusedIndex !== null ? isFocused : isActive
              return (
                <button
                  key={turn.anchorId}
                  type="button"
                  data-message-anchor-tick
                  data-active={isActive}
                  aria-label={t('chat.navigation.anchor.jump_to_turn', { number: index + 1 })}
                  aria-current={isActive ? 'true' : undefined}
                  // Preflight already zeroes button padding/background/border, so
                  // the layout classes alone keep the visuals unchanged.
                  className="flex w-full shrink-0 cursor-pointer items-center justify-end rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  style={{ height: RAIL_TICK_PITCH_PX }}
                  onFocus={() => setKeyboardAnchorId(turn.anchorId)}
                  onBlur={() => setKeyboardAnchorId((current) => (current === turn.anchorId ? null : current))}
                  onClick={() => scrollToMessageId?.(turn.anchorId)}>
                  <div
                    className={classNames(
                      'rounded-full',
                      tickTransitionClassName,
                      isFocused ? 'h-0.5' : 'h-[1.5px]',
                      emphasized ? 'bg-foreground' : 'bg-border-strong'
                    )}
                    style={{ width }}
                  />
                </button>
              )
            })}
          </div>
        </div>
        {focusedTurn && (
          <MessageAnchorPreviewCard
            turn={focusedTurn}
            top={cardTop}
            historyPartsByMessageId={historyPartsByMessageId}
            liveMessageIdSet={liveMessageIdSet}
          />
        )}
      </div>
      {visible && turns.length > 1 && (
        <Popover
          open={overviewOpen}
          onOpenChange={(open) => {
            setOverviewOpen(open)
            if (open) {
              setOverviewPage(0)
              setOverviewQuery('')
            }
          }}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="prism-turn-trigger"
              aria-label={t('chat.navigation.anchor.label')}
              title={t('chat.navigation.anchor.keyboard_hint', { keys: TURN_SHORTCUT_HINT })}>
              <ListTree size={15} aria-hidden />
              <span>{turns.length}</span>
            </button>
          </PopoverTrigger>
          {overviewOpen && (
            <PopoverContent align="end" sideOffset={6} className="prism-turn-inspector">
              <header>
                <h2>{t('chat.navigation.anchor.label')}</h2>
                {!filteredTurns && pageCount > 1 && (
                  <div>
                    <button
                      type="button"
                      disabled={pageEnd === turns.length}
                      aria-label={t('common.next')}
                      onClick={() => setOverviewPage(Math.max(0, overviewPage - 1))}>
                      <ChevronRight size={16} />
                    </button>
                    <button
                      type="button"
                      disabled={pageStart === 0}
                      aria-label={t('common.previous')}
                      onClick={() => setOverviewPage(Math.min(pageCount - 1, overviewPage + 1))}>
                      <ChevronLeft size={16} />
                    </button>
                  </div>
                )}
              </header>
              <input
                type="search"
                className="prism-turn-filter"
                value={overviewQuery}
                placeholder={t('chat.navigation.anchor.filter')}
                aria-label={t('chat.navigation.anchor.filter')}
                autoFocus
                onChange={(event) => setOverviewQuery(event.target.value)}
                onKeyDown={(event) => {
                  const first = filteredTurns?.[0]
                  if (event.key !== 'Enter' || !first) return
                  event.preventDefault()
                  setOverviewOpen(false)
                  scrollToMessageId?.(first.turn.anchorId)
                }}
              />
              {filteredTurns?.length === 0 && (
                <p className="prism-turn-empty">{t('chat.navigation.anchor.no_match')}</p>
              )}
              <ol>
                {(
                  filteredTurns ??
                  turns.slice(pageStart, pageEnd).map((turn, index) => ({ turn, number: pageStart + index + 1 }))
                ).map(({ turn, number }) => (
                  <li key={turn.anchorId}>
                    <button
                      type="button"
                      onClick={() => {
                        setOverviewOpen(false)
                        scrollToMessageId?.(turn.anchorId)
                      }}
                      aria-label={t('chat.navigation.anchor.jump_to_turn', { number })}>
                      <span>{number}</span>
                      <AnchorPreviewLine
                        messageId={turn.userMessageId ?? turn.anchorId}
                        historyPartsByMessageId={historyPartsByMessageId}
                        liveMessageIdSet={liveMessageIdSet}
                        className="line-clamp-1 min-w-0 break-all"
                      />
                    </button>
                  </li>
                ))}
              </ol>
              <footer className="prism-turn-hint">
                {t('chat.navigation.anchor.keyboard_hint', { keys: TURN_SHORTCUT_HINT })}
              </footer>
            </PopoverContent>
          )}
        </Popover>
      )}
    </>
  )
})

interface AnchorPreviewProps {
  historyPartsByMessageId: Record<string, CherryMessagePart[]>
  liveMessageIdSet: ReadonlySet<string>
}

interface MessageAnchorPreviewCardProps extends AnchorPreviewProps {
  turn: AnchorTurn
  top: number
}

const MessageAnchorPreviewCard: FC<MessageAnchorPreviewCardProps> = ({ turn, top, ...preview }) => (
  <div
    className="pointer-events-none absolute right-full z-30 flex w-max max-w-80 -translate-y-1/2 flex-col gap-1 rounded-xl border-[0.5px] border-border bg-popover p-3 text-popover-foreground shadow-lg transition-[top] duration-150 ease-[cubic-bezier(0.25,1,0.5,1)] empty:hidden"
    style={{ top }}>
    <AnchorPreviewLine
      {...preview}
      messageId={turn.userMessageId}
      className="line-clamp-1 text-sm font-medium break-all text-foreground"
    />
    <AnchorPreviewLine
      {...preview}
      messageId={turn.assistantMessageId}
      className="line-clamp-2 text-sm leading-5 break-all text-muted-foreground"
    />
  </div>
)

interface AnchorPreviewLineProps extends AnchorPreviewProps {
  messageId?: string
  className: string
}

const AnchorPreviewLine: FC<AnchorPreviewLineProps> = ({
  messageId,
  historyPartsByMessageId,
  liveMessageIdSet,
  className
}) => {
  if (!messageId) return null
  if (liveMessageIdSet.has(messageId)) return <LiveMessagePreview messageId={messageId} className={className} />
  return <MessagePreview parts={historyPartsByMessageId[messageId] ?? EMPTY_MESSAGE_PARTS} className={className} />
}

const LiveMessagePreview: FC<{ messageId: string; className: string }> = ({ messageId, className }) => {
  const parts = useMessageParts(messageId)
  return <MessagePreview parts={parts} className={className} />
}

const MessagePreview = memo(function MessagePreview({
  parts,
  className
}: {
  parts: CherryMessagePart[]
  className: string
}) {
  const preview = getTextPreview(parts)
  if (!preview) return null
  return <div className={className}>{preview}</div>
})

function getTextPreview(parts: CherryMessagePart[]): string {
  let preview = ''

  for (const part of parts) {
    if (part.type !== 'text') continue

    const text = part.text
    if (!/\S/.test(text)) continue

    if (preview.length > 0) {
      preview += '\n\n'
      if (preview.length >= PREVIEW_MAX_CHARS) return preview.slice(0, PREVIEW_MAX_CHARS)
    }

    preview += text.slice(0, PREVIEW_MAX_CHARS - preview.length)
    if (preview.length >= PREVIEW_MAX_CHARS) return preview
  }

  return preview
}

export default MessageAnchorLine
