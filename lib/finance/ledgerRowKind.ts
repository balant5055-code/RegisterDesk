// PL-A7 · P2-17 — what a platformTransactions row IS, for the admin ledger. PURE.
//
// The ledger holds two kinds of row: the SALE row (ptx_{source}) and NEGATIVE REVERSAL rows that point at it through
// `parentTransactionId` — a manual refund (ptx_mrefund_…: gross −refund, net −share), a gateway partial refund
// (…_partial_{refundId}: gross 0, refundGrossPaise = the refund, net −share) and a dispute partial loss
// (…_dsppartial_{disputeId}: gross 0, lossGrossPaise, net −share). They used to render as unlabelled "₹-x Gross"
// lines. A full refund / full dispute loss reverses the sale row IN PLACE (its status becomes refunded / disputed).

export type LedgerRowKind = 'sale' | 'manual_refund' | 'gateway_partial_refund' | 'dispute_partial_loss' | 'reversal'

export interface LedgerRowMeaning {
  kind: LedgerRowKind
  /** short label for the row */
  label: string
  /** the money the attendee got back / the chargeback, in paise (positive), when the row is a reversal */
  returnedPaise: number | null
  /** the sale row this reversal belongs to */
  parentId: string | null
  /** what the NET column means for this row */
  netMeaning: string
}

const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? Math.abs(v) : null)

export function ledgerRowMeaning(row: {
  id: string; status?: string | null; parentTransactionId?: string | null; refundMethod?: string | null; reversalMethod?: string | null
  grossAmountPaise?: number | null; refundGrossPaise?: number | null; lossGrossPaise?: number | null
}): LedgerRowMeaning {
  const parent = typeof row.parentTransactionId === 'string' && row.parentTransactionId ? row.parentTransactionId : null
  if (!parent) {
    const inPlace = row.status === 'refunded' ? ' — fully refunded (reversed in place)' : row.status === 'disputed' ? ' — dispute lost (reversed in place)' : ''
    return { kind: 'sale', label: `Sale${inPlace}`, returnedPaise: null, parentId: null,
      netMeaning: inPlace ? 'Organizer net at sale; already debited back by the reversal' : 'Organizer net credited for this sale' }
  }
  if (row.refundMethod === 'manual') {
    return { kind: 'manual_refund', label: 'Manual refund (reversal)', returnedPaise: posInt(row.grossAmountPaise), parentId: parent,
      netMeaning: 'Organizer share debited back (negative)' }
  }
  if (row.refundMethod === 'gateway_partial') {
    return { kind: 'gateway_partial_refund', label: 'Partial refund (reversal)', returnedPaise: posInt(row.refundGrossPaise), parentId: parent,
      netMeaning: 'Organizer share debited back (negative)' }
  }
  if (row.reversalMethod === 'dispute_partial_loss' || /_dsppartial_/.test(row.id)) {
    return { kind: 'dispute_partial_loss', label: 'Partial dispute loss (reversal)', returnedPaise: posInt(row.lossGrossPaise), parentId: parent,
      netMeaning: 'Organizer share debited back (negative)' }
  }
  return { kind: 'reversal', label: 'Reversal', returnedPaise: posInt(row.refundGrossPaise ?? row.grossAmountPaise), parentId: parent,
    netMeaning: 'Organizer share debited back (negative)' }
}
