import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'

import { type CompanionId, SPRITES } from './sprites'

import './PrismCompanion.css'

const NAME_KEYS: Record<CompanionId, string> = {
  spark: 'settings.workstation.companionSpark',
  orbit: 'settings.workstation.companionOrbit',
  comet: 'settings.workstation.companionComet'
}

export function CompanionSprite({ id, className }: { id: CompanionId; className?: string }) {
  const sprite = SPRITES[id]
  const pixels: { x: number; y: number; key: string; eye: boolean }[] = []
  sprite.rows.forEach((row, y) =>
    [...row].forEach((key, x) => {
      if (key !== '-') pixels.push({ x, y, key, eye: key === sprite.eyes })
    })
  )
  return (
    <svg className={className} viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden>
      {pixels.map(({ x, y, key, eye }) => (
        <rect
          key={`${x}-${y}`}
          x={x}
          y={y}
          width={1}
          height={1}
          className={eye ? 'prism-companion-eye' : undefined}
          style={{ fill: sprite.palette[key] }}
        />
      ))}
    </svg>
  )
}

/**
 * A small pixel companion above the composer. It stays still at rest (no animation frames are
 * scheduled), bobs while a reply is streaming or the pointer is over it, and hops when clicked.
 */
export function PrismCompanion({ busy }: { busy: boolean }) {
  const { t } = useTranslation()
  const [choice] = usePreference('workstation.companion')
  const [hop, setHop] = useState(0)
  if (!choice || choice === 'off' || !(choice in SPRITES)) return null
  const id = choice as CompanionId
  return (
    <button
      type="button"
      className="prism-companion"
      data-busy={busy || undefined}
      data-hop={hop % 2 ? 'a' : hop ? 'b' : undefined}
      aria-label={t(NAME_KEYS[id])}
      title={t(NAME_KEYS[id])}
      onClick={() => setHop((value) => value + 1)}>
      <CompanionSprite id={id} />
    </button>
  )
}
