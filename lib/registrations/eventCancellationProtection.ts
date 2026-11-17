// F-07 · cancelling an EVENT protects every paid registration of it (owner policy, Option 2). Server-only.
//
// The event lifecycle itself stays free of money and registration code (its financial-isolation contract): the
// protection is enforced where the money moves.
//   • the RELEASE job (lib/settlements/releaseFunds.ts) reads the row's event and its protection marker IN its own
//     transaction and refuses every registration settlement of a CANCELLED event until that event's protection pass
//     has completed for THIS cancellation (eventProtectionPending). The cancellation writes the same event document,
//     so a release racing it either commits first (the pass then records the row as already released) or sees the
//     event cancelled and leaves the row;
//   • the CREDIT path (platformTransactions.ts) writes a credit for a cancelled event's paid registration HELD;
//   • the protection PASS (runEventCancellationProtection) pages the event's registrations (document-id order, a
//     stored cursor, a time budget) and, for each PAID one (paid / captured / refund in flight; confirmed, awaiting
//     approval, or already cancelled without a liability), records the cancellation liability and holds its
//     unreleased settlement in ONE transaction per registration — the same stageCancellationLiability the
//     registration cancellation uses (idempotent). The registration's own status is not changed (the event's
//     lifecycle already makes it non-attendable); free registrations are untouched. A failed registration stops the
//     pass at its cursor (never skipped) and it resumes later;
//   • it is STARTED by the organizer's event-cancel route straight after the cancellation, and by the
//     registration-reconciliation cron, which also DISCOVERS cancellations made elsewhere (review closures / expiry)
//     and resumes unfinished passes. A re-cancelled event (cancelled → archived → … → cancelled) restarts its pass.
// No gateway refund is ever initiated: each liability is resolved individually by a Super Admin.

import { FieldValue, FieldPath } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageEventCancelledNotice } from '@/lib/notifications/attendeeEventNotices'
import { eventCancelledOutboxId, scheduleAttendeeDelivery } from '@/lib/notifications/attendeeOutbox'
import { isOpenLiability, isPaidForLiability, readLiabilityContext, stageCancellationLiability } from '@/lib/registrations/cancellationLiability'

export const EVENT_CANCELLATION_PROTECTION = 'eventCancellationProtection'

/** Phase 5F.2 — loaded lazily (the WhatsApp stack is not this module's dependency); any failure ⇒ stages nothing. */
async function loadCancellationWhatsAppStager(slug: string, cancelledAtMs: number | null): Promise<(registrationId: string, reg: Record<string, unknown> | null) => Promise<string | null>> {
  try {
    return await (await import('@/lib/whatsapp/eventCancellation')).prepareCancellationWhatsAppStaging(slug, cancelledAtMs)
  } catch (err) {
    console.error('[event-cancellation] cancellation WhatsApp staging unavailable — none staged:', err instanceof Error ? err.message : err)
    return async () => null
  }
}
const discoveryCursor = () => adminDb.collection('eventCancellationProtectionCursor').doc('discovery')   // lazy: no Firestore access at import
/**
 * Batch 7.1 (H-2) — one bounded batch: registrations read per query, and the progress saved after each. The clock is
 * checked before EVERY registration (not once per batch), so a pass stops within one registration's work of its deadline.
 */
export const PROTECTION_PAGE = 50
/** Batch 7.1 — a pass's lease outlives its own deadline by this much (a killed pass frees the event soon after). */
export const PROTECTION_LEASE_GRACE_MS = 15_000

export const protectionRef = (slug: string) => adminDb.collection(EVENT_CANCELLATION_PROTECTION).doc(slug)

const millisOf = (v: unknown): number => (v && typeof (v as { toMillis?: () => number }).toMillis === 'function' ? (v as { toMillis: () => number }).toMillis() : 0)

/** PURE — the release guard: is this event cancelled with its protection pass not yet completed for THIS cancellation? */
export function eventProtectionPending(event: Record<string, unknown> | undefined, marker: Record<string, unknown> | undefined): boolean {
  if (!event || event.lifecycleStatus !== 'cancelled') return false
  return !(marker && marker.status === 'completed' && marker.cancelledAtMs === millisOf(event.cancelledAt))
}

/** The live event of a workspace's draft (the event-cancel route knows only the draft id). */
export async function eventSlugForDraft(organizerUid: string, draftId: string): Promise<string | null> {
  const snap = await adminDb.collection('events').where('uid', '==', organizerUid).where('draftId', '==', draftId).limit(1).get()
  return snap.empty ? null : snap.docs[0].id
}

/** One registration of a cancelled event: liability + settlement hold when it is paid. Idempotent. */
export async function protectRegistrationForEventCancellation(registrationId: string, ctx: {
  eventSlug: string; organizerUid: string; actorUid: string | null; reason: string | null
}): Promise<'protected' | 'already_open' | 'already_resolved' | 'not_paid' | 'skipped'> {
  const regRef = adminDb.collection('registrations').doc(registrationId)
  return adminDb.runTransaction(async tx => {
    const regSnap = await tx.get(regRef)
    if (!regSnap.exists) return 'skipped'
    const reg = regSnap.data() as Record<string, unknown>
    if (reg.eventSlug !== ctx.eventSlug || reg.organizerUid !== ctx.organizerUid) return 'skipped'
    if (!isPaidForLiability(reg)) return 'not_paid'
    if (reg.status !== 'confirmed' && reg.status !== 'pending' && reg.status !== 'cancelled') return 'skipped'
    const reads = await readLiabilityContext(tx, registrationId, reg)
    // a registration ALREADY cancelled whose liability a Super Admin resolved: that decision stands (never reopened)
    if (reg.status === 'cancelled' && reads.liability.exists && !isOpenLiability(reads.liability.data())) return 'already_resolved'
    const out = stageCancellationLiability(tx, reads, {
      registrationId, reg,
      actor: { source: 'event_cancellation', actorUid: ctx.actorUid, actorRole: 'organizer', workspaceUid: ctx.organizerUid, reason: ctx.reason },
    })
    if (out.outcome !== 'already_open') tx.update(regRef, { cancellationLiabilityId: registrationId, updatedAt: FieldValue.serverTimestamp() })
    return out.outcome === 'already_open' ? 'already_open' : 'protected'
  })
}

/** Starts (or restarts, for a new cancellation) the event's protection marker. Returns the marker state. */
export async function ensureEventCancellationProtection(slug: string): Promise<'not_cancelled' | 'running' | 'completed'> {
  const eventRef = adminDb.collection('events').doc(slug)
  return adminDb.runTransaction(async tx => {
    const [eventSnap, markerSnap] = await Promise.all([tx.get(eventRef), tx.get(protectionRef(slug))])
    const ev = eventSnap.exists ? eventSnap.data() as Record<string, unknown> : null
    if (!ev || ev.lifecycleStatus !== 'cancelled') return 'not_cancelled'
    const cancelledAtMs = millisOf(ev.cancelledAt)
    const m = markerSnap.exists ? markerSnap.data() as Record<string, unknown> : null
    if (m && m.cancelledAtMs === cancelledAtMs) return m.status === 'completed' ? 'completed' : 'running'
    tx.set(protectionRef(slug), {
      eventSlug: slug, organizerUid: typeof ev.uid === 'string' ? ev.uid : '', cancelledAtMs,
      cancelledBy: typeof ev.cancelledBy === 'string' ? ev.cancelledBy : null, cancelReason: typeof ev.cancelReason === 'string' ? ev.cancelReason : null,
      status: 'running', cursor: null, scanned: 0, protected: 0, alreadyOpen: 0, lastError: null,
      startedAt: FieldValue.serverTimestamp(), completedAt: null, updatedAt: FieldValue.serverTimestamp(),
      ...(m ? { previousRuns: FieldValue.arrayUnion({ cancelledAtMs: m.cancelledAtMs ?? null, status: m.status ?? null }) } : {}),
    }, { merge: true })
    return 'running'
  })
}

/** Batch 7.1 — why a run ended before its pass completed (recorded on the marker as `lastRunOutcome`). */
export type ProtectionDeferral = 'budget_exhausted' | 'registration_failed' | 'leased' | 'lease_lost'

export interface ProtectionRunResult {
  status: 'completed' | 'running' | 'absent'; scanned: number; protected: number; budgetExhausted: boolean
  /** Batch 7.1 — set when the run stopped short of completion: the reason (the marker records it too). */
  deferral?: ProtectionDeferral
}

/**
 * Runs (or resumes) the event's protection pass within a time budget.
 *
 * Batch 7.1 (H-2) — the run is bounded by its deadline at REGISTRATION granularity and never loses progress:
 *   • the clock is checked before every registration; at the deadline the run stops cleanly, saving its cursor (the
 *     last registration fully handled) and the reason (`lastRunOutcome: 'budget_exhausted'`, `lastRunAt`);
 *   • registrations are read in bounded batches (PROTECTION_PAGE) and the cursor + counters are saved after each batch,
 *     so even a run the platform kills loses at most one batch — redone idempotently by the next run (the liability is
 *     transactional; the email / WhatsApp messages are create-once, so a redone registration never notifies twice);
 *   • one pass per event at a time: a run takes the marker's LEASE (`leaseOwner`, `leaseUntilMs` = its deadline + a
 *     grace) by ONE write conditional on the version it read, and every save is ONE write conditional on the version it
 *     last wrote (`lastUpdateTime` preconditions — no transaction, so no ≥ 1 s retry backoff under contention). A concurrent
 *     run (the cancel route's pass, an overlapping cron) answers `deferral: 'leased'` and does nothing, so counters are
 *     never double-counted and the cursor never moves backwards. A run whose marker was written by anyone else (an
 *     expired lease taken over, a re-cancellation restarting the pass) stops without writing (`lease_lost`); the new
 *     owner continues. The lease is released when a run stops.
 * The per-registration work itself (liability, mandatory email, optional WhatsApp, in that order) is unchanged.
 */
export async function runEventCancellationProtection(slug: string, opts: { budgetMs?: number } = {}): Promise<ProtectionRunResult> {
  const deadline = Date.now() + (opts.budgetMs ?? 8_000)
  const ref = protectionRef(slug)
  const snap = await ref.get()
  if (!snap.exists) return { status: 'absent', scanned: 0, protected: 0, budgetExhausted: false }
  if (snap.get('status') === 'completed') return { status: 'completed', scanned: 0, protected: 0, budgetExhausted: false }
  // The LEASE, without a transaction (a contended transaction costs the SDK's ≥ 1 s retry backoff — measured: concurrent
  // drains overran a 1.5 s budget by up to 2 s): a live lease ⇒ another pass is working, leave it; otherwise ONE write
  // conditional on the marker being exactly the version just read (`lastUpdateTime`). Two passes starting at once: one
  // write succeeds, the other fails the precondition at once and is 'leased'.
  const leaseLeave: ProtectionRunResult = { status: 'running', scanned: 0, protected: 0, budgetExhausted: false, deferral: 'leased' }
  const seenLease = snap.get('leaseUntilMs')
  if (typeof seenLease === 'number' && seenLease > Date.now()) return leaseLeave
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  let version: FirebaseFirestore.Timestamp
  try {
    version = (await ref.update({ leaseOwner: runId, leaseUntilMs: deadline + PROTECTION_LEASE_GRACE_MS }, { lastUpdateTime: snap.updateTime! })).writeTime
  } catch (err) {
    if ((err as { code?: unknown }).code === 9) return leaseLeave                 // FAILED_PRECONDITION: someone else got there first
    throw err
  }
  const p = snap.data() as { cursor?: unknown; organizerUid?: unknown; cancelledBy?: unknown; cancelReason?: unknown; cancelledAtMs?: unknown }
  const ctxBase = {
    eventSlug: slug, organizerUid: typeof p.organizerUid === 'string' ? p.organizerUid : '',
    actorUid: typeof p.cancelledBy === 'string' ? p.cancelledBy : null, reason: typeof p.cancelReason === 'string' ? p.cancelReason : null,
  }
  let cursor = typeof p.cursor === 'string' && p.cursor ? p.cursor : null
  let scanned = 0, protectedCount = 0
  // counts not yet saved (each save adds exactly what happened since the previous one)
  let unsaved = { scanned: 0, protected: 0, alreadyOpen: 0 }
  // EMAIL-REL-2 — the attendee's event-cancelled notice rides on THIS pass (one per registration per cancellation).
  // Phase 5F.1 — it is MANDATORY: the organizer's legacy cancellation-notice setting is no longer read.
  const cancelledAtMs = typeof p.cancelledAtMs === 'number' ? p.cancelledAtMs : null
  const noticeIds: string[] = []
  // Phase 5F.2 — the OPTIONAL cancellation WhatsApp: its gates are decided once per run (fail closed), and the stager
  // never throws — WhatsApp can neither stop this pass (money protection) nor the mandatory email staged before it.
  const stageWhatsApp = await loadCancellationWhatsAppStager(slug, cancelledAtMs)
  // Every save is ONE write conditional on the marker being exactly the version this run last wrote (`lastUpdateTime`) —
  // no transaction, so no retry backoff. Any other write in between (a re-cancellation restarting the marker, a takeover
  // of an expired lease) fails the precondition: the lease is lost and nothing is written.
  /** Saves the cursor + the unsaved counts — only while the marker is still the version this run last wrote. */
  const save = async (extra: Record<string, unknown>): Promise<boolean> => {
    try {
      const wr = await ref.update({
        cursor, scanned: FieldValue.increment(unsaved.scanned), protected: FieldValue.increment(unsaved.protected),
        alreadyOpen: FieldValue.increment(unsaved.alreadyOpen), updatedAt: FieldValue.serverTimestamp(), ...extra,
      }, { lastUpdateTime: version })
      version = wr.writeTime
      unsaved = { scanned: 0, protected: 0, alreadyOpen: 0 }
      return true
    } catch (err) {
      if ((err as { code?: unknown }).code === 9) return false                      // FAILED_PRECONDITION: no longer ours
      throw err
    }
  }
  const RELEASE = { leaseOwner: null, leaseUntilMs: 0 }
  /** Ends the run short of completion: progress + the reason saved, the lease released, staged messages dispatched. */
  const stop = async (deferral: ProtectionDeferral, err?: unknown): Promise<ProtectionRunResult> => {
    const applied = await save({
      ...RELEASE, lastRunOutcome: deferral, lastRunAt: FieldValue.serverTimestamp(),
      ...(err !== undefined ? { lastError: (err instanceof Error ? err.message : String(err)).slice(0, 300) } : {}),
    }).catch(() => null)   // a failed save: the reason stands; at most this batch is redone (idempotently) next run
    scheduleAttendeeDelivery(...noticeIds.splice(0, 50))
    return { status: 'running', scanned, protected: protectedCount, budgetExhausted: deferral === 'budget_exhausted', deferral: applied === false ? 'lease_lost' : deferral }
  }
  try {
    for (;;) {
      if (Date.now() >= deadline) return await stop('budget_exhausted')
      let q = adminDb.collection('registrations').where('eventSlug', '==', slug).orderBy(FieldPath.documentId()).limit(PROTECTION_PAGE)
      if (cursor) q = q.startAfter(cursor)
      const page = await q.get()
      for (const d of page.docs) {
        // Batch 7.1 — before EVERY registration: never start one past the deadline (the cursor stays before it)
        if (Date.now() >= deadline) return await stop('budget_exhausted')
        try {
          const r = await protectRegistrationForEventCancellation(d.id, ctxBase)
          if (r === 'protected') { protectedCount++; unsaved.protected++ }
          else if (r === 'already_open') unsaved.alreadyOpen++
          // EMAIL-REL-2 — its own write, AFTER the registration's financial step (never inside it); a failure stops the
          // pass here like any other, and the resumed pass creates it (create-once: never a second notice)
          if ((await stageEventCancelledNotice(d.id, d.data(), slug, cancelledAtMs)) === 'staged' && cancelledAtMs !== null) {
            noticeIds.push(eventCancelledOutboxId(slug, cancelledAtMs, d.id))
          }
          // Phase 5F.2 — AFTER the email, its own message (create-once id); null when not staged
          const waNoticeId = await stageWhatsApp(d.id, d.data())
          if (waNoticeId) noticeIds.push(waNoticeId)
        } catch (err) {
          // stops HERE (the cursor stays before this registration); resumed later — a registration is never skipped
          return await stop('registration_failed', err)
        }
        scanned++; unsaved.scanned++
        cursor = d.id
      }
      if (page.size < PROTECTION_PAGE) {
        const done = await save({ ...RELEASE, status: 'completed', completedAt: FieldValue.serverTimestamp(), lastError: null, lastRunOutcome: 'completed', lastRunAt: FieldValue.serverTimestamp() })
        scheduleAttendeeDelivery(...noticeIds.splice(0, 50))
        if (!done) return { status: 'running', scanned, protected: protectedCount, budgetExhausted: false, deferral: 'lease_lost' }
        return { status: 'completed', scanned, protected: protectedCount, budgetExhausted: false }
      }
      // Batch 7.1 — one bounded batch done: its progress is durable before the next is read
      if (!(await save({}))) { scheduleAttendeeDelivery(...noticeIds.splice(0, 50)); return { status: 'running', scanned, protected: protectedCount, budgetExhausted: false, deferral: 'lease_lost' } }
    }
  } catch (err) {
    // a read / save failure outside one registration's work (e.g. the page query): progress kept, reason recorded
    return stop('registration_failed', err)
  }
}

/** The event-cancel route: start and run the pass now (bounded); the cron finishes it if the budget runs out. */
export async function protectCancelledEvent(slug: string, opts: { budgetMs?: number } = {}): Promise<ProtectionRunResult | { status: 'not_cancelled' }> {
  const state = await ensureEventCancellationProtection(slug)
  if (state === 'not_cancelled') return { status: 'not_cancelled' }
  return runEventCancellationProtection(slug, opts)
}

/**
 * Cron: resumes every unfinished pass, then DISCOVERS cancelled events whose marker is missing or belongs to an
 * earlier cancellation (paged by document id with a stored cursor that wraps around), starting their passes.
 */
export interface CancellationDrainResult {
  resumed: number; completed: number; discovered: number; stillRunning: number
  /** Batch 7.1 — progress reporting: passes that stopped on a failure (registration or read), held by another pass's
   *  lease, or stopped by this run's deadline; `deferredForNextRun` (= stillRunning) is what the next run resumes. */
  errors: number; leased: number; stoppedByBudget: boolean; deferredForNextRun: number
}

export async function drainEventCancellationProtections(opts: { budgetMs?: number; maxEvents?: number } = {}): Promise<CancellationDrainResult> {
  const deadline = Date.now() + (opts.budgetMs ?? 20_000)
  const max = opts.maxEvents ?? 50
  let resumed = 0, completed = 0, discovered = 0, stillRunning = 0, errors = 0, leased = 0, budgetExhausted = false
  const runOne = async (slug: string) => {
    const left = deadline - Date.now()
    if (left <= 0) { stillRunning++; budgetExhausted = true; return }
    let r: ProtectionRunResult
    try { r = await runEventCancellationProtection(slug, { budgetMs: left }) } catch {
      errors++; stillRunning++; return                                        // isolated: the next event still runs
    }
    if (r.status === 'completed') completed++
    else if (r.status === 'running') {
      stillRunning++
      if (r.deferral === 'registration_failed') errors++
      else if (r.deferral === 'leased' || r.deferral === 'lease_lost') leased++
      else if (r.deferral === 'budget_exhausted') budgetExhausted = true
    }
  }
  const running = await adminDb.collection(EVENT_CANCELLATION_PROTECTION).where('status', '==', 'running').limit(max).get()
  // Batch 7.1 — each event is run at most ONCE per drain: a resumed event is not run again by the discovery below
  const attempted = new Set<string>()
  for (const d of running.docs) { resumed++; attempted.add(d.id); await runOne(d.id) }
  // discovery
  const cur = await discoveryCursor().get()
  const after = cur.exists && typeof cur.get('cursor') === 'string' ? cur.get('cursor') as string : null
  let q = adminDb.collection('events').where('lifecycleStatus', '==', 'cancelled').orderBy(FieldPath.documentId()).limit(max)
  if (after) q = q.startAfter(after)
  const page = await q.get()
  let last: string | null = null
  for (const d of page.docs) {
    if (Date.now() >= deadline) { budgetExhausted = true; break }
    last = d.id
    if (attempted.has(d.id)) continue
    // Batch 7.1 — a marker already started for THIS cancellation needs no transaction (the steady state: a contended
    // transaction costs ≥ 1 s of retry backoff against a pass running elsewhere); only a missing or older marker is
    // (re)started transactionally
    const m = await protectionRef(d.id).get().catch(() => null)
    const current = !!m?.exists && m.get('cancelledAtMs') === millisOf(d.get('cancelledAt'))
    if (current && m!.get('status') === 'completed') continue
    const state = current ? 'running' as const : await ensureEventCancellationProtection(d.id).catch(() => 'running' as const)
    if (state === 'running') { discovered++; attempted.add(d.id); await runOne(d.id) }
  }
  await discoveryCursor().set({ cursor: page.size < max && (last === null || last === page.docs[page.docs.length - 1]?.id) ? null : last, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
  return { resumed, completed, discovered, stillRunning, errors, leased, stoppedByBudget: budgetExhausted, deferredForNextRun: stillRunning }
}
