// F1 follow-up · the PURE rules of the settlement refund-hold review (no Firestore, no network), shared by
// lib/settlements/refundHoldReview.ts and its tests. See that file for the full policy.

export const REFUND_HOLD_OUTCOMES = ['record_review', 'lift_hold_no_refund', 'apply_partial_refund_and_release'] as const
export type RefundHoldOutcome = typeof REFUND_HOLD_OUTCOMES[number]
export const isRefundHoldOutcome = (v: unknown): v is RefundHoldOutcome => (REFUND_HOLD_OUTCOMES as readonly unknown[]).includes(v)

/**
 * Review reasons a successful `lift_hold_no_refund` EXPLAINS: the lift is only possible when every refund of
 * the payment is recorded FAILED, nothing is counted and Razorpay shows no refund — so a partial refund that
 * failed, and the failure that un-counted it, are resolved by that evidence. Any other reason (a success after
 * a failure, a mismatch, an exceeding refund, a failure while refund_pending / after side effects…) is a
 * contradiction the lift does not explain: that review stays open.
 */
/**
 * Phase 2.2 — PURE. May the gateway refund ATTEMPTS a hold protects be concluded "no refund" by a lift?
 * Only attempts already concluded (rejected / resolved_none / linked — a linked attempt's REFUND must then
 * pass the refund rules) or OPEN ones at least `minAgeMs` old (PD-2: longer than any request can live;
 * the lift additionally requires Razorpay to show no live refund on the payment). A missing attempt
 * record, or an open attempt younger than that, blocks the lift.
 */
export function attemptLiftState(
  attemptIds: string[], attempts: Record<string, { status?: unknown; startedAt?: unknown } | undefined>, nowMs: number, minAgeMs: number,
): { block: string | null; open: string[] } {
  const open: string[] = []
  for (const id of attemptIds) {
    const a = attempts[id]
    if (!a) return { block: 'attempt_record_missing', open: [] }
    if (a.status === 'submitting' || a.status === 'unknown') {
      const t = (a.startedAt as { toMillis?: () => number } | null | undefined)?.toMillis?.()
      if (typeof t !== 'number' || nowMs - t < minAgeMs) return { block: 'attempt_too_recent', open: [] }
      open.push(id)
    } else if (a.status !== 'rejected' && a.status !== 'resolved_none' && a.status !== 'linked') {
      return { block: 'attempt_state_unknown', open: [] }
    }
  }
  return { block: null, open }
}

/**
 * PL-A5 · P2-03 · PURE — may a settlement held by ONE external (dashboard / outside RegisterDesk) PARTIAL refund be
 * resolved by applying the organizer's proportional share and returning the row to the normal release?
 *
 * The share rule is not new: it is the one F-09 already applies automatically to an external partial refund of a
 * RELEASED settlement, and P1-B to a partial refund RegisterDesk initiates on an UNRELEASED one (planManualReversal —
 * round(net × refund ÷ charged), from the bucket holding the net). Here it only runs on a Super Admin's explicit decision,
 * and only when the evidence is complete and unambiguous:
 *   • a registration settlement (donations keep their own refund model), completed, held, never released;
 *   • no manual-refund hold, no open dispute hold, no refund operation in flight, the payment NOT fully refunded;
 *   • EXACTLY one refund on the hold — recorded (linked, side effects not yet applied), counted on the payment for the
 *     same amount (the count happens only on a signed refund.processed), below the charge,
 *     reviewed only as a partial refund (any other review reason is a contradiction this does not explain);
 *   • every other non-failed refund record of the payment counted;
 *   • Razorpay's own refund list agrees: its live refunds are all processed and add up to what RegisterDesk counted.
 */
export function evaluatePartialApply(input: {
  isDonation: boolean; ledgerStatus: unknown; releaseStatus: unknown; alreadyReleased: boolean
  manualRefundHold: boolean; disputeHold: boolean; refundInFlight: boolean; fullyRefunded: boolean
  holdRefundIds: string[]
  /** every registrationRefunds record of the payment */
  records: Array<{ id: string; status: unknown; amountPaise: unknown; reviewReasons: string[] }>
  /** paymentIntents.gatewayRefundsPaise */
  counted: Record<string, unknown>
  chargedPaise: number
  /** Σ of Razorpay's live (non-failed) refunds of the payment — every one of them processed — or null when not */
  gatewayProcessedTotalPaise: number | null
}): { ok: true; refundId: string; amountPaise: number } | { ok: false; why: string } {
  if (input.isDonation) return { ok: false, why: 'donation_not_supported' }
  if (input.manualRefundHold) return { ok: false, why: 'manual_refund_hold' }
  if (input.disputeHold) return { ok: false, why: 'dispute_hold' }
  if (input.alreadyReleased || input.releaseStatus === 'released') return { ok: false, why: 'settlement_already_released' }
  if (input.releaseStatus !== 'held') return { ok: false, why: 'not_held' }
  if (input.ledgerStatus !== 'completed') return { ok: false, why: 'ledger_not_completed' }
  if (input.refundInFlight) return { ok: false, why: 'refund_in_flight' }
  if (input.fullyRefunded) return { ok: false, why: 'fully_refunded' }
  if (input.holdRefundIds.length !== 1) return { ok: false, why: 'not_exactly_one_refund' }
  const refundId = input.holdRefundIds[0]
  const rec = input.records.find(r => r.id === refundId)
  if (!rec) return { ok: false, why: 'refund_record_missing' }
  // recorded money out whose side effects were NOT applied yet ('linked'); a failed / unlinked one is never applied, and an
  // already 'processed' one already had its side effects
  if (rec.status !== 'linked' && rec.status !== 'recorded') return { ok: false, why: rec.status === 'processed' ? 'refund_already_applied' : 'refund_not_linked' }
  const amount = typeof rec.amountPaise === 'number' && Number.isSafeInteger(rec.amountPaise) && rec.amountPaise > 0 ? rec.amountPaise : 0
  if (!amount || input.counted[refundId] !== amount) return { ok: false, why: 'refund_not_counted' }
  if (rec.reviewReasons.some(x => x !== 'partial_refund')) return { ok: false, why: 'review_reason_not_partial' }
  const countedTotal = Object.values(input.counted).reduce<number>((t, v) => t + (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0), 0)
  if (!(input.chargedPaise > 0) || countedTotal >= input.chargedPaise) return { ok: false, why: 'fully_refunded' }
  for (const r of input.records) {
    if (r.status === 'failed') continue
    if (!Object.prototype.hasOwnProperty.call(input.counted, r.id)) return { ok: false, why: 'other_refund_unsettled' }
  }
  if (input.gatewayProcessedTotalPaise === null || input.gatewayProcessedTotalPaise !== countedTotal) return { ok: false, why: 'gateway_disagrees' }
  return { ok: true, refundId, amountPaise: amount }
}

export const LIFT_CLOSABLE_REVIEW_REASONS: ReadonlySet<string> = new Set(['partial_refund', 'failed_after_counted'])

/** PURE — which reviewed refund records a successful lift closes, and which stay open. Only FAILED records
 *  whose every reason the lift explains are closed; records with no open review are left alone. */
export function reviewsClosedByLift(records: Array<{ id: string; status: unknown; reviewOpen?: unknown; reviewRequired?: unknown; reviewReasons?: unknown }>): { close: string[]; keepOpen: string[] } {
  const close: string[] = [], keepOpen: string[] = []
  for (const r of records) {
    const reasons = Array.isArray(r.reviewReasons) ? r.reviewReasons.map(String) : (r.reviewRequired ? [String(r.reviewRequired)] : [])
    const open = r.reviewOpen === true || (r.reviewOpen === undefined && reasons.length > 0)
    if (!open) continue
    if (r.status === 'failed' && reasons.length > 0 && reasons.every(x => LIFT_CLOSABLE_REVIEW_REASONS.has(x))) close.push(r.id)
    else keepOpen.push(r.id)
  }
  return { close: close.sort(), keepOpen: keepOpen.sort() }
}

/**
 * PURE — may the hold be lifted on RegisterDesk's own records? (The gateway lookup is a separate,
 * additional requirement checked at submit time.)
 */
export function evaluateLift(input: {
  ledgerStatus: unknown; releaseStatus: unknown; alreadyReleased: boolean
  holdRefundIds: string[]
  /** Every registrationRefunds record of this payment (whatever its id). */
  paymentRefunds: Array<{ id: string; status: unknown }>
  countedRefundsPaise: number
  /** Phase 2.2 — gateway refund ATTEMPTS this hold protects (donations), and why they block a lift (or null). */
  holdAttemptIds?: string[]
  attemptBlock?: string | null
  /** RD-REFUND-MANUAL-01 — the row is also held by a manual refund (pending, or fully refunded): never lifted here. */
  manualRefundHold?: boolean
}): { ok: true } | { ok: false; why: string } {
  if (input.manualRefundHold) return { ok: false, why: 'manual_refund_hold' }
  if (input.alreadyReleased || input.releaseStatus === 'released') return { ok: false, why: 'settlement_already_released' }
  if (input.releaseStatus !== 'held') return { ok: false, why: 'not_held' }
  if (input.ledgerStatus !== 'completed') return { ok: false, why: 'ledger_not_completed' }
  if (!input.holdRefundIds.length && !input.holdAttemptIds?.length) return { ok: false, why: 'hold_has_no_refunds' }
  if (input.attemptBlock) return { ok: false, why: input.attemptBlock }
  const byId = new Map(input.paymentRefunds.map(r => [r.id, r.status]))
  for (const id of input.holdRefundIds) {
    if (!byId.has(id)) return { ok: false, why: 'refund_record_missing' }
    if (byId.get(id) !== 'failed') return { ok: false, why: 'refund_not_failed' }
  }
  if (input.paymentRefunds.some(r => r.status !== 'failed')) return { ok: false, why: 'other_refund_counts_as_money_out' }
  if (input.countedRefundsPaise !== 0) return { ok: false, why: 'refunds_still_counted' }
  return { ok: true }
}
