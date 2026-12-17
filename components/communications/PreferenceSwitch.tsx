'use client'

// One on/off row of a preferences list: label, what it does, and the switch. Presentational.

import { useId } from 'react'
import { cn } from '@/lib/utils/cn'

export function PreferenceSwitch({ label, description, note, checked, disabled, onChange }: {
  label: string; description: string
  /** Why the choice has no effect right now, or cannot be changed. */
  note?: string
  checked: boolean; disabled?: boolean; onChange: (next: boolean) => void
}) {
  const id = useId()
  return (
    <li className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <p id={`${id}-l`} className="text-fs-sm font-medium text-foreground">{label}</p>
        <div id={`${id}-d`}>
          <p className="mt-0.5 text-fs-sm leading-relaxed text-muted-foreground">{description}</p>
          {note && <p className="mt-1 text-fs-2xs font-medium leading-relaxed text-foreground">{note}</p>}
        </div>
      </div>
      <button
        type="button" role="switch" aria-checked={checked} aria-labelledby={`${id}-l`} aria-describedby={`${id}-d`}
        disabled={disabled} onClick={() => onChange(!checked)}
        className={cn(
          // The padding gives a 44px touch target around the 24px track.
          '-my-2.5 -mr-1 inline-flex h-11 shrink-0 items-center rounded-control px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
          disabled && 'cursor-not-allowed opacity-60',
        )}
      >
        <span className={cn('flex h-6 w-11 items-center rounded-full border p-0.5 transition-colors motion-reduce:transition-none', checked ? 'border-primary bg-primary' : 'border-muted-foreground/60 bg-muted')} aria-hidden>
          <span className={cn('size-[18px] rounded-full bg-white shadow transition-transform motion-reduce:transition-none', checked && 'translate-x-5')} />
        </span>
      </button>
    </li>
  )
}
