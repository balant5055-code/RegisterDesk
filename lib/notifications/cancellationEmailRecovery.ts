// Batch 7.2 (M-3) — MANUAL recovery of FAILED mandatory event-cancellation emails. Server-only.
//
// The cancellation email is mandatory. A definite failure (incl. an unavailable provider) is retried by the outbox with
// backoff, then ends `failed` after OUTBOX_MAX_ATTEMPTS (~22 h). This re-arms exactly those messages — never a new one:
// the message id (evt_cancel_{slug}_{cancelledAtMs}_{registrationId}) is unchanged, so its per-recipient `delivered`
// marker, its lease and its delivery-time checks (still cancelled, THIS cancellation, still holds a place, provider
// available) decide. Only `failed` is re-armed — and, RD-E360-P5, a message a Super Admin's email restriction stopped
// (`skipped`, reason email_restricted_by_admin: the provider was never called): a delivered message (`delivered.attendee`), one the provider gave no
// definite answer for or suppressed (`unconfirmed` — never re-sent), one in progress, pending, or skipped for any other reason is refused.
// Each re-arm is its own transaction (two concurrent recoveries: the second reads `pending` and refuses) and appends to
// the message's `manualRetries` (who, when, the previous status, attempts and error). Organizer preferences are not
// consulted (mandatory policy, unchanged). Modelled on the confirmation re-arm (attendeeOutbox rearmConfirmationForRetry).

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { restrictedSkipReason } from '@/lib/events/serviceRestrictions'
import { adminDb } from '@/lib/firebase/admin'
import { NOTIFICATION_OUTBOX } from './outbox'
import { ATTENDEE_RECIPIENT_KEY, attendeeOutboxRef, readAttendeeAudience, scheduleAttendeeDelivery } from './attendeeOutbox'

/** The skip reason of an email stopped by a Super Admin's restriction. */
export const EMAIL_RESTRICTED_SKIP = restrictedSkipReason('email')

export type CancellationEmailRearmRefusal = 'not_failed' | 'already_delivered' | 'not_resendable' | 'other_cancellation' | 'in_progress'

export interface CancellationEmailRecovery {
  /** failed messages of THIS cancellation found (bounded by `limit`) */
  found: number
  /** re-armed now (due immediately; delivered inline after the response, else by the cron drain) */
  armed: number
  ids: string[]
  refused: Partial<Record<CancellationEmailRearmRefusal, number>>
  /** more failed messages may exist beyond `limit` — run again */
  more: boolean
}

/** Transactional re-arm of ONE failed cancellation email of the event's cancellation `cancelledAtMs`. */
export async function rearmFailedCancellationEmail(id: string, eventSlug: string, cancelledAtMs: number, by: string, now = Date.now()):
  Promise<{ kind: 'armed' } | { kind: 'refused'; reason: CancellationEmailRearmRefusal }> {
  by = typeof by === 'string' && by ? by : 'unknown'
  const ref = attendeeOutboxRef(id)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { kind: 'refused' as const, reason: 'not_failed' as const }
    const d = snap.data() as {
      audience?: Record<string, unknown>; status?: string; delivered?: Record<string, boolean>; skipped?: Record<string, string>
      leaseUntil?: Timestamp; lastError?: unknown; attempts?: unknown; skipReason?: unknown
    }
    const a = readAttendeeAudience(d.audience)
    if (!a || a.notification !== 'event_cancelled' || a.eventSlug !== eventSlug || a.cancelledAtMs !== cancelledAtMs) {
      return { kind: 'refused' as const, reason: 'other_cancellation' as const }
    }
    if (d.delivered?.[ATTENDEE_RECIPIENT_KEY] === true) return { kind: 'refused' as const, reason: 'already_delivered' as const }
    const restricted = d.status === 'skipped' && d.skipReason === EMAIL_RESTRICTED_SKIP && d.skipped?.[ATTENDEE_RECIPIENT_KEY] === 'not_applicable'
    if (!restricted && d.skipped?.[ATTENDEE_RECIPIENT_KEY] !== undefined) return { kind: 'refused' as const, reason: 'not_resendable' as const }
    if (d.leaseUntil && d.leaseUntil.toMillis() > now) return { kind: 'refused' as const, reason: 'in_progress' as const }
    if (!restricted && d.status !== 'failed') return { kind: 'refused' as const, reason: 'not_failed' as const }
    tx.update(ref, {
      status: 'pending', nextAttemptAt: Timestamp.fromMillis(now), attempts: 0, failedAt: FieldValue.delete(),
      ...(restricted ? { [`skipped.${ATTENDEE_RECIPIENT_KEY}`]: FieldValue.delete(), skipReason: FieldValue.delete(), settledAt: FieldValue.delete() } : {}),
      manualRetries: FieldValue.arrayUnion({
        at: Timestamp.fromMillis(now), by, previousStatus: restricted ? 'skipped' : 'failed',
        previousAttempts: typeof d.attempts === 'number' ? d.attempts : null,
        previousError: typeof d.lastError === 'string' ? d.lastError.slice(0, 300) : null,
      }),
    })
    return { kind: 'armed' as const }
  })
}

/**
 * Re-arms the FAILED cancellation emails of one event's CURRENT cancellation (the caller has proved ownership and read the
 * event: it is cancelled, at `cancelledAtMs`). Bounded; `more` says to run it again. Schedules delivery of what it armed.
 */
export async function recoverFailedCancellationEmails(eventSlug: string, cancelledAtMs: number, by: string, limit = 200): Promise<CancellationEmailRecovery> {
  const ofEvent = adminDb.collection(NOTIFICATION_OUTBOX).where('audience.eventSlug', '==', eventSlug)
  // equality filters only (no composite index): the failed ones, and the ones an email restriction stopped
  const [failed, stopped] = await Promise.all([
    ofEvent.where('status', '==', 'failed').limit(limit + 1).get(),
    ofEvent.where('status', '==', 'skipped').where('skipReason', '==', EMAIL_RESTRICTED_SKIP).limit(limit + 1).get(),
  ])
  const docs = [...failed.docs, ...stopped.docs].filter(d => {
    const a = (d.data() as { audience?: { notification?: unknown; cancelledAtMs?: unknown } }).audience
    return a?.notification === 'event_cancelled' && a.cancelledAtMs === cancelledAtMs
  })
  const more = failed.size > limit || stopped.size > limit || docs.length > limit
  const out: CancellationEmailRecovery = { found: 0, armed: 0, ids: [], refused: {}, more }
  for (const d of docs.slice(0, limit)) {
    out.found++
    const r = await rearmFailedCancellationEmail(d.id, eventSlug, cancelledAtMs, by)
    if (r.kind === 'armed') { out.armed++; out.ids.push(d.id) }
    else out.refused[r.reason] = (out.refused[r.reason] ?? 0) + 1
  }
  if (out.ids.length) scheduleAttendeeDelivery(...out.ids.slice(0, 50))   // the rest: the ops-alerts drain (due now)
  return out
}
