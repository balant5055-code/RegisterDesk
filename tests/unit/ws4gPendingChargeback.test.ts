// P2.3 · WS4-G — PENDING partial chargeback protection, the PURE rules: the webhook's classification of a verified LOST, the
// reservation entry lifecycle, the ONE gross definition (confirmed ⟂ pending, ambiguous fails closed), the refund rules, the
// partial confirmation's C1 with its own reservation, the display and the reconciliation checks. Real Firestore transactions:
// tests/emulator/p23DisputePartialLoss.emu.test.ts (G0–G12).

import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))   // refundRequests / manualRefundRules import the Admin SDK

import { classifyLostChargeback, nextChargebackEntry } from '@/lib/disputes/disputeChargebackReservation'
import { disputeChargebackGross, refundBalance, planRefund } from '@/lib/refunds/refundOperations'
import { checkRefundAmount } from '@/lib/refunds/manualRefundRules'
import { partialLossEvidence } from '@/lib/disputes/disputePartialLossRules'
import { resumeCanonical } from '@/lib/disputes/disputeLossResumeRules'
import { computeRefundability } from '@/lib/refunds/refundRequests'
import { chargebackReservationChecks, chargebackReservationMissingCheck, intentRefundChecks } from '@/lib/finance/reconciliation/reconRules'

const C = (o: Partial<Parameters<typeof classifyLostChargeback>[0]> = {}) => classifyLostChargeback({
  identityOk: true, status: 'open', applied: false, lostCmp: 'same', lost: { amountPaise: 3_333, amountDeductedPaise: 3_333 }, disputeAmountPaise: 3_333, remainingRefundablePaise: 10_000, ...o,
})

describe('classifyLostChargeback — only validated C1 evidence reserves an amount', () => {
  it('valid partial LOST ⇒ pending(amount)', () => {
    expect(C()).toEqual({ kind: 'pending', amountPaise: 3_333 })
    expect(C({ status: null })).toEqual({ kind: 'pending', amountPaise: 3_333 })            // a new record
    expect(C({ status: 'review' })).toEqual({ kind: 'pending', amountPaise: 3_333 })
  })
  it('unverifiable identity / already applied ⇒ nothing; a full-amount LOST ⇒ (WS4-H · H3) full_pending — the whole remaining gross', () => {
    expect(C({ identityOk: false })).toEqual({ kind: 'none', why: 'identity_unverified' })
    expect(C({ applied: true })).toEqual({ kind: 'none', why: 'already_applied' })
    expect(C({ remainingRefundablePaise: 3_333 })).toEqual({ kind: 'full_pending', amountPaise: 3_333 })
  })
  it('mismatched / changed / contradictory / oversized evidence ⇒ ambiguous (never an amount)', () => {
    expect(C({ lost: { amountPaise: 3_333, amountDeductedPaise: 3_000 } })).toEqual({ kind: 'ambiguous', reason: 'partial_amount_disagrees' })
    expect(C({ lost: { amountPaise: 3_333, amountDeductedPaise: undefined } })).toEqual({ kind: 'ambiguous', reason: 'partial_amount_disagrees' })
    expect(C({ disputeAmountPaise: 3_000 })).toEqual({ kind: 'ambiguous', reason: 'partial_amount_disagrees' })
    for (const bad of [0, -1, 1.5, null, '3333']) expect(C({ lost: { amountPaise: bad, amountDeductedPaise: bad }, disputeAmountPaise: bad }), String(bad)).toEqual({ kind: 'ambiguous', reason: 'partial_amount_disagrees' })
    expect(C({ lostCmp: 'changed' })).toEqual({ kind: 'ambiguous', reason: 'lost_amount_changed' })
    expect(C({ lostCmp: 'ambiguous' })).toEqual({ kind: 'ambiguous', reason: 'lost_amount_changed' })
    expect(C({ status: 'won' })).toEqual({ kind: 'ambiguous', reason: 'lost_after_won' })
    expect(C({ remainingRefundablePaise: 3_000 })).toEqual({ kind: 'ambiguous', reason: 'loss_exceeds_refundable_charge' })
    // a changed amount even after the loss was applied is conflicting evidence
    expect(C({ applied: true, lostCmp: 'changed' })).toEqual({ kind: 'ambiguous', reason: 'lost_amount_changed' })
  })
})

describe('nextChargebackEntry — duplicates change nothing; ambiguity is never downgraded; nothing is ever removed', () => {
  const meta = { recordedAt: 't', deliveryKey: 'k', eventType: 'payment.dispute.lost' }
  it('first pending / ambiguous are written', () => {
    expect(nextChargebackEntry(undefined, { kind: 'pending', amountPaise: 3_333 }, meta)).toEqual({ state: 'pending', amountPaise: 3_333, reason: null, ...meta })
    expect(nextChargebackEntry(undefined, { kind: 'ambiguous', reason: 'lost_after_won' }, meta)).toEqual({ state: 'ambiguous', amountPaise: null, reason: 'lost_after_won', ...meta })
  })
  it('the same pending again ⇒ no write; a different pending amount ⇒ ambiguous; ambiguous stays ambiguous; none ⇒ no write', () => {
    const p = { state: 'pending', amountPaise: 3_333 }
    expect(nextChargebackEntry(p, { kind: 'pending', amountPaise: 3_333 }, meta)).toBeNull()
    expect(nextChargebackEntry(p, { kind: 'pending', amountPaise: 3_500 }, meta)).toMatchObject({ state: 'ambiguous', reason: 'lost_amount_changed', amountPaise: null })
    expect(nextChargebackEntry({ state: 'ambiguous' }, { kind: 'pending', amountPaise: 3_333 }, meta)).toBeNull()
    expect(nextChargebackEntry(p, { kind: 'none', why: 'already_applied' }, meta)).toBeNull()
    expect(nextChargebackEntry(p, { kind: 'ambiguous', reason: 'lost_amount_changed' }, meta)).toMatchObject({ state: 'ambiguous' })
  })
})

describe('disputeChargebackGross — confirmed ⟂ pending; multiple disputes; ambiguous / malformed fail closed', () => {
  const row = (o: Record<string, unknown> = {}) => ({ status: 'completed', ...o })
  it('pending of several disputes add up; a dispute the row confirms is counted once (on the row)', () => {
    const e = { d1: { state: 'pending', amountPaise: 2_000 }, d2: { state: 'pending', amountPaise: 1_000 } }
    expect(disputeChargebackGross({ row: row(), chargedPaise: 10_000, entries: e })).toEqual({ confirmedPaise: 0, pendingPaise: 3_000, blocked: false, fullPending: false, pendingIds: ['d1', 'd2'], blockingIds: [], fullPendingIds: [] })
    const confirmed = row({ disputePartialLoss: { disputeIds: ['d1'], lostGrossPaise: 2_000 } })
    expect(disputeChargebackGross({ row: confirmed, chargedPaise: 10_000, entries: e })).toMatchObject({ confirmedPaise: 2_000, pendingPaise: 1_000, pendingIds: ['d2'] })
    expect(disputeChargebackGross({ row: row(), chargedPaise: 10_000, entries: e, excludeDisputeId: 'd1' })).toMatchObject({ pendingPaise: 1_000 })
  })
  it('ambiguous, unreadable, zero-amount or a non-map ⇒ blocked', () => {
    for (const bad of [{ d: { state: 'ambiguous' } }, { d: { state: 'weird' } }, { d: { state: 'pending', amountPaise: 0 } }, { d: null }, [1], 'x'])
      expect(disputeChargebackGross({ row: row(), chargedPaise: 10_000, entries: bad }).blocked, JSON.stringify(bad)).toBe(true)
    expect(disputeChargebackGross({ row: row(), chargedPaise: 10_000, entries: undefined })).toMatchObject({ blocked: false, pendingPaise: 0 })
  })
  it('a full loss: the whole charge is held (unchanged WS4-F rule)', () => {
    expect(disputeChargebackGross({ row: { status: 'disputed' }, chargedPaise: 10_000, entries: { d: { state: 'pending', amountPaise: 1 } } })).toMatchObject({ confirmedPaise: 10_000 })
  })
})

describe('refund rules — pending gross is not refundable; ambiguous blocks every path', () => {
  const bal = (o: Partial<Parameters<typeof refundBalance>[0]> = {}) => refundBalance({ chargedPaise: 10_000, gatewayRefundsPaise: {}, manualRefundedPaise: 0, operations: {}, ...o })
  it('gateway: ₹33.33 pending ⇒ ₹66.67 (partial), ₹66.68 refused; boundaries in paise', () => {
    const b = bal({ disputePendingPaise: 3_333 })
    expect(b).toEqual({ chargedPaise: 10_000, refundedPaise: 0, inFlightPaise: 0, disputeRecoveredPaise: 0, disputePendingPaise: 3_333, disputeBlocked: false, disputeFullPending: false, remainingPaise: 6_667 })
    expect(planRefund(b, 6_667)).toEqual({ ok: true, kind: 'partial', amountPaise: 6_667 })
    expect(planRefund(b, 6_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect(planRefund(b, undefined)).toMatchObject({ ok: false, code: 'AMOUNT_REQUIRED' })
    expect(bal({ disputeRecoveredPaise: 2_000, disputePendingPaise: 1_000, gatewayRefundsPaise: { r: 4_000 } }).remainingPaise).toBe(3_000)
  })
  it('gateway: ambiguous ⇒ DISPUTE_CHARGEBACK_UNDER_REVIEW before any amount check; remaining reported as 0', () => {
    const b = bal({ disputeBlocked: true })
    expect(b.remainingPaise).toBe(0)
    expect(planRefund(b, 1)).toMatchObject({ ok: false, status: 409, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    expect(planRefund(b, undefined)).toMatchObject({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    expect(bal({ disputeBlocked: 'yes' }).disputeBlocked).toBe(false)                         // only a real true blocks
  })
  it('manual: the same cap and the same fail-closed rule', () => {
    expect(checkRefundAmount(6_667, 10_000, 0, 3_333)).toMatchObject({ ok: true })
    expect(checkRefundAmount(6_668, 10_000, 0, 3_333)).toEqual({ ok: false, code: 'EXCEEDS_REFUNDABLE' })
    expect(checkRefundAmount(1, 10_000, 0, 0, true)).toEqual({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    expect(checkRefundAmount(0, 10_000, 0, 0, true)).toEqual({ ok: false, code: 'INVALID_AMOUNT' })
  })
})

describe('the partial confirmation — its own reservation, other disputes\' reservations, ambiguity', () => {
  const lostD = { disputeId: 'd1', amountPaise: 3_333, events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 3_333, amountDeductedPaise: 3_333 } } }
  it('C1: strictly below the charge left — or EQUAL to it when this dispute\'s own pending reservation states this amount', () => {
    expect(partialLossEvidence({ dispute: lostD, remainingChargePaise: 3_334, lostDeliveries: [] }).problems).toEqual([])
    expect(partialLossEvidence({ dispute: lostD, remainingChargePaise: 3_333, lostDeliveries: [] }).problems).toEqual(['loss_not_partial'])
    expect(partialLossEvidence({ dispute: lostD, remainingChargePaise: 3_333, lostDeliveries: [], ownReservedPaise: 3_333 }).problems).toEqual([])
    expect(partialLossEvidence({ dispute: lostD, remainingChargePaise: 3_332, lostDeliveries: [], ownReservedPaise: 3_333 }).problems).toEqual(['loss_not_partial'])
    expect(partialLossEvidence({ dispute: lostD, remainingChargePaise: 3_333, lostDeliveries: [], ownReservedPaise: 3_000 }).problems).toEqual(['loss_not_partial'])
  })
  it('the charge left excludes OTHER disputes\' pending gross (never its own); any ambiguous entry is reported', () => {
    const row = { status: 'completed', netSettlementPaise: 9_000 }
    const intent = (entries: unknown) => ({ amount: 10_000, gatewayRefundsPaise: {}, disputeChargebacks: entries })
    const both = { d1: { state: 'pending', amountPaise: 3_333 }, d2: { state: 'pending', amountPaise: 1_000 } }
    expect(resumeCanonical(lostD, intent(both), row, 'partial', 'd1')).toMatchObject({ remainingChargePaise: 9_000, ownReservedPaise: 3_333, chargebackBlocked: false })
    expect(resumeCanonical(lostD, intent({ ...both, d3: { state: 'ambiguous' } }), row, 'partial', 'd1')).toMatchObject({ chargebackBlocked: true })
    expect(resumeCanonical(lostD, intent({ d1: { state: 'ambiguous' } }), row, 'partial', 'd1')).toMatchObject({ chargebackBlocked: true, ownReservedPaise: null })
    // full / resume modes are unchanged
    expect(resumeCanonical(lostD, intent(both), row).remainingChargePaise).toBe(10_000)
  })
})

describe('computeRefundability (display) — never more than the server would allow', () => {
  const reg = { paymentStatus: 'paid', amount: 10_000 }
  it('pending and confirmed are both subtracted; ambiguous shows 0 with its own reason', () => {
    const intent = { amount: 10_000, paymentId: 'pay_1', provider: 'razorpay', gatewayRefundsPaise: {}, disputeChargebacks: { d2: { state: 'pending', amountPaise: 1_000 } } }
    const row = { status: 'completed', disputePartialLoss: { disputeIds: ['d1'], lostGrossPaise: 2_000 } }
    expect(computeRefundability(reg, intent, false, row)).toMatchObject({ remainingPaise: 7_000, disputeConfirmedPaise: 2_000, disputePendingPaise: 1_000, reasons: [] })
    expect(computeRefundability(reg, { ...intent, disputeChargebacks: { d2: { state: 'ambiguous' } } }, false, row)).toMatchObject({ remainingPaise: 0, reasons: ['chargeback_under_review'] })
    expect(computeRefundability(reg, { ...intent, disputeChargebacks: undefined }, false)).toMatchObject({ remainingPaise: 10_000, disputeConfirmedPaise: 0, disputePendingPaise: 0, reasons: [] })
  })
})

describe('reconciliation (read-only)', () => {
  const kinds = (xs: Array<{ kind: string }>) => xs.map(x => x.kind)
  it('ambiguous evidence ⇒ refund_blocked_dispute_evidence; a pending entry the row confirms ⇒ stale; a clean entry ⇒ nothing', () => {
    expect(chargebackReservationChecks('o1', { amount: 10_000, disputeChargebacks: { d1: { state: 'pending', amountPaise: 3_333 } } }, { status: 'completed' })).toEqual([])
    expect(kinds(chargebackReservationChecks('o1', { amount: 10_000, disputeChargebacks: { d1: { state: 'ambiguous' } } }, null))).toEqual(['refund_blocked_dispute_evidence'])
    expect(kinds(chargebackReservationChecks('o1', { amount: 10_000, disputeChargebacks: { d1: { state: 'pending', amountPaise: 3_333 } } }, { disputePartialLoss: { disputeIds: ['d1'] } }))).toEqual(['dispute_chargeback_reservation_stale'])
    expect(chargebackReservationChecks('o1', { amount: 10_000 }, null)).toEqual([])
  })
  it('a verified partial LOST without a reservation ⇒ missing (high); an applied one / a reserved one / no LOST ⇒ nothing', () => {
    const d = { reviewReasons: ['partial_or_mismatched_dispute_amount'], events: { payment_dispute_lost: { amountPaise: 3_333 } }, orderId: 'o1' }
    expect(chargebackReservationMissingCheck('d1', d, { amount: 10_000 })[0]).toMatchObject({ kind: 'dispute_chargeback_reservation_missing', severity: 'high', observedPaise: 3_333 })
    expect(chargebackReservationMissingCheck('d1', { ...d, lossApplied: true }, { amount: 10_000 })).toEqual([])
    expect(chargebackReservationMissingCheck('d1', d, { amount: 10_000, disputeChargebacks: { d1: { state: 'pending', amountPaise: 3_333 } } })).toEqual([])
    expect(chargebackReservationMissingCheck('d1', { ...d, events: {} }, { amount: 10_000 })).toEqual([])
    expect(chargebackReservationMissingCheck('d1', d, null)).toEqual([])
  })
  it('refund_exceeds_charge counts pending gross once, ordinary refunds unchanged', () => {
    const run = (it: Record<string, unknown>, ledger: Record<string, unknown> | null) => kinds(intentRefundChecks({ id: 'o1', intent: { amount: 10_000, registrationId: 'r1', ...it }, registration: null, ledger, records: new Map(), nowMs: 1 }).totals)
    const pending = { disputeChargebacks: { d1: { state: 'pending', amountPaise: 3_333 } } }
    expect(run({ gatewayRefundsPaise: { r: 6_667 }, ...pending }, { status: 'completed' })).toEqual([])
    expect(run({ gatewayRefundsPaise: { r: 6_668 }, ...pending }, { status: 'completed' })).toEqual(['refund_exceeds_charge'])
    // confirmed AND pending for the same dispute: counted once
    expect(run({ gatewayRefundsPaise: { r: 6_667 }, ...pending }, { status: 'completed', disputePartialLoss: { disputeIds: ['d1'], lostGrossPaise: 3_333 } })).toEqual([])
    expect(run({ gatewayRefundsPaise: { r: 10_000 } }, null)).toEqual([])
  })
})
