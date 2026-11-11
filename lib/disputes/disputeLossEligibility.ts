// P2.3 · WS4-B (step 1) — the automatic FULL-LOSS blockers of a dispute, as a PURE function (no Admin SDK).
//
// Extracted VERBATIM from handleDisputeEvent's `lossBlockers` closure (lib/disputes/paymentDisputes.ts): the same
// conditions, the same reason codes, the same push order and the same final de-duplication. A loss is applied automatically
// only on clean, conclusive evidence for the WHOLE remaining charge; any blocker sends the dispute to review instead.
// The caller supplies the values it already computes (identity, the event's problems, the settlement row, the canonical
// charge / remaining-charge arithmetic) — nothing is recomputed here.

export interface FullLossBlockerInput {
  /** RegisterDesk's own records name this payment (handleDisputeEvent's identityOk) */
  identityOk: boolean
  /** the event's evidence problems plus the identity problems found (handleDisputeEvent's `problems`, in order) */
  problems: readonly string[]
  /** the settlement row's status (undefined when there is no row) */
  settlementStatus: unknown
  /** the settlement row's manualRefund marker (any truthy value blocks) */
  manualRefund: unknown
  /** intent.amount (positive integer paise, else 0) */
  chargedPaise: number
  /** the dispute event's amount */
  disputedPaise: number
  /** max(0, charged − gateway refunds − manual refunds) */
  remainingChargePaise: number
}

/** PURE — why the loss may NOT be applied automatically (empty ⇒ it may). Order and codes are part of the contract. */
export function fullLossBlockers(i: FullLossBlockerInput): string[] {
  const b: string[] = []
  if (!i.identityOk) b.push('identity_unverified')
  if (i.problems.length) b.push(...i.problems)
  if (i.settlementStatus === 'refunded' || i.settlementStatus === 'disputed') b.push('ledger_already_reversed')
  else if (i.settlementStatus !== 'completed') b.push('settlement_state_unknown')
  if (i.manualRefund) b.push('manual_refund_present')
  if (i.chargedPaise <= 0 || i.disputedPaise !== i.remainingChargePaise) b.push('partial_or_mismatched_dispute_amount')
  return [...new Set(b)]
}
