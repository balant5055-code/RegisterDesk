// Server-only: uses Firebase Admin SDK.
// Never import from client components or pages.

import { getEventBySlug }          from '@/lib/firebase/firestore/events'
import { getRegistrationCounter }  from '@/lib/firebase/firestore/registrationCounters'
import { isContentTakenDown }      from '@/lib/admin/moderation'
import { adminDb }                 from '@/lib/firebase/admin'
import { EVENT_LICENSES_COLLECTION } from '@/lib/licensing/schema'
import { licenceRegistrationBlock } from '@/lib/licensing/licenceRegistrationBlock'
import { eventControlsRef, isRestrictedIn } from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { computePassAvailability, resolveTotalCapacity } from './capacity'
import { resolveWaitlistSettings, type WaitlistSettingSource } from '@/lib/waitlist/waitlistSettings'
import { todayISOInTz, nowLocalInTz, windowKey } from './salesWindow'
import type {
  RegistrationGateResult, RegistrationBlockReason, CapacityPlan,
} from './types'
import type { EventDetailsDraft, EventSchedule } from '@/components/wizard/eventDetailsConfig'
import { seatsTaken } from '@/lib/registrations/capacityReservation'
import { effectiveCapacityUnit, capacityUnitsFor, exceedsCapacity } from '@/lib/registrations/capacityUnit'
import { isTeamMembersV2Enabled } from '@/lib/registrations/teamMembers'

// V1 kill switch: the waitlist is disabled platform-wide until auto-promotion is
// implemented. While false, full events never report WAITLIST_AVAILABLE and the
// join endpoint refuses new entries. Re-enable in one place once promotion ships.
export const WAITLIST_ENABLED = false

// ─── Internal pass shape (matches EventPassFull subset) ───────────────────────

interface PassRecord {
  id:             string
  unlimited:      boolean
  quantity:       number | null
  status?:        string   // 'active' | 'inactive'
  salesStartDate?: string  // 'YYYY-MM-DD'
  salesEndDate?:   string  // 'YYYY-MM-DD'
}

// ─── Timezone-aware date helpers ──────────────────────────────────────────────
// todayISOInTz now lives in ./salesWindow so the same date-only window logic backs
// both the gate and the attendee-facing ticket cards (M2).

/**
 * Converts a naive date + time string (stored in Firestore without tz info)
 * to the correct UTC Date by treating them as being in `tz`.
 *
 * Method: approximate the UTC offset at the target moment using the Intl API,
 * then shift the naively-parsed UTC timestamp by that offset.  Accurate to
 * within ±1 h near DST transitions — sufficient for open/close window checks
 * whose granularity is minutes, not seconds.
 */
function toTzUtc(dateStr: string, timeStr: string, tz: string): Date {
  const zone   = tz || 'UTC'
  const time   = timeStr || '23:59'
  // Parse as if UTC (just for arithmetic — the zone is wrong at this point)
  const approx = new Date(`${dateStr}T${time}:00.000Z`)

  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    }).formatToParts(approx)

    const p: Record<string, string> = {}
    for (const { type, value } of parts) p[type] = value

    // hour can be '24' at midnight rollover in some implementations
    const h = p.hour === '24' ? 0 : +p.hour

    // What UTC timestamp corresponds to those tz-local values?
    const tzAsUtcMs = Date.UTC(+p.year, +p.month - 1, +p.day, h, +p.minute, +p.second)

    // offsetMs = approx - tzAsUtcMs  (negative for zones east of UTC)
    return new Date(approx.getTime() + (approx.getTime() - tzAsUtcMs))
  } catch {
    // Fallback: interpret naively as UTC
    return approx
  }
}

// ─── Gate ────────────────────────────────────────────────────────────────────

/**
 * Validates whether a registration attempt is allowed.
 *
 * Checks in order:
 *  1. Event exists
 *  2. Event is published and not cancelled/postponed
 *  3. Event has not ended
 *  4. Registration window is open (event-level and pass-level sales dates)
 *  5. Pass exists and is active
 *  6. Event-level capacity not exhausted
 *  7. Pass-level capacity not exhausted
 *
 * All date comparisons use the event's stored IANA timezone so that
 * server deployment timezone (UTC on Vercel/GCP) does not affect behaviour.
 *
 * This function is designed to be called from API routes and server components.
 * It does NOT write anything to Firestore.
 */
export async function checkRegistrationGate(
  slug:   string,
  passId: string,
  /**
   * Team Registration 2.0 · Phase 9 — how many PEOPLE the booking is (a team's size). Only matters on a people-based
   * event; default 1 = exactly the historical check. The registration transaction re-decides with the validated team.
   */
  opts:   { headcount?: number } = {},
): Promise<RegistrationGateResult> {
  // ── 1. Load event ───────────────────────────────────────────────────────
  const event = await getEventBySlug(slug)
  if (!event) {
    return { allowed: false, reason: 'EVENT_NOT_FOUND' }
  }

  // ── 1b. Admin moderation — a taken-down event is unavailable for registration.
  //        Post-payment callers (verify-payment / webhook) treat this gate block
  //        like any other and refund the captured payment.
  if (isContentTakenDown(event.moderationStatus)) {
    return { allowed: false, reason: 'EVENT_UNAVAILABLE' }
  }

  // ── 1c. RD-SA-COMMERCE-P1 — the event's licence. Suspended / cancelled / refunded ⇒ no new
  //        registrations or sales. A fast pre-check so no payment is taken; the transaction that
  //        adds the seat re-reads the licence and is the authority.
  const [licenceSnap, controlsSnap] = await Promise.all([
    adminDb.collection(EVENT_LICENSES_COLLECTION).doc(slug).get(),
    eventControlsRef(slug).get(),
  ])
  if (licenceRegistrationBlock(licenceSnap.data())) {
    return { allowed: false, reason: 'LICENCE_INACTIVE' }
  }
  // ── 1d. RD-E360-P5 — a Super Admin paused new registrations for THIS event. Same shape as the licence:
  //        refused here before any payment, and again by the transaction that adds the seat.
  if (isRestrictedIn(controlsSnap.data(), 'registrations')) {
    return { allowed: false, reason: 'REGISTRATIONS_RESTRICTED' }
  }

  // ── 2a. Lifecycle status (authoritative — set by organizer actions) ─────────
  const ls = event.lifecycleStatus
  if (ls === 'cancelled') return { allowed: false, reason: 'EVENT_CANCELLED' }
  // Not-yet-live / taken-offline events (submitted awaiting approval, sent back for
  // changes, still a draft, or Phase-L2 'unpublished') must never accept
  // registrations even though an events/{slug} doc exists. 'unpublished' is
  // recognition-only and never emitted yet — listing it here is fail-safe.
  if (ls === 'pending_review' || ls === 'changes_requested' || ls === 'draft' || ls === 'unpublished') {
    return { allowed: false, reason: 'EVENT_NOT_PUBLISHED' }
  }
  if (ls === 'registration_closed' || ls === 'completed' || ls === 'archived') {
    return { allowed: false, reason: 'REGISTRATION_CLOSED' }
  }

  // ── 3. Event end datetime (in event timezone) ────────────────────────────
  const ed       = event.eventDetails as unknown as EventDetailsDraft
  const schedule = ed.schedule as EventSchedule | undefined
  const tz       = schedule?.timezone?.trim() || 'UTC'
  const today    = todayISOInTz(tz)

  if (schedule?.endDate && today > schedule.endDate) {
    return { allowed: false, reason: 'REGISTRATION_CLOSED' }
  }
  if (schedule?.endDate && today === schedule.endDate && schedule.endTime) {
    if (new Date() > toTzUtc(schedule.endDate, schedule.endTime, tz)) {
      return { allowed: false, reason: 'REGISTRATION_CLOSED' }
    }
  }

  // ── 4. Event-level registration window (dates live in pricing data) ─────
  const pricing         = event.pricing as Record<string, unknown> | null
  const regOpenDate     = (pricing?.registrationOpenDate  as string | undefined) || ''
  const regEndDate      = (pricing?.registrationEndDate   as string | undefined) || ''
  // RD-CE-FIX (sales window) — compared as local date-times in the event timezone, so a datetime
  // bound opens/closes at its time (not a day late / at midnight). Date-only bounds are inclusive days.
  const nowLocal = nowLocalInTz(tz)
  if (regOpenDate && nowLocal < windowKey(regOpenDate, 'start')) {
    return { allowed: false, reason: 'REGISTRATION_NOT_OPEN' }
  }
  if (regEndDate && nowLocal > windowKey(regEndDate, 'end')) {
    return { allowed: false, reason: 'REGISTRATION_CLOSED' }
  }

  // ── 5. Find pass ─────────────────────────────────────────────────────────
  const rawPasses = (event.pricing as Record<string, unknown> | null)?.passes
  const passes    = Array.isArray(rawPasses) ? (rawPasses as PassRecord[]) : []
  const pass      = passes.find(p => p.id === passId)

  if (!pass) return { allowed: false, reason: 'PASS_NOT_FOUND' }

  if (pass.status === 'inactive') return { allowed: false, reason: 'PASS_INACTIVE' }

  // Per-pass sales window (date-only; event timezone for consistency)
  if (pass.salesStartDate && nowLocal < windowKey(pass.salesStartDate, 'start')) {
    return { allowed: false, reason: 'PASS_SALES_NOT_OPEN' }
  }
  if (pass.salesEndDate && nowLocal > windowKey(pass.salesEndDate, 'end')) {
    return { allowed: false, reason: 'PASS_SALES_ENDED' }
  }

  // ── 6 + 7. Capacity ──────────────────────────────────────────────────────
  // `event.totalCapacity` is the SINGLE enforced source of truth — the exact field
  // the atomic registration transaction (and verify-payment / webhook / restore /
  // approve / bulk) reads. It is written at publish from the license plan and kept
  // in lock-step by admin registration-limit overrides (RD-LIC-ADMIN-01), so the
  // gate and the transaction can never disagree. Fall back to the plan-derived
  // capacity only for legacy events where the field was never stamped.
  const totalCap      = (event as { totalCapacity?: number | null }).totalCapacity
  const eventCapacity = typeof totalCap === 'number' ? totalCap
    : totalCap === null ? null
    : resolveTotalCapacity((event.capacityPlan ?? 'free') as CapacityPlan)
  const counter       = await getRegistrationCounter(slug)
  // RD-B11 R1 — seats held by paid registrations awaiting approval are not available.
  // Phase 9 — the event's capacity method: people-based counts people, booking-based counts bookings (as before).
  const capUnit = effectiveCapacityUnit(event as { capacityUnit?: unknown }, await isTeamMembersV2Enabled())
  const units   = capacityUnitsFor(capUnit, opts.headcount ?? 1)
  const { event: eventCount, pass: passCount } = seatsTaken(counter, passId, capUnit)

  // V1: the waitlist is disabled platform-wide because auto-promotion (promoting
  // the next entry when a spot frees) is not yet implemented — exposing a
  // join-only waitlist would strand attendees. Full events fall through to the
  // plain *_CAPACITY_FULL reasons. Flip WAITLIST_ENABLED to re-enable once
  // promotion is complete (see app/api/waitlist/join/route.ts).
  //
  // RD-EVENT-15A · the event's own switch is resolved by ONE function, shared with the
  // join route and the organizer workspace. It used to read a top-level
  // `events/{slug}.waitlistEnabled` that only the Waitlist tab's PATCH ever wrote, while
  // the event BUILDER wrote `registrationForm.registrationRules.waitlistEnabled` — which
  // nothing read. The builder's toggle therefore changed nothing here.
  const waitlistEnabled = WAITLIST_ENABLED &&
    resolveWaitlistSettings(event as unknown as WaitlistSettingSource).enabled

  if (exceedsCapacity(eventCount, units, eventCapacity)) {
    return waitlistEnabled
      ? { allowed: false, reason: 'WAITLIST_AVAILABLE', waitlistEnabled: true }
      : { allowed: false, reason: 'EVENT_CAPACITY_FULL' }
  }

  const passCapacity = pass.unlimited || pass.quantity == null ? null : pass.quantity
  if (exceedsCapacity(passCount, units, passCapacity)) {
    return waitlistEnabled
      ? { allowed: false, reason: 'WAITLIST_AVAILABLE', waitlistEnabled: true }
      : { allowed: false, reason: 'PASS_CAPACITY_FULL' }
  }

  // ── All checks passed ────────────────────────────────────────────────────
  const availability = computePassAvailability({
    passId,
    passCapacity,
    passCount,
    eventCapacity,
    eventTotalCount: eventCount,
  })

  return { allowed: true, availability }
}

// ─── Human-readable reason labels ────────────────────────────────────────────
// Used by the gate API route and the registration form to surface errors.

export const GATE_REASON_LABELS: Record<RegistrationBlockReason, string> = {
  EVENT_NOT_FOUND:       'This event could not be found.',
  EVENT_NOT_PUBLISHED:   'This event is not yet published.',
  EVENT_CANCELLED:       'This event has been cancelled.',
  EVENT_POSTPONED:       'This event has been postponed. Registration is paused.',
  REGISTRATION_NOT_OPEN: 'Registration has not opened yet.',
  REGISTRATION_CLOSED:   'Registration for this event is now closed.',
  EVENT_CAPACITY_FULL:   'This event has reached its maximum capacity.',
  PASS_CAPACITY_FULL:    'This ticket type is sold out.',
  PASS_NOT_FOUND:        'This ticket type could not be found.',
  PASS_INACTIVE:         'This ticket type is no longer available.',
  PASS_SALES_NOT_OPEN:   'Sales for this ticket have not started yet.',
  PASS_SALES_ENDED:      'Sales for this ticket have ended.',
  INVITE_CODE_REQUIRED:  'An invite code is required to register for this event.',
  INVITE_CODE_INVALID:   'The invite code you entered is invalid or has expired.',
  WAITLIST_AVAILABLE:    'This event is full. You can join the waitlist for a chance to attend.',
  EVENT_UNAVAILABLE:     'This event is no longer available.',
  LICENCE_INACTIVE:      'This event is not accepting registrations right now.',
  REGISTRATIONS_RESTRICTED: SERVICE_RESTRICTED_MESSAGE.registrations,
  PASS_INVITE_REQUIRED:  'This pass is by invitation only. Enter the invite code you were given.',
  PASS_INVITE_INVALID:   'That invite code is not valid for this pass.',
  PASS_INVITE_NOT_CONFIGURED: 'This pass is by invitation only and is not accepting registrations yet.',
}
