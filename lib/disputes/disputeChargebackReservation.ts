// P2.3 · WS4-G — PENDING partial chargeback protection: the PURE classification of a verified LOST delivery into a gross
// RESERVATION on the payment intent (paymentIntents/{orderId}.disputeChargebacks.{disputeId}). Webhooks stay REVIEW-ONLY:
// the entry is never an organizer debit, reversal, clawback or wallet movement — it only stops the attendee being refunded
// gross the gateway already took back. The refund side reads it through refundOperations.disputeChargebackGross.
//
// Called ONLY from the signature-verified webhook's own transaction (lib/disputes/paymentDisputes.ts), after the D2/D2.1/D2.3
// delivery identity was decided — a replay, a duplicate body or a same-id/different-body conflict never reaches it.
//
//   pending   — WS4-C C1 evidence: the recorded LOST amount = its amount_deducted = the dispute's recorded amount, > 0, and
//               strictly below what is still refundable on the payment (charge − refunds − in-flight − confirmed and other
//               pending chargebacks) ⇒ that gross is reserved
//   ambiguous — a verified LOST whose amount or outcome cannot be trusted (amounts disagree, a LOST with a changed amount,
//               a LOST after a WON, a LOST above what is refundable) ⇒ NO refund of the payment until it is resolved
//   full_pending — WS4-H (H3): a verified FULL-amount LOST (equal to what is still refundable) not yet applied ⇒ the WHOLE
//               remaining refundable gross is reserved (no refund at all) until the full loss is confirmed / applied
//   none      — not attributable to the payment (identity), or already confirmed / applied
// An ambiguous entry is never downgraded by a later delivery, and nothing here ever removes an entry: the Super Admin
// partial-loss confirmation converts its own entry into confirmed state (lib/disputes/disputePartialLoss.ts).

type Doc = Record<string, unknown>
/** the payment-intent map holding the chargeback reservations (re-exported by lib/refunds/refundOperations) */
export const DISPUTE_CHARGEBACKS_FIELD = 'disputeChargebacks' as const
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)

export type ChargebackClassification =
  | { kind: 'pending'; amountPaise: number }
  | { kind: 'ambiguous'; reason: 'lost_amount_changed' | 'lost_after_won' | 'partial_amount_disagrees' | 'loss_exceeds_refundable_charge' }
  | { kind: 'full_pending'; amountPaise: number }
  | { kind: 'none'; why: 'identity_unverified' | 'already_applied' }

/** PURE — what a verified LOST delivery means for the payment's refundable gross (see the header). */
export function classifyLostChargeback(input: {
  identityOk: boolean
  /** the dispute's status BEFORE this delivery (null: a new record) */
  status: string | null
  /** the dispute's loss is applied, or the settlement row already records it as a CONFIRMED partial loss */
  applied: boolean
  /** the D2 comparison of this LOST with the LOST first recorded */
  lostCmp: 'same' | 'changed' | 'ambiguous'
  /** the LOST evidence first recorded (or this delivery's, when it is the first) */
  lost: { amountPaise: unknown; amountDeductedPaise: unknown }
  /** the dispute's own recorded amount (this delivery's, for a new record) */
  disputeAmountPaise: unknown
  /** what is still refundable on the payment WITHOUT this dispute's own entry (refundBalance.remainingPaise) */
  remainingRefundablePaise: number
}): ChargebackClassification {
  if (!input.identityOk) return { kind: 'none', why: 'identity_unverified' }
  if (input.lostCmp !== 'same') return { kind: 'ambiguous', reason: 'lost_amount_changed' }
  if (input.status === 'won') return { kind: 'ambiguous', reason: 'lost_after_won' }
  if (input.applied) return { kind: 'none', why: 'already_applied' }
  const a = posInt(input.lost.amountPaise)
  if (a === null || input.lost.amountDeductedPaise !== a || input.disputeAmountPaise !== a) return { kind: 'ambiguous', reason: 'partial_amount_disagrees' }
  if (a < input.remainingRefundablePaise) return { kind: 'pending', amountPaise: a }
  if (a === input.remainingRefundablePaise) return { kind: 'full_pending', amountPaise: a }          // WS4-H (H3)
  return { kind: 'ambiguous', reason: 'loss_exceeds_refundable_charge' }
}

/**
 * PURE — the entry to write for this dispute, given the one already there (null ⇒ leave it as it is). Never downgrades an
 * ambiguous entry, never removes one, and an identical pending entry is not rewritten (a redelivery changes nothing).
 */
export function nextChargebackEntry(existing: unknown, c: ChargebackClassification, meta: Doc): Doc | null {
  const raw = existing && typeof existing === 'object' ? existing as Doc : null
  // WS4-H (H1) — a Super Admin RESOLVED entry is history: genuinely NEW LOST evidence (a delivery not already processed — a
  // replay never reaches here) reserves again (fail closed); the previous resolution is kept on the new entry
  const prev = raw?.state === 'resolved' ? null : raw
  const carry = raw?.state === 'resolved' ? { previousResolution: raw } : {}
  if (c.kind === 'none') return null
  if (prev?.state === 'ambiguous') return null
  if (c.kind === 'pending' || c.kind === 'full_pending') {
    const state = c.kind
    if (prev?.state === state && prev.amountPaise === c.amountPaise) return null
    // a reserved entry whose state / amount would CHANGE is itself conflicting evidence ⇒ ambiguous (never a silent overwrite)
    if (prev?.state === 'pending' || prev?.state === 'full_pending') return { state: 'ambiguous', amountPaise: null, reason: 'lost_amount_changed', ...meta, ...carry }
    return { state, amountPaise: c.amountPaise, reason: null, ...meta, ...carry }
  }
  return { state: 'ambiguous', amountPaise: null, reason: c.reason, ...meta, ...carry }
}
