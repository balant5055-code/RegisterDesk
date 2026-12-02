'use client'

// Team Registration 2.0 · Phase 9 — how an event's capacity is counted (Settings). Rendered only while the
// teamMembersV2 feature is on (the event detail payload carries `capacityUnit` only then); the edit route refuses the
// change otherwise, whatever this component does.
//
//   • People-based  — each participant uses one place; a team of five uses five.
//   • Booking-based — each registration uses one place, whatever the team size.
//
// Choosing an option saves it through the existing event edit route (PATCH /edit). Moving from people-based to
// booking-based asks first with the shared confirmation dialog: nothing is saved unless the organizer confirms, and
// Cancel / Escape keeps the current method. One change at a time — further clicks are ignored while one is open or
// saving.

import { useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import type { CapacityUnit } from '@/lib/registrations/capacityUnit'

export const BOOKING_BASED_WARNING = {
  title: "You're changing how event capacity is calculated",
  message: "Booking-based capacity counts each registration as one unit, regardless of the number of team members. For example, a team of five will consume only one capacity unit instead of five. This may allow more participants than the event's stated capacity. Are you sure you want to continue?",
  confirmLabel: 'Switch to booking-based',
  cancelLabel: 'Cancel',
} as const

const OPTIONS: ReadonlyArray<{ value: CapacityUnit; label: string; help: string }> = [
  { value: 'person',       label: 'People-based',  help: 'Each participant uses one place. A team of five uses five places.' },
  { value: 'registration', label: 'Booking-based', help: 'Each registration uses one place, whatever its team size. A team of five uses one place.' },
]

export function CapacityCountingSection({
  eventId, token, capacityUnit, editable, onChanged,
}: {
  eventId:      string
  token:        string
  capacityUnit: CapacityUnit
  editable:     boolean
  onChanged:    () => void
}) {
  const { confirm } = useConfirm()
  const [current, setCurrent] = useState<CapacityUnit>(capacityUnit)
  const [saving,  setSaving]  = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const busy = useRef(false)

  async function choose(next: CapacityUnit) {
    if (!editable || next === current || busy.current) return
    busy.current = true
    setError(null)
    try {
      if (current === 'person' && next === 'registration') {
        const ok = await confirm({ ...BOOKING_BASED_WARNING, tone: 'danger', confirmOnEnter: false })
        if (!ok) return                       // Cancel keeps the current method; nothing is sent
      }
      setSaving(true)
      const res = await fetch(`/api/organizer/events/${eventId}/edit`, {
        method:  'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ capacityUnit: next }),
      }).catch(() => null)
      if (!res) { setError('Network error. Your capacity setting was not changed.'); return }
      const json = await res.json().catch(() => ({})) as { success?: boolean; error?: string }
      if (!json.success) { setError(json.error ?? 'Could not save. Your capacity setting was not changed.'); return }
      setCurrent(next)
      onChanged()
    } finally {
      setSaving(false)
      busy.current = false
    }
  }

  return (
    <div data-testid="settings-capacity-counting" className="rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <p className="text-[15px] font-semibold text-foreground">Capacity counting</p>
        {saving && (
          <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden /> Saving…
          </span>
        )}
      </div>
      <div className="space-y-3 px-4 py-3">
        <p className="text-[13px] text-muted-foreground">
          Choose how registrations count against this event&apos;s capacity and pass limits.
        </p>
        <div role="radiogroup" aria-label="Capacity counting" className="grid gap-2 sm:grid-cols-2">
          {OPTIONS.map(o => {
            const selected = current === o.value
            return (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={`capacity-unit-${o.value}`}
                disabled={!editable || saving}
                onClick={() => void choose(o.value)}
                className={cn(
                  'flex min-h-11 w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
                  selected ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50',
                  (!editable || saving) && 'cursor-not-allowed opacity-70',
                )}
              >
                <span aria-hidden className={cn(
                  'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                  selected ? 'border-primary' : 'border-muted-foreground/50',
                )}>
                  {selected && <span className="size-2 rounded-full bg-primary" />}
                </span>
                <span className="min-w-0">
                  <span className="block text-[14px] font-medium text-foreground">{o.label}</span>
                  <span className="block text-[13px] text-muted-foreground">{o.help}</span>
                </span>
              </button>
            )
          })}
        </div>
        {error && (
          <p role="alert" data-testid="capacity-unit-error" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-600">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
