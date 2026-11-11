// S-02 — a refund processed at the gateway BEFORE its payment was settled into a registration.
//
// The refund webhook can arrive while the payment intent still records no paymentId (the browser verify /
// payment.captured settlement has not run yet). The refund is recorded (registrationRefunds, unlinked) — but a
// later settlement used to find no refund evidence anywhere it looked and created a confirmed, credited
// registration for money already returned to the attendee.
//
//   recordPreSettlementRefund — the refund webhook stamps the refund on the INTENT itself
//     (`preSettlementRefunds.{refundId}`), in a transaction that reads and writes the intent. Settlement reads and
//     writes the same intent in its own transaction, so the two serialize: the refund either commits first (the
//     settlement then sees it and parks the payment) or finds the intent already settled ('settled_meanwhile' — the
//     caller answers non-2xx and the redelivery takes the normal post-settlement refund path). A replay changes nothing.
//   preSettlementRefundEvidence — PURE: is it unsafe to settle this payment? Any non-failed refund evidence —
//     stamped on the intent, recorded on the intent's refund fields, or a registrationRefunds record for the
//     payment — is unsafe, whatever its amount (full, partial, contradictory or uncertain). A refund recorded
//     FAILED is not evidence.
//
// S-02b — a refund CREATED at the gateway (refund.created, usually `pending`) before settlement. Its outcome is not
// known yet, so the payment is neither settled (the refund may complete) nor parked (it may fail):
//   • the stamp carries the refund's status; it only moves pending → processed or pending → failed. Processed is
//     never downgraded; a contradiction (failed → processed, processed → failed, or the same refund id reported for
//     another payment / amount) is kept on the entry (`conflicts`, `conflict: true`) and the entry counts as unsafe
//     — a Super Admin reviews it. A late `refund.created` after the outcome changes nothing;
//   • evidence that is ONLY pending stamps ⇒ decision 'defer': settlement writes nothing and DEFERS
//     (`refund_pending_at_gateway`), recorded as a stranded capture for the sweep / late pass. Processed, conflicting
//     or any other refund evidence ⇒ 'hold' (S-02, unchanged);
//   • reconcilePendingPreSettlementRefunds — the fallback when the outcome webhook never arrives: the gateway's own
//     refund list for the payment (Razorpay fetchMultipleRefund — a READ, the call reconcilePaymentRefunds makes),
//     accepted only whole, settles a pending stamp only for a refund listed ONCE with the SAME id, payment, amount and
//     currency; an ambiguous or contradicting list changes nothing and leaves a diagnostic on the stamp;
//   • a stamp that becomes failed (webhook) with nothing else outstanding REOPENS the payment's reconciliation case (in the
//     same transaction) — even one the late pass escalated to review — so a payment whose refund failed is settled
//     on the next pass instead of staying stranded.
//
// Nothing here refunds, credits or grants anything.

import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { RECONCILIATION_CASES } from '@/lib/payments/reconciliationCases'
import { captureFinancialError } from '@/lib/monitoring/sentry'

export const REFUNDED_BEFORE_SETTLEMENT = 'refunded_before_settlement'
/** S-02b — the settlement deferral reason while a pre-settlement refund's outcome is unknown. */
export const REFUND_PENDING_AT_GATEWAY = 'refund_pending_at_gateway'

export type PreSettlementRefundStatus = 'pending' | 'processed' | 'failed'
const STATUSES: ReadonlySet<string> = new Set(['pending', 'processed', 'failed'])

export interface PreSettlementRefundEntry {
  paymentId: string
  amountPaise: number
  currency: string | null
  status: string
  source: 'webhook' | 'reconciliation'
  /** S-02b — evidence that contradicts this entry; the entry then always counts as unsafe (review). */
  conflict?: boolean
  conflicts?: Array<{ paymentId: string; amountPaise: number; status: string; source: string; at: Timestamp }>
  transitions?: Array<{ from: string; to: string; source: string; at: Timestamp }>
  /** S-02b — why the gateway's refund list could not settle this pending stamp (status untouched); for review. */
  reconciliationDiagnostic?: { reason: string; source: 'reconciliation'; at: Timestamp }
}

/** Razorpay refund ids are `rfnd_[A-Za-z0-9]+`; anything else is never used as a map key. */
const REFUND_ID_RE = /^[A-Za-z0-9_]{1,64}$/

export type RecordPreSettlementRefundResult =
  | 'recorded' | 'transitioned' | 'already' | 'conflict' | 'settled_meanwhile' | 'no_intent' | 'unusable'

/** An entry that still blocks settlement outright (S-02 hold) or until its outcome is known (S-02b defer). */
const entryState = (v: unknown): 'clear' | 'pending' | 'unsafe' => {
  const e = v as { status?: unknown; conflict?: unknown } | null
  if (e?.conflict === true) return 'unsafe'
  if (e?.status === 'failed') return 'clear'
  if (e?.status === 'pending') return 'pending'
  return 'unsafe'
}

export async function recordPreSettlementRefund(input: {
  orderId: string; refundId: string; paymentId: string; amountPaise: number; currency: string | null; status: string
  source?: 'webhook' | 'reconciliation'
}): Promise<RecordPreSettlementRefundResult> {
  if (!REFUND_ID_RE.test(input.refundId) || !input.paymentId || !(input.amountPaise > 0) || !STATUSES.has(input.status)) return 'unusable'
  const source = input.source ?? 'webhook'
  const ref = adminDb.collection('paymentIntents').doc(input.orderId)
  const caseRef = adminDb.collection(RECONCILIATION_CASES).doc(input.orderId)
  return adminDb.runTransaction(async txn => {
    // reads first: the intent, and (only for a failure, which may clear the last pending stamp) the payment's case
    const snap = await txn.get(ref)
    const caseSnap = input.status === 'failed' && source === 'webhook' ? await txn.get(caseRef) : null
    if (!snap.exists) return 'no_intent' as const
    const paymentId = snap.get('paymentId')
    if (typeof paymentId === 'string' && paymentId) return 'settled_meanwhile' as const
    const all = (snap.get('preSettlementRefunds') as Record<string, PreSettlementRefundEntry> | undefined) ?? {}
    const existing = all[input.refundId]
    const field = (k: string) => new FieldPath('preSettlementRefunds', input.refundId, k)
    const now = Timestamp.now()

    if (existing === undefined) {
      const entry: PreSettlementRefundEntry & { recordedAt: FieldValue } = {
        paymentId: input.paymentId, amountPaise: input.amountPaise, currency: input.currency, status: input.status,
        source, recordedAt: FieldValue.serverTimestamp(),
      }
      txn.update(ref, new FieldPath('preSettlementRefunds', input.refundId), entry, 'updatedAt', FieldValue.serverTimestamp())
      return 'recorded' as const
    }

    const conflict = () => {
      txn.update(ref,
        field('conflict'), true,
        field('conflicts'), FieldValue.arrayUnion({ paymentId: input.paymentId, amountPaise: input.amountPaise, status: input.status, source, at: now }),
        'updatedAt', FieldValue.serverTimestamp())
      return 'conflict' as const
    }
    // the same refund id for another payment or amount: never merged — kept for review
    if (existing.paymentId !== input.paymentId || existing.amountPaise !== input.amountPaise) return conflict()
    if (existing.status === input.status) return 'already' as const
    // a late refund.created (or a stale reconciliation read) after the outcome is known: nothing changes
    if (input.status === 'pending') return 'already' as const
    // never downgraded: processed stays processed; a failure reported after it is a contradiction
    if (existing.status === 'processed') return conflict()
    // a processed refund reported after a failure: unsafe (processed), and the contradiction is kept
    const contradicts = existing.status === 'failed'
    const more: unknown[] = [field('transitions'), FieldValue.arrayUnion({ from: existing.status, to: input.status, source, at: now })]
    if (contradicts) more.push(field('conflict'), true,
      field('conflicts'), FieldValue.arrayUnion({ paymentId: input.paymentId, amountPaise: input.amountPaise, status: input.status, source, at: now }))
    txn.update(ref, field('status'), input.status, ...more, 'updatedAt', FieldValue.serverTimestamp())

    // pending → failed (webhook) with nothing else outstanding on the intent: the payment's reconciliation case (if any)
    // is reopened — due now — so the next sweep / late pass settles it, even after the late pass escalated it to review.
    // A failure read from the refund list needs no reopen: that read runs inside a settlement, which re-runs at once
    // (and reopening would supersede the very pass that is settling the payment).
    if (input.status === 'failed' && caseSnap?.exists && caseSnap.get('strandedAt')) {
      const remaining = Object.entries(all).filter(([id]) => id !== input.refundId).map(([, v]) => entryState(v))
      const cs = caseSnap.get('strandedState')
      if (remaining.every(s => s === 'clear') && caseSnap.get('status') !== 'resolved' && cs !== 'resolved' && cs !== 'held') {
        txn.set(caseRef, {
          status: 'actionable', reason: 'deferred:refund_failed_at_gateway',
          strandedState: 'open', strandedNextCheckAt: FieldValue.serverTimestamp(), strandedChecks: 0,
          strandedReviewReason: FieldValue.delete(), strandedClosedAt: FieldValue.delete(),
          strandedReopenedAt: FieldValue.serverTimestamp(), strandedReopenReason: `refund_failed:${input.refundId}`,
          lastCheckedAt: FieldValue.serverTimestamp(),
        }, { merge: true })
      }
    }
    return 'transitioned' as const
  })
}

/**
 * PURE — the refund evidence that makes settling `paymentId` unsafe. `refundRecords` are the registrationRefunds
 * documents for the payment (read in the settlement transaction). Returns the refund ids found (sorted) when unsafe,
 * and the decision: 'defer' when the ONLY evidence is pending stamps (S-02b), otherwise 'hold' (S-02).
 */
export function preSettlementRefundEvidence(input: {
  intent: Record<string, unknown>
  refundRecords: Array<{ id: string; status?: unknown; gatewayPaymentId?: unknown }>
}): { unsafe: false } | { unsafe: true; decision: 'hold' | 'defer'; refundIds: string[]; sources: string[] } {
  const ids = new Set<string>()
  const sources = new Set<string>()
  let hold = false
  const stamped = input.intent.preSettlementRefunds
  if (stamped && typeof stamped === 'object') {
    for (const [id, v] of Object.entries(stamped as Record<string, unknown>)) {
      const s = entryState(v)
      if (s === 'clear') continue
      ids.add(id)
      if (s === 'pending') sources.add('intent_pre_settlement_pending')
      else { sources.add('intent_pre_settlement'); hold = true }
    }
  }
  // The intent's own refund fields (written by the post-settlement paths) — on an unsettled intent any of them is
  // already a contradiction, so it counts unless it is explicitly a failed refund.
  const rs = input.intent.refundStatus
  if (rs !== undefined && rs !== null && rs !== 'failed') { hold = true; sources.add('intent_refund_status'); if (typeof input.intent.refundId === 'string') ids.add(input.intent.refundId) }
  const gr = input.intent.gatewayRefundsPaise
  if (gr && typeof gr === 'object' && Object.keys(gr as object).length) { hold = true; for (const id of Object.keys(gr as object)) ids.add(id); sources.add('intent_gateway_refunds') }
  for (const r of input.refundRecords) {
    if (r.status === 'failed') continue
    hold = true; ids.add(r.id); sources.add('registration_refund_record')
  }
  return sources.size
    ? { unsafe: true, decision: hold ? 'hold' : 'defer', refundIds: [...ids].sort(), sources: [...sources].sort() }
    : { unsafe: false }
}

/** PURE — the intent's pending stamps (refund id → entry), conflicts excluded (those are never "pending"). */
export function pendingPreSettlementRefunds(intent: Record<string, unknown>): Array<[string, PreSettlementRefundEntry]> {
  const stamped = intent.preSettlementRefunds
  if (!stamped || typeof stamped !== 'object') return []
  return Object.entries(stamped as Record<string, PreSettlementRefundEntry>).filter(([, v]) => entryState(v) === 'pending')
}

export interface PendingRefundReconcileResult { pending: number; transitioned: number; unknown: number; diagnostics: number }

/**
 * Why a refund-list read could NOT settle a pending stamp. Kept on the stamp (`reconciliationDiagnostic`) for review —
 * it never changes the stamp's status: the stamp stays pending, so settlement keeps deferring.
 *   • malformed_response   — not a list, or an entry without a usable id / integer amount / payment id / currency /
 *                            known status: the whole response is rejected (one bad entry makes every entry suspect);
 *   • duplicate_refund_id  — the same refund id listed more than once: never "the first match";
 *   • identity_mismatch    — an entry names another payment, or this refund is listed for another amount;
 *   • currency_mismatch    — this refund is listed in a currency other than the payment's (or the stamp's).
 */
export type RefundListDiagnostic = 'malformed_response' | 'duplicate_refund_id' | 'identity_mismatch' | 'currency_mismatch'

const LIST_STATUSES: ReadonlySet<string> = new Set(['pending', 'processed', 'failed'])

/** PURE — the gateway's refund list for ONE payment, accepted only whole: every entry well-formed, for that payment, ids unique. */
export function validateRefundList(paymentId: string, res: unknown):
  { ok: true; byId: Map<string, { amount: number; currency: string; status: string }> } | { ok: false; diagnostic: RefundListDiagnostic } {
  const items = (res as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return { ok: false, diagnostic: 'malformed_response' }
  const byId = new Map<string, { amount: number; currency: string; status: string }>()
  for (const raw of items) {
    const i = raw as Record<string, unknown> | null
    if (!i || typeof i !== 'object' || typeof i.id !== 'string' || !i.id || typeof i.amount !== 'number' || !Number.isInteger(i.amount)
      || i.amount <= 0 || typeof i.payment_id !== 'string' || !i.payment_id || typeof i.currency !== 'string' || !i.currency
      || typeof i.status !== 'string' || !LIST_STATUSES.has(i.status)) return { ok: false, diagnostic: 'malformed_response' }
    if (i.payment_id !== paymentId) return { ok: false, diagnostic: 'identity_mismatch' }
    if (byId.has(i.id)) return { ok: false, diagnostic: 'duplicate_refund_id' }
    byId.set(i.id, { amount: i.amount, currency: i.currency, status: i.status })
  }
  return { ok: true, byId }
}

/** Records why the refund list could not settle this pending stamp (status untouched); once per reason. Never throws. */
async function recordRefundListDiagnostic(orderId: string, refundId: string, reason: RefundListDiagnostic): Promise<boolean> {
  const ref = adminDb.collection('paymentIntents').doc(orderId)
  try {
    return await adminDb.runTransaction(async txn => {
      const snap = await txn.get(ref)
      if (!snap.exists) return false
      const paymentId = snap.get('paymentId')
      if (typeof paymentId === 'string' && paymentId) return false
      const e = (snap.get('preSettlementRefunds') as Record<string, PreSettlementRefundEntry> | undefined)?.[refundId]
      if (!e || entryState(e) !== 'pending' || e.reconciliationDiagnostic?.reason === reason) return false
      txn.update(ref, new FieldPath('preSettlementRefunds', refundId, 'reconciliationDiagnostic'),
        { reason, source: 'reconciliation', at: Timestamp.now() }, 'updatedAt', FieldValue.serverTimestamp())
      return true
    })
  } catch { return false }
}

/**
 * S-02b fallback — settles the intent's PENDING stamps from the gateway's refund list (Razorpay
 * payments.fetchMultipleRefund — a READ; never a refund call), so a lost / unsubscribed refund.failed or
 * refund.processed webhook cannot strand the payment. The list is accepted only whole (validateRefundList), and a
 * stamp changes only when its refund is listed exactly once with the SAME id, payment, amount and currency (the
 * payment's, and the stamp's when it recorded one) and a processed / failed status. A failed lookup, a refund not
 * listed or still pending changes nothing; an ambiguous or contradicting response changes nothing either and leaves a
 * diagnostic on the stamp (and an alert). Every change goes through recordPreSettlementRefund (same transaction rules:
 * never a downgrade, contradictions kept). Never throws.
 */
export async function reconcilePendingPreSettlementRefunds(orderId: string): Promise<PendingRefundReconcileResult> {
  const out: PendingRefundReconcileResult = { pending: 0, transitioned: 0, unknown: 0, diagnostics: 0 }
  let pending: Array<[string, PreSettlementRefundEntry]>
  let paymentCurrency: string
  try {
    const snap = await adminDb.collection('paymentIntents').doc(orderId).get()
    const data = snap.exists ? (snap.data() ?? {}) : {}
    pending = snap.exists ? pendingPreSettlementRefunds(data) : []
    paymentCurrency = typeof data.currency === 'string' && data.currency ? data.currency : 'INR'
  } catch { return out }
  out.pending = pending.length
  if (!pending.length) return out
  const lists = new Map<string, ReturnType<typeof validateRefundList> | null>()     // null ⇒ the lookup itself failed
  let razorpay: { payments: { fetchMultipleRefund: (id: string) => Promise<unknown> } } | null = null
  const diagnose = async (refundId: string, reason: RefundListDiagnostic) => {
    out.unknown++
    if (await recordRefundListDiagnostic(orderId, refundId, reason)) {
      out.diagnostics++
      captureFinancialError(new Error(`pre-settlement refund list unusable: ${reason}`), {
        scope: 'preSettlementRefund.refund_list_diagnostic', detail: 'pending stamp left unchanged — settlement keeps deferring; review',
        orderId, refundId, reason })
    }
  }
  for (const [refundId, e] of pending) {
    if (!lists.has(e.paymentId)) {
      let v: ReturnType<typeof validateRefundList> | null = null
      try {
        razorpay ??= (await import('@/lib/razorpay/client')).razorpay as unknown as typeof razorpay
        v = validateRefundList(e.paymentId, await razorpay!.payments.fetchMultipleRefund(e.paymentId))
      } catch { v = null }
      lists.set(e.paymentId, v)
    }
    const v = lists.get(e.paymentId)
    if (!v) { out.unknown++; continue }                                        // lookup failed: transient, no diagnostic
    if (!v.ok) { await diagnose(refundId, v.diagnostic); continue }
    const item = v.byId.get(refundId)
    if (!item) { out.unknown++; continue }                                     // not listed (e.g. beyond the page): unknown
    if (item.amount !== e.amountPaise) { await diagnose(refundId, 'identity_mismatch'); continue }
    if (item.currency !== paymentCurrency || (e.currency != null && e.currency !== paymentCurrency)) { await diagnose(refundId, 'currency_mismatch'); continue }
    if (item.status !== 'processed' && item.status !== 'failed') { out.unknown++; continue }   // still pending
    try {
      const r = await recordPreSettlementRefund({ orderId, refundId, paymentId: e.paymentId, amountPaise: e.amountPaise,
        currency: e.currency, status: item.status, source: 'reconciliation' })
      if (r === 'transitioned' || r === 'conflict') out.transitioned++
      else out.unknown++
    } catch { out.unknown++ }
  }
  return out
}
