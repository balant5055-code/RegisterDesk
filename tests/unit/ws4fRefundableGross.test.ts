// P2.3 · WS4-F (F2) — the refundable GROSS after a dispute chargeback, as PURE rules (integer paise). The transaction-level
// behaviour (the reservation, the manual request, the race with a partial loss) is on real Firestore in
// tests/emulator/p23DisputePartialLoss.emu.test.ts (F2.* / F3.*).

import { describe, it, expect, vi } from 'vitest'
// manualRefundRules pulls the Admin SDK in through confirmedTransfer — the existing manualRefundRules unit test stubs it the same way
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import { refundBalance, planRefund, disputeRecoveredGross } from '@/lib/refunds/refundOperations'
import { checkRefundAmount } from '@/lib/refunds/manualRefundRules'
import { resumeCanonical, resumeBlockers } from '@/lib/disputes/disputeLossResumeRules'
import { intentRefundChecks } from '@/lib/finance/reconciliation/reconRules'

const op = (id: string, o: Record<string, unknown>) => ({ [id]: { operationId: id, kind: 'partial', amountPaise: 0, status: 'initiating', refundId: null, by: 'a', createdAtMs: 1, leaseUntilMs: 2, ...o } })
const bal = (o: Partial<Parameters<typeof refundBalance>[0]> = {}) => refundBalance({ chargedPaise: 10_000, gatewayRefundsPaise: {}, manualRefundedPaise: 0, operations: {}, ...o })

describe('disputeRecoveredGross — one authoritative definition, from the ORIGINAL settlement row', () => {
  it('a partial loss: its lost gross; a full loss (row disputed in place): the whole charge; nothing: 0', () => {
    expect(disputeRecoveredGross({ status: 'completed', disputePartialLoss: { lostGrossPaise: 3_333 } }, 10_000)).toBe(3_333)
    expect(disputeRecoveredGross({ status: 'disputed' }, 10_000)).toBe(10_000)
    expect(disputeRecoveredGross({ status: 'completed' }, 10_000)).toBe(0)
    expect(disputeRecoveredGross(null, 10_000)).toBe(0)
    // a child reversal row is never read as the original (no 'disputed' child is a full loss)
    expect(disputeRecoveredGross({ status: 'disputed', parentTransactionId: 'ptx_r1' }, 10_000)).toBe(0)
    for (const bad of [-1, 1.5, '3333', null]) expect(disputeRecoveredGross({ status: 'completed', disputePartialLoss: { lostGrossPaise: bad } }, 10_000)).toBe(0)
    // a refunded-in-place row (a gateway / manual full refund) is not a dispute recovery
    expect(disputeRecoveredGross({ status: 'refunded' }, 10_000)).toBe(0)
  })
})

describe('refundBalance / planRefund (gateway reservations)', () => {
  it('F2.1 / F2.2 — ₹100 charge, ₹33.33 chargeback: ₹66.67 is the most (a PARTIAL refund); ₹66.68 is refused', () => {
    const b = bal({ disputeRecoveredPaise: 3_333 })
    expect(b).toEqual({ chargedPaise: 10_000, refundedPaise: 0, inFlightPaise: 0, disputeRecoveredPaise: 3_333, disputePendingPaise: 0, disputeBlocked: false, disputeFullPending: false, remainingPaise: 6_667 })
    expect(planRefund(b, 6_667)).toEqual({ ok: true, kind: 'partial', amountPaise: 6_667 })
    expect(planRefund(b, 6_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect(planRefund(b, 1)).toEqual({ ok: true, kind: 'partial', amountPaise: 1 })
    expect(planRefund(b, undefined)).toMatchObject({ ok: false, code: 'AMOUNT_REQUIRED' })     // never "the whole charge"
  })
  it('F2.3 / F2.8 — chargeback + a counted ₹40 refund ⇒ ₹26.67 left; nothing counted twice (refunds and recovery are separate inputs)', () => {
    const b = bal({ gatewayRefundsPaise: { r1: 4_000 }, disputeRecoveredPaise: 3_333 })
    expect(b).toMatchObject({ refundedPaise: 4_000, disputeRecoveredPaise: 3_333, remainingPaise: 2_667 })
    expect(planRefund(b, 2_667)).toEqual({ ok: true, kind: 'partial', amountPaise: 2_667 })
    expect(planRefund(b, 2_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
  })
  it('F2.5 — in-flight reservations count too; the remainder waits for an in-flight refund (unchanged rule)', () => {
    const b = bal({ disputeRecoveredPaise: 3_333, operations: op('a', { amountPaise: 4_000 }) })
    expect(b.remainingPaise).toBe(2_667)
    expect(planRefund(b, 3_000)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect(planRefund(b, 2_667)).toMatchObject({ ok: false, code: 'REFUND_IN_PROGRESS' })
    expect(planRefund(b, 2_666)).toEqual({ ok: true, kind: 'partial', amountPaise: 2_666 })
  })
  it('F2.7 — a full dispute loss leaves nothing (remaining clamps to 0, never negative)', () => {
    const b = bal({ gatewayRefundsPaise: { r1: 1_000 }, disputeRecoveredPaise: 10_000 })
    expect(b.remainingPaise).toBe(0)
    expect(planRefund(b, 1)).toMatchObject({ ok: false, code: 'NOTHING_LEFT_TO_REFUND' })
  })
  it('F2.9 — no dispute: every existing result is unchanged (final / partial / in progress / legacy full)', () => {
    expect(planRefund(bal(), undefined)).toEqual({ ok: true, kind: 'final', amountPaise: 10_000 })
    expect(planRefund(bal(), 10_000)).toEqual({ ok: true, kind: 'final', amountPaise: 10_000 })
    expect(planRefund(bal(), 4_000)).toEqual({ ok: true, kind: 'partial', amountPaise: 4_000 })
    expect(planRefund(bal({ gatewayRefundsPaise: { r1: 4_000 } }), 6_000)).toEqual({ ok: true, kind: 'final', amountPaise: 6_000 })
    expect(planRefund(bal({ operations: op('a', { amountPaise: 4_000 }) }), 6_000)).toMatchObject({ ok: false, code: 'REFUND_IN_PROGRESS' })
    expect(bal().disputeRecoveredPaise).toBe(0)
    for (const bad of [-5, 1.5, '3333', null, undefined]) expect(bal({ disputeRecoveredPaise: bad }).remainingPaise).toBe(10_000)
  })
})

describe('checkRefundAmount (manual requests)', () => {
  it('F2.4 — the dispute recovery is not refundable again; boundaries in paise; unchanged without one', () => {
    expect(checkRefundAmount(6_667, 10_000, 0, 3_333)).toEqual({ ok: true, amountPaise: 6_667, fullRefund: true })
    expect(checkRefundAmount(6_668, 10_000, 0, 3_333)).toEqual({ ok: false, code: 'EXCEEDS_REFUNDABLE' })
    expect(checkRefundAmount(2_667, 10_000, 4_000, 3_333)).toEqual({ ok: true, amountPaise: 2_667, fullRefund: true })
    expect(checkRefundAmount(2_668, 10_000, 4_000, 3_333)).toEqual({ ok: false, code: 'EXCEEDS_REFUNDABLE' })
    expect(checkRefundAmount(1, 10_000, 0, 10_000)).toEqual({ ok: false, code: 'EXCEEDS_REFUNDABLE' })
    expect(checkRefundAmount(10_000, 10_000, 0)).toEqual({ ok: true, amountPaise: 10_000, fullRefund: true })
    expect(checkRefundAmount(10_000, 10_000, 0, -5)).toEqual({ ok: true, amountPaise: 10_000, fullRefund: true })
  })
})

describe('the partial loss sees refunds already RESERVED (race with a refund) and requested manual refunds (C6)', () => {
  const d = { status: 'open', reviewOpen: true, ptxId: 'ptx_reg1', orderId: 'order_1', paymentId: 'pay_1', registrationId: 'reg1', organizerUid: 'org1', amountPaise: 3_333, reviewReasons: ['partial_or_mismatched_dispute_amount'], events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 3_333, amountDeductedPaise: 3_333 } } }
  const row = { status: 'completed', organizerUid: 'org1', sourceId: 'reg1', gatewayPaymentId: 'pay_1', netSettlementPaise: 9_000, platformFeeTotalPaise: 1_000, releaseStatus: 'released' }
  const intent = (o: Record<string, unknown> = {}) => ({ amount: 10_000, paymentId: 'pay_1', registrationId: 'reg1', gatewayRefundsPaise: {}, ...o })
  const B = (i: Record<string, unknown>) => resumeBlockers({ disputeId: 'd1', requestId: 'req_aaaaaaaa', nowMs: 1, expectedReversalNetPaise: 3_000, dispute: d, ptxId: 'ptx_reg1', row, intent: i, intentId: 'order_1', others: [], othersCapped: false, lostDeliveries: [], mode: 'partial' }).blockers
  it('partial mode only: the charge left excludes in-flight refund operations', () => {
    expect(resumeCanonical(d, intent({ refundOperations: op('a', { amountPaise: 7_000 }) }), row, 'partial').remainingChargePaise).toBe(3_000)
    expect(resumeCanonical(d, intent({ refundOperations: op('a', { amountPaise: 7_000 }) }), row).remainingChargePaise).toBe(10_000)   // full / resume: unchanged
    expect(B(intent({ refundOperations: op('a', { amountPaise: 7_000 }) }))).toContain('loss_not_partial')
    expect(B(intent({ refundOperations: op('a', { amountPaise: 6_000 }) }))).toEqual([])          // 3333 < 4000: still partial
    expect(B(intent({ refundOperations: op('a', { amountPaise: 7_000, status: 'failed' }) }))).toEqual([])   // a failed one reserves nothing
  })
  it('C6 — a manual refund merely REQUESTED (on the intent) blocks, as a completed one (on the row) does', () => {
    expect(B(intent({ manualRefundsPaise: { m1: 1_000 } }))).toContain('manual_refund_present')
    expect(B(intent())).toEqual([])
  })
})

describe('reconciliation — refund_exceeds_charge counts the dispute partial chargeback (read-only)', () => {
  const run = (it: Record<string, unknown>, ledger: Record<string, unknown> | null) => intentRefundChecks({ id: 'order_1', intent: { amount: 10_000, registrationId: 'reg1', ...it }, registration: null, ledger, records: new Map(), nowMs: 1 }).totals.map(x => x.kind)
  it('refunds + chargeback above the charge ⇒ refund_exceeds_charge; at the charge ⇒ nothing', () => {
    expect(run({ gatewayRefundsPaise: { r1: 6_667 } }, { status: 'completed', disputePartialLoss: { lostGrossPaise: 3_333 } })).toEqual([])
    expect(run({ gatewayRefundsPaise: { r1: 6_668 } }, { status: 'completed', disputePartialLoss: { lostGrossPaise: 3_333 } })).toEqual(['refund_exceeds_charge'])
    expect(run({ manualRefundsPaise: { m1: 6_668 } }, { status: 'completed', disputePartialLoss: { lostGrossPaise: 3_333 } })).toEqual(['refund_exceeds_charge'])
  })
  it('unchanged for ordinary refunds; a full-loss row records no gross and is not compared here', () => {
    expect(run({ gatewayRefundsPaise: { r1: 10_001 } }, null)).toEqual(['refund_exceeds_charge'])
    expect(run({ gatewayRefundsPaise: { r1: 10_000 } }, null)).toEqual([])
    expect(run({ gatewayRefundsPaise: { r1: 5_000 } }, { status: 'disputed' })).toEqual([])
  })
})
