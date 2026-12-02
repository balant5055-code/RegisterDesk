// OP-A3 · LIC-4 — the pure settlement-time coupon rule, and the source contracts that put it INSIDE the activation
// transaction before any write (every settlement path — confirm, webhook, sweep, self-heal, purchase self-heal — calls
// activateLicenseOrder). Behaviour on real Firestore: tests/emulator/opA3Lic4CouponSettlement.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/config/businessConfigService', () => ({ businessConfig: {} }))
import { couponSettlementRefusal, couponRefusalMessage } from '@/lib/licensing/couponSettlement'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')
const NOW = Date.parse('2026-11-10T10:00:00Z')
const cfg = { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false }
const coupon = (over: Record<string, unknown> = {}) => ({
  code: 'SAVE50', description: 'd', type: 'percentage', value: 50, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
  activatesAt: null, expiresAt: null, usageLimit: null, perOrganizerLimit: null, currentUses: 0, restrictions: { tiers: [], eventTypes: [] },
  enabled: true, paused: false, archived: false, priority: 0, stackable: false, visibility: 'private', campaign: '', internalNotes: '', version: 1,
  createdBy: 'a', createdAt: null, updatedAt: null, ...over,
}) as never
// a ₹1,000 activation + ₹200 of service lines, 50% off the activation
const order = (over: Record<string, unknown> = {}) => ({
  tier: 'free', couponCode: 'SAVE50', originalPricePaise: 120_000, servicesTotalPaise: 20_000, discountPaise: 50_000,
  couponSnapshot: { code: 'SAVE50', type: 'percentage', value: 50, description: 'd', campaign: '', version: 1 }, ...over,
}) as never
const run = (c: unknown, o: unknown = order(), extra: Record<string, unknown> = {}) =>
  couponSettlementRefusal({ coupon: c as never, order: o as never, config: { ...cfg, ...(extra.config as object ?? {}) }, organizerRedemptions: (extra.used as number) ?? 0, eventType: extra.eventType ?? 'sports', fallbackListPricePaise: 0, nowMs: NOW })

describe('couponSettlementRefusal — the purchase-time rules, re-applied at settlement', () => {
  it('a coupon unchanged since checkout redeems (null); the discount is computed on the ACTIVATION price only', () => {
    expect(run(coupon())).toBeNull()
  })
  it('lifecycle: paused / archived / disabled (draft) / expired / not started / deleted', () => {
    expect(run(coupon({ paused: true }))).toBe('not_active')
    expect(run(coupon({ archived: true }))).toBe('not_active')
    expect(run(coupon({ enabled: false }))).toBe('not_active')
    expect(run(coupon({ expiresAt: '2026-11-10T09:59:59Z' }))).toBe('expired')
    expect(run(coupon({ activatesAt: '2026-11-11T00:00:00Z' }))).toBe('not_started')
    expect(run(null)).toBe('not_found')
  })
  it('limits: global and per-organizer', () => {
    expect(run(coupon({ usageLimit: 3, currentUses: 3 }))).toBe('usage_limit_reached')
    expect(run(coupon({ perOrganizerLimit: 1 }), order(), { used: 1 })).toBe('per_organizer_limit_reached')
    expect(run(coupon({ usageLimit: 3, currentUses: 2, perOrganizerLimit: 2 }), order(), { used: 1 })).toBeNull()
  })
  it('restrictions and bounds: event type, minimum, maximum', () => {
    expect(run(coupon({ restrictions: { tiers: [], eventTypes: ['conference'] } }))).toBe('event_type_not_allowed')
    expect(run(coupon({ minPurchasePaise: 100_001 }))).toBe('below_minimum')
    expect(run(coupon({ maxPurchasePaise: 99_999 }))).toBe('above_maximum')
  })
  it('business configuration: coupons switched off, free licences switched off, a lowered percentage cap', () => {
    expect(run(coupon(), order(), { config: { enabled: false } })).toBe('coupons_disabled')
    expect(run(coupon({ type: 'free', value: 0 }), order({ discountPaise: 100_000, couponSnapshot: { type: 'free', value: 0 } }), { config: { allowFreeLicense: false } })).toBe('free_not_allowed')
    expect(run(coupon(), order(), { config: { maxPercentageDiscount: 40 } })).toBe('terms_changed')
  })
  it('financial terms: value / type / cap edits refuse; a non-financial edit (description, campaign, version) does not', () => {
    expect(run(coupon({ value: 60, version: 2 }))).toBe('terms_changed')
    expect(run(coupon({ type: 'fixed', value: 50_000, version: 2 }))).toBe('terms_changed')
    expect(run(coupon({ maxDiscountPaise: 10_000, version: 2 }))).toBe('terms_changed')
    expect(run(coupon({ description: 'renamed', campaign: 'x', internalNotes: 'y', version: 7 }))).toBeNull()
  })
  it('the organizer message names the reason and says whether money was taken', () => {
    expect(couponRefusalMessage('expired', true)).toMatch(/expired.*on hold for review/)
    expect(couponRefusalMessage('usage_limit_reached', true)).toMatch(/usage limit/)
    expect(couponRefusalMessage('not_active', false)).toMatch(/no longer valid.*Nothing was charged/)
  })
})

describe('source contracts — inside the activation transaction, before any write', () => {
  const fin = src('lib/licensing/finalizeLicensePurchase.ts')
  const at = fin.indexOf('export async function activateLicenseOrder(')
  const body = fin.slice(at, fin.indexOf('\nexport ', at + 10))
  // RD-COUPON-COMBINED — the coupon read / decision / write moved VERBATIM (same rules, same order) into the shared
  // redemption module; the activation transaction calls it. The guarantees pinned here are unchanged.
  it('missing coupon ⇒ refused; re-validation follows the limit checks; all before the first txn write', () => {
    const red = src('lib/licensing/coupons/redemption.ts')
    const legacy = red.slice(red.indexOf('export async function decideLegacyRedemption('), red.indexOf('export async function decideCombinedRedemption('))
    const missing = legacy.indexOf("if (!c) return { ok: false, refusal: 'not_found' }")
    const globalLimit = legacy.indexOf("refusal: 'usage_limit_reached'")
    const orgLimit = legacy.indexOf("refusal: 'per_organizer_limit_reached'")
    const revalInLegacy = legacy.indexOf('await revalidateCouponAtSettlement({')
    expect(missing).toBeGreaterThan(-1)
    expect(globalLimit).toBeGreaterThan(missing)
    expect(orgLimit).toBeGreaterThan(globalLimit)
    expect(revalInLegacy).toBeGreaterThan(orgLimit)
    // In the activation transaction: read → decide → refuse, all before the first write (the F-04 hold aside).
    const read = body.indexOf('await txnReadCouponRedemption(txn, {')
    const decide = body.indexOf('await decideLegacyRedemption(redemptionRead, {')
    const refuse = body.indexOf("if (!decision.ok) { couponRefusal = decision.refusal; return 'coupon_exhausted' }")
    const firstWrite = body.search(/\btxn\.(set|update|create|delete)\(/)
    const lifecycleHold = body.indexOf('txn.create(holdRef')   // F-04's own hold write sits in an earlier, returning branch
    expect(read).toBeGreaterThan(-1)
    expect(decide).toBeGreaterThan(read)
    expect(refuse).toBeGreaterThan(decide)
    expect(firstWrite).toBe(lifecycleHold)
    const writesAfterCoupon = body.slice(refuse).search(/\btxn\.(set|update|create|delete)\(/)
    expect(writesAfterCoupon).toBeGreaterThan(0)
    // The redemption WRITES happen only after the grant's own writes, through the one writer.
    expect(body.indexOf('txnWriteCouponRedemption(txn, redemptionRead, redemptionOk, {')).toBeGreaterThan(refuse)
  })
  it('every caller holds the captured money WITH the reason', () => {
    for (const f of ['app/api/licensing/checkout/confirm/route.ts', 'app/api/licensing/purchase/route.ts', 'lib/licensing/licencePaymentRecovery.ts', 'lib/licensing/activationSelfHeal.ts']) {
      expect(src(f), f).toMatch(/holdExhaustedCouponRemainder\(\{[^}]*couponRefusal: (activation|act)\.couponRefusal/)
    }
    expect(fin).toContain("...(input.couponRefusal ? { details: { failDetail: `coupon_${input.couponRefusal}` } } : {})")
  })
})
