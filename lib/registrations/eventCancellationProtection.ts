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
import { isOpenLiability, isPaidForLiability, readLiabilityContext, stageCancellationLiability } from '@/lib/registrations/cancellationLiability'

export const EVENT_CANCELLATION_PROTECTION = 'eventCancellationProtection'
const discoveryCursor = () => adminDb.collection('eventCancellationProtectionCursor').doc('discovery')   // lazy: no Firestore access at import
const PAGE = 100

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

export interface ProtectionRunResult { status: 'completed' | 'running' | 'absent'; scanned: number; protected: number; budgetExhausted: boolean }

/** Runs (or resumes) the event's protection pass within a time budget. */
export async function runEventCancellationProtection(slug: string, opts: { budgetMs?: number } = {}): Promise<ProtectionRunResult> {
  const deadline = Date.now() + (opts.budgetMs ?? 8_000)
  const ref = protectionRef(slug)
  const snap = await ref.get()
  if (!snap.exists) return { status: 'absent', scanned: 0, protected: 0, budgetExhausted: false }
  const p = snap.data() as { status?: unknown; cursor?: unknown; organizerUid?: unknown; cancelledBy?: unknown; cancelReason?: unknown }
  if (p.status === 'completed') return { status: 'completed', scanned: 0, protected: 0, budgetExhausted: false }
  const ctxBase = {
    eventSlug: slug, organizerUid: typeof p.organizerUid === 'string' ? p.organizerUid : '',
    actorUid: typeof p.cancelledBy === 'string' ? p.cancelledBy : null, reason: typeof p.cancelReason === 'string' ? p.cancelReason : null,
  }
  let cursor = typeof p.cursor === 'string' && p.cursor ? p.cursor : null
  let scanned = 0, protectedCount = 0, alreadyOpen = 0
  const save = (extra: Record<string, unknown>) => ref.update({
    cursor, scanned: FieldValue.increment(scanned), protected: FieldValue.increment(protectedCount), alreadyOpen: FieldValue.increment(alreadyOpen),
    updatedAt: FieldValue.serverTimestamp(), ...extra,
  })
  for (;;) {
    if (Date.now() >= deadline) { await save({}); return { status: 'running', scanned, protected: protectedCount, budgetExhausted: true } }
    let q = adminDb.collection('registrations').where('eventSlug', '==', slug).orderBy(FieldPath.documentId()).limit(PAGE)
    if (cursor) q = q.startAfter(cursor)
    const page = await q.get()
    for (const d of page.docs) {
      try {
        const r = await protectRegistrationForEventCancellation(d.id, ctxBase)
        if (r === 'protected') protectedCount++
        else if (r === 'already_open') alreadyOpen++
      } catch (err) {
        // stops HERE (the cursor stays before this registration); resumed later — a registration is never skipped
        await save({ lastError: (err instanceof Error ? err.message : String(err)).slice(0, 300) })
        return { status: 'running', scanned, protected: protectedCount, budgetExhausted: false }
      }
      scanned++
      cursor = d.id
    }
    if (page.size < PAGE) {
      await save({ status: 'completed', completedAt: FieldValue.serverTimestamp(), lastError: null })
      return { status: 'completed', scanned, protected: protectedCount, budgetExhausted: false }
    }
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
export async function drainEventCancellationProtections(opts: { budgetMs?: number; maxEvents?: number } = {}): Promise<{ resumed: number; completed: number; discovered: number; stillRunning: number }> {
  const deadline = Date.now() + (opts.budgetMs ?? 20_000)
  const max = opts.maxEvents ?? 50
  let resumed = 0, completed = 0, discovered = 0, stillRunning = 0
  const runOne = async (slug: string) => {
    const left = deadline - Date.now()
    if (left <= 0) { stillRunning++; return }
    const r = await runEventCancellationProtection(slug, { budgetMs: left }).catch(() => ({ status: 'running' as const }))
    if (r.status === 'completed') completed++
    else if (r.status === 'running') stillRunning++
  }
  const running = await adminDb.collection(EVENT_CANCELLATION_PROTECTION).where('status', '==', 'running').limit(max).get()
  for (const d of running.docs) { resumed++; await runOne(d.id) }
  // discovery
  const cur = await discoveryCursor().get()
  const after = cur.exists && typeof cur.get('cursor') === 'string' ? cur.get('cursor') as string : null
  let q = adminDb.collection('events').where('lifecycleStatus', '==', 'cancelled').orderBy(FieldPath.documentId()).limit(max)
  if (after) q = q.startAfter(after)
  const page = await q.get()
  let last: string | null = null
  for (const d of page.docs) {
    if (Date.now() >= deadline) break
    last = d.id
    const state = await ensureEventCancellationProtection(d.id).catch(() => 'running' as const)
    if (state === 'running') { discovered++; await runOne(d.id) }
  }
  await discoveryCursor().set({ cursor: page.size < max && (last === null || last === page.docs[page.docs.length - 1]?.id) ? null : last, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
  return { resumed, completed, discovered, stillRunning }
}
