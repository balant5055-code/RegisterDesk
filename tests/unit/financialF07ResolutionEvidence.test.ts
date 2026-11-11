// F-07 M1 / M3 — the pure decisions: which refunds are still unresolved (a no-refund decision is refused for them), and
// how the read-only historical exposure report classifies an unprotected cancelled paid registration.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

const { unresolvedRefundsFor } = await import('@/lib/settlements/cancellationLiabilityReview')
const { classifyCancellationExposure } = await import('@/lib/settlements/cancellationExposureReport')

const base = { paymentId: 'pay', ptx: null, intent: null, registration: null, refundRecords: [], manualRefunds: [] }

describe('M1 · unresolved refund evidence', () => {
  it('nothing outstanding ⇒ none', () => {
    expect(unresolvedRefundsFor(base)).toEqual([])
  })
  it('a refund created at the gateway (S-02c) is unresolved until a FAILED or PROCESSED record, or it is counted', () => {
    const ptx = { releaseHold: { refundIds: ['rf1'], gatewayRefundsCreated: { rf1: { amountPaise: 1 } } } }
    expect(unresolvedRefundsFor({ ...base, ptx })).toEqual([{ ref: 'rf1', source: 'gateway_refund_created', state: 'pending_at_gateway' }])
    expect(unresolvedRefundsFor({ ...base, ptx, refundRecords: [{ id: 'rf1', status: 'failed', gatewayPaymentId: 'pay' }] })).toEqual([])
    expect(unresolvedRefundsFor({ ...base, ptx, refundRecords: [{ id: 'rf1', status: 'processed', gatewayPaymentId: 'pay' }] })).toEqual([])
    expect(unresolvedRefundsFor({ ...base, ptx, intent: { gatewayRefundsPaise: { rf1: 100 } } })).toEqual([])
  })
  it('the absence of a processed event never means failure: a record neither processed nor failed is unresolved', () => {
    for (const status of ['recorded', 'linked', 'unlinked', undefined]) {
      expect(unresolvedRefundsFor({ ...base, refundRecords: [{ id: 'r', status, gatewayPaymentId: 'pay' }] })).toHaveLength(1)
    }
    // a LINKED partial that is counted is processed evidence
    expect(unresolvedRefundsFor({ ...base, intent: { gatewayRefundsPaise: { r: 10 } }, refundRecords: [{ id: 'r', status: 'linked', gatewayPaymentId: 'pay' }] })).toEqual([])
    // a record of ANOTHER payment is not this payment's refund
    expect(unresolvedRefundsFor({ ...base, refundRecords: [{ id: 'r', status: 'recorded', gatewayPaymentId: 'other' }] })).toEqual([])
  })
  it('intent refund status / pending pre-settlement stamps / pending manual refunds / a registration refund claim are unresolved', () => {
    expect(unresolvedRefundsFor({ ...base, intent: { refundStatus: 'pending', refundId: 'x' } })[0]).toMatchObject({ source: 'payment_intent' })
    expect(unresolvedRefundsFor({ ...base, intent: { preSettlementRefunds: { s1: { status: 'pending' }, s2: { status: 'failed' }, s3: { status: 'processed', conflict: true } } } }).map(u => u.ref)).toEqual(['s1', 's3'])
    expect(unresolvedRefundsFor({ ...base, manualRefunds: [{ id: 'm1', status: 'pending' }, { id: 'm2', status: 'completed' }, { id: 'm3', status: 'cancelled' }] })).toEqual([{ ref: 'm1', source: 'manual_refund', state: 'pending' }])
    expect(unresolvedRefundsFor({ ...base, registration: { refundClaim: { refundId: 'c1' } } })).toEqual([{ ref: 'c1', source: 'registration_refund_claim', state: 'claimed' }])
  })
  it('each refund is reported once even when several sources name it', () => {
    const ptx = { releaseHold: { refundIds: ['rf1'], gatewayRefundsCreated: { rf1: {} } } }
    expect(unresolvedRefundsFor({ ...base, ptx, refundRecords: [{ id: 'rf1', status: 'recorded', gatewayPaymentId: 'pay' }] })).toHaveLength(1)
  })
})

describe('M3 · historical exposure classification', () => {
  const ts = (ms: number) => ({ toMillis: () => ms })
  it('every category', () => {
    expect(classifyCancellationExposure({ ptx: null, paidPayoutTimesMs: [] }).category).toBe('no_ledger_row')
    expect(classifyCancellationExposure({ ptx: { status: 'refunded' }, paidPayoutTimesMs: [] }).category).toBe('ledger_reversed')
    expect(classifyCancellationExposure({ ptx: { status: 'completed', releaseStatus: 'pending' }, paidPayoutTimesMs: [] }).category).toBe('unreleased_releasable')
    expect(classifyCancellationExposure({ ptx: { status: 'completed', releaseStatus: 'held', approvalHold: {} }, paidPayoutTimesMs: [] })).toMatchObject({ category: 'unreleased_held_other', holds: ['approvalHold'] })
    expect(classifyCancellationExposure({ ptx: { status: 'completed', releaseStatus: 'released', releasedAt: ts(100) }, paidPayoutTimesMs: [50] }).category).toBe('released')
    expect(classifyCancellationExposure({ ptx: { status: 'completed', releaseStatus: 'released', releasedAt: ts(100) }, paidPayoutTimesMs: [50, 150] })).toMatchObject({ category: 'possibly_withdrawn', payoutsAfterRelease: 1 })
    expect(classifyCancellationExposure({ ptx: { status: 'weird' }, paidPayoutTimesMs: [] }).category).toBe('ledger_unknown')
  })
})
