// P2.3 · WS4-D3 — dispute LOSS SUMMARY reconstruction: PURE (no Admin SDK), deterministic, integer paise.
//
// The financial reversal (reversePlatformTransactionAndDebit, 'disputed') and the dispute's final summary are separate
// transactions. A retry / concurrent LOST that reaches the reversal AFTER it committed gets { reversed: false, debited: 0 }
// (the row is already 'disputed') — that no-op result must never be written as the loss. This rebuilds the summary from
// the AUTHORITATIVE evidence only, and says plainly what it cannot prove:
//
//   settlement row platformTransactions/{ptxId}
//     status 'disputed'                      → the in-place dispute reversal of THIS row committed (the only writer of
//                                              'disputed' is that reversal); it does not say WHICH dispute (attribution
//                                              is checked by the caller)
//     netSettlementPaise − gatewayPartialRefund.reversedNetPaise
//                                            → the reversed net (frozen once 'disputed': a partial reversal needs 'completed')
//   clawback walletClawbacks/clawback_{ptxId} (clawbackService.clawbackId)
//     absent                                 → no shortfall: the whole reversed net was debited
//     present, reason 'dispute', same row, organizer and reversalAmountPaise, and UNTOUCHED
//                                            → a shortfall; recoveredAmountPaise is still the initial debit
//     present but touched since creation     → a shortfall; the initial debit is NOT provable (unknown, never guessed)
//     present but not this reversal's        → ambiguous (unknown)
//
// "Untouched" (verified against every clawback writer — writeClawbackOnShortfall creates createdAt == updatedAt in one
// write; release recovery, waive and off-platform recovery each set a new updatedAt and their own fields):
//   updatedAt == createdAt, no lastRecovery, no off-platform recovery, not resolved, recovered + outstanding == reversal,
//   and status 'partially_recovered' iff recovered > 0 (else 'open') — the exact shape the creation writes.

export type LossSummarySource = 'reconstructed'

export interface ReconstructedLossSummary {
  /** the settlement row proves the dispute reversal of this row committed */
  reversed: true
  /** the reversed organizer net (integer paise), null when the row's amounts are not valid */
  reversedNetPaise: number | null
  /** what the reversal actually debited from the organizer; null = not provable from the evidence */
  debitedPaise: number | null
  /** a clawback (shortfall) exists; null = its existence could not be attributed to this reversal */
  insolvent: boolean | null
  debitKnown: boolean
  rowStatus: 'disputed'
  source: LossSummarySource
  reversedByThisDelivery: false
  /** why the debit is (or is not) known — evidence, for review */
  evidence: 'no_clawback' | 'clawback_untouched' | 'clawback_changed_since_reversal' | 'clawback_not_this_reversal' | 'row_amounts_invalid'
}

export type LossReconstruction =
  | { ok: true; summary: ReconstructedLossSummary }
  | { ok: false; reason: 'row_missing' | 'row_not_disputed' }

type Doc = Record<string, unknown>
const nonNegInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})

/** PURE — a Firestore Timestamp (or any { seconds, nanoseconds } / toMillis value) as a comparable key; null when absent. */
function tsKey(v: unknown): string | null {
  const t = v as { seconds?: unknown; nanoseconds?: unknown; _seconds?: unknown; _nanoseconds?: unknown; toMillis?: () => number } | null
  if (!t || typeof t !== 'object') return null
  const s = t.seconds ?? t._seconds, n = t.nanoseconds ?? t._nanoseconds
  if (typeof s === 'number' && typeof n === 'number') return `${s}.${n}`
  return typeof t.toMillis === 'function' ? `ms${t.toMillis()}` : null
}

/** PURE — the reversed organizer net from the row: netSettlementPaise − gatewayPartialRefund.reversedNetPaise
 *  − disputePartialLoss.reversedNetPaise (WS4-C: the shared cap; absent ⇒ 0, so unchanged on every other row; null if invalid). */
export function reversedNetOf(row: Doc): number | null {
  const net = nonNegInt(row.netSettlementPaise)
  const of = (raw: unknown) => (raw === undefined || raw === null ? 0 : nonNegInt(raw))
  const partial = of(rec(row.gatewayPartialRefund).reversedNetPaise), disputePartial = of(rec(row.disputePartialLoss).reversedNetPaise)
  if (net === null || partial === null || disputePartial === null || partial + disputePartial > net) return null
  return net - partial - disputePartial
}

// ─── P2.3 · WS4-C — a dispute PARTIAL loss summary, reconstructed (recovery only; the ledger transaction writes it itself) ───
export interface ReconstructedPartialLossSummary {
  kind: 'partial'
  reversed: true
  /** the organizer net THIS partial loss reversed (its negative row) — null when the row is unreadable */
  reversedNetPaise: number | null
  debitedPaise: number | null
  insolvent: boolean | null
  debitKnown: boolean
  /** the settlement row stays 'completed' (a partial loss never flips it) */
  rowStatus: 'completed'
  partialRowId: string
  source: LossSummarySource
  reversedByThisDelivery: false
  evidence: ReconstructedLossSummary['evidence'] | 'partial_row_missing' | 'partial_not_recorded_on_row'
}

/**
 * PURE — the summary of ONE dispute's partial loss from the AUTHORITATIVE evidence: the row's disputePartialLoss naming the
 * dispute, its negative row ptx_{reg}_dsppartial_{disputeId} (−share) and that row's clawback (clawback_{partialRowId}).
 * The debit is proven exactly as for a full reversal (untouchedDisputeClawbackDebit on THIS reversal); unknown ⇒ null.
 */
export function reconstructPartialLossSummary(input: { disputeId: string; partialRowId: string; row: Doc | null; partialRow: Doc | null; clawback: Doc | null }): { ok: true; summary: ReconstructedPartialLossSummary } | { ok: false; reason: 'row_missing' | 'partial_not_recorded_on_row' | 'partial_row_missing' } {
  const { row, partialRow } = input
  if (!row) return { ok: false, reason: 'row_missing' }
  const ids = rec(row.disputePartialLoss).disputeIds
  if (!Array.isArray(ids) || !ids.includes(input.disputeId)) return { ok: false, reason: 'partial_not_recorded_on_row' }
  if (!partialRow) return { ok: false, reason: 'partial_row_missing' }
  const base = { kind: 'partial' as const, reversed: true as const, rowStatus: 'completed' as const, partialRowId: input.partialRowId, source: 'reconstructed' as const, reversedByThisDelivery: false as const }
  const n = partialRow.netSettlementPaise
  const share = typeof n === 'number' && Number.isSafeInteger(n) && n <= 0 ? -n : null
  if (share === null) return { ok: true, summary: { ...base, reversedNetPaise: null, debitedPaise: null, insolvent: null, debitKnown: false, evidence: 'row_amounts_invalid' } }
  if (!input.clawback) return { ok: true, summary: { ...base, reversedNetPaise: share, debitedPaise: share, insolvent: false, debitKnown: true, evidence: 'no_clawback' } }
  const c = untouchedDisputeClawbackDebit({ ptxId: input.partialRowId, row, clawback: input.clawback, reversedNetPaise: share })
  if (!c.mine) return { ok: true, summary: { ...base, reversedNetPaise: share, debitedPaise: null, insolvent: null, debitKnown: false, evidence: 'clawback_not_this_reversal' } }
  if (!c.untouched) return { ok: true, summary: { ...base, reversedNetPaise: share, debitedPaise: null, insolvent: true, debitKnown: false, evidence: 'clawback_changed_since_reversal' } }
  return { ok: true, summary: { ...base, reversedNetPaise: share, debitedPaise: c.debitedPaise, insolvent: true, debitKnown: true, evidence: 'clawback_untouched' } }
}

/** PURE — is this clawback the untouched shortfall record of THIS row's dispute reversal? Returns the initial debit. */
export function untouchedDisputeClawbackDebit(input: { ptxId: string; row: Doc; clawback: Doc; reversedNetPaise: number }): { mine: boolean; untouched: boolean; debitedPaise: number | null } {
  const c = input.clawback
  const reversal = nonNegInt(c.reversalAmountPaise), recovered = nonNegInt(c.recoveredAmountPaise), outstanding = nonNegInt(c.outstandingAmountPaise)
  const mine = c.reason === 'dispute' && c.transactionId === input.ptxId && c.organizerUid === input.row.organizerUid && reversal === input.reversedNetPaise
  if (!mine || reversal === null || recovered === null || outstanding === null) return { mine, untouched: false, debitedPaise: null }
  const created = tsKey(c.createdAt), updated = tsKey(c.updatedAt)
  const offPlatform = c.offPlatformRecoveredAmountPaise
  const untouched = created !== null && created === updated
    && c.lastRecovery === undefined
    && (offPlatform === undefined || offPlatform === null || offPlatform === 0) && c.offPlatformRecoveries === undefined
    && (c.resolvedAt === null || c.resolvedAt === undefined) && (c.resolvedBy === null || c.resolvedBy === undefined)
    && outstanding > 0 && recovered + outstanding === reversal
    && c.status === (recovered > 0 ? 'partially_recovered' : 'open')
  return { mine, untouched, debitedPaise: untouched ? recovered : null }
}

/**
 * PURE — the loss summary of a dispute reversal that committed, from the row and the row's canonical clawback
 * (null when absent). Never invents an amount: an unprovable debit is null with debitKnown false.
 */
export function reconstructLossSummary(input: { ptxId: string; row: Doc | null; clawback: Doc | null }): LossReconstruction {
  const { row } = input
  if (!row) return { ok: false, reason: 'row_missing' }
  if (row.status !== 'disputed') return { ok: false, reason: 'row_not_disputed' }
  const base = { reversed: true as const, rowStatus: 'disputed' as const, source: 'reconstructed' as const, reversedByThisDelivery: false as const }
  const reversedNetPaise = reversedNetOf(row)
  if (reversedNetPaise === null) {
    return { ok: true, summary: { ...base, reversedNetPaise: null, debitedPaise: null, insolvent: null, debitKnown: false, evidence: 'row_amounts_invalid' } }
  }
  if (!input.clawback) {
    // no shortfall record: the reversal debited the whole reversed net (a shortfall would have written clawback_{ptxId}
    // in the SAME transaction as the debit)
    return { ok: true, summary: { ...base, reversedNetPaise, debitedPaise: reversedNetPaise, insolvent: false, debitKnown: true, evidence: 'no_clawback' } }
  }
  const c = untouchedDisputeClawbackDebit({ ptxId: input.ptxId, row, clawback: input.clawback, reversedNetPaise })
  if (!c.mine) return { ok: true, summary: { ...base, reversedNetPaise, debitedPaise: null, insolvent: null, debitKnown: false, evidence: 'clawback_not_this_reversal' } }
  if (!c.untouched) return { ok: true, summary: { ...base, reversedNetPaise, debitedPaise: null, insolvent: true, debitKnown: false, evidence: 'clawback_changed_since_reversal' } }
  return { ok: true, summary: { ...base, reversedNetPaise, debitedPaise: c.debitedPaise, insolvent: true, debitKnown: true, evidence: 'clawback_untouched' } }
}
