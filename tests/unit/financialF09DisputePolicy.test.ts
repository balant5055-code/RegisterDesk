// F-09 — the pure rules behind dispute handling and payout exposure. Behaviour on real Firestore:
// tests/emulator/financialF09PayoutClawback.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import { parseRazorpayDisputeEvent, isDisputeEvent, disputeExposurePaise } from '@/lib/disputes/disputePolicy'
import { remainingReleasedNet, withdrawableAfterExposure } from '@/lib/settlements/payoutExposure'
import { gatewayPartialReversedNet } from '@/lib/finance/ledgerReversal'

const payload = (d: Record<string, unknown>, pay: Record<string, unknown> | null = { id: 'pay_1', order_id: 'order_1', amount: 1000, currency: 'INR' }) =>
  ({ dispute: { entity: { id: 'disp_1', entity: 'dispute', payment_id: 'pay_1', amount: 1000, currency: 'INR', status: 'open', phase: 'chargeback', ...d } }, ...(pay ? { payment: { entity: pay } } : {}) })

describe('F-09 · dispute event parsing', () => {
  it('recognises exactly the Razorpay payment.dispute.* events', () => {
    for (const e of ['created', 'under_review', 'action_required', 'won', 'lost', 'closed']) expect(isDisputeEvent(`payment.dispute.${e}`)).toBe(true)
    for (const e of ['payment.captured', 'refund.processed', 'payment.dispute', 'payment.dispute.other', undefined]) expect(isDisputeEvent(e)).toBe(false)
  })
  it('a clean payload parses with no problems; the action follows the event', () => {
    const r = parseRazorpayDisputeEvent('payment.dispute.created', payload({}))
    expect(r).toMatchObject({ ok: true, event: { action: 'open', disputeId: 'disp_1', paymentId: 'pay_1', amountPaise: 1000, payment: { orderId: 'order_1' }, problems: [] } })
    expect(parseRazorpayDisputeEvent('payment.dispute.lost', payload({ status: 'lost' }))).toMatchObject({ ok: true, event: { action: 'lost', problems: [] } })
  })
  it('evidence problems are reported, never silently accepted', () => {
    const p = (eventType: string, d: Record<string, unknown>, pay?: Record<string, unknown> | null) => {
      const r = parseRazorpayDisputeEvent(eventType, payload(d, pay))
      return r.ok ? r.event.problems : [r.reason]
    }
    expect(p('payment.dispute.created', {}, { id: 'pay_other', order_id: 'o' })).toContain('payment_entity_mismatch')
    expect(p('payment.dispute.lost', { status: 'won' })).toContain('status_disagrees_with_event')
    expect(p('payment.dispute.won', { status: 'lost' })).toContain('status_disagrees_with_event')
    expect(p('payment.dispute.created', { amount: 0 })).toContain('amount_invalid')
    expect(p('payment.dispute.created', { currency: 'USD' })).toContain('currency_not_inr')
    expect(p('payment.dispute.created', { payment_id: undefined })).toContain('payment_id_missing')
    expect(p('payment.dispute.created', { id: 'bad id!' })).toEqual(['dispute_id_invalid'])
    expect(parseRazorpayDisputeEvent('payment.dispute.created', {})).toMatchObject({ ok: false, reason: 'no_dispute_entity' })
  })
})

describe('F-09 · exposure arithmetic', () => {
  it('a dispute share is proportional to the original net and never above what is left; the whole remaining charge takes the whole remaining net', () => {
    expect(disputeExposurePaise({ netPaise: 9000, chargedPaise: 10000, disputedPaise: 3000, remainingNetPaise: 9000, remainingChargePaise: 10000 })).toBe(2700)
    expect(disputeExposurePaise({ netPaise: 9000, chargedPaise: 10000, disputedPaise: 7500, remainingNetPaise: 6750, remainingChargePaise: 7500 })).toBe(6750)
    expect(disputeExposurePaise({ netPaise: 9000, chargedPaise: 10000, disputedPaise: 9000, remainingNetPaise: 1000, remainingChargePaise: 9500 })).toBe(1000)
    expect(disputeExposurePaise({ netPaise: 9000, chargedPaise: 10000, disputedPaise: 3000, remainingNetPaise: 0, remainingChargePaise: 10000 })).toBe(0)
  })
  it('only a completed, RELEASED row keeps a releasable net; partial and manual reversals are subtracted', () => {
    const row = { status: 'completed', releaseStatus: 'released', netSettlementPaise: 9000 }
    expect(remainingReleasedNet(row)).toBe(9000)
    expect(remainingReleasedNet({ ...row, gatewayPartialRefund: { reversedNetPaise: 3000 }, manualRefund: { reversedNetPaise: 1000 } })).toBe(5000)
    expect(remainingReleasedNet({ ...row, status: 'refunded' })).toBe(0)
    expect(remainingReleasedNet({ ...row, releaseStatus: 'pending' })).toBe(0)
    expect(remainingReleasedNet(null)).toBe(0)
    expect(gatewayPartialReversedNet({ reversedNetPaise: -5 })).toBe(0)
    expect(gatewayPartialReversedNet(undefined)).toBe(0)
  })
  it('withdrawable = available − inTransit − exposure, never negative', () => {
    expect(withdrawableAfterExposure(10_000, 2_000, { totalPaise: 3_000 })).toBe(5_000)
    expect(withdrawableAfterExposure(10_000, 2_000, { totalPaise: 30_000 })).toBe(0)
  })
})
