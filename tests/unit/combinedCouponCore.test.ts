// RD-COUPON-COMBINED · stage 2 — coupon scope, the v2 order record, verifyPricedOrder, the D13 settlement rules,
// and the single-writer contract for coupon usage.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/config/businessConfigService', () => ({ businessConfig: {} }))
import { validateLicenseCoupon, gateCombinedCoupon, combinedTermsOf, couponScopeOf, type LicenseCouponDoc } from '@/lib/licensing/coupons'
import { priceFromSnapshots, type CombinedCouponConfig } from '@/lib/licensing/coupons/combinedPricing'
import { buildCouponApplication, buildPricedOrderFields, verifyPricedOrder, netLineTotalPaise, isPricedOrder } from '@/lib/licensing/coupons/pricedOrder'
import { combinedSettlementRefusal } from '@/lib/licensing/couponSettlement'
import { calculateActivationQuote } from '@/lib/licensing/capacityPricing'
import { capacityChargeSnapshot, type LicenseOrderDoc } from '@/lib/licensing/schema'
import { DEFAULT_COMMERCIAL_TERMS } from '@/lib/licensing/capacityCommercial'
import { priceServiceItem, DEFAULT_SERVICE_ALLOWANCES } from '@/lib/licensing/serviceAllowances'

const NOW = Date.parse('2026-12-01T10:00:00Z')
const coupon = (over: Partial<LicenseCouponDoc> = {}): LicenseCouponDoc => ({
  code: 'SAVE20', scope: 'combined', description: '', type: 'percentage', value: 20, maxDiscountPaise: null, minPurchasePaise: null,
  maxPurchasePaise: null, activatesAt: null, expiresAt: null, usageLimit: null, perOrganizerLimit: null, currentUses: 0,
  restrictions: { tiers: [], eventTypes: [] }, enabled: true, paused: false, archived: false, priority: 0, stackable: false,
  visibility: 'private', campaign: 'launch', internalNotes: '', version: 3, createdBy: 'admin', createdAt: null, updatedAt: null, ...over,
})
const CFG: CombinedCouponConfig = { maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeOrder: false }
const LIVE_CFG = { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false, allowFreeOrder: false }

/** A realistic v2 lic_ order: capacity 1,000 (900 chargeable at ₹1.50) + 1,263 certificates at ₹1.90, SAVE20. */
function v2Order(c = coupon(), cfg = CFG): LicenseOrderDoc {
  const q = calculateActivationQuote({ capacity: 1000, terms: DEFAULT_COMMERCIAL_TERMS })
  if (!q.ok) throw new Error('quote')
  const cap = capacityChargeSnapshot(q.quote)
  const certs = priceServiceItem('certificates', 1263, { ...DEFAULT_SERVICE_ALLOWANCES.certificates, unitPricePaise: 190 })
  const terms = combinedTermsOf(c)
  const priced = priceFromSnapshots(cap, [certs], terms, cfg)
  if (!priced.ok) throw new Error(priced.failure)
  const application = buildCouponApplication({ terms, config: cfg, pricedAtMs: NOW, businessConfigVersion: 12 })
  return {
    orderId: 'lic_draft1', eventId: 'draft1', organizerUid: 'org1', tier: 'free', fromTier: null, purpose: 'purchase',
    currency: 'INR', status: 'created', razorpayOrderId: 'order_X', razorpayPaymentId: null,
    capacityChange: cap, commercialModel: 'capacity', serviceItems: [certs], servicesTotalPaise: certs.totalPaise,
    ...buildPricedOrderFields({ lines: priced.lines, totals: priced.totals, application }),
    createdAt: null as never, updatedAt: null as never, paidAt: null,
  } as LicenseOrderDoc
}

describe('coupon scope (D2)', () => {
  it('a coupon with no scope field is an activation coupon — existing coupons are unchanged', () => {
    const legacy: Record<string, unknown> = { ...coupon() }
    delete legacy.scope
    expect(couponScopeOf(legacy)).toBe('activation')
  })
  it('the legacy (activation) engine refuses a combined coupon', () => {
    const r = validateLicenseCoupon(coupon(), { tier: 'free', eventType: null, pricePaise: 100000, organizerRedemptions: 0,
      couponsEnabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true }, NOW)
    expect(r).toMatchObject({ ok: false, failure: 'scope_not_applicable' })
  })
  it('the combined gate refuses an activation coupon, and checks lifecycle / event type / limits', () => {
    const ctx = { couponsEnabled: true, eventType: 'sports', organizerRedemptions: 0 }
    expect(gateCombinedCoupon(coupon({ scope: undefined }), ctx, NOW)).toMatchObject({ ok: false, failure: 'scope_not_applicable' })
    expect(gateCombinedCoupon(coupon(), { ...ctx, couponsEnabled: false }, NOW)).toMatchObject({ ok: false, failure: 'coupons_disabled' })
    expect(gateCombinedCoupon(coupon({ paused: true }), ctx, NOW)).toMatchObject({ ok: false, failure: 'not_active' })
    expect(gateCombinedCoupon(coupon({ expiresAt: '2026-11-30T00:00:00Z' }), ctx, NOW)).toMatchObject({ ok: false, failure: 'expired' })
    expect(gateCombinedCoupon(coupon({ restrictions: { tiers: [], eventTypes: ['conference'] } }), ctx, NOW)).toMatchObject({ ok: false, failure: 'event_type_not_allowed' })
    expect(gateCombinedCoupon(coupon({ usageLimit: 5, currentUses: 5 }), ctx, NOW)).toMatchObject({ ok: false, failure: 'usage_limit_reached' })
    expect(gateCombinedCoupon(coupon({ perOrganizerLimit: 1 }), { ...ctx, organizerRedemptions: 1 }, NOW)).toMatchObject({ ok: false, failure: 'per_organizer_limit_reached' })
    const g = gateCombinedCoupon(coupon(), ctx, NOW)
    expect(g).toMatchObject({ ok: true, snapshot: { scope: 'combined', version: 3 } })
  })
})

describe('the v2 order record and verifyPricedOrder', () => {
  it('records the payable everywhere the legacy fields are read, and the reduction as discountPaise', () => {
    const o = v2Order()
    expect(isPricedOrder(o)).toBe(true)
    // capacity 900 × ₹1.50 = ₹1,350 + certificates ₹2,399.70 → S = 374970; 20% → D = 74994.
    expect(o.pricingTotals).toMatchObject({ eligibleTaxablePaise: 374970, discountTaxablePaise: 74994 })
    expect(o.amountPaise).toBe(o.pricingTotals!.payablePaise)
    expect(o.razorpayAmountPaise).toBe(o.amountPaise)
    expect(o.finalPricePaise).toBe(o.amountPaise)
    expect(o.discountPaise).toBe(o.originalPricePaise! - o.amountPaise)
    expect(o.settlementMode).toBe('razorpay')
    expect(verifyPricedOrder(o)).toMatchObject({ ok: true, payablePaise: o.amountPaise })
    expect(netLineTotalPaise(o, 'certificates')).toBe(o.pricedLines!.find(l => l.line === 'certificates')!.netTotalPaise)
  })
  it('refuses any tampering — line, total, amount, terms, config, mode', () => {
    const base = v2Order()
    const cases: [string, (o: LicenseOrderDoc) => void, string][] = [
      ['line discount +1', o => { o.pricedLines![0].discountPaise += 1 }, 'pricing_mismatch'],
      ['payable total', o => { o.pricingTotals!.payablePaise -= 1 }, 'pricing_mismatch'],
      ['amountPaise', o => { o.amountPaise -= 100 }, 'amount_mismatch'],
      ['razorpayAmountPaise', o => { o.razorpayAmountPaise = (o.razorpayAmountPaise ?? 0) - 1 }, 'amount_mismatch'],
      ['frozen terms value', o => { o.couponApplication!.terms.value = 50 }, 'pricing_mismatch'],
      ['frozen config cap', o => { o.couponApplication!.config.maxPercentageDiscount = 10 }, 'pricing_mismatch'],
      ['service snapshot', o => { o.serviceItems![0].quantity += 1 }, 'inconsistent_snapshot'],
      ['mode', o => { o.settlementMode = 'free_coupon' }, 'mode_mismatch'],
      ['code', o => { o.couponCode = 'OTHER' }, 'amount_mismatch'],
    ]
    for (const [name, mutate, reason] of cases) {
      const o = structuredClone(base)
      mutate(o)
      expect(verifyPricedOrder(o), name).toEqual({ ok: false, reason })
    }
  })
  it('a ₹0 free-coupon order is valid only with no Razorpay order and allowFreeOrder frozen ON', () => {
    const cfg = { ...CFG, allowFreeOrder: true }
    const o = v2Order(coupon({ type: 'free', value: 0 }), cfg)
    o.razorpayOrderId = null
    expect(o.amountPaise).toBe(0)
    expect(o.settlementMode).toBe('free_coupon')
    expect(verifyPricedOrder(o)).toMatchObject({ ok: true, payablePaise: 0 })
    const withRzp = structuredClone(o); withRzp.razorpayOrderId = 'order_Y'
    expect(verifyPricedOrder(withRzp)).toEqual({ ok: false, reason: 'mode_mismatch' })
  })
  it('a v1 order is not checked by the v2 verifier', () => {
    expect(verifyPricedOrder({ ...v2Order(), pricingVersion: undefined })).toEqual({ ok: false, reason: 'not_v2' })
  })
})

describe('D13 — settlement of an unpaid v2 order', () => {
  const run = (c: LicenseCouponDoc | null, over: Partial<typeof LIVE_CFG> = {}, organizerRedemptions = 0, order = v2Order(), nowMs = NOW) =>
    combinedSettlementRefusal({ coupon: c, order, config: { ...LIVE_CFG, ...over }, organizerRedemptions, nowMs })
  it('honours the FROZEN terms after an edit (value, type, caps, bounds, event types, version)', () => {
    expect(run(coupon({ value: 5, version: 9 }))).toBeNull()
    expect(run(coupon({ type: 'fixed', value: 100, maxDiscountPaise: 1 }))).toBeNull()
    expect(run(coupon({ minPurchasePaise: 99_999_999, restrictions: { tiers: [], eventTypes: ['x'] } }))).toBeNull()
  })
  it('honours an expiry that passed AFTER the order was priced (D13)', () => {
    const c = coupon({ expiresAt: new Date(NOW + 60_000).toISOString() })
    const o = v2Order(c)
    expect(run({ ...c, expiresAt: new Date(NOW - 1).toISOString() }, {}, 0, o)).toBeNull()   // admin shortened it later
  })
  it('refuses the deliberate stops and the hard limits', () => {
    expect(run(coupon(), { enabled: false })).toBe('coupons_disabled')
    expect(run(null)).toBe('not_found')
    expect(run(coupon({ paused: true }))).toBe('not_active')
    expect(run(coupon({ archived: true }))).toBe('not_active')
    expect(run(coupon({ enabled: false }))).toBe('not_active')
    expect(run(coupon({ usageLimit: 10, currentUses: 10 }))).toBe('usage_limit_reached')
    expect(run(coupon({ perOrganizerLimit: 2 }), {}, 2)).toBe('per_organizer_limit_reached')
    expect(run(coupon({ scope: undefined }))).toBe('scope_not_applicable')
  })
  it('a ₹0 order is refused if allowFreeOrder has been switched OFF since it was created', () => {
    const cfg = { ...CFG, allowFreeOrder: true }
    const o = v2Order(coupon({ type: 'free', value: 0 }), cfg); o.razorpayOrderId = null
    o.createdAt = new Date(NOW - 60_000) as never
    expect(run(coupon({ type: 'free', value: 0 }), { allowFreeOrder: false }, 0, o)).toBe('free_not_allowed')
    expect(run(coupon({ type: 'free', value: 0 }), { allowFreeOrder: true }, 0, o)).toBeNull()
  })
  // D14 — enforced at CONFIRMATION, from the order's server createdAt, whatever the cron or LICENCE_ORDER_EXPIRY_MODE does.
  it('D14 · a ₹0 order is confirmable until 30:00 after its server createdAt; refused from 30:00 on; unknown age refused', () => {
    const free = coupon({ type: 'free', value: 0 })
    const o = v2Order(free, { ...CFG, allowFreeOrder: true }); o.razorpayOrderId = null
    const created = NOW - 45 * 60_000
    o.createdAt = new Date(created) as never
    const at = (ms: number) => run(free, { allowFreeOrder: true }, 0, o, created + ms)
    expect(at(0)).toBeNull()
    expect(at(29 * 60_000 + 59_999)).toBeNull()                 // 29:59.999 — still confirmable
    expect(at(30 * 60_000)).toBe('checkout_expired')            // 30:00.000 — the cron's boundary too
    expect(at(31 * 60_000)).toBe('checkout_expired')
    const firestoreTs = { toMillis: () => created }              // a Firestore Timestamp, as read in the transaction
    expect(run(free, { allowFreeOrder: true }, 0, { ...o, createdAt: firestoreTs as never }, created + 31 * 60_000)).toBe('checkout_expired')
    expect(run(free, { allowFreeOrder: true }, 0, { ...o, createdAt: null as never }, created + 60_000)).toBe('checkout_expired')
  })
  it('D14 · never applies to a payable (Razorpay) v2 order, however old', () => {
    const o = v2Order(); o.createdAt = new Date(NOW - 24 * 60 * 60_000) as never
    expect(run(coupon(), {}, 0, o, NOW)).toBeNull()
    expect(run(coupon(), {}, 0, { ...o, createdAt: null as never }, NOW)).toBeNull()
  })
})

describe('D14 · the cron and the confirmation share one boundary', () => {
  it('isFreeCouponCheckoutExpired = isExpirableFreeCouponOrder\'s age test; the cron still ignores an unknown age', async () => {
    const { isFreeCouponCheckoutExpired, isExpirableFreeCouponOrder, LICENCE_CHECKOUT_TTL_MS } = await import('@/lib/licensing/licenceOrderExpiry')
    const created = NOW - 60 * 60_000
    const order = { purpose: 'purchase', status: 'created', pricingVersion: 2, settlementMode: 'free_coupon', amountPaise: 0,
      razorpayOrderId: null, razorpayPaymentId: null, manualRefundHoldId: null, createdAt: new Date(created) }
    for (const d of [0, LICENCE_CHECKOUT_TTL_MS - 1, LICENCE_CHECKOUT_TTL_MS, LICENCE_CHECKOUT_TTL_MS + 60_000]) {
      expect(isExpirableFreeCouponOrder('lic_ev', order, created + d), String(d)).toBe(isFreeCouponCheckoutExpired(order.createdAt, created + d))
    }
    expect(isFreeCouponCheckoutExpired(null, NOW)).toBe(true)
    expect(isExpirableFreeCouponOrder('lic_ev', { ...order, createdAt: null }, NOW)).toBe(false)
  })
})

describe('single writer for coupon usage and redemption records', () => {
  const ROOT = path.resolve(__dirname, '../..')
  const files: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = path.join(d, n)
      if (n === 'node_modules' || n.startsWith('.')) continue
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(n)) files.push(p)
    }
  }
  for (const d of ['app', 'lib', 'features', 'components']) walk(path.join(ROOT, d))
  const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/')
  // LICENCE coupons only (licenseCoupons/{code}); registration coupons (events/{slug}/coupons) and badge coupons are
  // separate collections with their own redemption code and are deliberately not covered here.
  it('only coupons/redemption.ts increments a LICENCE coupon’s currentUses or writes redemption records', () => {
    const incs = files.filter(f => {
      const s = readFileSync(f, 'utf8')
      return /licenseCouponRef\(|LICENSE_COUPONS_COLLECTION/.test(s) && /currentUses:\s*FieldValue\.increment\(/.test(s)
    }).map(rel)
    expect(incs).toEqual(['lib/licensing/coupons/redemption.ts'])
    const recs = files.filter(f => readFileSync(f, 'utf8').includes("'licenseCouponRedemptions'")).map(rel)
    expect(recs).toEqual(['lib/licensing/coupons/redemption.ts'])
  })
  it('the per-organizer counter is written only by the redemption module (and released only by the licence refund, D5)', () => {
    const writers = files.filter(f => {
      const s = readFileSync(f, 'utf8')
      return /organizerRedemptionCounterRef\(|couponCounterRefOf\(/.test(s) && /\{\s*count:/.test(s)
    }).map(rel).sort()
    expect(writers).toEqual(['lib/admin/licenseAdminService.ts', 'lib/licensing/coupons/redemption.ts'])
  })
})
