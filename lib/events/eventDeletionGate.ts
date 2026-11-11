// F-01 follow-up · the event-deletion GATE: one document per event slug that every registration-money
// transaction reads and permanent deletion writes. Server-only.
//
// ═══ WHY A DOCUMENT AND NOT A CHECK ═════════════════════════════════════════════════════════════
// A query-based pre-check (eventDeletionFinancialGuard.ts) cannot stop a settlement that commits after it
// ran. Firestore serializes transactions on the DOCUMENTS they read and write, so the gate is a document:
//   • `eventDeletionGates/{eventSlug}` — the slug is the key the settlement transaction (`events/{slug}`) and
//     the registration ledger row (`entityId`) already carry, so every path can name it without another read;
//   • it OUTLIVES the event (it is not in the deletion manifest): a credit replayed after `events/{slug}` is
//     gone still finds it.
//
// ═══ WHO READS IT, INSIDE THEIR OWN TRANSACTION, BEFORE ANY WRITE ═══════════════════════════════
//   settleCapturedRegistration — refuses a NEW registration while the gate is 'in_progress' (the captured
//     payment is parked as a settlement hold for Super Admin review; never refunded automatically).
//   recordPlatformTransactionAndCredit — for a registration settlement row, refuses the credit when the
//     gate is 'in_progress' or 'completed' AND the registration no longer exists (it was deleted by this
//     deletion). The caller records a pending registrationFinancialReconciliation (durable, retried, a
//     deletion blocker). A credit whose registration still exists proceeds: it serializes with the
//     verified page delete below through the registration document itself.
//   applyLifecycleTransition('restore') — an event being deleted cannot be restored.
//
// ═══ WHO WRITES IT ═════════════════════════════════════════════════════════════════════════════
//   openDeletionGate        — 'in_progress' (a resume keeps the original; never re-opened for another event)
//   abandonUnstartedDeletionGate — 'aborted', ONLY while nothing was destroyed (destructionStartedAt unset)
//   markDeletionDestructionStarted — destructionStartedAt; from then on the gate never closes except by
//   completeDeletionAnchors — the draft + `events/{slug}` deleted and the gate 'completed', in ONE transaction
// deleteVerifiedRegistrationPage reads it in its own transaction and deletes nothing unless it is still ours.
//
// A slug can be reused by a later event after a completed deletion: the new event's settlements are not
// refused ('completed' ≠ 'in_progress'), and its credits are not refused (their registrations exist).

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb }    from '@/lib/firebase/admin'
import { resolveRegistrationOrderId } from '@/lib/registrations/paymentIdentifiers'
import { paidRejectionBlock } from '@/lib/registrations/paidRejection'
import type { DeletionFinancialBlockCode } from '@/lib/events/eventDeletionFinancialGuard'
// F-01 follow-up — the refund-ledger reversal queue and its unfinished states: ONE definition, shared with the advisory
// pre-check (eventDeletionFinancialGuard.ts), so the two can never disagree.
import { REFUND_REVERSAL_QUEUE, UNFINISHED_REVERSAL } from '@/lib/events/eventDeletionFinancialGuard'

export const EVENT_DELETION_GATES = 'eventDeletionGates'

/** The settlement refusal code (parked for review like every other post-capture refusal). */
export const EVENT_DELETION_IN_PROGRESS = 'EVENT_DELETION_IN_PROGRESS'

export type DeletionGateState = 'in_progress' | 'completed'

export interface DeletionGateTarget { eventSlug: string; eventId: string; organizerUid: string }

/** A gate id is a slug: never a path. An unusable id has no gate (and is never written). */
export function deletionGateRef(eventSlug: unknown): FirebaseFirestore.DocumentReference | null {
  return typeof eventSlug === 'string' && eventSlug.length > 0 && !eventSlug.includes('/')
    ? adminDb.collection(EVENT_DELETION_GATES).doc(eventSlug) : null
}

/**
 * The effective state of a gate document. Absent or 'aborted' ⇒ no gate. Anything else that is not exactly
 * 'completed' — including an unrecognised value — is treated as 'in_progress' (fail closed).
 */
export function deletionGateState(data: Record<string, unknown> | null | undefined): DeletionGateState | null {
  if (!data) return null
  if (data.state === 'aborted') return null
  return data.state === 'completed' ? 'completed' : 'in_progress'
}

/** Settlement: no new registration while a deletion is in progress. */
export function settlementRefusedByDeletionGate(data: Record<string, unknown> | null | undefined): boolean {
  return deletionGateState(data) === 'in_progress'
}

/** Credit: a registration settlement whose registration a deletion removed is never credited. */
export function creditRefusedByDeletionGate(
  data: Record<string, unknown> | null | undefined, registrationExists: boolean,
): boolean {
  return !registrationExists && deletionGateState(data) !== null
}

/** The error the settlement transaction throws when the gate refuses it (mapped to a settlement hold). */
export class EventDeletionInProgressError extends Error {
  readonly reason = EVENT_DELETION_IN_PROGRESS
  constructor() { super(EVENT_DELETION_IN_PROGRESS); this.name = 'EventDeletionInProgressError' }
}

/** The error a refused credit throws (every caller records a pending reconciliation for it). */
export class EventDeletionCreditRefusedError extends Error {
  constructor(public readonly eventSlug: string, public readonly registrationId: string) {
    super(`event_deletion_gate: registration ${registrationId} of event ${eventSlug} was removed by its event's deletion; credit refused`)
    this.name = 'EventDeletionCreditRefusedError'
  }
}

/**
 * Does this registration carry captured gateway money that must have its ledger row before it may be deleted?
 * A positive amount, a gateway order AND payment id, and not fully refunded (a credit for a refunded
 * registration is skipped by F-02, so no row is owed). Free, walk-in and offline registrations owe none.
 */
export function registrationRequiresLedger(reg: Record<string, unknown> | null | undefined): boolean {
  if (!reg) return false
  const amount = reg.amount
  return typeof amount === 'number' && amount > 0
    && resolveRegistrationOrderId(reg) !== null
    && typeof reg.paymentId === 'string' && reg.paymentId.length > 0
    && reg.paymentStatus !== 'refunded'
}

function ownedBy(data: Record<string, unknown> | undefined, t: DeletionGateTarget): boolean {
  return !!data && data.eventId === t.eventId && data.organizerUid === t.organizerUid && data.eventSlug === t.eventSlug
}

export type OpenGateResult =
  | { ok: true; resumed: boolean; destructionStarted: boolean }
  | { ok: false; code: 'DELETION_GATE_CONFLICT' | 'ALREADY_DELETED' }

/** Opens (or resumes) the gate. Committed BEFORE any post-gate check reads and before anything is deleted. */
export async function openDeletionGate(t: DeletionGateTarget): Promise<OpenGateResult> {
  const ref = deletionGateRef(t.eventSlug)
  if (!ref) return { ok: false, code: 'DELETION_GATE_CONFLICT' }
  return adminDb.runTransaction(async tx => {
    const [snap, eventSnap] = await Promise.all([tx.get(ref), tx.get(adminDb.doc(`events/${t.eventSlug}`))])
    const data = snap.data()
    // A concurrent request already completed THIS deletion: never re-open a gate on a slug whose event is gone
    // (a stale open gate would refuse a later event that reuses the slug).
    if (deletionGateState(data) === 'completed' && !eventSnap.exists && ownedBy(data, t)) {
      return { ok: false as const, code: 'ALREADY_DELETED' as const }
    }
    if (deletionGateState(data) === 'in_progress') {
      // A resume: the same event's deletion, never another event's gate taken over.
      if (!ownedBy(data, t)) return { ok: false as const, code: 'DELETION_GATE_CONFLICT' as const }
      tx.update(ref, { attempts: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() })
      return { ok: true as const, resumed: true, destructionStarted: !!data?.destructionStartedAt }
    }
    tx.set(ref, {
      eventSlug: t.eventSlug, eventId: t.eventId, organizerUid: t.organizerUid, state: 'in_progress',
      attempts: 1, openedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    })
    return { ok: true as const, resumed: false, destructionStarted: false }
  })
}

/**
 * F-01 follow-up — what a RESTORE of this event may do with its slug's deletion gate (PURE). Every state explicit:
 *   • no gate, or 'aborted'                                  → allow
 *   • 'completed' of ANOTHER event (the slug was reused)     → allow (a completed gate never refuses new activity)
 *   • 'completed' of THIS event                              → refuse (it was destroyed)
 *   • 'in_progress' of THIS event, destruction NOT started   → abort it (nothing was destroyed), then allow
 *   • 'in_progress' of THIS event, destruction started       → refuse
 *   • 'in_progress' of another event, or unreadable/unknown  → refuse (fail closed)
 * The restore applies 'abort_unstarted' in its own transaction, which reads the gate: a concurrent
 * markDeletionDestructionStarted (which requires 'in_progress') either commits first (then this reads it started
 * and refuses) or finds the gate aborted and destroys nothing.
 */
export type RestoreGateDecision = 'allow' | 'abort_unstarted' | 'refuse_started' | 'refuse_completed' | 'refuse_foreign' | 'refuse_unreadable'
export function restoreGateDecision(data: Record<string, unknown> | undefined | null, t: DeletionGateTarget): RestoreGateDecision {
  if (data === undefined) return 'allow'
  if (!data || typeof data !== 'object') return 'refuse_unreadable'
  const state = data.state
  if (state === 'aborted') return 'allow'
  if (state === 'completed') return ownedBy(data, t) ? 'refuse_completed' : 'allow'
  if (state === 'in_progress') {
    if (!ownedBy(data, t)) return 'refuse_foreign'
    return data.destructionStartedAt ? 'refuse_started' : 'abort_unstarted'
  }
  return 'refuse_unreadable'
}

/** Closes a gate under which NOTHING was destroyed (a post-gate check refused). False when it must stay. */
export async function abandonUnstartedDeletionGate(t: DeletionGateTarget): Promise<boolean> {
  const ref = deletionGateRef(t.eventSlug)
  if (!ref) return false
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    const data = snap.data()
    if (deletionGateState(data) !== 'in_progress' || !ownedBy(data, t) || data?.destructionStartedAt) return false
    tx.update(ref, { state: 'aborted', abortedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() })
    return true
  })
}

/** Records that destruction may begin. False ⇒ the gate is no longer ours (closed meanwhile): delete nothing. */
export async function markDeletionDestructionStarted(t: DeletionGateTarget): Promise<boolean> {
  const ref = deletionGateRef(t.eventSlug)
  if (!ref) return false
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    const data = snap.data()
    if (deletionGateState(data) !== 'in_progress' || !ownedBy(data, t)) return false
    if (!data?.destructionStartedAt) {
      tx.update(ref, { destructionStartedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() })
    }
    return true
  })
}

/**
 * Is THIS deletion's gate open and marked destruction-started? The precondition of runEventDeletion (nothing is
 * deleted without it). A plain read: every destructive transaction after it re-verifies the gate itself.
 */
export async function deletionGateHeld(t: DeletionGateTarget): Promise<boolean> {
  const ref = deletionGateRef(t.eventSlug)
  if (!ref) return false
  const data = (await ref.get()).data()
  return deletionGateState(data) === 'in_progress' && ownedBy(data, t) && !!data?.destructionStartedAt
}

export class DeletionGateLostError extends Error {
  constructor(eventSlug: string) {
    super(`event_deletion_gate: the deletion gate of ${eventSlug} is not open for this deletion`)
    this.name = 'DeletionGateLostError'
  }
}

/** Registrations per verified page: each page is ONE transaction (up to 2 reads + 1 delete per registration). */
export const VERIFIED_REGISTRATION_PAGE = 150

/** Why one registration may not be deleted yet — the deletion financial guard's own conditions. */
export type RegistrationDeletionBlock = Extract<DeletionFinancialBlockCode,
  'PAID_REGISTRATIONS_AWAITING_APPROVAL' | 'UNRELEASED_REGISTRATION_SETTLEMENTS' | 'PENDING_REGISTRATION_CREDITS' | 'REFUND_IN_PROGRESS'>


/** Could this registration have a ledger row (a gateway order on a positive amount)? Only those are read. */
function mayHaveLedger(reg: Record<string, unknown>): boolean {
  return typeof reg.amount === 'number' && reg.amount > 0 && resolveRegistrationOrderId(reg) !== null
}

/**
 * The per-registration form of the guard (PURE): a refund in flight (F-01 follow-up — whatever the registration's
 * status: a refund claim, `refund_pending`, or its ledger reversal still queued); a paid registration awaiting
 * approval; a ledger row that is still completed + unreleased (pending or held — refund review, approval,
 * integrity, anything); or a registration that owes a ledger row and has none yet (its credit is still being
 * applied). Null ⇒ deletable. Deleting a registration mid-refund would leave the processed refund with no
 * registration to finish against, and its ledger reversal un-run.
 */
export function registrationDeletionBlock(
  reg: Record<string, unknown>,
  ledger: { exists: boolean; status?: unknown; releaseStatus?: unknown } | null,
  reversal: { exists: boolean; status?: unknown } | null = null,
): RegistrationDeletionBlock | null {
  if (reg.status === 'pending' && paidRejectionBlock(reg) !== null) return 'PAID_REGISTRATIONS_AWAITING_APPROVAL'
  // a refund claim is in flight until the registration is refunded (the gateway path keeps the claim as history)
  if (reg.paymentStatus === 'refund_pending' || (reg.refundClaim !== undefined && reg.refundClaim !== null && reg.paymentStatus !== 'refunded')) return 'REFUND_IN_PROGRESS'
  if (reversal?.exists && UNFINISHED_REVERSAL.has(String(reversal.status))) return 'REFUND_IN_PROGRESS'
  if (ledger?.exists) {
    return ledger.status === 'completed' && (ledger.releaseStatus === 'pending' || ledger.releaseStatus === 'held')
      ? 'UNRELEASED_REGISTRATION_SETTLEMENTS' : null
  }
  return registrationRequiresLedger(reg) ? 'PENDING_REGISTRATION_CREDITS' : null
}

export type VerifiedPageResult =
  | { done: true }
  | { done: false; deleted: number }
  | { done: false; blocked: Array<{ code: RegistrationDeletionBlock; count: number }> }

/**
 * Deletes ONE page of the event's registrations — but only inside a transaction that re-reads the gate, every
 * registration on the page and the ledger row of each one that could have one. If ANY registration on the page
 * is blocked (registrationDeletionBlock), NOTHING on the page is deleted and the blockers are returned: its
 * money is still recoverable in-app, because the registration still exists. A credit for the same registration
 * reads that registration and writes that ledger row (approveRegistration and the release job likewise read or
 * write them), while this reads both and deletes the registration: the transactions conflict on those
 * documents, so this sees either the state before the other commits (and decides on it) or the state after.
 */
export async function deleteVerifiedRegistrationPage(
  t: DeletionGateTarget, limitN = VERIFIED_REGISTRATION_PAGE,
): Promise<VerifiedPageResult> {
  const gate = deletionGateRef(t.eventSlug)
  if (!gate) throw new DeletionGateLostError(t.eventSlug)
  const listed = await adminDb.collection('registrations').where('eventSlug', '==', t.eventSlug).limit(limitN).get()
  if (listed.empty) return { done: true }
  const refs = listed.docs.map(d => d.ref)
  return adminDb.runTransaction(async tx => {
    const gateSnap = await tx.get(gate)
    if (deletionGateState(gateSnap.data()) !== 'in_progress' || !ownedBy(gateSnap.data(), t)) throw new DeletionGateLostError(t.eventSlug)
    const regs = await tx.getAll(...refs)
    // Only what is still this event's registration (a re-read: the listing is outside the transaction).
    const present = regs.filter(s => s.exists && s.get('eventSlug') === t.eventSlug)
    const candidates = present.filter(s => mayHaveLedger(s.data() ?? {}))
    const ledgers = candidates.length
      ? await tx.getAll(...candidates.map(s => adminDb.collection('platformTransactions').doc(`ptx_${s.id}`)))
      : []
    // F-01 follow-up — and the queued ledger reversal of each (a processed refund whose reversal is not done yet)
    const reversals = candidates.length
      ? await tx.getAll(...candidates.map(s => adminDb.collection(REFUND_REVERSAL_QUEUE).doc(s.id)))
      : []
    const ledgerOf = new Map(candidates.map((s, i) => [s.id, ledgers[i]]))
    const reversalOf = new Map(candidates.map((s, i) => [s.id, reversals[i]]))
    const counts = new Map<RegistrationDeletionBlock, number>()
    for (const s of present) {
      const l = ledgerOf.get(s.id)
      const r = reversalOf.get(s.id)
      const why = registrationDeletionBlock(s.data() ?? {},
        l ? { exists: l.exists, status: l.get('status'), releaseStatus: l.get('releaseStatus') } : null,
        r ? { exists: r.exists, status: r.get('status') } : null)
      if (why) counts.set(why, (counts.get(why) ?? 0) + 1)
    }
    if (counts.size) return { done: false as const, blocked: [...counts].map(([code, count]) => ({ code, count })) }
    for (const s of present) tx.delete(s.ref)
    return { done: false as const, deleted: present.length }
  })
}

/** The anchors, last: the draft, `events/{slug}` and the gate's completion — one transaction. */
export async function completeDeletionAnchors(t: DeletionGateTarget): Promise<void> {
  const gate = deletionGateRef(t.eventSlug)
  if (!gate) throw new DeletionGateLostError(t.eventSlug)
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(gate)
    if (deletionGateState(snap.data()) !== 'in_progress' || !ownedBy(snap.data(), t)) throw new DeletionGateLostError(t.eventSlug)
    tx.delete(adminDb.doc(`users/${t.organizerUid}/eventDrafts/${t.eventId}`))
    tx.delete(adminDb.doc(`events/${t.eventSlug}`))
    tx.update(gate, { state: 'completed', completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() })
  })
}
