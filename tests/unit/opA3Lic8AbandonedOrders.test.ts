// OP-A3 · LIC-8 — the pure expiry rules and the source contracts for the 30-minute licence-family checkout window.
// Behaviour on real Firestore: tests/emulator/opA3Lic8AbandonedOrders.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_unit', RAZORPAY_KEY_SECRET: 'unit', razorpay: {} }))
import {
  LICENCE_CHECKOUT_TTL_MS, LICENCE_CHECKOUT_REUSE_MARGIN_MS, isLicenceCheckoutReusable, isExpirableCheckout, expiryKindOf,
} from '@/lib/licensing/licenceOrderExpiry'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const NOW = Date.parse('2026-11-10T12:00:00Z')
const MIN = 60_000
const order = (over: Record<string, unknown> = {}) => ({
  purpose: 'purchase', status: 'created', razorpayOrderId: 'order_ABC123', razorpayAmountPaise: 70_800, razorpayPaymentId: null,
  manualRefundHoldId: null, createdAt: new Date(NOW - 31 * MIN), ...over,
})

describe('the approved window', () => {
  it('30 minutes payable; reused only while 5 minutes remain (badge precedent)', () => {
    expect(LICENCE_CHECKOUT_TTL_MS).toBe(30 * MIN)
    expect(LICENCE_CHECKOUT_REUSE_MARGIN_MS).toBe(5 * MIN)
    expect(isLicenceCheckoutReusable(new Date(NOW - 24 * MIN), NOW)).toBe(true)
    expect(isLicenceCheckoutReusable(new Date(NOW - 25 * MIN), NOW)).toBe(false)
    expect(isLicenceCheckoutReusable(null, NOW)).toBe(false)                 // unknown age ⇒ replaced (after the capture check)
  })
})

describe('isExpirableCheckout — only an unpaid, unheld, gateway-backed licence-family checkout past its window', () => {
  it('lic_ / cap_ / add_ are owned; badge orders, archives and unknown purposes are not', () => {
    expect(expiryKindOf('lic_d1', order())).toBe('activation')
    expect(expiryKindOf('cap_ev_3', order({ purpose: 'capacity_increase' }))).toBe('capacity')
    expect(expiryKindOf('add_d1_x', order({ purpose: 'addon' }))).toBe('addon')
    expect(expiryKindOf('bdg_x', order({ purpose: 'print_badges' }))).toBeNull()
    expect(expiryKindOf('lic_d1__sup_order_X', order())).toBeNull()
  })
  it('due after 30 minutes; never when paid, held, with a payment id, without a Razorpay order, ₹0, young, or of unknown age', () => {
    expect(isExpirableCheckout('lic_d1', order(), NOW)).toBe(true)
    expect(isExpirableCheckout('lic_d1', order({ createdAt: new Date(NOW - 29 * MIN) }), NOW)).toBe(false)
    for (const over of [{ status: 'paid' }, { status: 'failed' }, { manualRefundHoldId: 'license_hold_x' }, { razorpayPaymentId: 'pay_1' },
      { razorpayOrderId: null }, { razorpayAmountPaise: 0 }, { createdAt: null }]) {
      expect(isExpirableCheckout('lic_d1', order(over), NOW), JSON.stringify(over)).toBe(false)
    }
  })
})

describe('source contracts', () => {
  const exp = src('lib/licensing/licenceOrderExpiry.ts')
  it('expiry = the existing supersede shape, in a conditional transaction, after an affirmative "no money" gateway answer', () => {
    expect(exp).toMatch(/if \(g !== 'none'\) \{ r\.kept\[g\]\+\+/)
    expect(exp).toMatch(/runTransaction\(async txn => \{[\s\S]*?isExpirableCheckout\(orderId, o, nowMs\)[\s\S]*?o\.razorpayOrderId !== razorpayOrderId\) return false/)
    expect(exp).toContain("txn.update(ref, { status: 'failed', failReason: 'superseded', razorpayOrderId: null, ...stamp })")
    expect(exp).toContain("supersededBy: 'expiry'")
    expect(exp).not.toMatch(/\.refund\(|currentUses|txnApplyServiceItems|totalCapacity/)
  })
  it('every reuse path honours the window (lic_ purchase, cap_ checkout, add_ purchase)', () => {
    expect(src('app/api/licensing/purchase/route.ts')).toContain("const expiredCheckout = !isLicenceCheckoutReusable(existing.createdAt, Date.now())")
    expect(src('lib/licensing/capacityChange.ts')).toContain('} else if (identical && isLicenceCheckoutReusable(latest.createdAt, Date.now())) {')
    // RD-COUPON-COMBINED — the payable after any coupon, and only for the same coupon / pricing version.
    expect(src('lib/licensing/draftCommerce.ts')).toMatch(/pending\.amountPaise === payablePaise && sameCoupon && isLicenceCheckoutReusable\(pending\.createdAt, Date\.now\(\)\)/)
  })
  it('the cron runs it AFTER the settlement sweep, under its own report-by-default switch, bounded', () => {
    const cron = src('app/api/cron/service-orders-reconcile/route.ts')
    expect(cron.indexOf('await sweepServiceOrders(')).toBeLessThan(cron.indexOf('await expireAbandonedLicenceOrders('))
    expect(cron).toContain('mode: licenceOrderExpiryMode(process.env.LICENCE_ORDER_EXPIRY_MODE)')
    expect(cron).toContain('export const licenceOrderExpiryMode = (v: string | undefined) => parseSweepMode(v)')
    expect(cron).toContain('if (!result.gatewayHalted) {')
  })
})
