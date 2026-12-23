// EMAIL-DELIV-1 — may a ticket (registration confirmation / approval) still be RESENT for this event? PURE, server-decided.
//
// Used only by the Super Admin recovery workflow (lib/email-recovery/server.ts), at resend time AND when listing. It never
// touches the normal send path: a new registration's confirmation is delivered exactly as before.
//
// Allowed only while the event is live and has not ended:
//   • lifecycle 'published' or 'registration_closed' (a legacy event with no lifecycle counts when its status is
//     'published'); cancelled / completed / archived / draft / under review / unpublished ⇒ refused;
//   • not ended — the booking gate's own rule (lib/events/eventTiming eventHasEnded, in the EVENT's timezone): the end date,
//     plus the end time when set. Stricter than the gate in two ways, because resending is optional and a ticket for a
//     past event only misleads: with no end date the START date is the last day (the whole day), and with no date at all
//     the resend is refused (the event cannot be shown to be upcoming).
// Upcoming and ongoing events pass.

import { eventHasEnded } from '@/lib/events/eventTiming'

export type EventResendRefusalReason =
  | 'event_missing' | 'event_cancelled' | 'event_completed' | 'event_archived' | 'event_not_live' | 'event_ended' | 'event_dates_unknown'

export interface EventResendRefusal { reason: EventResendRefusalReason; message: string }

const LIVE = new Set(['published', 'registration_closed'])
const DAY = /^\d{4}-\d{2}-\d{2}$/
const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** null ⇒ the event is live and has not ended: a resend may proceed (every other check still applies). */
export function eventResendRefusal(event: Record<string, unknown> | null | undefined, now: number): EventResendRefusal | null {
  if (!event) return { reason: 'event_missing', message: 'The event no longer exists, so its ticket is not resent.' }
  const lifecycle = s(event.lifecycleStatus) || (s(event.status) === 'published' ? 'published' : '')
  if (lifecycle === 'cancelled' || event.cancelledAt) return { reason: 'event_cancelled', message: 'The event was cancelled, so its ticket is not resent.' }
  if (lifecycle === 'completed') return { reason: 'event_completed', message: 'The event is completed, so its ticket is not resent.' }
  if (lifecycle === 'archived') return { reason: 'event_archived', message: 'The event is archived, so its ticket is not resent.' }
  if (!LIVE.has(lifecycle)) return { reason: 'event_not_live', message: 'The event is not live, so its ticket is not resent.' }

  const schedule = ((event.eventDetails as { schedule?: unknown } | undefined)?.schedule ?? {}) as Record<string, unknown>
  const endDate = s(schedule.endDate).slice(0, 10)
  const startDate = s(schedule.startDate).slice(0, 10)
  const timing = DAY.test(endDate)
    ? { endDate, endTime: s(schedule.endTime) || null, timezone: s(schedule.timezone) || null }
    : DAY.test(startDate)
      ? { endDate: startDate, endTime: null, timezone: s(schedule.timezone) || null }   // single-day: open through that whole day
      : null
  if (!timing) return { reason: 'event_dates_unknown', message: 'The event has no date, so it cannot be shown to be upcoming; its ticket is not resent.' }
  if (eventHasEnded(timing, now)) return { reason: 'event_ended', message: 'The event has already ended, so its ticket is not resent.' }
  return null
}
