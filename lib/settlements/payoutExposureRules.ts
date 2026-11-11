// PL-A5 / PL-A6 — the PURE, client-safe half of the payout exposure: its shape and the withdrawable rule.
//
// UCR-1C — split out of lib/settlements/payoutExposure.ts (which is server-only: it reads Firestore through
// firebase-admin) so client components that use lib/finance/organizerBalance — the payout-profile page — no longer pull
// firebase-admin into the browser bundle. payoutExposure.ts re-exports both, so every server caller is unchanged.
// No imports: nothing here may ever reach a server module.

export interface PayoutExposure {
  clawbackOutstandingPaise: number
  clawbackCount: number
  liabilityReservedPaise: number
  liabilityCount: number
  disputeReservedPaise: number
  disputeCount: number
  /** PL-A5 · P2-02 — the organizer share of refunds still in flight against released settlements */
  refundReservedPaise: number
  refundCount: number
  totalPaise: number
}

/** PURE — the free balance a payout may use once the exposure is held back. */
export function withdrawableAfterExposure(availablePaise: number, inTransitPaise: number, exposure: Pick<PayoutExposure, 'totalPaise'>): number {
  return Math.max(0, (availablePaise ?? 0) - (inTransitPaise ?? 0) - exposure.totalPaise)
}
