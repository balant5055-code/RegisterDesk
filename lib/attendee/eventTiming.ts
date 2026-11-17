// Attendee-facing event timing — pure, no I/O (P-1).
//
// Classifies ONE event as upcoming / ongoing / past / unscheduled from its authoritative
// schedule (events/{slug}.eventDetails.schedule) in the EVENT's own timezone.
//
// It reuses the registration gate's helpers (lib/registrations/salesWindow) rather than a
// second date implementation, so "the event has ended" means the same thing here as at the
// gate: the local wall-clock in the event's IANA zone (UTC when the zone is empty or
// unrecognised — the gate's own fallback), compared as sortable 'YYYY-MM-DDTHH:mm' keys.
//
//   start = startDate [+ startTime]       (date-only ⇒ 00:00)
//   end   = endDate   [+ endTime]         (date-only ⇒ 23:59, inclusive)
//           — no endDate ⇒ the start DAY, through 23:59
//   past        now > end
//   ongoing     start ≤ now ≤ end
//   upcoming    now < start
//   unscheduled no usable date, or no event document
//
// Resolution is one minute (the keys carry HH:mm), so an event "ends" at the first minute
// after its end time.

import { nowLocalInTz, windowKey } from '@/lib/registrations/salesWindow'

export type EventTiming = 'upcoming' | 'ongoing' | 'past' | 'unscheduled'

export interface EventScheduleInput {
  timezone?:  unknown
  startDate?: unknown
  startTime?: unknown
  endDate?:   unknown
  endTime?:   unknown
}

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

function date(v: unknown): string | null {
  return typeof v === 'string' && DATE_RE.test(v.trim()) ? v.trim() : null
}
function time(v: unknown): string | null {
  return typeof v === 'string' && TIME_RE.test(v.trim()) ? v.trim() : null
}

/** The sortable [start, end] keys for a schedule, or null when it has no usable date. */
export function eventWindowKeys(schedule: EventScheduleInput | null | undefined): { start: string; end: string } | null {
  if (!schedule) return null
  const sd = date(schedule.startDate)
  const ed = date(schedule.endDate)
  if (!sd && !ed) return null

  const st = time(schedule.startTime)
  const et = time(schedule.endTime)

  const start = sd ? windowKey(st ? `${sd}T${st}` : sd, 'start') : windowKey(ed!, 'start')
  let   end   = ed ? windowKey(et ? `${ed}T${et}` : ed, 'end')   : windowKey(sd!, 'end')
  // An end before the start is bad data; never let it make an event "past" before it began.
  if (end < start) end = windowKey(start.slice(0, 10), 'end')
  return { start, end }
}

export function classifyEventTiming(schedule: EventScheduleInput | null | undefined, now: Date = new Date()): EventTiming {
  const keys = eventWindowKeys(schedule)
  if (!keys) return 'unscheduled'
  const tz     = typeof schedule?.timezone === 'string' ? schedule.timezone.trim() : ''
  const nowKey = nowLocalInTz(tz || 'UTC', now)
  if (nowKey > keys.end)    return 'past'
  if (nowKey >= keys.start) return 'ongoing'
  return 'upcoming'
}
