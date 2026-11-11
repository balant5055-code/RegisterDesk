// Financial remediation · Phase 7 (P2-9) — the state of each OTHER order during a licence refund (pure), the
// assessment conflict, and the source contracts (read inside the claim transaction; gateway lookups only
// before it; the resolution changes no entitlement). Behaviour: tests/emulator/financialPhase7OtherPaidOrders.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { classifyOtherOrder, BLOCKING_OTHER_ORDER_STATES, type OtherOrderFact } from '@/lib/licensing/licenceRefundOtherOrders'
import { assessLicenceRefund } from '@/lib/licensing/licenceRefundAssessment'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const fact = (o: Partial<OtherOrderFact> = {}): OtherOrderFact => ({
  orderId: 'cap_ev_1', purpose: 'capacity_increase', status: 'paid', amountPaise: 23_600, paymentId: 'pay_1', razorpayOrderId: 'order_1',
  operation: 'increase', serviceKinds: [], manualRefundHoldId: null, resolution: null, externalRefundProcessedPaise: 0, checkout: null, ...o,
})
const st = (o: Partial<OtherOrderFact>, left: Record<string, number> = {}) => classifyOtherOrder(fact(o), left)

describe('each other order gets one state', () => {
  it('resolved / held / no entitlement / unpaid never block', () => {
    expect(st({ status: 'refunded' })).toMatchObject({ state: 'resolved_refunded', blocking: false })
    expect(st({ resolution: 'no_refund_due' })).toMatchObject({ state: 'resolved_by_decision', blocking: false })
    expect(st({ status: 'failed', manualRefundHoldId: 'license_hold_x' })).toMatchObject({ state: 'held_for_review', blocking: false })
    expect(st({ status: 'failed' })).toMatchObject({ state: 'no_entitlement', blocking: false })
    expect(st({ status: 'expired' })).toMatchObject({ state: 'no_entitlement', blocking: false })
    expect(st({ status: 'created', checkout: 'none' })).toMatchObject({ state: 'unpaid', blocking: false })
    expect(st({ status: 'created', razorpayOrderId: null })).toMatchObject({ state: 'unpaid', blocking: false })
    expect(st({ status: 'created', checkout: null })).toMatchObject({ state: 'pending_checkout', blocking: false })
    expect(st({ purpose: 'capacity_decrease', operation: 'decrease' })).toMatchObject({ state: 'no_entitlement', blocking: false })
  })
  it('a paid capacity increase, and a paid add-on with unused units, block', () => {
    expect(st({})).toMatchObject({ state: 'entitlement_outstanding', blocking: true })
    expect(st({ purpose: 'addon', serviceKinds: ['whatsapp'] }, { whatsapp: 3 })).toMatchObject({ state: 'entitlement_outstanding', blocking: true })
    expect(st({ purpose: 'addon', serviceKinds: ['whatsapp'] }, { whatsapp: 0 })).toMatchObject({ state: 'entitlement_consumed', blocking: false })
    expect(st({ purpose: 'capacity_decrease', operation: 'decrease', serviceKinds: ['media'] }, { media: 2 })).toMatchObject({ state: 'entitlement_outstanding', blocking: true })
  })
  it('unsettled captures, unknown gateway state, external refunds and unknown statuses fail closed', () => {
    expect(st({ status: 'created', checkout: 'captured' })).toMatchObject({ state: 'payment_captured_unsettled', blocking: true })
    expect(st({ status: 'created', checkout: 'unresolved' })).toMatchObject({ state: 'payment_unresolved', blocking: true })
    expect(st({ externalRefundProcessedPaise: 100 })).toMatchObject({ state: 'external_refund_recorded', blocking: true })
    expect(st({ status: 'refunding' })).toMatchObject({ state: 'unknown_status', blocking: true })
    expect(st({ purpose: 'mystery', status: 'paid' })).toMatchObject({ state: 'unknown_status', blocking: true })
  })
  it('a recorded resolution wins over an external refund; the blocking set is exactly these five', () => {
    expect(st({ externalRefundProcessedPaise: 100, resolution: 'refunded_outside_registerdesk' })).toMatchObject({ state: 'resolved_by_decision', blocking: false })
    expect([...BLOCKING_OTHER_ORDER_STATES].sort()).toEqual(['entitlement_outstanding', 'external_refund_recorded', 'payment_captured_unsettled', 'payment_unresolved', 'unknown_status'])
  })
})

describe('the licence-refund assessment', () => {
  const base = {
    licence: { commercialModel: 'capacity' }, orderId: 'lic_d', organizerUid: 'u', eventCapacity: 250, sold: 0, walletChargePaise: 0,
    order: { status: 'paid', razorpayPaymentId: 'pay_lic', amountPaise: 17_700, serviceItems: [{ service: 'whatsapp', quantity: 10 }] },
    ledger: { organizerUid: 'u', appliedOrders: { lic_d: true }, lines: { whatsapp: { purchased: 15, consumed: 0, carriedOut: 0, refunded: 0 } } },
  }
  it('the activation order’s own units are retired; the add-on’s leftover blocks with an OTHER_PAID_ORDERS_OUTSTANDING conflict', () => {
    const a = assessLicenceRefund({ ...base, ownUnusedByKind: { whatsapp: 15 }, otherOrders: [fact({ orderId: 'add_d_1', purpose: 'addon', serviceKinds: ['whatsapp'] })] })
    expect(a.services).toEqual([{ service: 'whatsapp', bought: 10, retirable: 10, consumed: 0 }])
    expect(a.otherOrders).toEqual([expect.objectContaining({ orderId: 'add_d_1', state: 'entitlement_outstanding', blocking: true })])
    expect(a.conflicts.map(c => c.code)).toContain('OTHER_PAID_ORDERS_OUTSTANDING')
  })
  it('no other orders (or only resolved ones) ⇒ no new conflict, and the field is present', () => {
    expect(assessLicenceRefund(base).otherOrders).toEqual([])
    const a = assessLicenceRefund({ ...base, otherOrders: [fact({ status: 'refunded' })] })
    expect(a.conflicts.map(c => c.code)).not.toContain('OTHER_PAID_ORDERS_OUTSTANDING')
  })
})

describe('source contracts', () => {
  const s = code('lib/admin/licenseAdminService.ts')
  it('the claim reads the other orders (and their Phase 4 totals) INSIDE its transaction; gateway lookups happen before it', () => {
    const claim = s.indexOf('const claimed = await adminDb.runTransaction')
    expect(s.indexOf('const otherCheckouts = await lookupOtherCheckouts(')).toBeLessThan(claim)
    expect(s.indexOf("const otherOrders = await otherOrderFacts({ query: q => txn.get(q), doc: r => txn.get(r) }")).toBeGreaterThan(claim)
    expect(s).toContain("get.doc(adminDb.collection('gatewayRefundPayments').doc(f.paymentId))")
  })
  it('the review record keeps the blocking orders as evidence', () => {
    expect(s).toContain('otherOrders: a.otherOrders.filter(x => x.blocking),')
  })
  it('the resolution records a decision only — no order status, ledger, capacity or refund write', () => {
    const body = s.slice(s.indexOf('async function resolveOtherOrderForLicenceRefund('))
    const fn = body.slice(0, body.indexOf('\n}\n'))
    expect(fn).toContain('licenceRefundResolution: { outcome, by: adminUid, reason')
    expect(fn).not.toMatch(/status: '|totalCapacity|purchased|refunded:|payments\.refund|serviceLedgerRef/)
    expect(fn).toContain("throw new LicenseActionError('Razorpay has no recorded refund covering this order’s payment")
  })
})
