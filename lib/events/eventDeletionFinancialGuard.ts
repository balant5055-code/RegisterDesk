// F-01 follow-up · the FINANCIAL gate of permanent event deletion. Server-only, READ-ONLY.
//
// Event deletion keeps every ledger row (RETAINED_COLLECTIONS) but deletes the event's registrations. Deleting
// while money is still unsettled would strand it: a paid registration awaiting approval could never be approved
// or refunded in-app again, and a credit replayed later would find no registration. So deletion is refused while
// ANY of these exists for the event:
//   1. a paid registration awaiting manual approval     — registrations: eventSlug + organizerUid + status 'pending'
//      whose payment still stands (paidRejectionBlock ≠ null: paid / captured / refund in flight)
//   2. an unreleased registration settlement ledger row — platformTransactions: entityId (= the event slug the
//      registration ledger writes) + organizerUid + sourceType 'registration' + status 'completed' + releaseStatus
//      'pending' | 'held', confirmed by isRegistrationSettlementRow (sourceType alone is shared by reversal rows,
//      and entityId alone by a linked donation campaign's rows)
//   3. a deferred credit not yet applied                — registrationFinancialReconciliation: status 'pending' +
//      organizerUid + ledger.entityId (the record has no top-level event field)
// Equality filters only (served by single-field index merging; no composite index). Every read failure REFUSES
// (fail closed): a gate that cannot check must not let an irreversible deletion through.
//
// ═══ WHAT MAKES IT AUTHORITATIVE ════════════════════════════════════════════════════════════════
// These are queries, not locks. They are authoritative only because of the deletion GATE
// (lib/events/eventDeletionGate.ts): the route runs this check once as a cheap pre-check, then opens the gate and
// runs it AGAIN — after the gate committed, so no settlement can add a registration and no credit can be applied
// to a registration the deletion removes. Registrations are then deleted only through verified transactional
// pages (never one owing a ledger row it lacks), and the last run before the anchors (`beforeAnchor`) sees a set
// that can only have shrunk since: with no registrations left, nothing can create a new blocker.

import { adminDb } from '@/lib/firebase/admin'
import { paidRejectionBlock } from '@/lib/registrations/paidRejection'
import { isRegistrationSettlementRow } from '@/lib/settlements/approvalHold'

export type DeletionFinancialBlockCode =
  | 'PAID_REGISTRATIONS_AWAITING_APPROVAL'
  | 'UNRELEASED_REGISTRATION_SETTLEMENTS'
  | 'PENDING_REGISTRATION_CREDITS'
  /** F-01 follow-up — a refund of a registration is in flight (claimed, or its ledger reversal not yet done). */
  | 'REFUND_IN_PROGRESS'

export interface DeletionFinancialBlocker {
  code:    DeletionFinancialBlockCode
  /** Matching records found (at least this many when `capped`). */
  count:   number
  capped:  boolean
  message: string
}

export type DeletionFinancialCheck =
  | { ok: true }
  | { ok: false; status: 409; code: 'FINANCIAL_OBLIGATIONS_OPEN'; error: string; blockers: DeletionFinancialBlocker[] }
  | { ok: false; status: 503; code: 'FINANCIAL_CHECK_UNAVAILABLE'; error: string }

/** F-01 follow-up — the refund-ledger reversal queue (keyed by registration id) and its unfinished states. */
export const REFUND_REVERSAL_QUEUE = 'refundLedgerReconciliation'
export const UNFINISHED_REVERSAL = new Set(['pending', 'needs_review'])

/** Records read per condition; a full page that is not conclusive refuses (never assumed clear). */
const SCAN_CAP = 500

const MESSAGES: Record<DeletionFinancialBlockCode, string> = {
  PAID_REGISTRATIONS_AWAITING_APPROVAL: 'Paid registrations are still awaiting your approval. Approve them, or have them refunded and then reject them, before deleting this event.',
  UNRELEASED_REGISTRATION_SETTLEMENTS:  'Ticket payments for this event have not been settled yet (they are still pending release or on hold). The event can be deleted once they have been released to your balance or refunded.',
  PENDING_REGISTRATION_CREDITS:         'A ticket payment for this event is still being recorded in your balance. Try again later; contact RegisterDesk support if this persists.',
  REFUND_IN_PROGRESS:                   'A refund for a registration of this event is still being processed, or its accounting is awaiting reconciliation by RegisterDesk. The event can be deleted once that is complete; contact RegisterDesk support if this persists.',
}

const blocker = (code: DeletionFinancialBlockCode, count: number, capped: boolean): DeletionFinancialBlocker => ({ code, count, capped, message: MESSAGES[code] })

/** READ-ONLY — the open registration financial obligations that block deleting this event (empty ⇒ none). */
export async function findEventDeletionFinancialBlockers(t: { eventSlug: string; organizerUid: string }): Promise<DeletionFinancialBlocker[]> {
  const { eventSlug: slug, organizerUid: uid } = t
  const ptx = (releaseStatus: 'pending' | 'held') => adminDb.collection('platformTransactions')
    .where('entityId', '==', slug).where('organizerUid', '==', uid).where('sourceType', '==', 'registration')
    .where('status', '==', 'completed').where('releaseStatus', '==', releaseStatus)
    .limit(SCAN_CAP + 1).get()
  const [pendingRegs, unreleasedPending, unreleasedHeld, credits, refundingRegs] = await Promise.all([
    adminDb.collection('registrations')
      .where('eventSlug', '==', slug).where('organizerUid', '==', uid).where('status', '==', 'pending')
      .select('paymentStatus', 'amount').limit(SCAN_CAP + 1).get(),
    ptx('pending'),
    ptx('held'),
    adminDb.collection('registrationFinancialReconciliation')
      .where('status', '==', 'pending').where('organizerUid', '==', uid).where('ledger.entityId', '==', slug)
      .select('registrationId').limit(SCAN_CAP + 1).get(),
    // 4 — F-01 follow-up: a refund in flight, WHATEVER the registration's status (a confirmed registration on a
    // released settlement included). Equality-only. The verified page re-checks every registration in its own
    // transaction, together with its refund claim and its queued ledger reversal (eventDeletionGate.ts).
    adminDb.collection('registrations')
      .where('eventSlug', '==', slug).where('organizerUid', '==', uid).where('paymentStatus', '==', 'refund_pending')
      .select('paymentStatus').limit(SCAN_CAP + 1).get(),
  ])

  const out: DeletionFinancialBlocker[] = []
  // 1 — a capped page with no match among the read part is not proof of "none": refuse (count is then a lower bound)
  const paid = pendingRegs.docs.slice(0, SCAN_CAP).filter(d => paidRejectionBlock(d.data()) !== null).length
  if (paid > 0 || pendingRegs.size > SCAN_CAP) out.push(blocker('PAID_REGISTRATIONS_AWAITING_APPROVAL', paid, pendingRegs.size > SCAN_CAP))
  // 2 — every completed + unreleased row of this event that is a registration's own settlement transaction
  const rows = [...unreleasedPending.docs.slice(0, SCAN_CAP), ...unreleasedHeld.docs.slice(0, SCAN_CAP)]
  const settlements = rows.filter(d => isRegistrationSettlementRow(d.id, d.data())).length
  const rowsCapped = unreleasedPending.size > SCAN_CAP || unreleasedHeld.size > SCAN_CAP
  if (settlements > 0 || rowsCapped) out.push(blocker('UNRELEASED_REGISTRATION_SETTLEMENTS', settlements, rowsCapped))
  // 3 — a deferred credit the drain has not applied yet
  if (!credits.empty) out.push(blocker('PENDING_REGISTRATION_CREDITS', Math.min(credits.size, SCAN_CAP), credits.size > SCAN_CAP))
  // 4 — a refund in flight, or a processed refund whose ledger reversal is still queued / escalated — the SAME rule
  // the verified page applies in its transaction (eventDeletionGate.ts registrationDeletionBlock), checked here
  // BEFORE destruction starts so a deletion is refused up front instead of stopping half-way. A reversal is queued
  // only for a fully refunded registration, so the queue is read for exactly those (keyed by registration id).
  const refunded = await adminDb.collection('registrations')
    .where('eventSlug', '==', slug).where('organizerUid', '==', uid).where('paymentStatus', '==', 'refunded')
    .select('paymentStatus').limit(SCAN_CAP + 1).get()
  let queued = 0
  const refundedDocs = refunded.docs.slice(0, SCAN_CAP)
  for (let i = 0; i < refundedDocs.length; i += 100) {
    const snaps = await adminDb.getAll(...refundedDocs.slice(i, i + 100).map(d => adminDb.collection(REFUND_REVERSAL_QUEUE).doc(d.id)))
    queued += snaps.filter(s => s.exists && UNFINISHED_REVERSAL.has(String(s.get('status')))).length
  }
  const inFlight = Math.min(refundingRegs.size, SCAN_CAP) + queued
  const refundCapped = refundingRegs.size > SCAN_CAP || refunded.size > SCAN_CAP
  if (inFlight > 0 || refundCapped) out.push(blocker('REFUND_IN_PROGRESS', inFlight, refundCapped))
  return out
}

/** The refusal for blockers found elsewhere (the verified registration pages of eventDeletionGate.ts). */
export function deletionFinancialRefusal(found: Array<{ code: DeletionFinancialBlockCode; count: number }>): DeletionFinancialCheck & { ok: false; status: 409 } {
  const blockers = found.filter(f => f.count > 0).map(f => blocker(f.code, f.count, false))
  return {
    ok: false, status: 409, code: 'FINANCIAL_OBLIGATIONS_OPEN', blockers,
    error: `This event cannot be deleted yet. ${blockers.map(b => b.message).join(' ')}`,
  }
}

/** The gate as the deletion route answers it. Read failures refuse with 503 (fail closed). */
export async function checkEventDeletionFinancials(t: { eventSlug: string; organizerUid: string }): Promise<DeletionFinancialCheck> {
  let blockers: DeletionFinancialBlocker[]
  try {
    blockers = await findEventDeletionFinancialBlockers(t)
  } catch {
    return { ok: false, status: 503, code: 'FINANCIAL_CHECK_UNAVAILABLE',
      error: 'We could not confirm that this event has no unsettled payments, so nothing was deleted. Please try again shortly.' }
  }
  if (!blockers.length) return { ok: true }
  return {
    ok: false, status: 409, code: 'FINANCIAL_OBLIGATIONS_OPEN', blockers,
    error: `This event cannot be deleted yet. ${blockers.map(b => b.message).join(' ')}`,
  }
}
