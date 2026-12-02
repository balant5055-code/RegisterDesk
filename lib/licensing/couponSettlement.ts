// OP-A3 · LIC-4 — a licence coupon is re-validated at SETTLEMENT, not only when the order is created. Server-only.
//
// The purchase route validates the coupon and freezes the discount onto the `lic_` order. The payment can settle much
// later — a webhook, the recovery sweep, the self-heal, or a browser confirm days afterwards (a ₹0 coupon order has no
// payment at all and is confirmed whenever the organizer returns). activateLicenseOrder calls this INSIDE its
// transaction, on the coupon document as read there, and refuses unless the coupon is still redeemable on the same
// terms. It applies the SAME rules as the purchase route (validateLicenseCoupon) — no rule is added — and then insists
// that they still yield THIS order's discount on its type / value. Mirrors the badge-coupon settlement (couponStillMatches).

import type { AnyEventLicenseTier } from '@/lib/licensing/eventLicense'
import type { LicenseOrderDoc } from '@/lib/licensing/schema'
import { sumServiceItems } from '@/lib/licensing/serviceAllowances'
// Through the coupon barrel, like every other licensing caller (one module identity for the config read).
import { validateLicenseCoupon, getLicenseCouponsConfig, couponScopeOf, type LicenseCouponDoc, type LicenseCouponFailure } from '@/lib/licensing/coupons'
import { isFreeCouponCheckoutExpired } from '@/lib/licensing/licenceOrderExpiry'

/** Why an order's coupon could no longer be redeemed when its payment settled. */
export type CouponSettlementRefusal = LicenseCouponFailure | 'terms_changed'
  // RD-COUPON-COMBINED — a v2 order's stored pricing no longer re-derives from its own snapshot, or a
  // redemption record already exists for this exact checkout. Never granted; the payment is held.
  | 'pricing_mismatch' | 'redemption_conflict'
  // RD-COUPON-COMBINED · D14 — a ₹0 free-coupon checkout confirmed 30 minutes or more after its SERVER createdAt
  // (or with no trusted createdAt). Never granted; nothing was charged, so nothing is held.
  | 'checkout_expired'

type CouponConfig = Awaited<ReturnType<typeof getLicenseCouponsConfig>>

/** PURE — the refusal (or null) for redeeming `coupon` against `order` now. */
export function couponSettlementRefusal(a: {
  coupon: LicenseCouponDoc | null
  order: LicenseOrderDoc | null
  config: CouponConfig
  organizerRedemptions: number
  eventType: unknown
  fallbackListPricePaise: number
  nowMs: number
}): CouponSettlementRefusal | null {
  const o = a.order
  // The activation-only price the purchase route validated against: the order's pre-coupon list price minus its service
  // lines (the coupon discounts the activation fee only).
  const listPaise = typeof o?.originalPricePaise === 'number' ? o.originalPricePaise : a.fallbackListPricePaise
  const servicesPaise = typeof o?.servicesTotalPaise === 'number' ? o.servicesTotalPaise : sumServiceItems(o?.serviceItems ?? [])
  const res = validateLicenseCoupon(a.coupon, {
    tier: (o?.tier ?? 'free') as AnyEventLicenseTier,
    eventType: typeof a.eventType === 'string' ? a.eventType : null,
    pricePaise: Math.max(0, listPaise - servicesPaise),
    organizerRedemptions: a.organizerRedemptions,
    couponsEnabled: a.config.enabled, maxPercentageDiscount: a.config.maxPercentageDiscount,
    maxFixedDiscountPaise: a.config.maxFixedDiscountPaise, allowFreeLicense: a.config.allowFreeLicense,
  }, a.nowMs)
  if (!res.ok) return res.failure
  // The financial terms the order was priced on must be the terms that apply now.
  if (typeof o?.discountPaise === 'number' && res.discountPaise !== o.discountPaise) return 'terms_changed'
  const snap = o?.couponSnapshot as { type?: unknown; value?: unknown } | null | undefined
  if (snap && (snap.type !== res.snapshot.type || snap.value !== res.snapshot.value)) return 'terms_changed'
  return null
}

/**
 * RD-COUPON-COMBINED · PURE — the settlement refusal (or null) for a VERSION-2 order priced with a combined
 * coupon. Owner decision D13: the order's FROZEN terms are honoured — an edit to the coupon's value, type,
 * caps, bounds, event types or expiry after the order was created never changes or refuses this order, and the
 * order is never re-priced. Settlement is refused only for the deliberate stops and the hard limits:
 *   • the master switch is off                         → coupons_disabled
 *   • the coupon no longer exists                      → not_found
 *   • the coupon is archived, paused or disabled       → not_active
 *   • the global usage limit is exhausted (as read)     → usage_limit_reached
 *   • the per-organizer limit is exhausted (as read)    → per_organizer_limit_reached
 *   • a ₹0 order while allowFreeOrder is now off        → free_not_allowed
 *   • a ₹0 order 30+ minutes after its createdAt (D14)  → checkout_expired
 *   • (defensive) the scope is not combined / the order was created after its frozen expiry
 * Order integrity (verifyPricedOrder) is checked by the caller BEFORE this runs.
 */
export function combinedSettlementRefusal(a: {
  coupon: LicenseCouponDoc | null
  order: LicenseOrderDoc
  config: CouponConfig
  organizerRedemptions: number
  /** Server clock at settlement (never a client-supplied time). */
  nowMs: number
}): CouponSettlementRefusal | null {
  const app = a.order.couponApplication
  if (!app) return 'pricing_mismatch'
  if (!a.config.enabled) return 'coupons_disabled'
  const c = a.coupon
  if (!c) return 'not_found'
  if (couponScopeOf(c) !== 'combined') return 'scope_not_applicable'
  if (c.archived || c.paused || !c.enabled) return 'not_active'
  if (c.usageLimit != null && (c.currentUses ?? 0) >= c.usageLimit) return 'usage_limit_reached'
  if (c.perOrganizerLimit != null && a.organizerRedemptions >= c.perOrganizerLimit) return 'per_organizer_limit_reached'
  // D13 — expiry is judged against the FROZEN expiry at the moment the order was priced, never "now".
  const frozenExp = app.terms.expiresAt ? Date.parse(app.terms.expiresAt) : NaN
  if (!Number.isNaN(frozenExp) && app.pricedAtMs > frozenExp) return 'expired'
  if ((a.order.pricingTotals?.payablePaise ?? -1) === 0 && a.config.allowFreeOrder !== true) return 'free_not_allowed'
  // D14 — a ₹0 checkout is confirmable for 30 minutes from its SERVER createdAt (read in the caller's transaction),
  // independently of the expiry cron and of LICENCE_ORDER_EXPIRY_MODE. Same boundary as the cron's expiry.
  if ((a.order.pricingTotals?.payablePaise ?? -1) === 0 && isFreeCouponCheckoutExpired(a.order.createdAt, a.nowMs)) return 'checkout_expired'
  return null
}

/** Inside the activation transaction (the coupon and draft already read there): the refusal, or null to redeem. */
export async function revalidateCouponAtSettlement(a: Omit<Parameters<typeof couponSettlementRefusal>[0], 'config'>): Promise<CouponSettlementRefusal | null> {
  return couponSettlementRefusal({ ...a, config: await getLicenseCouponsConfig() })
}

/** The organizer-facing answer when a coupon could not be redeemed at settlement. */
export function couponRefusalMessage(r: CouponSettlementRefusal | undefined, charged: boolean): string {
  const why = r === 'usage_limit_reached' || r === 'per_organizer_limit_reached' ? 'This coupon reached its usage limit'
    : r === 'expired' ? 'This coupon expired before the payment completed'
    : r === 'terms_changed' ? 'This coupon’s terms changed before the payment completed'
    : r === 'checkout_expired' ? 'This free checkout expired after 30 minutes'
    : 'This coupon is no longer valid'
  return charged
    ? `${why}, so the licence was not activated. If you were charged, the payment is on hold for review by the RegisterDesk team — nothing further will be charged.`
    : `${why}, so the licence was not activated. Nothing was charged — please start the checkout again.`
}
