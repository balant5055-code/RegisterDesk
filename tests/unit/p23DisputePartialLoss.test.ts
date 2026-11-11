// P2.3 · WS4-C — PARTIAL dispute loss accounting: the PURE rules (proportional math under the ONE cumulative cap, C1 evidence,
// partial-mode eligibility C2/C6/C7, recovery), the reconciliation rules, the panel model, and SOURCE guards proving the
// webhook never applies a partial loss and the ledger transaction is the only partial money path.
// Real Firestore (the 24-item matrix, both concurrency orders): tests/emulator/p23DisputePartialLoss.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  planPartialLoss, partialLossEvidence, partialTakeoverRecoverable, partialLossRowId, partialLossDisputeIds, rowHasPartialLoss,
  CONFIRM_PARTIAL_LOSS_ACTION, PARTIAL_RESOLVABLE_REASONS,
} from '@/lib/disputes/disputePartialLossRules'
import {
  resumeBlockers, parseResumeInput, resumeRequestFingerprint, lossActionMode, resumeCanonical, executionFenceVerdict, resumeBlockerLabel,
  CONFIRM_LOSS_ACTION,
} from '@/lib/disputes/disputeLossResumeRules'
import { partialReversedNet, organizerNetReversedByPartials, disputePartialReversedNet, disputePartialLostGross, gatewayPartialRefundedGross } from '@/lib/finance/ledgerReversal'
import { reversedNetOf, reconstructPartialLossSummary } from '@/lib/disputes/disputeLossSummary'
import { reversalChecks, partialLossRowCheck, lossSummaryCheck, disputeCheck, lostAfterWonProtectionCheck } from '@/lib/finance/reconciliation/reconRules'
import { lossProcessingCheck } from '@/lib/disputes/disputeLossProcessingRecon'
import { LOSS_ACTION_KEYS, failClosedActions, recommendLossAction } from '@/lib/disputes/disputeLossViewRules'
import { expectedFor, attemptFromRecovery, payloadOf, isFinancialAction, formMissing, emptyForm, amountToType } from '@/components/admin/finance-operations/disputeLossPanelModel'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const strip = (t: string) => t.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
const NOW = Date.UTC(2026, 10, 7, 12)
const PTX = 'ptx_reg1'
// a PARTIAL LOST as the webhook leaves it: review (partial_or_mismatched_dispute_amount), signed LOST 3,000 of a 9,000 charge
const dsp = (o: Record<string, unknown> = {}) => ({
  status: 'review', reviewOpen: true, ptxId: PTX, orderId: 'order_1', paymentId: 'pay_1', registrationId: 'reg1', organizerUid: 'org1', amountPaise: 3_000,
  reviewReasons: ['partial_or_mismatched_dispute_amount'],
  events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 3_000, amountDeductedPaise: 3_000, phase: 'chargeback' } }, ...o,
})
const row = (o: Record<string, unknown> = {}) => ({ status: 'completed', organizerUid: 'org1', sourceId: 'reg1', gatewayPaymentId: 'pay_1', netSettlementPaise: 8_000, platformFeeTotalPaise: 500, releaseStatus: 'released', ...o })
const intent = (o: Record<string, unknown> = {}) => ({ amount: 9_000, paymentId: 'pay_1', registrationId: 'reg1', gatewayRefundsPaise: {}, ...o })
// round(8000 × 3000 ÷ 9000) = round(2666.67) = 2667 · fee round(500 × 3000 ÷ 9000) = 167
const SHARE = 2_667
type Bo = { d?: Record<string, unknown> | null; r?: Record<string, unknown> | null; i?: Record<string, unknown> | null; others?: Array<{ id: string; status: unknown; lossApplied: unknown }>; deliveries?: Array<{ amountPaise: unknown; amountDeductedPaise?: unknown }>; expected?: number; partialRow?: Record<string, unknown> | null; mode?: 'resume' | 'confirm' | 'partial'; skipLock?: boolean }
const run = (o: Bo = {}) => {
  const d = o.d === undefined ? dsp() : o.d
  return resumeBlockers({ disputeId: 'd1', requestId: 'req_aaaaaaaa', nowMs: NOW, expectedReversalNetPaise: o.expected ?? SHARE, dispute: d, ptxId: PTX, row: o.r === undefined ? row() : o.r, intent: o.i === undefined ? intent() : o.i, intentId: 'order_1', others: o.others ?? [], othersCapped: false, lostDeliveries: o.deliveries ?? [], partialRow: o.partialRow, mode: o.mode ?? 'partial', skipLock: o.skipLock })
}
const B = (o: Bo = {}) => run(o).blockers

describe('C4 / C5 / C8 — the proportional share under ONE cumulative cap (planPartialLoss)', () => {
  it('positive-paise Math.round of net × lost ÷ charged; the fee share is separate (information only)', () => {
    expect(planPartialLoss({ chargedPaise: 9_000, row: row(), lossGrossPaise: 3_000 })).toEqual({ reversalNetPaise: SHARE, feeSharePaise: 167, completesGross: false, netPaise: 8_000, priorReversedNetPaise: 0, remainingNetBeforePaise: 8_000, priorGrossPaise: 0 })
    // .5 rounds up (Math.round): net 1, charged 2, lost 1 → 0.5 → 1
    expect(planPartialLoss({ chargedPaise: 2, row: row({ netSettlementPaise: 1, platformFeeTotalPaise: 0 }), lossGrossPaise: 1 })?.reversalNetPaise).toBe(1)
  })
  it('C5 — gateway partial refunds, manual refunds and dispute partial losses share ONE cap (gross and net priors)', () => {
    const r = row({ gatewayPartialRefund: { refundedGrossPaise: 3_000, reversedNetPaise: 2_667, platformFeeReversedPaise: 167 }, manualRefund: { refundedGrossPaise: 1_000, reversedNetPaise: 889 } })
    const p = planPartialLoss({ chargedPaise: 9_000, row: r, lossGrossPaise: 3_000 })!
    expect(p.priorGrossPaise).toBe(4_000); expect(p.priorReversedNetPaise).toBe(3_556); expect(p.remainingNetBeforePaise).toBe(4_444)
    expect(p.reversalNetPaise).toBe(SHARE); expect(p.completesGross).toBe(false)
  })
  it('C4 — the event that completes the charge takes EXACTLY the remaining net (no residue, no over-reversal)', () => {
    const r = row({ gatewayPartialRefund: { refundedGrossPaise: 6_000, reversedNetPaise: 5_334, platformFeeReversedPaise: 334 } })
    const p = planPartialLoss({ chargedPaise: 9_000, row: r, lossGrossPaise: 3_000 })!
    expect(p.completesGross).toBe(true); expect(p.reversalNetPaise).toBe(8_000 - 5_334); expect(p.feeSharePaise).toBe(500 - 334)
  })
  it('the cap: never more than the net left, 0 when nothing is left', () => {
    expect(planPartialLoss({ chargedPaise: 9_000, row: row({ gatewayPartialRefund: { refundedGrossPaise: 100, reversedNetPaise: 7_000 } }), lossGrossPaise: 3_000 })!.reversalNetPaise).toBe(1_000)
    expect(planPartialLoss({ chargedPaise: 9_000, row: row({ disputePartialLoss: { lostGrossPaise: 100, reversedNetPaise: 8_000 } }), lossGrossPaise: 3_000 })!.reversalNetPaise).toBe(0)
  })
  it('invalid inputs ⇒ null (never a guessed amount)', () => {
    for (const [c, r, l] of [[0, row(), 1], [9_000, row({ netSettlementPaise: -1 }), 1], [9_000, row({ netSettlementPaise: 1.5 }), 1], [9_000, row(), 0], [9_000, row(), 1.5]] as const) expect(planPartialLoss({ chargedPaise: c, row: r, lossGrossPaise: l })).toBeNull()
  })
  it('the shared helpers: partial kinds counted once each; absent ⇒ 0 (every existing row unchanged)', () => {
    expect(partialReversedNet(row())).toBe(0); expect(organizerNetReversedByPartials(row())).toBe(0)
    const r = row({ gatewayPartialRefund: { reversedNetPaise: 10, refundedGrossPaise: 11 }, disputePartialLoss: { reversedNetPaise: 20, lostGrossPaise: 21 }, manualRefund: { reversedNetPaise: 30 } })
    expect(partialReversedNet(r)).toBe(30); expect(organizerNetReversedByPartials(r)).toBe(60)
    expect(disputePartialReversedNet(r.disputePartialLoss)).toBe(20); expect(disputePartialLostGross(r.disputePartialLoss)).toBe(21); expect(gatewayPartialRefundedGross(r.gatewayPartialRefund)).toBe(11)
    for (const bad of [-5, 1.5, '7', null]) expect(disputePartialReversedNet({ reversedNetPaise: bad })).toBe(0)
    expect(reversedNetOf(row({ disputePartialLoss: { reversedNetPaise: SHARE } }))).toBe(8_000 - SHARE)
    expect(reversedNetOf(row({ disputePartialLoss: { reversedNetPaise: 9_000 } }))).toBeNull()
  })
})

describe('C1 — the signed PARTIAL LOST evidence (partialLossEvidence)', () => {
  const ev = (d: Record<string, unknown>, remaining = 9_000, lostDeliveries: Array<{ amountPaise: unknown; amountDeductedPaise?: unknown }> = []) => partialLossEvidence({ dispute: d, remainingChargePaise: remaining, lostDeliveries })
  it('amount = amount_deducted = the recorded amount > 0, strictly below the charge left', () => {
    expect(ev(dsp())).toEqual({ problems: [], lossGrossPaise: 3_000 })
  })
  it('any disagreement, a zero / invalid amount or a loss not below the charge left is review only', () => {
    expect(ev(dsp({ events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 3_000, amountDeductedPaise: 2_999 } } })).problems).toEqual(['partial_amount_disagrees'])
    expect(ev(dsp({ events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 3_000 } } })).problems).toEqual(['partial_amount_disagrees'])
    expect(ev(dsp({ amountPaise: 2_000 })).problems).toEqual(['partial_amount_disagrees'])
    expect(ev(dsp({ amountPaise: 0, events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 0, amountDeductedPaise: 0 } } })).problems).toEqual(['partial_amount_disagrees'])
    expect(ev(dsp(), 3_000).problems).toEqual(['loss_not_partial'])
    expect(ev(dsp(), 2_999).problems).toEqual(['loss_not_partial'])
    expect(ev(dsp(), 3_001).problems).toEqual([])
  })
  it('every recorded LOST delivery states the same amount AND deduction (an older record without the deduction is tolerated)', () => {
    expect(ev(dsp(), 9_000, [{ amountPaise: 3_000, amountDeductedPaise: 3_000 }, { amountPaise: 3_000 }]).problems).toEqual([])
    expect(ev(dsp(), 9_000, [{ amountPaise: 3_100, amountDeductedPaise: 3_000 }]).problems).toEqual(['lost_delivery_amount_conflict'])
    expect(ev(dsp(), 9_000, [{ amountPaise: 3_000, amountDeductedPaise: 2_000 }]).problems).toEqual(['lost_delivery_amount_conflict'])
    expect(ev(dsp(), 9_000, [{ amountPaise: 3_000, amountDeductedPaise: null }]).problems).toEqual(['lost_delivery_amount_conflict'])
  })
})

describe('C2 / C6 / C7 — eligibility in mode partial (resumeBlockers)', () => {
  it('eligible: a reviewed partial LOST on a released, completed row; the canonical figure is the share', () => {
    const r = run()
    expect(r.blockers).toEqual([])
    expect(r.canonical?.reversedNetPaise).toBe(SHARE)
    expect(r.canonical?.partial).toMatchObject({ reversalNetPaise: SHARE, feeSharePaise: 167 })
    expect(B({ d: dsp({ status: 'open', reviewOpen: false, reviewReasons: [] }) })).toEqual([])
    expect(B({ d: dsp({ reviewReasons: PARTIAL_RESOLVABLE_REASONS }) })).toEqual([])
  })
  it('status: open or review only — lost / won / closed refused', () => {
    for (const s of ['lost', 'won', 'closed']) expect(B({ d: dsp({ status: s }) }), s).toContain('status_not_open_or_review')
  })
  it('released settlements only; the row must be completed; C6 a manual refund blocks; the charge must be known', () => {
    for (const rs of ['pending', 'held', undefined]) expect(B({ r: row({ releaseStatus: rs }) }), String(rs)).toContain('settlement_not_released')
    for (const st of ['disputed', 'refunded', 'pending']) expect(B({ r: row({ status: st }) }), st).toContain('row_not_completed')
    expect(B({ r: row({ manualRefund: { reversedNetPaise: 100 } }) })).toContain('manual_refund_present')
    expect(B({ i: intent({ amount: 0 }) })).toContain('charge_unknown')
  })
  it('C1 inside eligibility; a LOST not below the charge left (gateway refunds counted) is not partial', () => {
    expect(B({ d: dsp({ events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 3_000, amountDeductedPaise: 1 } } }) })).toContain('partial_amount_disagrees')
    expect(B({ i: intent({ gatewayRefundsPaise: { rf1: 6_000 } }) })).toContain('loss_not_partial')
    expect(B({ deliveries: [{ amountPaise: 3_000, amountDeductedPaise: 2 }] })).toContain('lost_delivery_amount_conflict')
  })
  it('C7 — a row already carrying ANOTHER dispute\'s partial loss takes no second one; full / resume modes are blocked too', () => {
    const r = row({ disputePartialLoss: { disputeIds: ['d0'], reversedNetPaise: 100, lostGrossPaise: 300 } })
    expect(B({ r })).toContain('dispute_partial_loss_present')
    expect(B({ r: row({ disputePartialLoss: { reversedNetPaise: 100 } }) })).toContain('dispute_partial_loss_present')   // state without ids: fail closed
    for (const mode of ['resume', 'confirm'] as const) expect(B({ r, mode, d: dsp({ status: mode === 'resume' ? 'lost' : 'review' }) }), mode).toContain('dispute_partial_loss_present')
  })
  it('WON evidence, unresolved review reasons, attribution and the stale-screen guard all still block', () => {
    expect(B({ d: dsp({ events: { ...dsp().events, payment_dispute_won: { entityStatus: 'won' } } }) })).toContain('contradictory_won_evidence')
    expect(B({ d: dsp({ reviewReasons: ['partial_or_mismatched_dispute_amount', 'won_after_lost'] }) })).toContain('unresolved_reason:won_after_lost')
    expect(B({ others: [{ id: 'd2', status: 'lost', lossApplied: true }] })).toContain('attribution_ambiguous')
    expect(B({ expected: 8_000 })).toContain('expected_amount_mismatch')   // the FULL net is not the partial figure
    expect(B({ expected: SHARE + 1 })).toContain('expected_amount_mismatch')
  })
  it('already applied for THIS dispute ⇒ only loss_already_applied (+ the stale-screen guard on its OWN recorded share)', () => {
    const applied = row({ disputePartialLoss: { disputeIds: ['d1'], reversedNetPaise: SHARE, lostGrossPaise: 3_000 } })
    const lostD = dsp({ status: 'lost', lossApplied: true })
    expect(B({ r: applied, d: lostD, partialRow: { netSettlementPaise: -SHARE } })).toEqual(['loss_already_applied'])
    expect(B({ r: applied, d: lostD, partialRow: { netSettlementPaise: -SHARE }, expected: 1 })).toEqual(['loss_already_applied', 'expected_amount_mismatch'])
    expect(B({ r: applied, d: lostD, partialRow: null })).toEqual(['loss_already_applied', 'reversed_net_unknown'])
  })
  it('the full / resume rules are UNCHANGED on a row without a partial loss (the charge left counts dispute partial gross only when present)', () => {
    expect(resumeCanonical(dsp(), intent(), row()).remainingChargePaise).toBe(9_000)
    expect(resumeCanonical(dsp(), intent(), row({ disputePartialLoss: { lostGrossPaise: 3_000 } })).remainingChargePaise).toBe(6_000)
    expect(resumeCanonical(dsp(), intent(), row()).reversedNetPaise).toBe(8_000)
    expect(resumeCanonical(dsp(), intent(), row()).partial).toBeUndefined()
  })
})

describe('input, fingerprint, the fence\'s action check, takeover recovery', () => {
  const ok = { reason: 'Dashboard shows a partial chargeback of ₹30.', requestId: 'req_12345678', dashboardVerified: true, expectedReversalNetPaise: SHARE }
  it('confirm_partial_loss is its own action, tagged; the fingerprint differs from resume / confirm for the same input', () => {
    const p = parseResumeInput('d1', { ...ok, action: CONFIRM_PARTIAL_LOSS_ACTION }, CONFIRM_PARTIAL_LOSS_ACTION)
    expect(p).toEqual({ ok: true, req: { disputeId: 'd1', reason: ok.reason, requestId: ok.requestId, dashboardVerified: true, expectedReversalNetPaise: SHARE, evidenceUrl: null, action: CONFIRM_PARTIAL_LOSS_ACTION } })
    expect(parseResumeInput('d1', { ...ok, action: CONFIRM_LOSS_ACTION }, CONFIRM_PARTIAL_LOSS_ACTION)).toMatchObject({ ok: false, code: 'INVALID_ACTION' })
    expect(parseResumeInput('d1', { ...ok, action: CONFIRM_PARTIAL_LOSS_ACTION, amountPaise: 3_000 }, CONFIRM_PARTIAL_LOSS_ACTION)).toMatchObject({ ok: false, code: 'UNEXPECTED_FIELD' })
    expect(lossActionMode({ action: CONFIRM_PARTIAL_LOSS_ACTION })).toBe('partial')
    const req = (p as { req: Parameters<typeof resumeRequestFingerprint>[0] }).req
    const fp = resumeRequestFingerprint(req)
    expect(fp).not.toBe(resumeRequestFingerprint({ ...req, action: CONFIRM_LOSS_ACTION })); expect(fp).not.toBe(resumeRequestFingerprint({ ...req, action: undefined }))
  })
  it('the fence refuses a partial ticket on a record of another action (and the reverse)', () => {
    const lr = { generation: 2, requestId: 'r', state: 'executing', claimGeneration: 2, fingerprint: 'f', ptxId: PTX, action: CONFIRM_PARTIAL_LOSS_ACTION }
    const base = { requestId: 'r', generation: 2, fingerprint: 'f', ptxId: PTX, authorizationValid: true }
    expect(executionFenceVerdict({ ...base, lossResume: lr, action: CONFIRM_PARTIAL_LOSS_ACTION })).toBeNull()
    expect(executionFenceVerdict({ ...base, lossResume: lr, action: CONFIRM_LOSS_ACTION })).toBe('state_invalid')
    expect(executionFenceVerdict({ ...base, lossResume: { ...lr, action: CONFIRM_LOSS_ACTION }, action: CONFIRM_PARTIAL_LOSS_ACTION })).toBe('state_invalid')
  })
  it('a takeover of an EXPIRED lease may only complete the bookkeeping of THIS dispute\'s recorded partial loss', () => {
    const applied = row({ disputePartialLoss: { disputeIds: ['d1'] } })
    expect(partialTakeoverRecoverable(['loss_already_applied'], 'expired', applied, 'd1')).toBe(true)
    expect(partialTakeoverRecoverable(['loss_already_applied'], 'held', applied, 'd1')).toBe(false)
    expect(partialTakeoverRecoverable(['loss_already_applied', 'expected_amount_mismatch'], 'expired', applied, 'd1')).toBe(false)
    expect(partialTakeoverRecoverable(['loss_already_applied'], 'expired', row(), 'd1')).toBe(false)
    expect(partialTakeoverRecoverable(['loss_already_applied'], 'expired', applied, 'd9')).toBe(false)
    expect(partialTakeoverRecoverable([], 'expired', applied, 'd1')).toBe(false)
  })
  it('ids, labels and the audit facts', () => {
    expect(partialLossRowId('reg1', 'd1')).toBe('ptx_reg1_dsppartial_d1')
    expect(partialLossDisputeIds(row({ disputePartialLoss: { disputeIds: ['a', 3, 'b'] } }))).toEqual(['a', 'b'])
    expect(rowHasPartialLoss(row())).toBe(false)
    for (const c of ['settlement_not_released', 'dispute_partial_loss_present', 'manual_refund_present', 'partial_amount_disagrees', 'loss_not_partial', 'status_not_open_or_review', 'nothing_left_to_reverse']) expect(resumeBlockerLabel(c), c).not.toBe(c)
    for (const a of ['dispute.partial_loss_confirm_authorized', 'dispute.partial_loss_confirmed']) {
      expect(AUDIT_ACTIONS as readonly string[]).toContain(a)
      expect(isFinancialAuditEntry({ entityType: 'dispute', action: a })).toBe(true)
    }
  })
})

describe('recovery — reconstructPartialLossSummary (never invents an amount)', () => {
  const applied = row({ disputePartialLoss: { disputeIds: ['d1'], reversedNetPaise: SHARE } })
  const pr = { netSettlementPaise: -SHARE }
  const R = (o: Partial<Parameters<typeof reconstructPartialLossSummary>[0]>) => reconstructPartialLossSummary({ disputeId: 'd1', partialRowId: 'ptx_reg1_dsppartial_d1', row: applied, partialRow: pr, clawback: null, ...o })
  it('no clawback ⇒ the whole share was debited', () => {
    expect(R({})).toEqual({ ok: true, summary: expect.objectContaining({ kind: 'partial', reversedNetPaise: SHARE, debitedPaise: SHARE, insolvent: false, debitKnown: true, evidence: 'no_clawback', rowStatus: 'completed' }) })
  })
  it('an untouched clawback of THIS partial row proves the debit; a touched / foreign one does not', () => {
    const ts = { seconds: 1, nanoseconds: 2 }
    const c = { reason: 'dispute', transactionId: 'ptx_reg1_dsppartial_d1', organizerUid: 'org1', reversalAmountPaise: SHARE, recoveredAmountPaise: 1_000, outstandingAmountPaise: SHARE - 1_000, status: 'partially_recovered', createdAt: ts, updatedAt: ts, resolvedAt: null, resolvedBy: null }
    expect(R({ clawback: c })).toMatchObject({ ok: true, summary: { debitedPaise: 1_000, insolvent: true, debitKnown: true, evidence: 'clawback_untouched' } })
    expect(R({ clawback: { ...c, updatedAt: { seconds: 9, nanoseconds: 0 } } })).toMatchObject({ ok: true, summary: { debitedPaise: null, debitKnown: false, evidence: 'clawback_changed_since_reversal' } })
    expect(R({ clawback: { ...c, transactionId: PTX } })).toMatchObject({ ok: true, summary: { debitedPaise: null, debitKnown: false, evidence: 'clawback_not_this_reversal' } })
  })
  it('missing evidence ⇒ not reconstructible', () => {
    expect(R({ row: null })).toEqual({ ok: false, reason: 'row_missing' })
    expect(R({ row: row() })).toEqual({ ok: false, reason: 'partial_not_recorded_on_row' })
    expect(R({ partialRow: null })).toEqual({ ok: false, reason: 'partial_row_missing' })
    expect(R({ partialRow: { netSettlementPaise: 5 } })).toMatchObject({ ok: true, summary: { reversedNetPaise: null, debitKnown: false, evidence: 'row_amounts_invalid' } })
  })
})

describe('reconciliation — report only', () => {
  const kinds = (xs: Array<{ kind: string }>) => xs.map(x => x.kind)
  const applied = (o: Record<string, unknown> = {}) => row({ disputePartialLoss: { disputeIds: ['d1'], reversedNetPaise: SHARE, lostGrossPaise: 3_000, platformFeeReversedPaise: 167 }, ...o })
  it('reversal rows: the dispute partial loss has its own negative row whose −net equals the recorded reversed net', () => {
    const ok = reversalChecks(PTX, applied(), new Map([['ptx_reg1_dsppartial_d1', { netSettlementPaise: -SHARE }]]))
    expect(ok).toEqual({ out: [], compared: 1 })
    expect(kinds(reversalChecks(PTX, applied(), new Map([['ptx_reg1_dsppartial_d1', null]])).out)).toEqual(['reversal_row_missing'])
    expect(kinds(reversalChecks(PTX, applied(), new Map([['ptx_reg1_dsppartial_d1', { netSettlementPaise: -1 }]])).out)).toEqual(['reversal_amount_mismatch'])
    expect(reversalChecks(PTX, row(), new Map())).toEqual({ out: [], compared: 0 })   // unchanged on every other row
  })
  it('the row: ambiguous, cap exceeded (C5), fee share above the fee (C8), partial / full conflict (C7), malformed', () => {
    expect(partialLossRowCheck(PTX, row())).toEqual([])
    expect(partialLossRowCheck(PTX, applied())).toEqual([])
    expect(kinds(partialLossRowCheck(PTX, applied({ disputePartialLoss: { disputeIds: ['d1', 'd2'], reversedNetPaise: 10, lostGrossPaise: 10, platformFeeReversedPaise: 0 } })))).toEqual(['dispute_partial_loss_ambiguous'])
    expect(kinds(partialLossRowCheck(PTX, applied({ gatewayPartialRefund: { reversedNetPaise: 6_000 } })))).toEqual(['partial_reversal_cap_exceeded'])
    expect(kinds(partialLossRowCheck(PTX, applied({ gatewayPartialRefund: { platformFeeReversedPaise: 400 } })))).toEqual(['partial_fee_share_exceeds_fee'])
    expect(kinds(partialLossRowCheck(PTX, applied({ status: 'disputed' })))).toEqual(['dispute_partial_full_conflict'])
    expect(kinds(partialLossRowCheck(PTX, applied({ disputePartialLoss: { reversedNetPaise: -1, disputeIds: ['d1'] } })))).toEqual(['malformed_amount'])
  })
  const lossDoc = (o: Record<string, unknown> = {}) => ({ status: 'lost', lossApplied: true, ptxId: PTX, organizerUid: 'org1', loss: { kind: 'partial', reversed: true, debitedPaise: SHARE, insolvent: false, debitKnown: true, partial: { reversalNetPaise: SHARE, outstandingPaise: 0, clawbackId: null } }, ...o })
  it('the dispute: a consistent partial summary reports nothing; each disagreement is a dispute_loss_summary_mismatch', () => {
    expect(lossSummaryCheck('d1', lossDoc(), applied(), 1, { netSettlementPaise: -SHARE })).toEqual([])
    expect(lossSummaryCheck('d1', lossDoc(), applied(), 1, undefined)).toEqual([])       // partial row not read: not compared
    const one = (d: Record<string, unknown>, l: Record<string, unknown> | null, p?: Record<string, unknown> | null) => lossSummaryCheck('d1', d, l, 1, p)
    expect(one(lossDoc(), row(), { netSettlementPaise: -SHARE })[0]).toMatchObject({ kind: 'dispute_loss_summary_mismatch', severity: 'high', reason: expect.stringMatching(/not on its settlement row/) })
    expect(one(lossDoc(), applied(), null)[0]).toMatchObject({ severity: 'high', reason: expect.stringMatching(/negative ledger row does not exist/) })
    expect(one(lossDoc(), applied(), { netSettlementPaise: -1 })[0]).toMatchObject({ severity: 'high', reason: expect.stringMatching(/differs from its negative ledger row/) })
    expect(one(lossDoc(), applied({ status: 'disputed' }), { netSettlementPaise: -SHARE })[0]).toMatchObject({ severity: 'high', reason: expect.stringMatching(/conflict/) })
    expect(one(lossDoc({ loss: { kind: 'partial', debitedPaise: 1, insolvent: false, partial: { reversalNetPaise: SHARE, outstandingPaise: 0, clawbackId: null } } }), applied(), { netSettlementPaise: -SHARE })[0]).toMatchObject({ severity: 'medium', reason: expect.stringMatching(/debited \+ clawback/) })
    expect(one(lossDoc({ loss: { kind: 'partial', debitedPaise: 1_000, insolvent: true, partial: { reversalNetPaise: SHARE, outstandingPaise: SHARE - 1_000, clawbackId: null } } }), applied(), { netSettlementPaise: -SHARE })[0]).toMatchObject({ severity: 'medium', reason: expect.stringMatching(/shortfall flag/) })
    // a reconstructed (recovery) summary: share from reversedNetPaise; no clawback arithmetic asserted
    expect(one(lossDoc({ loss: { kind: 'partial', source: 'reconstructed', reversedNetPaise: SHARE, debitedPaise: null, insolvent: true, debitKnown: false } }), applied(), { netSettlementPaise: -SHARE }).map(x => x.severity)).toEqual(['info'])
  })
  it('disputeCheck passes the partial row through; lost-after-won counts the dispute partial reversal', () => {
    expect(disputeCheck('d1', lossDoc(), applied(), { lossAppliedOnRow: 1, partialRow: { netSettlementPaise: -SHARE } })).toEqual([])
    const law = { status: 'won', reviewReasons: ['lost_after_won'], holdActive: false, ptxId: PTX, exposurePaise: 1 }
    expect(lostAfterWonProtectionCheck('d1', law, row({ disputePartialLoss: { reversedNetPaise: 8_000 } }))).toEqual([])
    expect(lostAfterWonProtectionCheck('d1', law, row({ disputePartialLoss: { reversedNetPaise: 7_999 } }))).toHaveLength(1)
  })
  it('the processing check: a COMPLETED partial request is consistent with a completed row naming the dispute', () => {
    const lr = { generation: 1, requestId: 'req_aaaaaaaa', state: 'completed', completedGeneration: 1, action: CONFIRM_PARTIAL_LOSS_ACTION, outcome: 'reversal_completed' }
    const ctx = { nowMs: NOW, otherDisputesApplied: 0, audits: null }
    expect(lossProcessingCheck('d1', lossDoc({ lossResume: lr }), applied(), ctx)).toEqual([])
    expect(lossProcessingCheck('d1', lossDoc({ lossResume: lr }), row(), ctx)[0]?.reason).toMatch(/records no partial loss for this dispute/)
    // a completed FULL request still requires a 'disputed' row (unchanged)
    expect(lossProcessingCheck('d1', lossDoc({ lossResume: { ...lr, action: 'resume_pending_loss' } }), applied(), ctx)[0]?.reason).toMatch(/not disputed/)
  })
})

describe('the view rules and the panel model — the partial action uses ITS OWN server figure', () => {
  it('the action keys, the fail-closed set and the recommendation include confirm_partial_loss', () => {
    expect(LOSS_ACTION_KEYS).toEqual(['finalize_loss_summary', 'resume_pending_loss', 'confirm_full_loss', 'confirm_partial_loss'])
    expect(Object.keys(failClosedActions())).toEqual([...LOSS_ACTION_KEYS])
    expect(recommendLossAction({ confirm_partial_loss: { eligible: true } })).toBe('confirm_partial_loss')
  })
  it('expectedFor: the partial share for confirm_partial_loss, the full net for the others (never computed in the browser)', () => {
    const v = { amounts: { expectedReversalNetPaise: 8_000, partial: { expectedReversalNetPaise: SHARE } } }
    expect(expectedFor(v, 'confirm_partial_loss')).toBe(SHARE); expect(expectedFor(v, 'confirm_full_loss')).toBe(8_000); expect(expectedFor(v, 'resume_pending_loss')).toBe(8_000)
    expect(expectedFor({ amounts: { expectedReversalNetPaise: 8_000, partial: null } }, 'confirm_partial_loss')).toBeNull()
    expect(expectedFor(null, 'confirm_partial_loss')).toBeNull()
  })
  it('the form, the recovery and the exact payload of a partial confirmation', () => {
    expect(isFinancialAction('confirm_partial_loss')).toBe(true)
    const f = { ...emptyForm('confirm_partial_loss'), reason: 'Partial chargeback confirmed.', dashboardVerified: true, typedAmount: amountToType(SHARE) }
    expect(formMissing(f, SHARE)).toEqual([])
    expect(formMissing({ ...f, typedAmount: amountToType(8_000) }, SHARE)).toHaveLength(1)
    const a = attemptFromRecovery({ action: 'confirm_partial_loss', requestId: 'req_12345678', reason: 'x y z', expectedReversalNetPaise: SHARE, evidenceUrl: null })
    expect(a).toMatchObject({ action: 'confirm_partial_loss', expectedReversalNetPaise: SHARE, source: 'recovery' })
    expect(payloadOf(a!)).toEqual({ action: 'confirm_partial_loss', reason: 'x y z', requestId: 'req_12345678', dashboardVerified: true, expectedReversalNetPaise: SHARE })
  })
})

describe('SOURCE guards — the webhook never applies a partial loss; one ledger transaction is the partial money path', () => {
  const webhook = strip(src('lib/disputes/paymentDisputes.ts'))
  const tx = strip(src('lib/disputes/disputePartialLoss.ts'))
  const resume = strip(src('lib/disputes/disputeLossResume.ts'))
  it('the webhook: no partial-loss call; a LOST on a row carrying a partial loss goes to review (C7)', () => {
    expect(webhook).not.toMatch(/applyDisputePartialLoss|disputePartialLoss\.|dsppartial/)
    expect(webhook).toContain("const blockers = [...lossBlockers(), ...(rowHasPartialLoss(ptx) ? ['dispute_partial_loss_present'] : [])]")
    expect(src('app/api/webhooks/razorpay/route.ts')).not.toMatch(/disputePartialLoss|confirm_partial_loss/)
  })
  it('the ledger transaction: fence REQUIRED and run before any write; one transaction; idempotent on the row; never an organizer credit', () => {
    expect(tx).toContain("if (!opts?.fence) throw new Error('PARTIAL_LOSS_FENCE_REQUIRED')")
    expect(tx.match(/adminDb\.runTransaction/g)).toHaveLength(1)
    const body = tx.slice(tx.indexOf('adminDb.runTransaction'))
    const fence = body.indexOf('await opts.fence(reader)')
    expect(fence).toBeGreaterThan(0)
    expect(fence).toBeLessThan(body.indexOf('tx.update(')); expect(fence).toBeLessThan(body.indexOf('tx.set('))
    expect(body.indexOf('if (partialLossDisputeIds(r).includes(disputeId)) return none(true)')).toBeLessThan(body.indexOf('tx.update('))
    expect(tx).toContain("computeReversalDebit(wallet, p.reversalNetPaise, 'available')")
    expect(tx).toContain("reason: 'dispute',")
    expect(tx).toContain("trigger: { kind: 'registration_refund', ref: partialRowId }")
    expect(tx).not.toMatch(/buildRevenueCreditUpdate|FieldValue\.increment\(|organizerWallets|walletTransactions|registrationRefunds|razorpay\.|reversePlatformTransactionAndDebit/)
    // the wallet is only ever reduced: available / pending decrease by the debit plan
    expect(tx).toContain('tx.update(walletRef, { pendingPaise: wallet.pendingPaise - debit.fromPending, availablePaise: newAvailable, inTransitPaise: newInTransit, updatedAt: now })')
  })
  it('the pipeline dispatches the partial mode to the ledger transaction (same fence) — nothing else changes for resume / confirm', () => {
    expect(resume).toContain("if (modeOf(input) === 'partial') await applyDisputePartialLoss(input.disputeId, a.ticket.ptxId, { fence: resumeExecutionFence(input, a.ticket) })")
    expect(resume).toContain("else refused = (await applyDisputeLoss(input.disputeId, a.ticket.ptxId, { fence: resumeExecutionFence(input, a.ticket) })).refused")
    expect(src('app/api/admin/disputes/[disputeId]/loss/route.ts')).toContain('const r = await confirmPartialLoss({ ...p.req, action: CONFIRM_PARTIAL_LOSS_ACTION, adminUid: gate.uid })')
  })
  it('the release path and its aggregates are untouched (a partial loss applies only to released rows)', () => {
    for (const f of ['lib/settlements/releaseAmount.ts', 'lib/settlements/releaseFunds.ts', 'lib/settlements/releaseAggregate.ts']) expect(src(f), f).not.toMatch(/disputePartialLoss|partialReversedNet/)
  })
})
