// P2.3 · WS4-H (H2) — HISTORICAL partial LOST protection: the PURE classification of a dispute recorded before WS4-G (no
// chargeback reservation on its payment). The runner is lib/disputes/chargebackReservationBackfill.ts (dry-run by default).
//
// Evidence used, in this order of authority:
//   1. the IMMUTABLE signed delivery records paymentDisputes/{id}/deliveries (created once by the signature-verified webhook,
//      never updated: eventType, gateway-reported amountPaise / amountDeductedPaise, entityStatus) — REQUIRED
//   2. the dispute's own recorded amount and first LOST summary — must AGREE with (1); never used alone
//   3. the payment intent (identity, refunds, other reservations) and the settlement row (confirmed partial losses)
// Classes:
//   safe_to_backfill       — every LOST delivery states the same amount A = amount_deducted, = the recorded LOST and the
//                            dispute's amount, A > 0, A strictly below what is still refundable ⇒ a pending reservation of A
//   already_confirmed      — the loss is applied (or the row records it as a confirmed partial loss): nothing to reserve
//   already_reserved       — the payment already carries an entry for this dispute (any state): never overwritten
//   ambiguous              — conflicting / changed amounts, LOST after WON, a LOST above what is still refundable ⇒ an
//                            AMBIGUOUS entry (every refund of the payment fails closed until a Super Admin resolves it)
//   insufficient_evidence  — no immutable LOST delivery (only the mutable summary), an unknown deduction, a payment that does
//                            not match the dispute, or a full-amount LOST ⇒ NOTHING written; Super Admin review
// An amount is never guessed and never taken from the mutable summary alone.

import { disputeChargebackGross, refundBalance, DISPUTE_CHARGEBACKS_FIELD } from '@/lib/refunds/refundOperations'
import { partialLossDisputeIds } from '@/lib/disputes/disputePartialLossRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)
const sum = (m: unknown) => Object.values(rec(m)).reduce<number>((t, v) => t + (posInt(v) ?? 0), 0)

export type HistoricalClass = 'safe_to_backfill' | 'already_confirmed' | 'already_reserved' | 'ambiguous' | 'insufficient_evidence' | 'no_lost_evidence'
export interface HistoricalClassification {
  disputeId: string
  class: HistoricalClass
  /** why (one code) — evidence, for the inventory */
  why: string
  /** the reservation the backfill would write (null ⇒ nothing is written) */
  entry: { state: 'pending' | 'ambiguous'; amountPaise: number | null; reason: string | null; deliveryKey: string | null } | null
  lostDeliveries: number
  amountPaise: number | null
}

/** PURE — classify one historical dispute from its immutable LOST deliveries, its record, its payment intent and settlement row. */
export function classifyHistoricalChargeback(input: {
  disputeId: string; dispute: Doc; deliveries: Array<{ id: string; eventType: unknown; amountPaise: unknown; amountDeductedPaise: unknown; entityStatus?: unknown }>
  intent: Doc | null; row: Doc | null
}): HistoricalClassification {
  const { disputeId, dispute: d, intent, row } = input
  const lost = input.deliveries.filter(x => x.eventType === 'payment.dispute.lost')
  const base = { disputeId, lostDeliveries: lost.length }
  const out = (c: HistoricalClass, why: string, entry: HistoricalClassification['entry'] = null, amountPaise: number | null = null): HistoricalClassification => ({ ...base, class: c, why, entry, amountPaise })
  const summary = rec(rec(d.events).payment_dispute_lost)
  if (!lost.length && !Object.keys(summary).length) return out('no_lost_evidence', 'no_lost_recorded')
  if (d.lossApplied === true || (row && partialLossDisputeIds(row).includes(disputeId))) return out('already_confirmed', 'loss_applied')
  if (!intent) return out('insufficient_evidence', 'payment_record_missing')
  if (Object.prototype.hasOwnProperty.call(rec(intent[DISPUTE_CHARGEBACKS_FIELD]), disputeId)) return out('already_reserved', 'entry_present')
  if (str(intent.registrationId) !== str(d.registrationId) || (str(d.paymentId) && str(intent.paymentId) !== str(d.paymentId))) return out('insufficient_evidence', 'payment_identity_mismatch')
  if (!lost.length) return out('insufficient_evidence', 'no_immutable_lost_delivery')
  const firstKey = lost.map(x => x.id).sort()[0] ?? null
  const ambiguous = (reason: string) => out('ambiguous', reason, { state: 'ambiguous', amountPaise: null, reason, deliveryKey: firstKey })
  const reasons = Array.isArray(d.reviewReasons) ? d.reviewReasons.map(String) : []
  if (d.status === 'won' || reasons.includes('lost_after_won')) return ambiguous('lost_after_won')
  if (reasons.includes('lost_amount_changed') || reasons.includes('lost_amount_ambiguous')) return ambiguous('lost_amount_changed')
  const a = posInt(lost[0].amountPaise)
  if (lost.some(x => x.amountPaise !== lost[0].amountPaise || x.amountDeductedPaise !== lost[0].amountDeductedPaise)) return ambiguous('lost_amount_changed')
  if (lost[0].amountDeductedPaise === null || lost[0].amountDeductedPaise === undefined) return out('insufficient_evidence', 'deduction_not_reported')
  if (a === null || lost[0].amountDeductedPaise !== a || d.amountPaise !== a || (Object.keys(summary).length && summary.amountPaise !== a)) return ambiguous('partial_amount_disagrees')
  const others = disputeChargebackGross({ row, chargedPaise: intent.amount, entries: intent[DISPUTE_CHARGEBACKS_FIELD], excludeDisputeId: disputeId })
  const remaining = refundBalance({
    chargedPaise: intent.amount, gatewayRefundsPaise: intent.gatewayRefundsPaise, manualRefundedPaise: sum(intent.manualRefundsPaise), operations: intent.refundOperations,
    disputeRecoveredPaise: others.confirmedPaise, disputePendingPaise: others.pendingPaise, disputeFullPending: others.fullPending,
  }).remainingPaise
  if (a < remaining) return out('safe_to_backfill', 'validated_partial_lost', { state: 'pending', amountPaise: a, reason: null, deliveryKey: firstKey }, a)
  if (a === remaining) return out('insufficient_evidence', 'full_amount_lost_needs_review', null, a)
  return ambiguous('loss_exceeds_refundable_charge')
}
