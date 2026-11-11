// P1-B — full and partial registration gateway refunds: the PURE rules (authoritative balance, amount planning,
// operation matching, F-09 proportional net + fee shares, the operation hold lift) plus SOURCE-TEXT checks of the
// wiring. Source-text cases read files; the behaviour is proved in tests/emulator/p1bPartialRefunds.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import { refundBalance, planRefund, findOperation, readOperations, planFeeShare, evaluateNoRefundEvidence } from '@/lib/refunds/refundOperations'
import { totalRefundedPaise, refundLabel } from '@/lib/registrations/paymentDisplay'
import { isConfirmedRefundRecord } from '@/lib/refunds/refundPolicy'
import { planManualReversal } from '@/lib/refunds/manualRefundRules'
import { planOperationHoldLift } from '@/lib/refunds/registrationRefunds'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const op = (id: string, o: Partial<{ status: string; amountPaise: number; refundId: string | null; kind: string }>) =>
  ({ [id]: { kind: 'partial', amountPaise: 100, status: 'initiating', refundId: null, by: 'u', createdAtMs: 1, leaseUntilMs: 1, ...o } })

describe('refundBalance (pure) — never trusts a client total', () => {
  it('remaining = charged − counted − manual − in-flight', () => {
    expect(refundBalance({ chargedPaise: 100_000, gatewayRefundsPaise: { r1: 40_000 }, manualRefundedPaise: 0, operations: {} }))
      .toEqual({ chargedPaise: 100_000, refundedPaise: 40_000, inFlightPaise: 0, disputeRecoveredPaise: 0, disputePendingPaise: 0, disputeBlocked: false, disputeFullPending: false, remainingPaise: 60_000 })   // WS4-F / WS4-G / WS4-H: no dispute inputs ⇒ 0 / not blocked / not full-pending
    const ops = { ...op('a', { amountPaise: 30_000, status: 'initiated', refundId: 'r2' }), ...op('b', { amountPaise: 10_000, status: 'initiating' }) }
    expect(refundBalance({ chargedPaise: 100_000, gatewayRefundsPaise: { r1: 40_000 }, manualRefundedPaise: 5_000, operations: ops }))
      .toMatchObject({ refundedPaise: 45_000, inFlightPaise: 40_000, remainingPaise: 15_000 })
  })
  it('an operation whose refund is already counted is not reserved twice; failed / processed ones reserve nothing', () => {
    const ops = { ...op('a', { amountPaise: 30_000, status: 'initiated', refundId: 'r2' }), ...op('b', { status: 'failed', amountPaise: 9_999 }), ...op('c', { status: 'processed', refundId: 'r1', amountPaise: 40_000 }) }
    expect(refundBalance({ chargedPaise: 100_000, gatewayRefundsPaise: { r1: 40_000, r2: 30_000 }, manualRefundedPaise: 0, operations: ops }))
      .toMatchObject({ refundedPaise: 70_000, inFlightPaise: 0, remainingPaise: 30_000 })
  })
  it('garbage values count as zero', () => {
    expect(refundBalance({ chargedPaise: 1000, gatewayRefundsPaise: { a: -5, b: 1.5, c: '700' }, manualRefundedPaise: 'x', operations: { z: { status: 'weird', amountPaise: 900 } } }))
      .toMatchObject({ refundedPaise: 0, inFlightPaise: 0, remainingPaise: 1000 })
  })
})

describe('planRefund (pure) — ₹1,000: ₹400 → ₹300 → ₹300 → nothing', () => {
  const bal = (refunded: number, inFlight = 0) => ({ chargedPaise: 100_000, refundedPaise: refunded, inFlightPaise: inFlight, remainingPaise: 100_000 - refunded - inFlight })
  it('the documented sequence', () => {
    expect(planRefund(bal(0), 40_000)).toEqual({ ok: true, kind: 'partial', amountPaise: 40_000 })
    expect(planRefund(bal(40_000), 30_000)).toEqual({ ok: true, kind: 'partial', amountPaise: 30_000 })
    expect(planRefund(bal(70_000), 30_000)).toEqual({ ok: true, kind: 'final', amountPaise: 30_000 })
    expect(planRefund(bal(100_000), 1)).toMatchObject({ ok: false, code: 'NOTHING_LEFT_TO_REFUND' })
  })
  it('zero, negative, fractional, string and over-remaining amounts are refused', () => {
    for (const v of [0, -1, 1.5, '100', NaN]) expect(planRefund(bal(0), v)).toMatchObject({ ok: false, code: 'INVALID_AMOUNT' })
    expect(planRefund(bal(40_000), 60_001)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect(planRefund(bal(0), 1)).toEqual({ ok: true, kind: 'partial', amountPaise: 1 })       // one paisa
  })
  it('no amount ⇒ the legacy FULL refund, only when nothing was refunded or is in flight', () => {
    expect(planRefund(bal(0), undefined)).toEqual({ ok: true, kind: 'final', amountPaise: 100_000 })
    expect(planRefund(bal(40_000), undefined)).toMatchObject({ ok: false, code: 'AMOUNT_REQUIRED' })
    expect(planRefund(bal(0, 10_000), undefined)).toMatchObject({ ok: false, code: 'AMOUNT_REQUIRED' })
  })
  it('the refund completing the charge waits for in-flight refunds (it must be the one that finishes it)', () => {
    expect(planRefund(bal(40_000, 30_000), 30_000)).toMatchObject({ ok: false, code: 'REFUND_IN_PROGRESS' })
    expect(planRefund(bal(40_000, 30_000), 29_999)).toEqual({ ok: true, kind: 'partial', amountPaise: 29_999 })
  })
})

describe('findOperation (pure)', () => {
  const ops = { ...op('opA', { refundId: 'rfnd_A', status: 'initiated' }), ...op('opB', { refundId: null }) }
  it('by refund id, else by the operation id in the refund notes (only while unlinked)', () => {
    expect(findOperation(ops, 'rfnd_A')?.operationId).toBe('opA')
    expect(findOperation(ops, 'rfnd_B', 'opB')?.operationId).toBe('opB')
    expect(findOperation(ops, 'rfnd_X', 'opA')).toBeNull()       // opA belongs to another refund
    expect(findOperation(ops, 'rfnd_X')).toBeNull()
    expect(readOperations(null)).toEqual([])
  })
})

describe('F-09 proportional reversal (the existing rule, reused): ₹1,000 charge, ₹900 net', () => {
  it('₹400 → ₹360, ₹300 → ₹270, final ₹300 → exactly the ₹270 left; total ₹900', () => {
    const a = planManualReversal({ chargedPaise: 100_000, netPaise: 90_000, alreadyRefundedGrossPaise: 0, refundGrossPaise: 40_000, alreadyReversedNetPaise: 0 })
    const b = planManualReversal({ chargedPaise: 100_000, netPaise: 90_000, alreadyRefundedGrossPaise: 40_000, refundGrossPaise: 30_000, alreadyReversedNetPaise: a.reversalNetPaise })
    const c = planManualReversal({ chargedPaise: 100_000, netPaise: 90_000, alreadyRefundedGrossPaise: 70_000, refundGrossPaise: 30_000, alreadyReversedNetPaise: a.reversalNetPaise + b.reversalNetPaise })
    expect([a.reversalNetPaise, b.reversalNetPaise, c.reversalNetPaise]).toEqual([36_000, 27_000, 27_000])
    expect(a.reversalNetPaise + b.reversalNetPaise + c.reversalNetPaise).toBe(90_000)
  })
  it('rounding residue is absorbed by the completing refund; the cumulative reversal never exceeds the net', () => {
    // ₹10.00 charge, ₹8.89 net, three refunds of 333 / 333 / 334 paise
    const n = 889, g = 1000
    const a = planManualReversal({ chargedPaise: g, netPaise: n, alreadyRefundedGrossPaise: 0, refundGrossPaise: 333, alreadyReversedNetPaise: 0 })
    const b = planManualReversal({ chargedPaise: g, netPaise: n, alreadyRefundedGrossPaise: 333, refundGrossPaise: 333, alreadyReversedNetPaise: a.reversalNetPaise })
    const c = planManualReversal({ chargedPaise: g, netPaise: n, alreadyRefundedGrossPaise: 666, refundGrossPaise: 334, alreadyReversedNetPaise: a.reversalNetPaise + b.reversalNetPaise })
    expect(a.reversalNetPaise).toBe(Math.round(n * 333 / g))
    expect(a.reversalNetPaise + b.reversalNetPaise + c.reversalNetPaise).toBe(n)
  })
  it('platform fee share: proportional, capped, completing refund takes the rest (tracked separately)', () => {
    const f1 = planFeeShare({ chargedPaise: 100_000, feePaise: 7_000, alreadyRefundedGrossPaise: 0, refundGrossPaise: 40_000, alreadyReversedFeePaise: 0 })
    const f2 = planFeeShare({ chargedPaise: 100_000, feePaise: 7_000, alreadyRefundedGrossPaise: 40_000, refundGrossPaise: 30_000, alreadyReversedFeePaise: f1 })
    const f3 = planFeeShare({ chargedPaise: 100_000, feePaise: 7_000, alreadyRefundedGrossPaise: 70_000, refundGrossPaise: 30_000, alreadyReversedFeePaise: f1 + f2 })
    expect([f1, f2, f3]).toEqual([2_800, 2_100, 2_100])
    expect(planFeeShare({ chargedPaise: 100_000, feePaise: 0, alreadyRefundedGrossPaise: 0, refundGrossPaise: 1, alreadyReversedFeePaise: 0 })).toBe(0)
  })
})

describe('planOperationHoldLift (pure) — holds clear only when every refund on them is resolved', () => {
  const hold = (o: Record<string, unknown> = {}) => ({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', placedBy: 'refund_operation', refundIds: ['rA'], refundOperationIds: ['opA'], ...o } })
  const opsA = readOperations(op('opA', { refundId: 'rA', status: 'initiated' }))
  it('lifts the operation hold back to pending when its only refund is processed', () => {
    expect(planOperationHoldLift(hold(), opsA, 'opA', 'rA')).toMatchObject({ releaseStatus: 'pending' })
  })
  it('keeps it while another operation is in flight, or a refund on it is not a processed operation', () => {
    const two = readOperations({ ...op('opA', { refundId: 'rA', status: 'initiated' }), ...op('opB', { refundId: 'rB', status: 'initiated' }) })
    expect(planOperationHoldLift(hold({ refundIds: ['rA', 'rB'], refundOperationIds: ['opA', 'opB'] }), two, 'opA', 'rA')).toBeNull()
    expect(planOperationHoldLift(hold({ refundIds: ['rA', 'rExternal'] }), opsA, 'opA', 'rA')).toBeNull()
    const failedB = readOperations({ ...op('opA', { refundId: 'rA', status: 'initiated' }), ...op('opB', { refundId: 'rB', status: 'failed' }) })
    expect(planOperationHoldLift(hold({ refundIds: ['rA', 'rB'], refundOperationIds: ['opA', 'opB'] }), failedB, 'opA', 'rA')).toBeNull()
  })
  it('never lifts a hold it did not place; with an independent hold the row stays held', () => {
    expect(planOperationHoldLift(hold({ placedBy: undefined }), opsA, 'opA', 'rA')).toBeNull()
    const lift = planOperationHoldLift({ ...hold(), cancellationHold: { x: 1 } }, opsA, 'opA', 'rA')
    expect(lift).not.toBeNull(); expect(lift).not.toHaveProperty('releaseStatus')
    const dispute = planOperationHoldLift({ ...hold(), disputeHolds: { d1: {} } }, opsA, 'opA', 'rA')
    expect(dispute).not.toHaveProperty('releaseStatus')
  })
})

describe('P1-B review · evaluateNoRefundEvidence (pure) — "no refund" only on two agreeing gateway reads', () => {
  const old = Date.now() - 2 * 60 * 60 * 1000
  const base = { operationId: 'rop_x', attemptedAtMs: old, nowMs: Date.now() }
  it('agreeing list + payment counter, old attempt ⇒ ok', () => {
    expect(evaluateNoRefundEvidence({ ...base, listing: { items: [{ id: 'r1', amount: 500, status: 'processed', notes: {} }, { id: 'r2', amount: 300, status: 'failed' }] }, payment: { amount_refunded: 500 } }))
      .toEqual({ ok: true, listedLiveRefundsPaise: 500, paymentAmountRefundedPaise: 500 })
  })
  it('a STALE list (the payment already counts more) is refused', () => {
    expect(evaluateNoRefundEvidence({ ...base, listing: { items: [] }, payment: { amount_refunded: 40_000 } })).toEqual({ ok: false, why: 'listing_disagrees_with_payment' })
  })
  it('P1 final review — a FULL page (Razorpay lists 10 by default, at most 100) may be truncated: inconclusive', () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, amount: 1, status: 'processed', notes: {} }))
    expect(evaluateNoRefundEvidence({ ...base, listing: { items }, payment: { amount_refunded: 100 }, listingLimit: 100 })).toEqual({ ok: false, why: 'listing_possibly_truncated' })
    expect(evaluateNoRefundEvidence({ ...base, listing: { items: items.slice(0, 10) }, payment: { amount_refunded: 10 }, listingLimit: 10 })).toEqual({ ok: false, why: 'listing_possibly_truncated' })
  })
  it('P1 final review — isConfirmedRefundRecord: gateway-pending route refunds are not completed refunds; legacy records unchanged', () => {
    const op = { refundOperationId: 'rop_1' }
    expect(isConfirmedRefundRecord({ status: 'linked', origin: 'organizer', metadata: { ...op, gatewayStatus: 'pending' } })).toBe(false)
    expect(isConfirmedRefundRecord({ status: 'linked', origin: 'organizer', metadata: { ...op, gatewayStatus: 'processed' } })).toBe(true)
    expect(isConfirmedRefundRecord({ status: 'processed', origin: 'organizer', metadata: { ...op, gatewayStatus: 'pending' } })).toBe(true)
    expect(isConfirmedRefundRecord({ status: 'linked', origin: 'organizer' })).toBe(true)                 // pre-P1-B record: meaning unchanged
    expect(isConfirmedRefundRecord({ status: 'linked', origin: 'webhook', metadata: op })).toBe(true)      // a gateway-reported fact
    expect(isConfirmedRefundRecord({ status: 'failed', origin: 'webhook' })).toBe(false)
  })
  it('any refund naming the operation (even failed) is refused; unreadable reads and recent attempts are refused', () => {
    expect(evaluateNoRefundEvidence({ ...base, listing: { items: [{ id: 'r', amount: 1, status: 'failed', notes: { refundOperationId: 'rop_x' } }] }, payment: { amount_refunded: 0 } }).ok).toBe(false)
    expect(evaluateNoRefundEvidence({ ...base, listing: null, payment: { amount_refunded: 0 } })).toEqual({ ok: false, why: 'listing_unreadable' })
    expect(evaluateNoRefundEvidence({ ...base, listing: { items: [] }, payment: {} })).toEqual({ ok: false, why: 'payment_unreadable' })
    expect(evaluateNoRefundEvidence({ ...base, attemptedAtMs: Date.now() - 60_000, listing: { items: [] }, payment: { amount_refunded: 0 } })).toEqual({ ok: false, why: 'attempt_too_recent' })
  })
})

describe('P1-B review · totalRefundedPaise / refundLabel (pure) — the TOTAL, never one installment', () => {
  it('refunded ⇒ the cumulative refundAmount; partially refunded ⇒ counted gateway + completed manual refunds', () => {
    expect(totalRefundedPaise({ paymentStatus: 'refunded', refundAmount: 100_000, gatewayRefundedPaise: 100_000 })).toBe(100_000)
    expect(totalRefundedPaise({ paymentStatus: 'paid', gatewayRefundedPaise: 70_000 })).toBe(70_000)
    expect(totalRefundedPaise({ paymentStatus: 'paid', manualRefunds: { refundedPaise: 1_000 } })).toBe(1_000)
    expect(totalRefundedPaise({ paymentStatus: 'paid' })).toBe(0)
    expect(refundLabel({ paymentStatus: 'paid', gatewayRefundedPaise: 70_000 })).toBe('Partially refunded')
    expect(refundLabel({ paymentStatus: 'paid' })).toBeNull()
    expect(refundLabel({ paymentStatus: 'refunded', refundAmount: 100_000 })).toBe('Refunded')
  })
})

describe('wiring (SOURCE TEXT — not a runtime test)', () => {
  it('P1-B review · every Refund Amount display reads the cumulative helper', () => {
    expect(src('app/(dashboard)/dashboard/events/[eventId]/registrations/RegistrationsClient.tsx')).toMatch(/label="Refund Amount" value=\{fmtINR\(totalRefundedPaise\(reg\)\)\}/)
    expect(src('lib/registrations/exportColumns.ts')).toMatch(/refundAmount:\s+num\(totalRefundedPaise\(/)
    expect(src('lib/finance/financeService.ts')).toMatch(/refundAmountPaise:\s+totalRefundedPaise\(/)
  })
  it('P1-B review · an attempted operation is never sent again; the attempt is recorded before the call', () => {
    const route = src('app/api/organizer/registrations/[registrationId]/refund/route.ts')
    expect(route).toMatch(/existing\.kind !== 'found' && operation\.gatewayAttemptedAtMs/)
    expect(route.indexOf('markGatewayAttempt({')).toBeLessThan(route.indexOf('razorpay.payments.refund('))
    expect(src('lib/refunds/refundOperationRecovery.ts')).not.toMatch(/payments\.refund\s*\(/)
  })
  const route = src('app/api/organizer/registrations/[registrationId]/refund/route.ts')
  const bridge = src('lib/refunds/refundRequestGateway.ts')
  const release = src('lib/settlements/releaseFunds.ts')
  it('the protected route stays the ONE registration refund call; it reserves before it calls the gateway', () => {
    expect(route.match(/razorpay\.payments\.refund\(/g)).toHaveLength(1)
    expect(route.indexOf('claimRefundOperation(')).toBeLessThan(route.indexOf('razorpay.payments.refund('))
    expect(route).toMatch(/refundOperationId: operationId/)
  })
  it('the P1 approval sends exactly the approved amount with its own deterministic operation key', () => {
    expect(bridge).toMatch(/amountPaise: request\.requestedPaise, operationKey: requestOperationId\(request\.requestId\)/)
    expect(bridge).not.toMatch(/razorpay/)
  })
  it('release pays out only what is left after partial reversals', () => {
    expect(release).toMatch(/- gatewayPartialReversedNet\(/)
  })
})
