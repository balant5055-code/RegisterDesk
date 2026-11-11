// P2.1A · the amount the release job releases for ONE settlement row — PURE, for READ-ONLY reports (the release
// preview). It is the release job's own expression (lib/settlements/releaseFunds.ts, the `amt` it moves from pending
// to available), built from the same primitives, so a report never shows more than the job would release:
//   net − manual-refund reversals − partial gateway-refund reversals, never negative.
// The job itself is NOT changed to call this (it keeps its own inline expression); a unit test pins the two together.

import { releasableNetAfterManualRefunds } from '@/lib/refunds/manualRefundRules'
import { gatewayPartialReversedNet } from '@/lib/finance/ledgerReversal'

export function releasableAmountPaise(row: { netSettlementPaise?: unknown; manualRefund?: unknown; gatewayPartialRefund?: unknown }): number {
  const net = typeof row.netSettlementPaise === 'number' && Number.isFinite(row.netSettlementPaise) ? row.netSettlementPaise : 0
  const manual = (row.manualRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise
  return Math.max(0, releasableNetAfterManualRefunds(net, manual) - gatewayPartialReversedNet(row.gatewayPartialRefund))
}

/** One reversal row as read: its commit time (serverTimestamp) and its NEGATIVE net. null = the row does not exist. */
export interface ReversalRowFact { createdAtMs: number | null; netSettlementPaise: unknown }

export type ReleaseTimeAmount =
  | { state: 'reconstructed'; amountPaise: number; reversalsBeforeRelease: number; reversalsAfterRelease: number }
  | { state: 'no_reversals' }
  | { state: 'ambiguous'; why: string }

/**
 * P2.2 · G5 · PURE — what releasableAmountPaise(row) WAS when the row was released, when a manual / gateway-partial refund
 * was recorded on it afterwards (the row's cumulative reversal fields then no longer describe the release).
 *
 * Why the timestamps are authoritative: the release (releaseFunds) and every reversal (manualRefunds,
 * gatewayPartialReversal) are transactions that WRITE the same ledger row, so Firestore serializes them; each stamps
 * FieldValue.serverTimestamp() — its commit time — on releasedAt / the reversal row's createdAt. A reversal committed
 * before the release has createdAt < releasedAt, one after it createdAt > releasedAt.
 *
 * Reconstructed ONLY when the evidence is complete: every refund id recorded on the row has its reversal row, with a
 * readable commit time and a whole-paise amount; the rows of each kind sum exactly to the row's cumulative reversed net
 * (so no reversal is unaccounted for); and no reversal shares the release's instant. Anything else is AMBIGUOUS —
 * never a guess. The amount itself is the release job's own expression (releasableAmountPaise) over the reversals
 * committed BEFORE the release.
 */
export function releasableAmountAtRelease(input: {
  netSettlementPaise: unknown
  releasedAtMs: number | null
  manualRefund?: unknown
  gatewayPartialRefund?: unknown
  /** reversal row facts by refund id, per kind */
  manualRows: ReadonlyMap<string, ReversalRowFact | null>
  partialRows: ReadonlyMap<string, ReversalRowFact | null>
}): ReleaseTimeAmount {
  const kinds: Array<[string, unknown, ReadonlyMap<string, ReversalRowFact | null>]> = [
    ['manual', input.manualRefund, input.manualRows], ['gateway partial', input.gatewayPartialRefund, input.partialRows],
  ]
  const idsOf = (state: unknown) => (Array.isArray((state as { refundIds?: unknown } | null | undefined)?.refundIds) ? ((state as { refundIds: unknown[] }).refundIds).filter((x): x is string => typeof x === 'string') : [])
  if (kinds.every(([, state]) => idsOf(state).length === 0)) return { state: 'no_reversals' }
  const net = input.netSettlementPaise
  if (typeof net !== 'number' || !Number.isSafeInteger(net)) return { state: 'ambiguous', why: 'ledger_net_unreadable' }
  if (input.releasedAtMs === null) return { state: 'ambiguous', why: 'released_at_unreadable' }
  const before = { manual: 0, partial: 0 }
  let nBefore = 0, nAfter = 0
  for (const [label, state, rows] of kinds) {
    const ids = idsOf(state)
    if (!ids.length) continue
    const recorded = (state as { reversedNetPaise?: unknown }).reversedNetPaise
    if (typeof recorded !== 'number' || !Number.isSafeInteger(recorded) || recorded < 0) return { state: 'ambiguous', why: `${label}_reversed_net_unreadable` }
    let total = 0
    for (const id of ids) {
      const r = rows.get(id)
      if (!r) return { state: 'ambiguous', why: `${label}_reversal_row_missing:${id}` }
      const n = r.netSettlementPaise
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n > 0) return { state: 'ambiguous', why: `${label}_reversal_amount_unreadable:${id}` }
      if (r.createdAtMs === null) return { state: 'ambiguous', why: `${label}_reversal_time_unreadable:${id}` }
      if (r.createdAtMs === input.releasedAtMs) return { state: 'ambiguous', why: `${label}_reversal_at_release_instant:${id}` }
      total += -n
      if (r.createdAtMs < input.releasedAtMs) { before[label === 'manual' ? 'manual' : 'partial'] += -n; nBefore++ } else nAfter++
    }
    if (total !== recorded) return { state: 'ambiguous', why: `${label}_reversal_rows_do_not_sum_to_recorded` }
  }
  return {
    state: 'reconstructed', reversalsBeforeRelease: nBefore, reversalsAfterRelease: nAfter,
    amountPaise: releasableAmountPaise({ netSettlementPaise: net, manualRefund: { reversedNetPaise: before.manual }, gatewayPartialRefund: { reversedNetPaise: before.partial } }),
  }
}

/** The release fields exactly as a Firestore sum() aggregation reads them: a number counts, anything else is 0. */
const aggregated = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/**
 * P2.1D review · PURE — how far ONE row's release-job amount is from what the field aggregates count for it:
 *   correction = releasableAmountPaise(row) − (net − manual reversal − partial reversal)   [as sum() reads each field]
 * Σ releasable over a set = (Σ net − Σ manual − Σ partial) + Σ correction. The correction is 0 for every row with no
 * reversal and a non-negative net; it is positive only where the job clamps (reversals beyond the net, a negative net,
 * a negative / non-integer reversal value) — so it is read from those rows alone (lib/settlements/releaseAggregate.ts).
 */
export function releaseClampCorrectionPaise(row: { netSettlementPaise?: unknown; manualRefund?: unknown; gatewayPartialRefund?: unknown }): number {
  const unclamped = aggregated(row.netSettlementPaise)
    - aggregated((row.manualRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise)
    - aggregated((row.gatewayPartialRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise)
  return releasableAmountPaise(row) - unclamped
}
