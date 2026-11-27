import { useId } from 'react'

/** NOVA's four-point sparkle mark, used for the greeting and the model chip. */
export function PrismSparkle({ size = 18, className }: { size?: number; className?: string }) {
  const id = useId().replace(/:/g, '')
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <defs>
        <linearGradient id={`${id}-a`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#5aa8ff" />
          <stop offset="0.45" stopColor="#8a7dff" />
          <stop offset="0.75" stopColor="#ff8a7a" />
          <stop offset="1" stopColor="#ffc56b" />
        </linearGradient>
      </defs>
      <path
        d="M12 1.5c.6 5.2 2.8 7.9 10.5 10.5-7.7 2.6-9.9 5.3-10.5 10.5-.6-5.2-2.8-7.9-10.5-10.5C9.2 9.4 11.4 6.7 12 1.5Z"
        fill={`url(#${id}-a)`}
      />
    </svg>
  )
}
