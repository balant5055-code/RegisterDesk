// R-A — planFullRefundCount: what the full-refund transition (finalizePendingRegistrationRefund) writes to the payment
// intent, the authoritative refund tally. Same counting rule as accumulatePaymentRefund (refundPolicy.accumulateRefund,
// keyed by the gateway refund id); the refund's operation is closed exactly as accumulatePaymentRefund closes it.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import { planFullRefundCount } from '@/lib/refunds/registrationRefunds'

const op = (id: string, over: Record<string, unknown> = {}) => ({
  operationId: id, kind: 'final', amountPaise: 3000, status: 'initiated', refundId: 'rfnd_A', by: 'admin', createdAtMs: 1, leaseUntilMs: 2, ...over,
})
const refund = { refundId: 'rfnd_A', amountPaise: 3000 }

describe('planFullRefundCount', () => {
  it('a full refund not yet counted: counted once by refund id, gatewayRefundFullBy set, its operation closed', () => {
    const p = planFullRefundCount({ amount: 3000, gatewayRefundsPaise: {}, refundOperations: { op1: op('op1') } }, refund, 'op1')!
    expect(p.gatewayRefundsPaise).toEqual({ rfnd_A: 3000 })
    expect(p.gatewayRefundFullBy).toBe('rfnd_A')
    expect(p.refundOperations).toEqual({ op1: { status: 'processed', refundId: 'rfnd_A', processedAtMs: expect.any(Number) } })
    expect(p.refundOpsInFlight).toBe(false)
  })

  it('the FINAL refund after partials: counts only the remainder; earlier counted refunds are untouched', () => {
    const p = planFullRefundCount({
      amount: 3000, gatewayRefundsPaise: { rfnd_P1: 1000 },
      refundOperations: { p1: op('p1', { kind: 'partial', amountPaise: 1000, status: 'processed', refundId: 'rfnd_P1' }), f1: op('f1', { amountPaise: 2000, refundId: 'rfnd_F' }) },
    }, { refundId: 'rfnd_F', amountPaise: 2000 }, 'f1')!
    expect(p.gatewayRefundsPaise).toEqual({ rfnd_F: 2000 })     // merge-written: rfnd_P1 stays as it is
    expect(p.gatewayRefundFullBy).toBe('rfnd_F')
    expect(p.refundOpsInFlight).toBe(false)
  })

  it('another operation still in flight keeps refundOpsInFlight true', () => {
    const p = planFullRefundCount({
      amount: 3000, refundOperations: { op1: op('op1'), other: op('other', { status: 'initiating', refundId: null, amountPaise: 0 }) },
    }, refund, 'op1')!
    expect(p.refundOpsInFlight).toBe(true)
  })

  it('already counted (the webhook got there first): counts NOTHING; only closes an operation still open', () => {
    expect(planFullRefundCount({ amount: 3000, gatewayRefundsPaise: { rfnd_A: 3000 }, gatewayRefundFullBy: 'rfnd_A', refundOperations: { op1: op('op1', { status: 'processed' }) } } as never, refund, 'op1')).toBeNull()
    const p = planFullRefundCount({ amount: 3000, gatewayRefundsPaise: { rfnd_A: 3000 }, refundOperations: { op1: op('op1') } }, refund, 'op1')!
    expect(p).not.toHaveProperty('gatewayRefundsPaise')
    expect(p).not.toHaveProperty('gatewayRefundFullBy')
    expect(p.refundOperations).toEqual({ op1: expect.objectContaining({ status: 'processed' }) })
  })

  it('the operation is found by its refund id, or by the operation id when the refund was never linked to it', () => {
    expect(planFullRefundCount({ amount: 3000, refundOperations: { op1: op('op1') } }, refund, null)!.refundOperations).toHaveProperty('op1')
    expect(planFullRefundCount({ amount: 3000, refundOperations: { op1: op('op1', { refundId: null }) } }, refund, 'op1')!.refundOperations).toHaveProperty('op1')
    // an operation linked to ANOTHER refund is never taken over
    expect(planFullRefundCount({ amount: 3000, refundOperations: { op1: op('op1', { refundId: 'rfnd_OTHER' }) } }, refund, 'op1')).not.toHaveProperty('refundOperations')
  })

  it('a refund that is NOT the full remainder (partial / exceeds / after a full refund) is never counted here — left to accumulatePaymentRefund\'s review path', () => {
    expect(planFullRefundCount({ amount: 3000, refundOperations: {} }, { refundId: 'rfnd_A', amountPaise: 1000 }, null)).toBeNull()        // partial
    expect(planFullRefundCount({ amount: 3000, refundOperations: {} }, { refundId: 'rfnd_A', amountPaise: 4000 }, null)).toBeNull()        // exceeds
    expect(planFullRefundCount({ amount: 3000, gatewayRefundsPaise: { rfnd_X: 3000 } }, refund, null)).toBeNull()                          // after full
  })

  it('a manual refund on the payment: never counted here (accumulatePaymentRefund holds it as a manual conflict)', () => {
    expect(planFullRefundCount({ amount: 3000, manualRefundsPaise: { m1: 500 }, refundOperations: { op1: op('op1') } }, refund, 'op1')).toBeNull()
  })

  it('legacy intents: no counter map, no operations, a missing / non-integer amount', () => {
    expect(planFullRefundCount({ amount: 3000 }, refund, null)).toEqual({ gatewayRefundsPaise: { rfnd_A: 3000 }, gatewayRefundFullBy: 'rfnd_A' })   // no op patch
    expect(planFullRefundCount({}, refund, null)).toBeNull()                       // charged unknown ⇒ treated as 0 ⇒ already full ⇒ not counted
    expect(planFullRefundCount({ amount: '3000' }, refund, null)).toBeNull()
    expect(planFullRefundCount({ amount: 3000, gatewayRefundsPaise: 'garbage' }, refund, null)).toEqual({ gatewayRefundsPaise: { rfnd_A: 3000 }, gatewayRefundFullBy: 'rfnd_A' })
  })
})
