// RD-COUPON-COMBINED · resolve + price a licence coupon code for ONE purchase. Server-only.
//
// The single entry point every quote route, the coupon preview and every order creator (lic_ / add_ / cap_)
// use to turn "this code, this selection" into an authoritative answer. It reads the coupon, the business-config
// caps and this organizer's prior redemptions, runs the non-money gate (gateCombinedCoupon) and prices the
// order's list lines with the ONE engine (combinedPricing). It writes nothing.
//
//   none     — no code was given.
//   legacy   — the code is an ACTIVATION-scope coupon. Only the first-activation route still prices those, with
//              the unchanged legacy engine; every other purchase refuses them (scope_not_applicable).
//   refused  — the code cannot be applied; `failure` + `message` are organizer-facing (never priced as free).
//   priced   — the combined coupon applies: the lines, totals and the frozen application to store on the order.

import { getLicenseCoupon, getLicenseCouponsConfig, countOrganizerCouponRedemptions, normalizeCouponCode, COUPON_USAGE_UNVERIFIED_MESSAGE } from './store'
import { couponScopeOf, type LicenseCouponFailure, type LicenseCouponSnapshot } from './types'
import { gateCombinedCoupon, validateLicenseCoupon } from './validate'
import { CURRENT_LICENSE_VERSION, defaultLicenseTierForVersion } from '@/lib/licensing/eventLicense'
import { priceFromSnapshots, type CombinedCouponConfig, type CombinedCouponTerms, type CombinedPricingFailure, type PricedLine, type PricingTotals } from './combinedPricing'
import { buildCouponApplication } from './pricedOrder'
import { businessConfig } from '@/lib/config/businessConfigService'
import type { CapacityChargeSnapshot, CouponApplicationDoc } from '@/lib/licensing/schema'
import type { ServiceChargeItem, CatalogServiceKind } from '@/lib/licensing/serviceAllowances'

export type CombinedCouponResolution =
  | { kind: 'none' }
  | { kind: 'legacy'; code: string }
  | { kind: 'refused'; code: string; failure: LicenseCouponFailure | CombinedPricingFailure | 'coupon_usage_unverified'; message: string; retryable: boolean }
  | { kind: 'priced'; code: string; lines: PricedLine[]; totals: PricingTotals; application: CouponApplicationDoc; snapshot: LicenseCouponSnapshot }

/** A combined coupon that passed the non-money gate, with its terms + caps frozen — not yet priced. */
export interface GatedCombinedCoupon {
  code: string; terms: CombinedCouponTerms; config: CombinedCouponConfig; snapshot: LicenseCouponSnapshot
  businessConfigVersion: number | null; gatedAtMs: number
}
export type CombinedCouponGateResult =
  | { kind: 'none' }
  | { kind: 'legacy'; code: string }
  | Extract<CombinedCouponResolution, { kind: 'refused' }>
  | { kind: 'gated'; coupon: GatedCombinedCoupon }

/**
 * The I/O half: read the coupon, the caps and this organizer's prior redemptions, and run the non-money gate.
 * For a caller that prices INSIDE its own transaction (the capacity-change order prices from the capacity read
 * there): gate here, then call priceGatedCoupon (pure) in the transaction — the same engine, the same terms.
 */
export async function gateCombinedCouponCode(a: { rawCode: unknown; organizerUid: string; eventType: string | null; nowMs: number }): Promise<CombinedCouponGateResult> {
  const code = typeof a.rawCode === 'string' && a.rawCode.trim() ? normalizeCouponCode(a.rawCode) : ''
  if (!code) return { kind: 'none' }
  const [coupon, cfg] = await Promise.all([getLicenseCoupon(code), getLicenseCouponsConfig()])
  if (coupon && couponScopeOf(coupon) === 'activation') return { kind: 'legacy', code }
  // RD-M5 D2 — usage that cannot be verified is never treated as zero.
  const usage = await countOrganizerCouponRedemptions(code, a.organizerUid)
  if (!usage.ok) return { kind: 'refused', code, failure: 'coupon_usage_unverified', message: COUPON_USAGE_UNVERIFIED_MESSAGE, retryable: true }
  const gate = gateCombinedCoupon(coupon, { couponsEnabled: cfg.enabled, eventType: a.eventType, organizerRedemptions: usage.count }, a.nowMs)
  if (!gate.ok) return { kind: 'refused', code, failure: gate.failure, message: gate.message, retryable: false }
  const config: CombinedCouponConfig = {
    maxPercentageDiscount: cfg.maxPercentageDiscount, maxFixedDiscountPaise: cfg.maxFixedDiscountPaise, allowFreeOrder: cfg.allowFreeOrder === true,
  }
  const businessConfigVersion = await businessConfig.getVersion().catch(() => null)
  return { kind: 'gated', coupon: { code, terms: gate.terms, config, snapshot: gate.snapshot, businessConfigVersion, gatedAtMs: a.nowMs } }
}

/** The PURE half: price a gated coupon on an order's list snapshots (safe inside a transaction). */
export function priceGatedCoupon(g: GatedCombinedCoupon, capacity: CapacityChargeSnapshot | null, items: readonly ServiceChargeItem<CatalogServiceKind>[]):
  Extract<CombinedCouponResolution, { kind: 'priced' | 'refused' }> {
  const priced = priceFromSnapshots(capacity, items, g.terms, g.config)
  if (!priced.ok) return { kind: 'refused', code: g.code, failure: priced.failure, message: priced.message, retryable: false }
  const application = buildCouponApplication({ terms: g.terms, config: g.config, pricedAtMs: g.gatedAtMs, businessConfigVersion: g.businessConfigVersion })
  return { kind: 'priced', code: g.code, lines: priced.lines, totals: priced.totals, application, snapshot: g.snapshot }
}

export async function resolveCombinedCoupon(a: {
  rawCode: unknown
  organizerUid: string
  eventType: string | null
  capacity: CapacityChargeSnapshot | null
  items: readonly ServiceChargeItem<CatalogServiceKind>[]
  nowMs: number
}): Promise<CombinedCouponResolution> {
  const g = await gateCombinedCouponCode(a)
  if (g.kind !== 'gated') return g
  return priceGatedCoupon(g.coupon, a.capacity, a.items)
}

/** The organizer-facing JSON shape for a quote / preview (never includes anything a client could replay). */
export function couponQuoteJson(r: CombinedCouponResolution): Record<string, unknown> | null {
  if (r.kind === 'none') return null
  if (r.kind === 'legacy') return { code: r.code, state: 'legacy' }
  if (r.kind === 'refused') return { code: r.code, state: 'refused', failure: r.failure, message: r.message, retryable: r.retryable }
  return {
    code: r.code, state: 'applied', scope: 'combined',
    type: r.application.terms.type, value: r.application.terms.value, campaign: r.application.terms.campaign,
    lines: r.lines, totals: r.totals,
  }
}

/**
 * VERSION-1 preview of an ACTIVATION-scope coupon on a first-activation selection — the same rules and maths the
 * legacy purchase path applies (validateLicenseCoupon on the GST-inclusive activation total; services undiscounted).
 * Used by the live quote so the page can show a legacy coupon exactly as before. Never used for any other purchase.
 */
export async function previewLegacyActivationCoupon(a: {
  code: string; organizerUid: string; eventType: string | null; activationTotalPaise: number; nowMs: number
}): Promise<{ state: 'applied_legacy'; code: string; discountPaise: number; activationAfterPaise: number; campaign: string }
  | { state: 'refused'; code: string; failure: string; message: string; retryable: boolean }> {
  if (a.activationTotalPaise <= 0) {
    return { state: 'refused', code: a.code, failure: 'scope_not_applicable', message: 'This coupon applies only to the registration-capacity activation fee, and this selection has none.', retryable: false }
  }
  const [coupon, cfg, usage] = await Promise.all([getLicenseCoupon(a.code), getLicenseCouponsConfig(), countOrganizerCouponRedemptions(a.code, a.organizerUid)])
  if (!usage.ok) return { state: 'refused', code: a.code, failure: 'coupon_usage_unverified', message: COUPON_USAGE_UNVERIFIED_MESSAGE, retryable: true }
  const r = validateLicenseCoupon(coupon, {
    tier: defaultLicenseTierForVersion(CURRENT_LICENSE_VERSION), eventType: a.eventType, pricePaise: a.activationTotalPaise,
    organizerRedemptions: usage.count, couponsEnabled: cfg.enabled, maxPercentageDiscount: cfg.maxPercentageDiscount,
    maxFixedDiscountPaise: cfg.maxFixedDiscountPaise, allowFreeLicense: cfg.allowFreeLicense,
  }, a.nowMs)
  if (!r.ok) return { state: 'refused', code: a.code, failure: r.failure, message: r.message, retryable: false }
  return { state: 'applied_legacy', code: a.code, discountPaise: r.discountPaise, activationAfterPaise: r.finalPricePaise, campaign: r.snapshot.campaign }
}
