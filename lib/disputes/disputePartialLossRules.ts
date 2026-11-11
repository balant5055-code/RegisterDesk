// P2.3 · WS4-C — PARTIAL dispute loss accounting: the PURE rules (no Admin SDK). The financial transaction is
// lib/disputes/disputePartialLoss.ts; the Super Admin action (confirm_partial_loss) runs the fenced WS4-B pipeline.
//
// The arithmetic is NOT new: it is the existing partial-reversal rule every partial refund uses —
//   planManualReversal → planDonationReversal → proportionalReversal:  share = round(net × lostGross ÷ charged)
//   (positive paise, Math.round), capped at the net not yet reversed; the event that completes the charge takes EXACTLY
//   the remaining net — and planFeeShare for the platform's proportional fee share (information only, never a wallet entry).
// ONE cumulative organizer-net cap (C5): the priors are the row's manual refunds + gateway partial refunds + dispute partial
// losses (ledgerReversal.organizerNetReversedByPartials), gross and net alike. The platform fee is never debited from the
// organizer: `net` already excludes it (C8).
//
// Policy (approved): C1 the signed LOST amount, its amount_deducted and the dispute's recorded amount agree, are positive
// and are strictly below the charge left · C2 only the Super Admin confirm_partial_loss executes it · C6 a manual refund
// blocks it · C7 (first release) a row carrying a dispute partial loss takes no second loss of any kind · released
// settlements only (the release path and its aggregates never meet the new state — see the WS4-C report).

// planDonationReversal is the pure core planManualReversal wraps (manualRefundRules itself pulls the Admin SDK in)
import { planDonationReversal } from '@/lib/donations/reversalMath'
import { planFeeShare } from '@/lib/refunds/refundOperations'
import { disputePartialReversedNet, disputePartialLostGross, organizerNetReversedByPartials } from '@/lib/finance/ledgerReversal'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const posInt = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)

export const CONFIRM_PARTIAL_LOSS_ACTION = 'confirm_partial_loss' as const
/** the row field holding the dispute partial-loss cumulative state */
export const DISPUTE_PARTIAL_LOSS_FIELD = 'disputePartialLoss' as const
/** review reasons a partial-loss confirmation may resolve (the webhook's partial-amount review + evidence-only ones) */
export const PARTIAL_RESOLVABLE_REASONS: readonly string[] = ['partial_or_mismatched_dispute_amount', 'closed_without_outcome', 'lost_while_in_review']

/** the deterministic negative reversal row of ONE dispute's partial loss (its clawback is clawback_{this id}) */
export const partialLossRowId = (registrationId: string, disputeId: string) => `ptx_${registrationId}_dsppartial_${disputeId}`

/** the dispute ids a row's partial-loss state names (empty when none) */
export function partialLossDisputeIds(row: Doc | null | undefined): string[] {
  const ids = rec(row?.[DISPUTE_PARTIAL_LOSS_FIELD]).disputeIds
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
}
/** does the row carry ANY dispute partial loss? (C7) */
export const rowHasPartialLoss = (row: Doc | null | undefined) =>
  partialLossDisputeIds(row).length > 0 || disputePartialReversedNet(rec(row)[DISPUTE_PARTIAL_LOSS_FIELD]) > 0 || disputePartialLostGross(rec(row)[DISPUTE_PARTIAL_LOSS_FIELD]) > 0

export interface PartialLossPlan {
  /** the organizer net this loss reverses (the debit target; a shortfall becomes a clawback) */
  reversalNetPaise: number
  /** the platform's proportional fee share — information only */
  feeSharePaise: number
  /** the loss completes the charge (refunds + losses ≥ charged): it takes EXACTLY the remaining net */
  completesGross: boolean
  /** the one cap: net, the part already reversed by every partial kind, and what is left before this loss */
  netPaise: number
  priorReversedNetPaise: number
  remainingNetBeforePaise: number
  priorGrossPaise: number
}

/**
 * PURE — the partial loss's organizer reversal under the ONE cumulative cap (C4 / C5 / C8). Priors (gross and net) are
 * every partial kind on the row: manual refunds, gateway partial refunds, dispute partial losses.
 */
export function planPartialLoss(input: { chargedPaise: number; row: Doc; lossGrossPaise: number }): PartialLossPlan | null {
  const row = input.row
  const net = row.netSettlementPaise
  if (typeof net !== 'number' || !Number.isSafeInteger(net) || net < 0) return null
  if (!Number.isSafeInteger(input.chargedPaise) || input.chargedPaise <= 0 || !Number.isSafeInteger(input.lossGrossPaise) || input.lossGrossPaise <= 0) return null
  const gp = rec(row.gatewayPartialRefund), dp = rec(row[DISPUTE_PARTIAL_LOSS_FIELD]), mr = rec(row.manualRefund)
  const priorGross = posInt(gp.refundedGrossPaise) + posInt(mr.refundedGrossPaise) + disputePartialLostGross(dp)
  const priorNet = organizerNetReversedByPartials(row)
  const plan = planDonationReversal({ grossPaise: input.chargedPaise, netPaise: net, alreadyRefundedGrossPaise: priorGross, refundGrossPaise: input.lossGrossPaise, alreadyReversedNetPaise: priorNet })
  const fee = posInt(row.platformFeeTotalPaise)
  const feeShare = planFeeShare({ chargedPaise: input.chargedPaise, feePaise: fee, alreadyRefundedGrossPaise: priorGross, refundGrossPaise: input.lossGrossPaise, alreadyReversedFeePaise: posInt(gp.platformFeeReversedPaise) + posInt(dp.platformFeeReversedPaise) })
  return {
    reversalNetPaise: plan.reversalNetPaise, feeSharePaise: feeShare, completesGross: plan.completesGross,
    netPaise: net, priorReversedNetPaise: priorNet, remainingNetBeforePaise: Math.max(0, net - priorNet), priorGrossPaise: priorGross,
  }
}

/**
 * PURE — C1: the signed LOST evidence of a PARTIAL loss. The recorded LOST amount, its amount_deducted and the dispute's
 * recorded amount must agree and be positive; every recorded LOST delivery must state the same amount AND deduction; and
 * the amount must be strictly below the charge left. Returns the problems (empty ⇒ C1 holds) and the agreed amount.
 */
export function partialLossEvidence(input: {
  dispute: Doc; remainingChargePaise: number; lostDeliveries: Array<{ amountPaise: unknown; amountDeductedPaise?: unknown }>
  /** WS4-G — this dispute's own PENDING reservation (paymentIntents.disputeChargebacks) — the webhook already proved the loss
   *  partial when it reserved it, and every refund since was capped to leave it: the loss may then EQUAL the charge left */
  ownReservedPaise?: number | null
}): { problems: string[]; lossGrossPaise: number | null } {
  const lost = rec(rec(input.dispute.events).payment_dispute_lost)
  const p: string[] = []
  const amount = lost.amountPaise, deducted = lost.amountDeductedPaise
  const agreed = typeof amount === 'number' && Number.isSafeInteger(amount) && amount > 0 && deducted === amount && input.dispute.amountPaise === amount
  if (!agreed) p.push('partial_amount_disagrees')
  if (input.lostDeliveries.some(x => x.amountPaise !== amount || (x.amountDeductedPaise !== undefined && x.amountDeductedPaise !== deducted))) p.push('lost_delivery_amount_conflict')
  const reservedForThis = agreed && input.ownReservedPaise === amount
  if (agreed && !((amount as number) < input.remainingChargePaise || (reservedForThis && (amount as number) <= input.remainingChargePaise))) p.push('loss_not_partial')
  return { problems: p, lossGrossPaise: agreed ? amount as number : null }
}

/** PURE — a takeover of an EXPIRED partial-loss lease whose partial loss is already recorded for THIS dispute: bookkeeping only */
export function partialTakeoverRecoverable(blockers: readonly string[], lock: string, row: Doc | null, disputeId: string): boolean {
  return lock === 'expired' && blockers.length > 0 && blockers.every(b => b === 'loss_already_applied') && partialLossDisputeIds(row).includes(disputeId)
}

export const PARTIAL_BLOCKER_LABEL: Record<string, string> = {
  status_not_open_or_review: 'Only an open or in-review dispute with a recorded partial LOST can be confirmed as a partial loss.',
  partial_amount_disagrees: 'The signed LOST amount, its amount deducted and the dispute\'s recorded amount do not all agree (C1).',
  loss_not_partial: 'The LOST amount is not below the charge left — it is not a partial loss.',
  settlement_not_released: 'The settlement is not released — a partial loss is applied only to a released settlement in this release.',
  dispute_partial_loss_present: 'This settlement row already carries a dispute partial loss — no second dispute loss is applied to it (C7).',
  manual_refund_present: 'A manual refund was recorded for this payment — a partial loss is not applied (C6).',
  charge_unknown: 'The payment\'s charged amount is unknown.',
  nothing_left_to_reverse: 'Nothing of the organizer\'s net is left to reverse (the cumulative cap is reached).',
}
