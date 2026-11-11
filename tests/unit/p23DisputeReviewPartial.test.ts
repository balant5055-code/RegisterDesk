// P2.3 · WS4-F (F1) — review acknowledgement of a dispute whose loss was applied as a PARTIAL loss (WS4-C). The row stays
// 'completed', so the full-loss rule ('disputed') cannot prove it; partialLossAckBlockers proves it from the row's
// disputePartialLoss, the dispute's summary and the dispute's own negative ledger row. Real Firestore:
// tests/emulator/p23DisputePartialLoss.emu.test.ts (M25).

import { describe, it, expect } from 'vitest'
import { acknowledgementBlockers, partialLossAckBlockers, blockerLabel } from '@/lib/disputes/disputeReviewRules'

const ID = 'disp_1', PTX = 'ptx_r1'
const lost = (o: Record<string, unknown> = {}) => ({
  status: 'lost', outcome: 'lost', lossApplied: true, holdActive: false, reviewOpen: true, reviewReasons: ['closed_without_outcome'], ptxId: PTX, registrationId: 'r1',
  loss: { kind: 'partial', reversed: true, debitedPaise: 3_000, partial: { reversalNetPaise: 3_000, partialRowId: 'ptx_r1_dsppartial_disp_1' } }, ...o,
})
const row = (o: Record<string, unknown> = {}) => ({ status: 'completed', releaseStatus: 'released', netSettlementPaise: 9_000, disputePartialLoss: { disputeIds: [ID], reversedNetPaise: 3_000, lostGrossPaise: 3_333 }, ...o })
const neg = (o: Record<string, unknown> = {}) => ({ netSettlementPaise: -3_000, disputeId: ID, parentTransactionId: PTX, status: 'disputed', ...o })

describe('F1 · a proven partial loss is acknowledgeable', () => {
  it('row completed, naming only this dispute, summary = row = negative row ⇒ no blocker', () => {
    expect(acknowledgementBlockers(ID, lost(), row(), neg())).toEqual([])
    // a reconstructed (recovery) summary states reversedNetPaise instead of loss.partial
    expect(acknowledgementBlockers(ID, lost({ loss: { kind: 'partial', source: 'reconstructed', reversedNetPaise: 3_000 } }), row(), neg())).toEqual([])
  })
})

describe('F1 · reasons the partial confirmation resolved stay history, not blockers', () => {
  const confirmed = (o: Record<string, unknown> = {}) => lost({
    reviewReasons: ['partial_or_mismatched_dispute_amount', 'closed_without_outcome'],
    reviewResolution: { via: 'confirm_partial_loss', resolvedReasons: ['partial_or_mismatched_dispute_amount'], unresolvedReasons: [], reviewClosed: true },
    adminConfirmation: { action: 'confirm_partial_loss' }, ...o,
  })
  it('a review opened after the confirmation (CLOSED) is acknowledgeable', () => {
    expect(acknowledgementBlockers(ID, confirmed(), row(), neg())).toEqual([])
  })
  it('only the server\'s own partial confirmation counts; a reason it did NOT resolve still blocks', () => {
    expect(acknowledgementBlockers(ID, confirmed({ reviewResolution: { via: 'confirm_full_loss', resolvedReasons: ['partial_or_mismatched_dispute_amount'] } }), row(), neg())).toContain('unresolved_reason:partial_or_mismatched_dispute_amount')
    expect(acknowledgementBlockers(ID, confirmed({ adminConfirmation: undefined }), row(), neg())).toContain('unresolved_reason:partial_or_mismatched_dispute_amount')
    expect(acknowledgementBlockers(ID, confirmed({ loss: { kind: undefined, reversed: true } }), row({ status: 'disputed' }))).toContain('unresolved_reason:partial_or_mismatched_dispute_amount')
    expect(acknowledgementBlockers(ID, confirmed({ reviewReasons: ['partial_or_mismatched_dispute_amount', 'won_after_lost'] }), row(), neg())).toEqual(['unresolved_reason:won_after_lost'])
  })
})

describe('F1 · confirmed FULL loss: reasons confirm_full_loss resolved stay history; the full-loss evidence is still required', () => {
  const full = (o: Record<string, unknown> = {}) => ({
    status: 'lost', outcome: 'lost', lossApplied: true, holdActive: false, reviewOpen: true, ptxId: PTX,
    reviewReasons: ['closed_without_outcome', 'lost_while_in_review'],
    loss: { reversed: true, debitedPaise: 9_000, debitKnown: true },
    reviewResolution: { via: 'confirm_full_loss', resolvedReasons: ['closed_without_outcome', 'lost_while_in_review'], unresolvedReasons: [], reviewClosed: true },
    adminConfirmation: { action: 'confirm_full_loss' }, ...o,
  })
  const disputedRow = { status: 'disputed', releaseStatus: 'released', netSettlementPaise: 9_000 }
  it('acknowledgeable: the retained historical reason was resolved by the server\'s own confirm_full_loss, row disputed', () => {
    expect(acknowledgementBlockers(ID, full(), disputedRow)).toEqual([])
  })
  it('a NEW / unresolved reason (won_after_lost) still blocks', () => {
    expect(acknowledgementBlockers(ID, full({ reviewReasons: ['lost_while_in_review', 'won_after_lost'] }), disputedRow)).toEqual(['unresolved_reason:won_after_lost'])
  })
  it('tampered resolution metadata is never trusted', () => {
    const B = (o: Record<string, unknown>) => acknowledgementBlockers(ID, full(o), disputedRow)
    expect(B({ adminConfirmation: undefined })).toContain('unresolved_reason:lost_while_in_review')                          // no confirmation record
    expect(B({ adminConfirmation: { action: 'confirm_partial_loss' } })).toContain('unresolved_reason:lost_while_in_review')   // actions disagree
    expect(B({ reviewResolution: { via: 'client', resolvedReasons: ['lost_while_in_review'] }, adminConfirmation: { action: 'client' } })).toContain('unresolved_reason:lost_while_in_review')
    expect(B({ reviewResolution: undefined })).toContain('unresolved_reason:lost_while_in_review')
    // a reason outside confirm_full_loss's own allowlist is never released, even if listed as resolved
    expect(B({ reviewReasons: ['lost_after_won'], reviewResolution: { via: 'confirm_full_loss', resolvedReasons: ['lost_after_won'] } })).toContain('unresolved_reason:lost_after_won')
  })
  it('missing / inconsistent full-loss evidence still blocks (row not disputed, loss not applied, row missing)', () => {
    expect(acknowledgementBlockers(ID, full(), { ...disputedRow, status: 'completed' })).toContain('ledger_not_reversed_by_this_dispute')
    expect(acknowledgementBlockers(ID, full({ lossApplied: false }), disputedRow)).toEqual(expect.arrayContaining(['loss_not_applied', 'unresolved_reason:lost_while_in_review']))
    expect(acknowledgementBlockers(ID, full(), null)).toContain('settlement_row_unreadable')
  })
  it('partial-loss evidence never satisfies a full-loss acknowledgement, nor the reverse', () => {
    // a full confirmation on a PARTIAL loss record: the resolution does not count, and the partial evidence path applies
    expect(acknowledgementBlockers(ID, full({ loss: { kind: 'partial', partial: { reversalNetPaise: 3_000 } } }), row(), neg())).toContain('unresolved_reason:lost_while_in_review')
    // a partial confirmation on a FULL loss record: does not count either
    expect(acknowledgementBlockers(ID, full({ reviewResolution: { via: 'confirm_partial_loss', resolvedReasons: ['closed_without_outcome', 'lost_while_in_review'] }, adminConfirmation: { action: 'confirm_partial_loss' } }), disputedRow)).toContain('unresolved_reason:lost_while_in_review')
    // a row naming the dispute in disputePartialLoss does not stand in for 'disputed'
    expect(acknowledgementBlockers(ID, full(), row())).toContain('ledger_not_reversed_by_this_dispute')
  })
})

describe('F1 · never accepted on weaker evidence', () => {
  const B = (d: Record<string, unknown>, r: Record<string, unknown> | null, p?: Record<string, unknown> | null) => acknowledgementBlockers(ID, d, r, p)
  it('lost + lossApplied alone is not enough: the negative row must be read and present', () => {
    expect(B(lost(), row(), undefined)).toEqual(['partial_loss_unverified'])
    expect(B(lost(), row(), null)).toEqual(['partial_loss_row_missing'])
    expect(partialLossAckBlockers(ID, lost(), null, neg())).toEqual(['partial_loss_unverified'])
  })
  it('the row must name THIS dispute (another id alone, or several ids, never suffice)', () => {
    expect(B(lost(), row({ disputePartialLoss: { disputeIds: ['disp_other'], reversedNetPaise: 3_000 } }), neg())).toContain('partial_loss_not_on_row')
    expect(B(lost(), row({ disputePartialLoss: { disputeIds: [ID, 'disp_other'], reversedNetPaise: 3_000 } }), neg())).toContain('partial_loss_ambiguous')
    expect(B(lost(), row({ disputePartialLoss: undefined }), neg())).toContain('partial_loss_not_on_row')
  })
  it('a missing / invalid / inconsistent summary is refused', () => {
    expect(B(lost({ loss: { kind: 'partial' } }), row(), neg())).toContain('partial_loss_summary_invalid')
    expect(B(lost({ loss: { kind: 'partial', partial: { reversalNetPaise: 0 } } }), row(), neg())).toContain('partial_loss_summary_invalid')
    expect(B(lost({ loss: { kind: 'partial', partial: { reversalNetPaise: 2_999 } } }), row(), neg({ netSettlementPaise: -2_999 }))).toContain('partial_loss_summary_mismatch')   // ≠ row cumulative
    for (const p of [neg({ netSettlementPaise: -2_999 }), neg({ disputeId: 'disp_other' }), neg({ parentTransactionId: 'ptx_other' })]) expect(B(lost(), row(), p), JSON.stringify(p)).toContain('partial_loss_summary_mismatch')
  })
  it('a row reversed in place as well (partial / full conflict) is refused — the full rule never rescues a partial summary', () => {
    expect(B(lost(), row({ status: 'disputed' }), neg())).toContain('partial_loss_row_state_conflict')
    expect(B(lost(), row({ status: 'refunded' }), neg())).toContain('partial_loss_row_state_conflict')
  })
  it('every other blocker still applies (protection, reasons, unreadable row, refused reversal)', () => {
    expect(B(lost({ holdActive: true }), row(), neg())).toContain('protection_active')
    expect(B(lost({ reviewReasons: ['won_after_lost'] }), row(), neg())).toContain('unresolved_reason:won_after_lost')
    expect(B(lost(), null, neg())).toEqual(expect.arrayContaining(['settlement_row_unreadable', 'partial_loss_unverified']))
    expect(B(lost({ lossError: 'X' }), row(), neg())).toContain('loss_reversal_refused')
    expect(B(lost({ lossApplied: false }), row(), neg())).toEqual(['loss_not_applied'])
  })
  it('the FULL-loss rule is unchanged: a non-partial summary still requires the row \'disputed\', even if the row names the dispute', () => {
    const full = lost({ loss: { reversed: true, debitedPaise: 9_000 } })
    expect(B(full, row({ status: 'disputed', disputePartialLoss: undefined }))).toEqual([])
    expect(B(full, row())).toEqual(['ledger_not_reversed_by_this_dispute'])
  })
  it('every new blocker has a label', () => {
    for (const c of ['partial_loss_unverified', 'partial_loss_not_on_row', 'partial_loss_ambiguous', 'partial_loss_row_state_conflict', 'partial_loss_summary_invalid', 'partial_loss_summary_mismatch', 'partial_loss_row_missing']) expect(blockerLabel(c), c).not.toBe(c)
  })
})
