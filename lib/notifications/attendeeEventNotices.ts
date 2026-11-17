// EMAIL-REL-2 — attendee notices about an EVENT (not about one registration): the event was cancelled, or a material
// detail changed. Server-only.
//
// Both FAN OUT to every eligible registration of the event, one durable attendee outbox message per registration
// (lib/notifications/attendeeOutbox — references only; the worker re-reads everything at delivery, re-checks eligibility,
// and records each recipient's outcome on its own message, so one failed recipient never blocks another).
//
//   event cancelled — staged by the EXISTING cancellation pass (lib/registrations/eventCancellationProtection), which
//     already walks every registration of a cancelled event with a durable cursor from the cancel route, and from the
//     cron (which also discovers review closures). Each notice is created after that registration's financial step, in
//     its own write; a failure stops the pass there and it resumes later — no registration is skipped or notified twice
//     (deterministic id per registration per cancellation, create-once).
//   event updated   — a notice document `eventUpdateNotices/{noticeId}` (the changes, a cursor) is created when a PUBLISHED
//     event's date / time / venue / joining details change; the same paged pass stages one message per confirmed
//     registration. The notice id hashes the event and the NEW values, so re-saving the same change creates nothing new.
//
// The UPDATE notice honours the organizer's attendee-notification setting (users/{organizerUid}.communications
// .sendEventUpdates, default ON) — at staging and again at delivery.
// Phase 5F.1 — the CANCELLATION notice is MANDATORY: the legacy .sendEventCancellation setting no longer suppresses it,
// at staging or at delivery (the settings page shows it locked ON). Platform safeguards still apply at delivery.

import { createHash } from 'crypto'
import { FieldPath, FieldValue, type Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { runAfterResponse } from '@/lib/server/afterResponse'
import {
  createAttendeeNotification, eventCancelledOutboxId, eventUpdatedOutboxId, scheduleAttendeeDelivery,
} from './attendeeOutbox'

export const EVENT_UPDATE_NOTICES = 'eventUpdateNotices'
/** Registrations read per query; Batch 7.1 — the pass saves its progress after each page and checks its deadline before
 *  every registration, so it stops within one outbox create of its budget. */
const PAGE = 100

type Rec = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)

// ═══ Preferences ════════════════════════════════════════════════════════════════════════════════════
export type AttendeeNoticePreference = 'sendEventCancellation' | 'sendEventUpdates'

/** PURE — the organizer's existing setting (users/{uid}.communications), default ON when absent. */
export function preferenceAllows(communications: unknown, key: AttendeeNoticePreference): boolean {
  const c = communications && typeof communications === 'object' ? communications as Rec : {}
  return c[key] !== false
}

export async function organizerAllows(organizerUid: string, key: AttendeeNoticePreference): Promise<boolean> {
  if (!organizerUid) return true
  const snap = await adminDb.collection('users').doc(organizerUid).get()
  return preferenceAllows(snap.get('communications'), key)
}

// ═══ Eligibility (staging AND delivery) ═════════════════════════════════════════════════════════════
/**
 * PURE — is this registration told the EVENT was cancelled? It must belong to the event, still hold a place (confirmed,
 * or pending the organizer's approval — never one already cancelled / rejected / refunded on its own), and name an
 * address. Waitlist entries are not registrations.
 */
export function eventCancelNoticeSkip(reg: Rec | null | undefined, eventSlug: string): string | null {
  if (!reg) return 'registration_missing'
  if (reg.eventSlug !== eventSlug) return 'other_event'
  if (reg.status !== 'confirmed' && reg.status !== 'pending') return `registration_${str(reg.status) ?? 'unknown'}`
  if (reg.paymentStatus === 'refunded') return 'payment_refunded'
  if (!str((reg.attendee as Rec | undefined)?.email)) return 'no_email'
  return null
}

/** PURE — is this registration told about an update? Only a CONFIRMED registration of the event (the template says
 *  "your registration remains confirmed"), not refunded, with an address. */
export function eventUpdateNoticeSkip(reg: Rec | null | undefined, eventSlug: string): string | null {
  if (!reg) return 'registration_missing'
  if (reg.eventSlug !== eventSlug) return 'other_event'
  if (reg.status !== 'confirmed') return `registration_${str(reg.status) ?? 'unknown'}`
  if (reg.paymentStatus === 'refunded' || reg.paymentStatus === 'refund_pending') return `payment_${reg.paymentStatus}`
  if (!str((reg.attendee as Rec | undefined)?.email)) return 'no_email'
  return null
}

/** The event lifecycle states in which an update is news to attendees (a live event). */
export const LIVE_FOR_UPDATES: ReadonlySet<string> = new Set(['published', 'registration_closed'])

// ═══ Event cancelled — staged by the cancellation pass ══════════════════════════════════════════════
/**
 * Stages ONE registration's event-cancelled notice (create-once). Called by the cancellation pass for every
 * registration it visits. Throws on a write failure.
 * Phase 5F.1 — mandatory: no organizer preference is consulted (the legacy `allowed` argument is gone).
 */
export async function stageEventCancelledNotice(
  registrationId: string, reg: Rec | null, eventSlug: string, cancelledAtMs: number | null,
): Promise<'staged' | 'duplicate' | 'not_eligible'> {
  if (typeof cancelledAtMs !== 'number' || !Number.isFinite(cancelledAtMs)) return 'not_eligible'
  if (eventCancelNoticeSkip(reg, eventSlug)) return 'not_eligible'
  const r = await createAttendeeNotification(eventCancelledOutboxId(eventSlug, cancelledAtMs, registrationId), {
    kind: 'attendee', notification: 'event_cancelled', registrationId, eventSlug, cancelledAtMs,
  })
  return r === 'created' ? 'staged' : 'duplicate'
}

// ═══ Event updated — which changes are news, and how they are described ═══════════════════════════════
/** The attendee-relevant fields (lib/events/editing/fieldClassification IMPACTFUL_EDIT_KEYS) and how they read. */
const LABEL: Record<string, string> = {
  startDate: 'Date', endDate: 'End date', startTime: 'Start time', endTime: 'End time',
  venueType: 'Venue type', venueName: 'Venue', venueCity: 'City', venueAddress: 'Address',
  onlinePlatform: 'Online platform', onlineMeetingUrl: 'Online joining details',
}
const ORDER = Object.keys(LABEL)

const show = (v: unknown) => {
  if (typeof v === 'string' && v.trim()) return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return 'not set'
}

/**
 * PURE — one readable line per attendee-relevant change, in a fixed order. Only fields in `impactfulFields` whose value
 * really changed count; a cosmetic / internal edit produces no lines (and so no email). The joining link itself is
 * never put in an email built for everyone — the line points to the attendee's ticket page instead.
 */
export function eventChangeLines(impactfulFields: readonly string[], before: Rec, after: Rec): string[] {
  const out: string[] = []
  for (const key of ORDER) {
    if (!impactfulFields.includes(key)) continue
    if (JSON.stringify(before[key] ?? null) === JSON.stringify(after[key] ?? null)) continue
    if (key === 'onlineMeetingUrl') { out.push('Online joining details: updated — open your ticket page for the new details'); continue }
    out.push(`${LABEL[key]}: ${show(before[key])} → ${show(after[key])}`)
  }
  return out
}

/** PURE — the update's identity: the event and the NEW values of the changed fields (a re-save of the same change is
 *  the same notice; a further change is a new one). */
export function eventUpdateNoticeId(eventSlug: string, impactfulFields: readonly string[], after: Rec): string {
  const values = [...impactfulFields].sort().map(k => [k, after[k] ?? null])
  const h = createHash('sha256').update(JSON.stringify([eventSlug, values])).digest('hex').slice(0, 32)
  return `evu_${h}`
}

/**
 * Called by the edit routes AFTER a committed save of a PUBLISHED event. Creates the update notice once (a repeat of the
 * same change is a no-op) and runs its pass within a small budget; the cron finishes it. Never throws (the save already
 * succeeded); returns what happened for the response / logs.
 */
export async function queueEventUpdateNotice(i: {
  eventSlug: string; organizerUid: string; eventName: string; impactfulFields: readonly string[]; before: Rec; after: Rec
}): Promise<'queued' | 'duplicate' | 'no_material_change' | 'disabled' | 'failed'> {
  try {
    const changes = eventChangeLines(i.impactfulFields, i.before, i.after)
    if (changes.length === 0) return 'no_material_change'
    if (!(await organizerAllows(i.organizerUid, 'sendEventUpdates'))) return 'disabled'
    const id = eventUpdateNoticeId(i.eventSlug, i.impactfulFields, i.after)
    try {
      await adminDb.collection(EVENT_UPDATE_NOTICES).doc(id).create({
        eventSlug: i.eventSlug, organizerUid: i.organizerUid, eventName: i.eventName.slice(0, 200), changes,
        fields: [...i.impactfulFields], status: 'running', cursor: null, staged: 0, scanned: 0,
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      })
    } catch (e) {
      if ((e as { code?: unknown }).code === 6 || /already exists/i.test(String((e as Error)?.message))) return 'duplicate'
      throw e
    }
    // the notice is durable from here; its pass runs after the response (the cron resumes it if this does not finish)
    await runAfterResponse(`event-update-notice ${id}`, () => runEventUpdateNotice(id, { budgetMs: 8_000 }))
    return 'queued'
  } catch (err) {
    console.error('[event-update-notice] could not be queued:', err instanceof Error ? err.message : 'error')
    return 'failed'
  }
}

/** Batch 7.1.1 — a pass's lease outlives its own deadline by this much (a killed pass frees the notice soon after). */
const UPDATE_NOTICE_LEASE_GRACE_MS = 15_000

/** Batch 7.1.1 — why a pass ended short of completion (absent when it completed or was skipped). */
export type UpdateNoticeDeferral = 'budget_exhausted' | 'failed' | 'leased' | 'lease_lost'

/**
 * Runs (or resumes) one update notice's pass: one message per confirmed registration, durable cursor.
 *
 * Delivery is already exactly-once per registration (deterministic outbox id per notice + registration, create-once), so
 * an overlapping run never sends twice. Batch 7.1.1 — ONE pass per notice at a time, so the notice's counters and cursor
 * stay exact: a run takes the notice's lease (`leaseOwner`, `leaseUntilMs` = its deadline + a grace) with one write
 * conditional on the version it read, and every save is conditional on the version it last wrote (`lastUpdateTime` — no
 * transaction, so no >= 1 s retry backoff under contention). A concurrent run answers `deferral: 'leased'` and does
 * nothing; a run whose notice was written by someone else (an expired lease taken over) stops without writing
 * (`lease_lost`) — the new owner continues from the last saved cursor, so nothing is skipped. Markers written before
 * this batch (no lease fields) are simply unleased.
 */
export async function runEventUpdateNotice(noticeId: string, opts: { budgetMs?: number } = {}): Promise<{ status: string; staged: number; deferral?: UpdateNoticeDeferral }> {
  const deadline = Date.now() + (opts.budgetMs ?? 8_000)
  const ref = adminDb.collection(EVENT_UPDATE_NOTICES).doc(noticeId)
  const snap = await ref.get()
  if (!snap.exists) return { status: 'absent', staged: 0 }
  const n = snap.data() as Rec
  if (n.status !== 'running') return { status: String(n.status), staged: 0 }
  // Batch 7.1.1 — a live lease: another pass is working on this notice; leave it alone (it saves its own progress).
  if (typeof n.leaseUntilMs === 'number' && n.leaseUntilMs > Date.now()) return { status: 'running', staged: 0, deferral: 'leased' }
  const slug = String(n.eventSlug)
  // The event must still be live, and the organizer still opted in, when the pass runs.
  const ev = await adminDb.collection('events').doc(slug).get()
  if (!ev.exists || !LIVE_FOR_UPDATES.has(String(ev.get('lifecycleStatus')))) {
    await ref.update({ status: 'skipped_not_live', updatedAt: FieldValue.serverTimestamp() })
    return { status: 'skipped_not_live', staged: 0 }
  }
  if (!(await organizerAllows(String(n.organizerUid ?? ''), 'sendEventUpdates'))) {
    await ref.update({ status: 'skipped_disabled', updatedAt: FieldValue.serverTimestamp() })
    return { status: 'skipped_disabled', staged: 0 }
  }
  // Batch 7.1.1 — take the lease: one write conditional on the notice being exactly the version read above. Two passes
  // starting at once: one write succeeds, the other fails the precondition at once and is 'leased'.
  const runId = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  let version: Timestamp
  try {
    version = (await ref.update({ leaseOwner: runId, leaseUntilMs: deadline + UPDATE_NOTICE_LEASE_GRACE_MS }, { lastUpdateTime: snap.updateTime! })).writeTime
  } catch (err) {
    if ((err as { code?: unknown }).code === 9) return { status: 'running', staged: 0, deferral: 'leased' }   // FAILED_PRECONDITION
    throw err
  }
  let cursor = typeof n.cursor === 'string' && n.cursor ? n.cursor : null
  let staged = 0
  // Batch 7.1 — counts not yet saved: each save adds exactly what happened since the previous one
  let unsaved = { staged: 0, scanned: 0 }
  const created: string[] = []
  /** One write conditional on this run still owning the notice; false = the lease was lost (nothing written). */
  const save = async (extra: Rec): Promise<boolean> => {
    try {
      version = (await ref.update(
        { cursor, staged: FieldValue.increment(unsaved.staged), scanned: FieldValue.increment(unsaved.scanned), updatedAt: FieldValue.serverTimestamp(), ...extra },
        { lastUpdateTime: version },
      )).writeTime
      unsaved = { staged: 0, scanned: 0 }
      return true
    } catch (err) {
      if ((err as { code?: unknown }).code === 9) return false                      // FAILED_PRECONDITION: no longer ours
      throw err
    }
  }
  const RELEASE = { leaseOwner: null, leaseUntilMs: 0 }
  /** Ends the run short of completion: progress + the reason saved and the lease released (when still ours). */
  const stop = async (deferral: UpdateNoticeDeferral, extra: Rec = {}) => {
    const applied = await save({ ...RELEASE, lastRunOutcome: deferral, lastRunAt: FieldValue.serverTimestamp(), ...extra }).catch(() => null)
    return { status: 'running', staged, deferral: applied === false ? 'lease_lost' as const : deferral }
  }
  try {
    for (;;) {
      // Batch 7.1 — at the deadline: the cursor (last registration handled) and the reason are saved; the cron resumes it
      if (Date.now() >= deadline) return await stop('budget_exhausted')
      let q = adminDb.collection('registrations').where('eventSlug', '==', slug).orderBy(FieldPath.documentId()).limit(PAGE)
      if (cursor) q = q.startAfter(cursor)
      const page = await q.get()
      for (const d of page.docs) {
        // Batch 7.1 — the clock is checked before EVERY registration, not once per page
        if (Date.now() >= deadline) return await stop('budget_exhausted')
        if (!eventUpdateNoticeSkip(d.data(), slug)) {
          const id = eventUpdatedOutboxId(noticeId, d.id)
          if ((await createAttendeeNotification(id, { kind: 'attendee', notification: 'event_updated', registrationId: d.id, eventSlug: slug, noticeId })) === 'created') {
            staged++; unsaved.staged++; created.push(id)
          }
        }
        unsaved.scanned++
        cursor = d.id
      }
      if (page.size < PAGE) {
        const done = await save({ ...RELEASE, status: 'completed', completedAt: FieldValue.serverTimestamp(), lastError: null, lastRunOutcome: 'completed', lastRunAt: FieldValue.serverTimestamp() })
        return done ? { status: 'completed', staged } : { status: 'running', staged, deferral: 'lease_lost' }
      }
      // Batch 7.1 — one bounded page done: its progress is durable before the next is read
      if (!(await save({}))) return { status: 'running', staged, deferral: 'lease_lost' }
    }
  } catch (err) {
    return await stop('failed', { lastError: (err instanceof Error ? err.message : String(err)).slice(0, 300) })
  } finally {
    // deliver what this pass staged right away; the ops-alerts drain delivers anything this does not reach
    if (created.length) scheduleAttendeeDelivery(...created.slice(0, 50))
  }
}

/** Cron: resume every update notice still running (bounded). Batch 7.1.1 — one notice's failure never stops the others;
 *  a notice another pass holds is left to it (`leased`). */
export async function drainEventUpdateNotices(opts: { budgetMs?: number } = {}): Promise<{ notices: number; staged: number; leased: number; errors: number }> {
  const deadline = Date.now() + (opts.budgetMs ?? 15_000)
  const running = await adminDb.collection(EVENT_UPDATE_NOTICES).where('status', '==', 'running').limit(20).get()
  let staged = 0, leased = 0, errors = 0
  for (const d of running.docs) {
    const left = deadline - Date.now()
    if (left <= 500) break
    try {
      const r = await runEventUpdateNotice(d.id, { budgetMs: left })
      staged += r.staged
      if (r.deferral === 'leased' || r.deferral === 'lease_lost') leased++
      else if (r.deferral === 'failed') errors++
    } catch (err) {
      errors++
      console.error('[event-update-notice] pass failed:', d.id, err instanceof Error ? err.message : 'error')
    }
  }
  return { notices: running.size, staged, leased, errors }
}
