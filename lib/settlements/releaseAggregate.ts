// P2.1D review · the per-row release clamp for READ-ONLY aggregates. Server-only. Writes nothing.
//
// A Firestore sum() can only give Σ net − Σ manual − Σ partial over a set of ledger rows. The release job releases each
// row independently: max(0, max(0, net − manual) − partial) (releasableAmountPaise). The two differ only on rows where
// the job clamps — a reversal beyond the net, a negative net, or a negative / non-integer reversal value. Those rows are
// found with range queries on the SAME fields the sums use (each served by the declared (status, releaseStatus, field)
// index), and Σ releasable = the field aggregate + Σ releaseClampCorrectionPaise over them — exact at any scale, with no
// scan of the other rows. Beyond CLAMP_CANDIDATE_CAP rows of one kind the correction is partial (callers say so).

import type { Query } from 'firebase-admin/firestore'
import { releaseClampCorrectionPaise } from '@/lib/settlements/releaseAmount'

export const CLAMP_CANDIDATE_CAP = 2_000

/** The range filters that find every row whose release amount can differ from its field aggregate. */
export const CLAMP_CANDIDATE_FILTERS = [
  ['manualRefund.reversedNetPaise', '>', 0], ['manualRefund.reversedNetPaise', '<', 0],
  ['gatewayPartialRefund.reversedNetPaise', '>', 0], ['gatewayPartialRefund.reversedNetPaise', '<', 0],
  ['netSettlementPaise', '<', 0],
] as const

type Row = Record<string, unknown>

export interface ClampCorrection {
  /** Σ (release-job amount − field-aggregate amount) over the candidate rows kept */
  correctionPaise: number
  /** distinct candidate rows read (before `keep`) */
  candidates: number
  /** some candidate query reached the cap — the correction is partial */
  capped: boolean
}

/**
 * Read the per-row correction for the rows of `base` (an equality query on status / releaseStatus). `keep` narrows the
 * rows in memory (e.g. paidAt ≤ cutoff — a second range field cannot be added to the query). Throws on a read error.
 */
export async function readReleaseClampCorrection(base: Query, keep?: (row: Row) => boolean): Promise<ClampCorrection> {
  const snaps = await Promise.all(CLAMP_CANDIDATE_FILTERS.map(([field, op, v]) =>
    base.where(field, op, v).select('netSettlementPaise', 'manualRefund', 'gatewayPartialRefund', 'paidAt').limit(CLAMP_CANDIDATE_CAP + 1).get()))
  const rows = new Map<string, Row>()
  for (const s of snaps) for (const d of s.docs.slice(0, CLAMP_CANDIDATE_CAP)) rows.set(d.id, d.data() as Row)
  let correctionPaise = 0
  for (const r of rows.values()) if (!keep || keep(r)) correctionPaise += releaseClampCorrectionPaise(r)
  return { correctionPaise, candidates: rows.size, capped: snaps.some(s => s.size > CLAMP_CANDIDATE_CAP) }
}
