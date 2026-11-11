// ─── SEO-1 · which public events search engines may index ─────────────────────
//
// The ONE rule for "is this event a live listing?" — the event page's robots directive, its
// Event markup's offers, and the sitemap all read it, so the three can never disagree.
//
// ═══ THE RULE (business decision SEO-1, 2026-11-10) ══════════════════════════
//   live   = lifecycle `published` or `registration_closed` (an event still taking place — a
//            closed registration window does NOT end it), not private, not taken down, and its
//            last day (end date, else start date, in the EVENT's time zone) is today or later.
//            An undated event is live — it has not been shown to be over.
//            → indexable, self-canonical, in the sitemap, full Event markup.
//   ended  = still `published` / `registration_closed` but its last day has passed (the organizer
//            has not pressed Mark Complete yet). The date is used together with the lifecycle,
//            never instead of it: a date alone never makes a cancelled or draft event live.
//   completed / cancelled = the organizer's (or the review deadline's) closure.
//            → ended, completed and cancelled pages STAY reachable (200) for attendees —
//              tickets, certificates, results, photos, the cancellation notice — but answer
//              `noindex, follow`, are out of the sitemap, and their markup offers nothing.
//              noindex (not robots.txt) so Google can still fetch the page and read it.
//   private = invite-only: reachable by link, `noindex, nofollow` (unchanged, RD-SEO-01).
//   every other state (draft, pending_review, changes_requested, unpublished, archived, deleted,
//   unknown, taken down) is not public at all — lib/events/publicEventGate answers 404 — and so
//   is never listed here either.

import { canExposePublicEvent } from '@/lib/events/publicVisibility'
import { isContentTakenDown, type ModerationStatus } from '@/lib/admin/moderation'

export type EventIndexState = 'live' | 'ended' | 'completed' | 'cancelled' | 'private' | 'not_public'

/** The fields the rule reads — a PublishedEvent, a raw events document, or a sitemap `select()`. */
export interface IndexSubject {
  lifecycleStatus?:  string | null
  visibility?:       unknown
  moderationStatus?: ModerationStatus | null
  eventDetails?:     unknown
}

const DAY = /^\d{4}-\d{2}-\d{2}/
const LIVE_LIFECYCLE = new Set(['published', 'registration_closed'])

/** YYYY-MM-DD for `now` in `timeZone` (a missing or invalid zone falls back to India time). */
export function todayInZone(timeZone: string | null | undefined, now: Date = new Date()): string {
  const fmt = (tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  try { return fmt(timeZone || 'Asia/Kolkata') } catch { return fmt('Asia/Kolkata') }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {})
const day = (v: unknown): string | null => (typeof v === 'string' && DAY.test(v) ? v.slice(0, 10) : null)

/** The event's last day (end date, else start date) and its time zone, from eventDetails.schedule. */
export function lastDayOf(eventDetails: unknown): { lastDay: string | null; timeZone: string | null } {
  const sched = obj(obj(eventDetails).schedule)
  const start = day(sched.startDate), end = day(sched.endDate)
  const tz = typeof sched.timezone === 'string' && sched.timezone ? sched.timezone : null
  return { lastDay: end && (!start || end >= start) ? end : start, timeZone: tz }
}

/** PURE — where this event stands for search engines at `now`. */
export function eventIndexState(ev: IndexSubject | null | undefined, now: Date = new Date()): EventIndexState {
  if (!ev || !canExposePublicEvent(ev.lifecycleStatus) || isContentTakenDown(ev.moderationStatus ?? undefined)) return 'not_public'
  if (ev.lifecycleStatus === 'cancelled') return 'cancelled'
  if (ev.lifecycleStatus === 'completed') return 'completed'
  if (ev.visibility === 'private') return 'private'
  if (!LIVE_LIFECYCLE.has(String(ev.lifecycleStatus))) return 'not_public'
  const { lastDay, timeZone } = lastDayOf(ev.eventDetails)
  return lastDay !== null && lastDay < todayInZone(timeZone, now) ? 'ended' : 'live'
}

export const isIndexableLiveEvent = (ev: IndexSubject | null | undefined, now?: Date) => eventIndexState(ev, now) === 'live'

/** The robots directive for the event page (undefined = the site default: index, follow). */
export function eventRobots(state: EventIndexState): { index: boolean; follow: boolean } | undefined {
  if (state === 'live') return undefined
  if (state === 'private') return { index: false, follow: false }
  return { index: false, follow: true }
}

/** Lifecycle states the sitemap query asks Firestore for (the date and visibility are checked in memory). */
export const SITEMAP_LIFECYCLE = ['published', 'registration_closed'] as const
/** The document fields eventIndexState needs — for a sitemap `select()`. */
export const INDEX_SELECT_FIELDS = ['lifecycleStatus', 'visibility', 'moderationStatus', 'eventDetails.schedule'] as const
