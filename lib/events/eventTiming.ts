// F3 · When has an event ended? — the server booking gate's rule, as one pure helper.
//
// ═══ WHY THIS EXISTS ═════════════════════════════════════════════════════════
// Nothing in the lifecycle state machine auto-completes an event (lib/events/listingTabs.ts),
// so a `published` event stays `published` after its end date until the organizer marks it
// complete. The booking gate (lib/registrations/gate.ts §3) already refuses registrations once
// the event has ended, in the EVENT's timezone. The organizer UI did not ask that question at
// all: an event that ended in August still read "Live", its passes "On sale", and Settings
// "Live · registrations open" — while the public page said "Event concluded".
//
// This module answers the question for DISPLAY, with the gate's own rule:
//   • no end date            → never ended (the gate has no start-date fallback either);
//   • local date > end date  → ended;
//   • local date = end date  → ended once the end time has passed, when one is set;
//                              a date-only end runs to the end of that day.
// Local date/time is taken in the event's IANA timezone (UTC when absent or unknown), with the
// same Intl primitives the gate uses (lib/registrations/salesWindow). Granularity is the minute:
// at worst this reads "ended" up to one second before the gate refuses a booking.
//
// It never changes the stored lifecycle, the listing tabs, the gate or the public page.
// Pure: no I/O, no React — safe in client components and server routes alike.

import { nowLocalInTz } from '@/lib/registrations/salesWindow'

export interface EventTimingFields {
  endDate?:  string | null
  endTime?:  string | null
  timezone?: string | null
}

/** Display label for a published event whose end has passed but is not yet marked complete. */
export const ENDED_AWAITING_COMPLETION = 'Ended · awaiting completion'

/** True once the event's end (date, plus time when set) has passed in the event's timezone. */
export function eventHasEnded(e: EventTimingFields, now: number): boolean {
  const end = typeof e.endDate === 'string' ? e.endDate.trim().slice(0, 10) : ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) return false

  const nowLocal = nowLocalInTz(e.timezone?.trim() || 'UTC', new Date(now))   // 'YYYY-MM-DDTHH:mm'
  const today    = nowLocal.slice(0, 10)
  if (today > end) return true
  if (today < end) return false

  const endTime = typeof e.endTime === 'string' ? e.endTime.trim().slice(0, 5) : ''
  if (!/^\d{2}:\d{2}$/.test(endTime)) return false          // date-only: open through the whole last day
  return nowLocal.slice(11, 16) >= endTime
}

/**
 * The lifecycles that still claim to be running. Only these can be "ended, awaiting completion":
 * `completed` / `cancelled` / `archived` already say what happened, and a draft has not run.
 */
const RUNNING_LIFECYCLES = new Set(['published', 'registration_closed'])

/** A live lifecycle whose end has passed — shown as "Ended · awaiting completion". */
export function isEndedAwaitingCompletion(
  lifecycleStatus: string | null | undefined,
  timing: EventTimingFields,
  now: number,
): boolean {
  return RUNNING_LIFECYCLES.has(lifecycleStatus ?? '') && eventHasEnded(timing, now)
}
