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
import { validateLicenseCoupon, getLicenseCouponsConfig, type LicenseCouponDoc, type LicenseCouponFailure } from '@/lib/licensing/coupons'

/** Why an order's coupon could no longer be redeemed when its payment settled. */
export type CouponSettlementRefusal = LicenseCouponFailure | 'terms_changed'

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

/** Inside the activation transaction (the coupon and draft already read there): the refusal, or null to redeem. */
export async function revalidateCouponAtSettlement(a: Omit<Parameters<typeof couponSettlementRefusal>[0], 'config'>): Promise<CouponSettlementRefusal | null> {
  return couponSettlementRefusal({ ...a, config: await getLicenseCouponsConfig() })
}

/** The organizer-facing answer when a coupon could not be redeemed at settlement. */
export function couponRefusalMessage(r: CouponSettlementRefusal | undefined, charged: boolean): string {
  const why = r === 'usage_limit_reached' || r === 'per_organizer_limit_reached' ? 'This coupon reached its usage limit'
    : r === 'expired' ? 'This coupon expired before the payment completed'
    : r === 'terms_changed' ? 'This coupon’s terms changed before the payment completed'
    : 'This coupon is no longer valid'
  return charged
    ? `${why}, so the licence was not activated. If you were charged, the payment is on hold for review by the RegisterDesk team — nothing further will be charged.`
    : `${why}, so the licence was not activated. Nothing was charged — please start the checkout again.`
}
