// RD-COUPON-COMBINED · the shared pricing engine (pure). Every worked example from the approved
// design is pinned to the paisa, plus a property test for the allocation invariants.
import { describe, it, expect } from 'vitest'
import {
  priceCombinedOrder, priceFromSnapshots, allocateDiscount, listLinesFrom, samePricing,
  type ListLine, type CombinedCouponTerms, type CombinedCouponConfig,
} from '@/lib/licensing/coupons/combinedPricing'
import { calculateActivationQuote } from '@/lib/licensing/capacityPricing'
import { capacityChargeSnapshot } from '@/lib/licensing/schema'
import { DEFAULT_COMMERCIAL_TERMS } from '@/lib/licensing/capacityCommercial'
import { priceServiceItem, DEFAULT_SERVICE_ALLOWANCES } from '@/lib/licensing/serviceAllowances'

const line = (l: ListLine['line'], base: number, rate = 18, op?: ListLine['capacityOperation']): ListLine => {
  const gst = Math.round((base * rate) / 100)
  return { line: l, quantity: 1, listTaxablePaise: base, gstRatePercent: rate, listGstPaise: gst, listTotalPaise: base + gst, ...(l === 'capacity' ? { capacityOperation: op ?? 'activation' } : {}) }
}
const terms = (over: Partial<CombinedCouponTerms>): CombinedCouponTerms => ({
  code: 'SAVE20', type: 'percentage', value: 20, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
  eventTypes: [], expiresAt: null, couponVersion: 1, campaign: '', description: '', ...over,
})
const CFG: CombinedCouponConfig = { maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeOrder: false }
const ALL4 = [line('capacity', 100000), line('whatsapp', 4000), line('certificates', 38000), line('media', 50000)]

function ok(r: ReturnType<typeof priceCombinedOrder>) {
  if (!r.ok) throw new Error(`expected ok, got ${r.failure}`)
  return r
}

describe('worked examples (approved design)', () => {
  it('1 · percentage SAVE20 across all four services', () => {
    const r = ok(priceCombinedOrder(ALL4, terms({}), CFG))
    expect(r.lines.map(l => l.discountPaise)).toEqual([20000, 800, 7600, 10000])
    expect(r.lines.map(l => l.netGstPaise)).toEqual([14400, 576, 5472, 7200])
    expect(r.totals).toMatchObject({ eligibleTaxablePaise: 192000, discountTaxablePaise: 38400, netGstPaise: 27648, payablePaise: 181248, listTotalPaise: 226560 })
  })
  it('2 · fixed ₹100 pre-GST across all four: integer largest remainder, capacity wins the tie', () => {
    const r = ok(priceCombinedOrder(ALL4, terms({ type: 'fixed', value: 10000 }), CFG))
    expect(r.lines.map(l => l.discountPaise)).toEqual([5209, 208, 1979, 2604])
    expect(r.lines.map(l => l.netTotalPaise)).toEqual([111853, 4475, 42505, 55927])
    expect(r.totals).toMatchObject({ discountTaxablePaise: 10000, netGstPaise: 32760, payablePaise: 214760 })
  })
  it('3 · service-only (1,263 certificates at ₹1.90), SAVE20', () => {
    const r = ok(priceCombinedOrder([line('certificates', 239970)], terms({}), CFG))
    expect(r.totals).toMatchObject({ discountTaxablePaise: 47994, netGstPaise: 34556, payablePaise: 226532, listTotalPaise: 283165 })
  })
  it('4 · zero capacity fee (inside the free allowance) + paid services', () => {
    const q = calculateActivationQuote({ capacity: 100, terms: DEFAULT_COMMERCIAL_TERMS })
    if (!q.ok) throw new Error('quote')
    const wa = priceServiceItem('whatsapp', 200, { ...DEFAULT_SERVICE_ALLOWANCES.whatsapp, unitPricePaise: 20 })   // ₹40
    const me = priceServiceItem('media', 1000, { ...DEFAULT_SERVICE_ALLOWANCES.media, unitPricePaise: 50 })        // ₹500
    const r = priceFromSnapshots(capacityChargeSnapshot(q.quote), [wa, me], terms({}), CFG)
    if (!r.ok) throw new Error(r.failure)
    expect(r.lines.map(l => l.line)).toEqual(['whatsapp', 'media'])
    expect(r.totals).toMatchObject({ discountTaxablePaise: 10800, netGstPaise: 7776, payablePaise: 50976 })
  })
  it('5 · mixed GST rates are applied per line, never one rate for the order', () => {
    const lines = [line('capacity', 100000, 18), line('whatsapp', 4000, 18), line('certificates', 38000, 0), line('media', 50000, 12)]
    const r = ok(priceCombinedOrder(lines, terms({}), CFG))
    expect(r.lines.map(l => l.netGstPaise)).toEqual([14400, 576, 0, 4800])
    expect(r.totals).toMatchObject({ netGstPaise: 19776, payablePaise: 173376 })
  })
  it('6 · maximum discount cap (20% capped at ₹300)', () => {
    const r = ok(priceCombinedOrder(ALL4, terms({ maxDiscountPaise: 30000 }), CFG))
    expect(r.lines.map(l => l.discountPaise)).toEqual([15625, 625, 5938, 7812])
    expect(r.totals.payablePaise).toBe(191161)
  })
  it('7 · 100% free coupon → ₹0 only when allowFreeOrder is ON', () => {
    expect(priceCombinedOrder(ALL4, terms({ type: 'free', value: 0 }), CFG)).toMatchObject({ ok: false, failure: 'free_not_allowed' })
    const r = ok(priceCombinedOrder(ALL4, terms({ type: 'free', value: 0 }), { ...CFG, allowFreeOrder: true }))
    expect(r.totals).toMatchObject({ discountTaxablePaise: 192000, netGstPaise: 0, payablePaise: 0 })
  })
  it('8 · published capacity increase (₹750) + certificates (₹380), SAVE20', () => {
    const r = ok(priceCombinedOrder([line('capacity', 75000, 18, 'increase'), line('certificates', 38000)], terms({}), CFG))
    expect(r.lines.map(l => l.discountPaise)).toEqual([15000, 7600])
    expect(r.totals.payablePaise).toBe(106672)
  })
  it('10 · Razorpay minimum boundary: ₹1.12 allowed, ₹0.90 refused, never silently adjusted', () => {
    const one = [line('certificates', 190)]
    expect(ok(priceCombinedOrder(one, terms({ value: 50 }), CFG)).totals.payablePaise).toBe(112)
    expect(priceCombinedOrder(one, terms({ value: 60 }), CFG)).toMatchObject({ ok: false, failure: 'below_gateway_minimum' })
    const tiny = [line('whatsapp', 7), line('certificates', 7), line('media', 7)]
    expect(priceCombinedOrder(tiny, terms({ type: 'fixed', value: 10 }), CFG)).toMatchObject({ ok: false, failure: 'below_gateway_minimum' })
  })
})

describe('eligibility and rules', () => {
  it('a capacity DECREASE fee is never discounted (D6); the other lines are', () => {
    const r = ok(priceCombinedOrder([line('capacity', 1500, 18, 'decrease'), line('whatsapp', 4000)], terms({}), CFG))
    expect(r.lines[0]).toMatchObject({ eligible: false, ineligibleReason: 'decrease_fee', discountPaise: 0, netTotalPaise: 1770 })
    expect(r.lines[1]).toMatchObject({ discountPaise: 800, netTotalPaise: 3776 })
    expect(r.totals.payablePaise).toBe(5546)
  })
  it('no eligible line → refused', () => {
    expect(priceCombinedOrder([line('capacity', 1500, 18, 'decrease')], terms({}), CFG)).toMatchObject({ ok: false, failure: 'no_eligible_lines' })
    expect(priceCombinedOrder([], terms({}), CFG)).toMatchObject({ ok: false, failure: 'no_eligible_lines' })
  })
  it('min / max purchase are checked against the PRE-GST eligible subtotal (D4)', () => {
    expect(priceCombinedOrder(ALL4, terms({ minPurchasePaise: 192001 }), CFG)).toMatchObject({ ok: false, failure: 'below_minimum' })
    expect(ok(priceCombinedOrder(ALL4, terms({ minPurchasePaise: 192000 }), CFG)).totals.payablePaise).toBe(181248)
    expect(priceCombinedOrder(ALL4, terms({ maxPurchasePaise: 191999 }), CFG)).toMatchObject({ ok: false, failure: 'above_maximum' })
  })
  it('business-config caps apply (percentage and fixed)', () => {
    expect(ok(priceCombinedOrder(ALL4, terms({}), { ...CFG, maxPercentageDiscount: 10 })).totals.discountTaxablePaise).toBe(19200)
    expect(ok(priceCombinedOrder(ALL4, terms({ type: 'fixed', value: 10000 }), { ...CFG, maxFixedDiscountPaise: 5000 })).totals.discountTaxablePaise).toBe(5000)
  })
  it('a fixed discount larger than the subtotal is limited to the subtotal', () => {
    const r = ok(priceCombinedOrder([line('whatsapp', 4000)], terms({ type: 'fixed', value: 300000 }), { ...CFG, allowFreeOrder: true }))
    expect(r.totals).toMatchObject({ discountTaxablePaise: 4000, payablePaise: 0 })
  })
  it('no coupon → list price, and no new refusal for a coupon-less order', () => {
    const r = ok(priceCombinedOrder([line('whatsapp', 20)], null, CFG))
    expect(r).toMatchObject({ couponApplied: false, totals: { payablePaise: 24 } })
  })
  it('a GST-inclusive / catalog-only line is refused, never guessed at', () => {
    const badge = priceServiceItem('print_badges', 100, { ...DEFAULT_SERVICE_ALLOWANCES.print_badges, enabled: true, gstRatePercent: 18 })
    expect(listLinesFrom(null, [badge])).toEqual({ ok: false, failure: 'unsupported_line' })
  })
  it('invalid terms are refused', () => {
    expect(priceCombinedOrder(ALL4, terms({ value: 0 }), CFG)).toMatchObject({ ok: false, failure: 'invalid_terms' })
    expect(priceCombinedOrder(ALL4, terms({ type: 'fixed', value: 10.5 }), CFG)).toMatchObject({ ok: false, failure: 'invalid_terms' })
  })
  it('the engine is deterministic and samePricing detects any one-paisa change', () => {
    const a = ok(priceCombinedOrder(ALL4, terms({ type: 'fixed', value: 10000 }), CFG))
    const b = ok(priceCombinedOrder(ALL4, terms({ type: 'fixed', value: 10000 }), CFG))
    expect(samePricing(a, b)).toBe(true)
    const c = { ...b, lines: b.lines.map((l, i) => (i === 1 ? { ...l, netGstPaise: l.netGstPaise + 1 } : l)) }
    expect(samePricing(a, c)).toBe(false)
  })
})

describe('allocation invariants (property test)', () => {
  // A small deterministic PRNG, so a failure is reproducible.
  let seed = 20261130
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
  it('shares sum to D exactly, each share ≤ its line, payable = Σ line totals', () => {
    for (let t = 0; t < 2000; t++) {
      const k = 1 + rand(4)
      const bases = Array.from({ length: k }, () => 1 + rand(5_000_000))
      const S = bases.reduce((n, b) => n + b, 0)
      const D = 1 + rand(S)
      const shares = allocateDiscount(bases, D)
      expect(shares.reduce((n, s) => n + s, 0)).toBe(D)
      shares.forEach((s, i) => { expect(s).toBeGreaterThanOrEqual(0); expect(s).toBeLessThanOrEqual(bases[i]) })
      const kinds = (['capacity', 'whatsapp', 'certificates', 'media'] as const).slice(0, k)
      const r = priceCombinedOrder(kinds.map((kd, i) => line(kd, bases[i], [0, 5, 12, 18][rand(4)])), terms({ type: 'fixed', value: D }), { ...CFG, allowFreeOrder: true })
      if (r.ok) {
        expect(r.totals.discountTaxablePaise).toBe(D)
        expect(r.totals.payablePaise).toBe(r.lines.reduce((n, l) => n + l.netTotalPaise, 0))
        for (const l of r.lines) expect(l.netTaxablePaise + l.netGstPaise).toBe(l.netTotalPaise)
      } else {
        expect(r.failure).toBe('below_gateway_minimum')
      }
    }
  })
})
