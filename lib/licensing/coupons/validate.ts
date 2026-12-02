// License Coupon domain — pure lifecycle + validation + discount math (EA-4 S2).
// PURE: no Firebase/SDK. All money is integer paise. Designed so a future
// "stacking" evaluator can wrap this per-coupon function without redesign.

import type {
  LicenseCouponDoc, LicenseCouponLifecycle, LicenseCouponContext,
  LicenseCouponValidation, LicenseCouponSnapshot, LicenseCouponFailure,
} from './types'
import { couponScopeOf } from './types'
import type { CombinedCouponTerms } from './combinedPricing'

/** Single source of truth for a coupon's lifecycle — derived from flags + dates. */
export function deriveCouponLifecycle(c: LicenseCouponDoc, nowMs: number): LicenseCouponLifecycle {
  if (c.archived) return 'archived'
  if (c.paused)   return 'paused'
  const exp = c.expiresAt ? Date.parse(c.expiresAt) : NaN
  if (!Number.isNaN(exp) && nowMs > exp) return 'expired'
  if (!c.enabled) return 'draft'
  const act = c.activatesAt ? Date.parse(c.activatesAt) : NaN
  if (!Number.isNaN(act) && nowMs < act) return 'scheduled'
  return 'active'
}

function snapshotOf(c: LicenseCouponDoc): LicenseCouponSnapshot {
  return { code: c.code, type: c.type, value: c.value, description: c.description, campaign: c.campaign, version: c.version }
}

const fail = (failure: LicenseCouponFailure, message: string): LicenseCouponValidation =>
  ({ ok: false, failure, message })

/**
 * Validate a single coupon against a purchase context and compute the discount.
 * Only ONE coupon per purchase (no stacking). Returns discount + final price +
 * the immutable snapshot to persist on the order.
 */
export function validateLicenseCoupon(
  coupon: LicenseCouponDoc | null,
  ctx:    LicenseCouponContext,
  nowMs:  number,
): LicenseCouponValidation {
  if (!ctx.couponsEnabled)  return fail('coupons_disabled', 'License coupons are not currently available.')
  if (!coupon)              return fail('not_found', 'This coupon code is not valid.')
  // RD-COUPON-COMBINED — this is the ACTIVATION-scope (legacy) engine. A combined coupon is priced only by
  // coupons/combinedPricing; it must never be applied with this function's activation-only maths.
  if (couponScopeOf(coupon) !== 'activation') return fail('scope_not_applicable', 'This coupon cannot be used on this purchase.')

  const lifecycle = deriveCouponLifecycle(coupon, nowMs)
  if (lifecycle === 'expired')                                  return fail('expired', 'This coupon has expired.')
  if (lifecycle === 'scheduled')                               return fail('not_started', 'This coupon is not active yet.')
  if (lifecycle !== 'active')                                   return fail('not_active', 'This coupon is not active.')

  // Restrictions.
  const r = coupon.restrictions
  // RD-LEGACY-01 — `r.tiers` is a HISTORICAL restriction and is INERT: licence tiers are retired,
  // every new order is a capacity order (its tier is only a compatibility stamp), and a coupon can
  // never grant, select or unlock a tier. The stored value stays on the coupon for audit; it is
  // deliberately not read, so a coupon that is otherwise valid applies to a capacity purchase.
  // (No new tier restriction can be saved — licenseCouponService refuses it.)
  if (r.eventTypes.length > 0 && (!ctx.eventType || !r.eventTypes.includes(ctx.eventType)))
    return fail('event_type_not_allowed', 'This coupon does not apply to this event type.')

  // Purchase bounds.
  if (coupon.minPurchasePaise != null && ctx.pricePaise < coupon.minPurchasePaise)
    return fail('below_minimum', 'The license price is below this coupon’s minimum.')
  if (coupon.maxPurchasePaise != null && ctx.pricePaise > coupon.maxPurchasePaise)
    return fail('above_maximum', 'The license price is above this coupon’s maximum.')

  // Usage caps (global re-checked atomically at redemption; this is the pre-gate).
  if (coupon.usageLimit != null && coupon.currentUses >= coupon.usageLimit)
    return fail('usage_limit_reached', 'This coupon has reached its usage limit.')
  if (coupon.perOrganizerLimit != null && ctx.organizerRedemptions >= coupon.perOrganizerLimit)
    return fail('per_organizer_limit_reached', 'You have already used this coupon the maximum number of times.')

  // Discount computation (integer paise), clamped by coupon + business-config caps.
  let discount = 0
  if (coupon.type === 'percentage') {
    const pct = Math.max(0, Math.min(coupon.value, ctx.maxPercentageDiscount))
    discount = Math.floor((ctx.pricePaise * pct) / 100)
    if (coupon.maxDiscountPaise != null) discount = Math.min(discount, coupon.maxDiscountPaise)
  } else if (coupon.type === 'fixed') {
    discount = coupon.value
    if (ctx.maxFixedDiscountPaise > 0) discount = Math.min(discount, ctx.maxFixedDiscountPaise)
    discount = Math.min(discount, ctx.pricePaise)
  } else { // free
    if (!ctx.allowFreeLicense) return fail('free_not_allowed', 'Free-license coupons are not currently allowed.')
    discount = ctx.pricePaise
  }

  discount = Math.max(0, Math.min(discount, ctx.pricePaise))
  if (discount <= 0) return fail('no_discount', 'This coupon does not reduce the price.')

  return { ok: true, discountPaise: discount, finalPricePaise: ctx.pricePaise - discount, snapshot: snapshotOf(coupon) }
}

// ─── RD-COUPON-COMBINED · combined-scope coupons ─────────────────────────────────────────────────

/** The terms a combined coupon prices an order on — frozen onto the order when it is created (D13). */
export function combinedTermsOf(c: LicenseCouponDoc): CombinedCouponTerms {
  return {
    code: c.code, type: c.type, value: c.value,
    maxDiscountPaise: c.maxDiscountPaise ?? null, minPurchasePaise: c.minPurchasePaise ?? null, maxPurchasePaise: c.maxPurchasePaise ?? null,
    eventTypes: [...(c.restrictions?.eventTypes ?? [])], expiresAt: c.expiresAt ?? null,
    couponVersion: c.version, campaign: c.campaign ?? '', description: c.description ?? '',
  }
}

export interface CombinedCouponGateContext {
  couponsEnabled:       boolean
  eventType:            string | null
  organizerRedemptions: number
}

export type CombinedCouponGate =
  | { ok: true; terms: CombinedCouponTerms; snapshot: LicenseCouponSnapshot }
  | { ok: false; failure: LicenseCouponFailure; message: string }

/**
 * The NON-money checks for a combined coupon at quote / preview / order creation: master switch, existence,
 * scope, lifecycle and dates, event type, and both usage limits (the global one is re-checked atomically at
 * settlement). The money — subtotal bounds, discount, allocation, GST, payable — is combinedPricing's job.
 */
export function gateCombinedCoupon(coupon: LicenseCouponDoc | null, ctx: CombinedCouponGateContext, nowMs: number): CombinedCouponGate {
  const no = (failure: LicenseCouponFailure, message: string): CombinedCouponGate => ({ ok: false, failure, message })
  if (!ctx.couponsEnabled) return no('coupons_disabled', 'License coupons are not currently available.')
  if (!coupon)             return no('not_found', 'This coupon code is not valid.')
  if (couponScopeOf(coupon) !== 'combined') return no('scope_not_applicable', 'This coupon applies only to the registration-capacity activation fee of a new event.')
  const lifecycle = deriveCouponLifecycle(coupon, nowMs)
  if (lifecycle === 'expired')   return no('expired', 'This coupon has expired.')
  if (lifecycle === 'scheduled') return no('not_started', 'This coupon is not active yet.')
  if (lifecycle !== 'active')    return no('not_active', 'This coupon is not active.')
  const types = coupon.restrictions?.eventTypes ?? []
  if (types.length > 0 && (!ctx.eventType || !types.includes(ctx.eventType))) return no('event_type_not_allowed', 'This coupon does not apply to this event type.')
  if (coupon.usageLimit != null && coupon.currentUses >= coupon.usageLimit) return no('usage_limit_reached', 'This coupon has reached its usage limit.')
  if (coupon.perOrganizerLimit != null && ctx.organizerRedemptions >= coupon.perOrganizerLimit)
    return no('per_organizer_limit_reached', 'You have already used this coupon the maximum number of times.')
  return { ok: true, terms: combinedTermsOf(coupon), snapshot: { ...snapshotOf(coupon), scope: 'combined' } }
}
