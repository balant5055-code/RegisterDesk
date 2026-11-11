// F-09 · what an organizer may actually withdraw. Server-only.
//
// The wallet's free balance (availablePaise − inTransitPaise) is the money a payout can draw on — but three kinds of
// exposure must NOT leave with it:
//   • outstanding CLAWBACKS (walletClawbacks open / partially_recovered): money the organizer already owes;
//   • F-07 cancellation liabilities that are still OPEN and whose net was ALREADY RELEASED (settlementAtCancellation
//     'already_released'): the attendee may still be refunded — the organizer net is reserved until a Super Admin
//     resolves the liability (resolved_refunded / resolved_no_refund);
//   • payment DISPUTES still open (paymentDisputes.holdActive) on a released settlement: the disputed share is reserved
//     until the dispute is won (released) or lost (reversed and, if needed, clawed back);
//   • PL-A5 · P2-02 — REFUNDS IN FLIGHT against a released settlement: a refund operation not yet processed / failed /
//     concluded (paymentIntents.refundOpsInFlight → refundOperations), or a registration whose refund claim is pending
//     (paymentStatus 'refund_pending' — also legacy and manual claims). The organizer's share of the refund is reserved
//     until it reaches its outcome: processed ⇒ the reversal debits the wallet (or records a clawback, counted above);
//     failed / concluded ⇒ the reservation simply disappears. An in-flight refund is never counted as money out.
// payout eligibility = available − inTransit − (clawbacks + liability + dispute + in-flight refund reservations), never < 0.
//
// No double count: a reservation is computed from the settlement row AS IT IS NOW — the net still sitting with the
// organizer (net − partial gateway reversals − manual reversals), and 0 once the row is reversed (its refund / lost
// dispute already debited the wallet or recorded the clawback that is counted above). A liability and a dispute on the
// same row share that one remaining net. Nothing here writes or debits anything: a reservation is not a loss.
//
// Serialization: the payout request and mark-paid read the wallet document in their transaction; a liability or a
// dispute that creates a reservation writes the same document (touchExposureOnWallet) in ITS transaction, so the two
// serialize — a payout can never commit against a reservation it did not see.
//
// Bounded: every read is capped (EXPOSURE_READ_CAP); beyond it the exposure is UNVERIFIABLE and the caller refuses.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { partialReversedNet } from '@/lib/finance/ledgerReversal'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { readOperations, isInFlight } from '@/lib/refunds/refundOperations'
// UCR-1C — the pure shape + withdrawable rule live in a client-safe module (re-exported: callers unchanged).
import type { PayoutExposure } from './payoutExposureRules'
export { withdrawableAfterExposure, type PayoutExposure } from './payoutExposureRules'

export const EXPOSURE_READ_CAP = 200
const CLAWBACKS = 'walletClawbacks'
const LIABILITIES = 'registrationCancellationLiabilities'

export type PayoutExposureRead = { ok: true; exposure: PayoutExposure } | { ok: false; reason: 'exposure_read_capped' | 'exposure_read_failed' }

const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)

/** PURE — the organizer net of a settlement row still sitting in the wallet as released money (0 unless completed + released). */
export function remainingReleasedNet(ptx: Record<string, unknown> | null | undefined): number {
  if (!ptx || ptx.status !== 'completed' || ptx.releaseStatus !== 'released') return 0
  const net = int(ptx.netSettlementPaise)
  const manual = int((ptx.manualRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise)
  return Math.max(0, net - partialReversedNet(ptx) - manual)   // WS4-C: gateway partial refunds + dispute partial losses
}

/**
 * PL-A5 · P2-02 · PURE — the organizer net an IN-FLIGHT refund of `inFlightGrossPaise` would reverse from a settlement
 * whose released net still in the wallet is `remainingNetPaise` (of an original `netPaise` for a charge of `chargedPaise`,
 * with `countedRefundGrossPaise` already refunded and counted). A refund completing the charge reverses everything
 * left; otherwise the proportional share, rounded UP (the real reversal rounds to nearest — a reservation must never be
 * smaller than the reversal it protects), never more than what is left. Unknown inputs reserve everything left.
 */
export function inFlightRefundShare(input: { remainingNetPaise: number; netPaise: number; chargedPaise: number; countedRefundGrossPaise: number; inFlightGrossPaise: number }): number {
  const remaining = Math.max(0, input.remainingNetPaise)
  if (remaining === 0 || input.inFlightGrossPaise <= 0) return 0
  if (!(input.chargedPaise > 0) || !(input.netPaise > 0)) return remaining
  if (input.countedRefundGrossPaise + input.inFlightGrossPaise >= input.chargedPaise) return remaining
  return Math.min(remaining, Math.ceil(input.netPaise * input.inFlightGrossPaise / input.chargedPaise))
}

/** Write the wallet in a transaction that creates / changes a reservation, so payouts serialize against it. */
export function touchExposureOnWallet(tx: FirebaseFirestore.Transaction, walletRef: FirebaseFirestore.DocumentReference): void {
  tx.update(walletRef, { exposureChangedAt: FieldValue.serverTimestamp() })
}

/**
 * READ-ONLY — the organizer's exposure. With `tx`, every read is part of that transaction (call before its writes);
 * without, a plain read (visibility screens).
 */
export async function readPayoutExposure(organizerUid: string, tx?: FirebaseFirestore.Transaction): Promise<PayoutExposureRead> {
  const q = (query: FirebaseFirestore.Query) => (tx ? tx.get(query) : query.get())
  try {
    const cap = EXPOSURE_READ_CAP + 1
    const byOrg = (col: string) => adminDb.collection(col).where('organizerUid', '==', organizerUid)
    const [cOpen, cPartial, lOpen, lPartial, disputes, refundIntents, refundClaims] = await Promise.all([
      q(byOrg(CLAWBACKS).where('status', '==', 'open').limit(cap)),
      q(byOrg(CLAWBACKS).where('status', '==', 'partially_recovered').limit(cap)),
      q(byOrg(LIABILITIES).where('status', '==', 'open').limit(cap)),
      q(byOrg(LIABILITIES).where('status', '==', 'partially_refunded').limit(cap)),
      q(byOrg(PAYMENT_DISPUTES).where('holdActive', '==', true).limit(cap)),
      // PL-A5 · P2-02 — equality-only filters (served by the built-in single-field indexes; no composite index)
      q(byOrg('paymentIntents').where('refundOpsInFlight', '==', true).limit(cap)),
      q(byOrg('registrations').where('paymentStatus', '==', 'refund_pending').limit(cap)),
    ])
    if ([cOpen, cPartial, lOpen, lPartial, disputes, refundIntents, refundClaims].some(s => s.size > EXPOSURE_READ_CAP)) return { ok: false, reason: 'exposure_read_capped' }

    let clawbackOutstandingPaise = 0, clawbackCount = 0
    for (const d of [...cOpen.docs, ...cPartial.docs]) {
      const o = int(d.get('outstandingAmountPaise'))
      if (o > 0) { clawbackOutstandingPaise += o; clawbackCount++ }
    }
    const liabilityRows = new Set<string>()
    for (const d of [...lOpen.docs, ...lPartial.docs]) {
      if (d.get('settlementAtCancellation') === 'already_released') liabilityRows.add(`ptx_${d.id}`)
    }
    const disputeByRow = new Map<string, number>()
    for (const d of disputes.docs) {
      const row = d.get('ptxId')
      if (typeof row !== 'string' || !row) continue
      disputeByRow.set(row, (disputeByRow.get(row) ?? 0) + int(d.get('exposurePaise')))
    }
    // PL-A5 · P2-02 — in-flight refund gross per settlement row (a row named by both sources keeps the LARGER claim)
    type InFlight = { grossPaise: number; chargedPaise: number; countedPaise: number }
    const refundByRow = new Map<string, InFlight>()
    const keep = (row: string, v: InFlight) => { const cur = refundByRow.get(row); if (!cur || v.grossPaise > cur.grossPaise) refundByRow.set(row, v) }
    for (const d of refundIntents.docs) {
      const regId = d.get('registrationId')
      if (typeof regId !== 'string' || !regId) continue
      const counted = d.get('gatewayRefundsPaise') as Record<string, unknown> | undefined
      const countedMap = counted && typeof counted === 'object' ? counted : {}
      const gross = readOperations(d.get('refundOperations'))
        .filter(o => isInFlight(o) && !(o.refundId && Object.prototype.hasOwnProperty.call(countedMap, o.refundId)))
        .reduce((t, o) => t + int(o.amountPaise), 0)
      if (gross > 0) keep(`ptx_${regId}`, { grossPaise: gross, chargedPaise: int(d.get('amount')), countedPaise: Object.values(countedMap).reduce<number>((t, v) => t + int(v), 0) })
    }
    for (const d of refundClaims.docs) {
      const charged = int(d.get('amount'))
      const claimed = int((d.get('refundClaim') as { amountPaise?: unknown } | undefined)?.amountPaise) || charged
      // a claim of unknown size reserves the whole charge (inFlightRefundShare then reserves everything left)
      keep(`ptx_${d.id}`, { grossPaise: claimed > 0 ? claimed : Number.MAX_SAFE_INTEGER, chargedPaise: charged, countedPaise: 0 })
    }
    const rows = [...new Set([...liabilityRows, ...disputeByRow.keys(), ...refundByRow.keys()])]
    if (rows.length > EXPOSURE_READ_CAP) return { ok: false, reason: 'exposure_read_capped' }
    const refs = rows.map(id => adminDb.collection('platformTransactions').doc(id))
    const snaps = refs.length ? await (tx ? tx.getAll(...refs) : adminDb.getAll(...refs)) : []

    let liabilityReservedPaise = 0, liabilityCount = 0, disputeReservedPaise = 0, disputeCount = 0, refundReservedPaise = 0, refundCount = 0
    for (const s of snaps) {
      const row = s.exists ? s.data() as Record<string, unknown> : null
      const remaining = remainingReleasedNet(row)
      const liab = liabilityRows.has(s.id) ? remaining : 0
      const disp = Math.min(remaining - liab, disputeByRow.get(s.id) ?? 0)
      if (liab > 0) { liabilityReservedPaise += liab; liabilityCount++ }
      if (disp > 0) { disputeReservedPaise += disp; disputeCount++ }
      // the in-flight refund shares the SAME remaining net (no double count with a liability / dispute on the row)
      const inFlight = refundByRow.get(s.id)
      const ref = inFlight ? Math.min(remaining - liab - Math.max(0, disp), inFlightRefundShare({
        remainingNetPaise: remaining, netPaise: int(row?.netSettlementPaise), chargedPaise: inFlight.chargedPaise,
        countedRefundGrossPaise: inFlight.countedPaise, inFlightGrossPaise: inFlight.grossPaise,
      })) : 0
      if (ref > 0) { refundReservedPaise += ref; refundCount++ }
    }
    return {
      ok: true,
      exposure: {
        clawbackOutstandingPaise, clawbackCount, liabilityReservedPaise, liabilityCount, disputeReservedPaise, disputeCount,
        refundReservedPaise, refundCount,
        totalPaise: clawbackOutstandingPaise + liabilityReservedPaise + disputeReservedPaise + refundReservedPaise,
      },
    }
  } catch (err) {
    if (tx) throw err   // a transaction read failure is the transaction's to retry / fail
    return { ok: false, reason: 'exposure_read_failed' }
  }
}

/** The organizer-facing explanation of money held back from a payout (no internal identifiers). */
export function exposureMessage(e: PayoutExposure): string {
  const parts: string[] = []
  const rs = (p: number) => `₹${(p / 100).toFixed(2)}`
  if (e.clawbackOutstandingPaise > 0) parts.push(`${rs(e.clawbackOutstandingPaise)} you owe from refunds or disputes`)
  if (e.liabilityReservedPaise > 0) parts.push(`${rs(e.liabilityReservedPaise)} reserved for cancelled paid registrations awaiting review`)
  if (e.disputeReservedPaise > 0) parts.push(`${rs(e.disputeReservedPaise)} reserved for open payment disputes`)
  if ((e.refundReservedPaise ?? 0) > 0) parts.push(`${rs(e.refundReservedPaise)} reserved for attendee refunds in progress`)
  return parts.join('; ')
}
