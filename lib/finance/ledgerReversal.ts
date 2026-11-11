// RD-FIN-02 · which ledger rows were reversed IN PLACE — pure, no Admin SDK.
//
// Two reversal shapes coexist in platformTransactions:
//   • a REGISTRATION refund / dispute flips the original row's status to 'refunded' / 'disputed' and
//     debits its full netSettlementPaise from the wallet in the same transaction
//     (reversePlatformTransactionAndDebit) — NO negative row is written;
//   • a DONATION refund writes a separate NEGATIVE reversal row (parentTransactionId, sourceType
//     'donation'), and may also flip the original — that money is already netted by the negative row.
// Σ net over every row is therefore right for donations and wrong for registrations. A figure that
// claims to be what the organizer is still owed subtracts exactly the in-place reversals.

export const IN_PLACE_REVERSAL_STATUSES = ['refunded', 'disputed'] as const

export function isInPlaceReversal(r: { status?: unknown; sourceType?: unknown; parentTransactionId?: unknown }): boolean {
  if (r.status !== 'refunded' && r.status !== 'disputed') return false
  if (r.sourceType === 'donation') return false
  if (typeof r.parentTransactionId === 'string' && r.parentTransactionId) return false
  return true
}

/**
 * F-09 · the part of a row's net already reversed by PARTIAL gateway refunds (their own negative rows
 * ptx_{registrationId}_partial_{refundId}, recorded cumulatively on the original as gatewayPartialRefund.reversedNetPaise).
 * When that row is later reversed in place, only the remainder is debited — and only the remainder counts here. 0 when none.
 */
export function gatewayPartialReversedNet(state: unknown): number {
  const v = (state as { reversedNetPaise?: unknown } | null | undefined)?.reversedNetPaise
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0
}

// ─── P2.3 · WS4-C — dispute PARTIAL losses: a SEPARATE cumulative state, sharing ONE organizer-net cap ─────────────────
// A partial dispute loss reverses the organizer's proportional share with its own NEGATIVE row
// ptx_{registrationId}_dsppartial_{disputeId} and records it cumulatively on the original row as
//   disputePartialLoss.{ lostGrossPaise, reversedNetPaise, disputeIds, platformFeeReversedPaise }
// — never inside gatewayPartialRefund (whose refundIds must each be a refund counted on the payment, and whose rows must
// sum to its reversedNetPaise). Every figure of "organizer net already reversed by partial reversals" counts BOTH.

const posInt = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)

/** WS4-C · the part of a row's net already reversed by dispute PARTIAL losses (0 when none / unreadable). */
export function disputePartialReversedNet(state: unknown): number {
  return posInt((state as { reversedNetPaise?: unknown } | null | undefined)?.reversedNetPaise)
}

/** WS4-C · the gross the partial GATEWAY refunds took back from the charge (gatewayPartialRefund.refundedGrossPaise; 0 when none). */
export function gatewayPartialRefundedGross(state: unknown): number {
  return posInt((state as { refundedGrossPaise?: unknown } | null | undefined)?.refundedGrossPaise)
}

/** WS4-C · the gross the dispute PARTIAL losses took back from the charge (0 when none / unreadable). */
export function disputePartialLostGross(state: unknown): number {
  return posInt((state as { lostGrossPaise?: unknown } | null | undefined)?.lostGrossPaise)
}

/**
 * WS4-C · the SHARED helper — the organizer net already reversed on a row by its partial reversals that stay OUTSIDE the
 * row's own status (each with its own negative row): partial gateway refunds + dispute partial losses. (Manual refunds
 * are a third partial kind; consumers that admit them subtract manualRefund.reversedNetPaise as they always have — see
 * organizerNetReversedByPartials.) When the row is later reversed in place, only net − this is left to reverse.
 */
export function partialReversedNet(row: { gatewayPartialRefund?: unknown; disputePartialLoss?: unknown; [k: string]: unknown } | null | undefined): number {
  return gatewayPartialReversedNet(row?.gatewayPartialRefund) + disputePartialReversedNet(row?.disputePartialLoss)
}

/** WS4-C · the ONE cumulative organizer-net cap's "already reversed": manual + gateway partial + dispute partial. */
export function organizerNetReversedByPartials(row: { manualRefund?: unknown; gatewayPartialRefund?: unknown; disputePartialLoss?: unknown; [k: string]: unknown } | null | undefined): number {
  return posInt((row?.manualRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise) + partialReversedNet(row)
}
