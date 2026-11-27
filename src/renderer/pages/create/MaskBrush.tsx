import { useEffect, useId, useRef, useState, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import type { CanvasNode, StudioAsset } from '@shared/ipc/schemas/studioCanvas'

import { AssetPreview } from './StudioTimeline'
type Stroke = NonNullable<CanvasNode['strokes']>[number]
type Point = Stroke['points'][number]
const coord = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 1000) / 1000
function point(e: PointerEvent<SVGSVGElement>): Point {
  const b = e.currentTarget.getBoundingClientRect()
  return [coord((e.clientX - b.left) / Math.max(1, b.width)), coord((e.clientY - b.top) / Math.max(1, b.height))]
}
export default function MaskBrush({
  item,
  source,
  disabled,
  change
}: {
  item: CanvasNode
  source: StudioAsset
  disabled: boolean
  change: (node: CanvasNode) => void
}) {
  const zh = useTranslation().i18n.language.startsWith('zh'),
    id = useId()
  const [mode, setMode] = useState<'brush' | 'erase' | 'rect'>('brush'),
    [width, size] = useState(0.06),
    [ratio, aspect] = useState(1),
    [temporary, draw] = useState<Stroke | null>(null)
  const stage = useRef<HTMLDivElement>(null),
    pen = useRef<{ pointer: number; stroke: Stroke } | null>(null)
  const current = item.strokes ?? [],
    region = item.region ?? { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      const b = el.getBoundingClientRect()
      if (b.height > 1 && b.width > 1) aspect(b.width / b.height)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (disabled) {
      pen.current = null
      draw(null)
    }
  }, [disabled])
  const down = (e: PointerEvent<SVGSVGElement>) => {
    if (disabled || e.button !== 0 || pen.current) return
    const p = point(e)
    if (mode === 'rect') {
      change({ ...item, region: { ...region, x: p[0], y: p[1] } })
      return
    }
    if (current.length >= 64) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const stroke = { erase: mode === 'erase', width, points: [p] }
    pen.current = { pointer: e.pointerId, stroke }
    draw(stroke)
  }
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const p = pen.current
    if (!p || p.pointer !== e.pointerId || disabled) return
    const v = point(e),
      last = p.stroke.points.at(-1)!
    if (Math.hypot(last[0] - v[0], last[1] - v[1]) < 0.003) return
    const points = p.stroke.points.length >= 100 ? p.stroke.points.filter((_, i) => i % 2 === 0) : p.stroke.points
    p.stroke = { ...p.stroke, points: [...points, v] }
    draw(p.stroke)
  }
  const finish = (e: PointerEvent<SVGSVGElement>) => {
    const p = pen.current
    if (!p || p.pointer !== e.pointerId) return
    move(e)
    pen.current = null
    draw(null)
    if (!disabled && current.length < 64) change({ ...item, strokes: [...current, p.stroke] })
  }
  const w = Math.max(1, ratio) * 1000,
    h = Math.max(1, 1 / ratio) * 1000
  return (
    <section aria-label={zh ? '画笔遮罩' : 'Brush mask'}>
      <div className="flex flex-wrap gap-1">
        {(['brush', 'erase', 'rect'] as const).map((m, i) => (
          <Button
            type="button"
            size="sm"
            key={m}
            disabled={disabled}
            aria-pressed={mode === m}
            onClick={() => setMode(m)}>
            {(zh ? ['画笔', '橡皮', '移动矩形'] : ['Brush', 'Eraser', 'Move rectangle'])[i]}
          </Button>
        ))}
        <Button
          type="button"
          size="sm"
          disabled={disabled || !current.length}
          onClick={() => change({ ...item, strokes: current.slice(0, -1) })}>
          {zh ? '撤销笔画' : 'Undo stroke'}
        </Button>
      </div>
      <label>
        {zh ? '笔画宽度' : 'Brush width'} · {Math.round(width * 100)}%
        <input
          disabled={disabled}
          type="range"
          min=".005"
          max=".3"
          step=".005"
          value={width}
          onChange={(e) => size(e.target.valueAsNumber)}
        />
      </label>
      <div ref={stage} className="nova-mask-stage">
        <AssetPreview asset={source} />
        <svg
          aria-label={zh ? '绘制遮罩' : 'Draw mask'}
          viewBox={'0 0 ' + w + ' ' + h}
          preserveAspectRatio="none"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={finish}
          onPointerCancel={() => {
            pen.current = null
            draw(null)
          }}
          onLostPointerCapture={() => {
            pen.current = null
            draw(null)
          }}>
          <defs>
            <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width={w} height={h}>
              <rect width={w} height={h} fill="black" />
              <rect x={region.x * w} y={region.y * h} width={region.w * w} height={region.h * h} fill="white" />
              {[...current, ...(temporary ? [temporary] : [])].map((s, i) =>
                s.points.length === 1 ? (
                  <circle
                    key={i}
                    cx={s.points[0][0] * w}
                    cy={s.points[0][1] * h}
                    r={s.width * 500}
                    fill={s.erase ? 'black' : 'white'}
                  />
                ) : (
                  <polyline
                    key={i}
                    fill="none"
                    stroke={s.erase ? 'black' : 'white'}
                    strokeWidth={s.width * 1000}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={s.points.map(([x, y]) => x * w + ',' + y * h).join(' ')}
                  />
                )
              )}
            </mask>
          </defs>
          <rect width={w} height={h} fill="#e65d39" opacity=".55" mask={'url(#' + id + ')'} />
        </svg>
      </div>
      {current.length >= 64 && (
        <small>{zh ? '已达 64 笔，可先撤销再继续。' : '64 strokes reached. Undo a stroke to continue.'}</small>
      )}
    </section>
  )
}
