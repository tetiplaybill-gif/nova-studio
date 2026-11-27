import type { CanvasNode, StudioAsset } from '@shared/ipc/schemas/studioCanvas'

import MaskBrush from './MaskBrush'
import { AssetPreview } from './StudioTimeline'
export default function RegionPreview({
  item,
  source,
  other,
  change,
  disabled
}: {
  item: CanvasNode
  source: StudioAsset
  other?: StudioAsset
  change: (n: CanvasNode) => void
  disabled: boolean
}) {
  if (item.kind === 'mask')
    return <MaskBrush key={item.id + source.key} item={item} source={source} change={change} disabled={disabled} />
  const area = item.region ?? { x: 0.5, y: 0, w: 1, h: 1 }
  const divider = Math.round(area.x * 100) + '%'
  return (
    <div
      style={{
        position: 'relative',
        lineHeight: 0,
        overflow: 'hidden',
        touchAction: 'none',
        cursor: disabled ? 'default' : 'col-resize'
      }}
      onPointerDown={(e) => {
        if (disabled) return
        const box = e.currentTarget.getBoundingClientRect()
        change({
          ...item,
          region: { ...area, x: Math.max(0, Math.min(1, (e.clientX - box.left) / Math.max(1, box.width))) }
        })
      }}>
      <AssetPreview asset={source} />
      {other && (
        <div
          style={{ position: 'absolute', inset: 0, clipPath: 'inset(0 0 0 ' + divider + ')', pointerEvents: 'none' }}>
          <AssetPreview asset={other} />
        </div>
      )}
      <div
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: divider,
          borderLeft: '2px solid white',
          pointerEvents: 'none'
        }}
      />
    </div>
  )
}
