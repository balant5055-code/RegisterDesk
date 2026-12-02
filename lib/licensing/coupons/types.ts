// License Coupon domain — types (EA-4 S2). Client-safe: NO Firebase/SDK import.
//
// A DEDICATED domain for EVENT-LICENSE purchase discounts. It is entirely separate
// from registration coupons (events/{slug}/coupons), ticket pricing, donation
// campaigns, and marketplace discounts — different collection, different code path.

import type { AnyEventLicenseTier } from '@/lib/licensing/eventLicense'

export type LicenseCouponType = 'percentage' | 'fixed' | 'free'

/**
 * RD-COUPON-COMBINED · what a coupon discounts.
 *   activation — the original licence coupon: the registration-capacity ACTIVATION fee only (GST-inclusive
 *                price), first-activation orders only. Every coupon written before this change has NO
 *                `scope` field and is treated as `activation` — its behaviour is unchanged (D2).
 *   combined   — one discount across the pre-GST subtotal of every eligible line of ANY licence/service
 *                purchase (capacity, WhatsApp, certificates, photos), priced by coupons/combinedPricing (D3).
 * Set when the coupon is created and never edited; converting means cloning into a new coupon.
 */
export type LicenseCouponScope = 'activation' | 'combined'
export const LICENSE_COUPON_SCOPES: readonly LicenseCouponScope[] = ['activation', 'combined']

/** The scope a stored coupon has — a missing (pre-existing) field means `activation`. */
export function couponScopeOf(c: { scope?: unknown } | null | undefined): LicenseCouponScope {
  return c?.scope === 'combined' ? 'combined' : 'activation'
}

// Never permanently deleted — archived instead. Lifecycle is DERIVED from the
// flags + dates (see deriveCouponLifecycle), so there is a single source of truth.
export type LicenseCouponLifecycle =
  | 'draft' | 'scheduled' | 'active' | 'paused' | 'expired' | 'archived'

export interface LicenseCouponRestrictions {
  tiers:       AnyEventLicenseTier[]   // empty ⇒ all tiers (V1 or V2 tier ids)
  eventTypes:  string[]             // empty ⇒ all event types
  // Reserved for future expansion (validated as absent-ok today).
  countries?:  string[]
  currencies?: string[]
  workspaces?: string[]
}

/**
 * licenseCoupons/{code}  (doc id = normalized UPPERCASE code)
 *
 * `currentUses` is the global redemption counter, incremented atomically inside the
 * checkout-confirm transaction. Per-organizer usage is derived from paid
 * licenseOrders (no separate redemption collection — the order IS the record).
 */
export interface LicenseCouponDoc {
  code:              string
  /** RD-COUPON-COMBINED — absent on every coupon created before the change (⇒ 'activation'). */
  scope?:            LicenseCouponScope
  description:       string
  type:              LicenseCouponType
  value:             number             // percentage: 0–100 | fixed: paise | free: unused
  maxDiscountPaise:  number | null      // cap for percentage; null = uncapped
  minPurchasePaise:  number | null
  maxPurchasePaise:  number | null
  activatesAt:       string | null      // ISO 8601; null = active immediately
  expiresAt:         string | null      // ISO 8601; null = never expires
  usageLimit:        number | null      // global cap; null = unlimited
  perOrganizerLimit: number | null      // per-organizer cap; null = unlimited
  currentUses:       number
  restrictions:      LicenseCouponRestrictions
  enabled:           boolean
  paused:            boolean
  archived:          boolean
  priority:          number             // reserved for future stacking/selection
  stackable:         boolean            // reserved (stacking NOT supported in S2)
  visibility:        'public' | 'private'
  campaign:          string             // grouping tag for analytics; '' = none
  internalNotes:     string
  version:           number             // bumped on edit — captured in the order snapshot
  createdBy:         string
  createdAt:         unknown            // Firestore Timestamp
  updatedAt:         unknown            // Firestore Timestamp
}

/**
 * Immutable snapshot stored INSIDE every licenseOrder that used a coupon, so the
 * order's history is preserved even if the coupon is later edited/archived. Orders
 * are never recalculated from the live coupon.
 */
export interface LicenseCouponSnapshot {
  code:        string
  type:        LicenseCouponType
  value:       number
  description: string
  campaign:    string
  version:     number
  /** RD-COUPON-COMBINED — present (= 'combined') only on orders priced by a combined coupon. */
  scope?:      LicenseCouponScope
}

export type LicenseCouponFailure =
  | 'coupons_disabled' | 'not_found' | 'not_active' | 'expired' | 'not_started'
  | 'tier_not_allowed' | 'event_type_not_allowed' | 'usage_limit_reached'
  | 'per_organizer_limit_reached' | 'below_minimum' | 'above_maximum'
  | 'free_not_allowed' | 'no_discount'
  // RD-COUPON-COMBINED — the coupon's scope does not cover this purchase (an activation coupon on an
  // add-on / capacity-change / published purchase, or a combined coupon on the legacy activation path).
  | 'scope_not_applicable'

export type LicenseCouponValidation =
  | { ok: true; discountPaise: number; finalPricePaise: number; snapshot: LicenseCouponSnapshot }
  | { ok: false; failure: LicenseCouponFailure; message: string }

/** Context the pure validator needs — resolved by the caller (route). */
export interface LicenseCouponContext {
  // RD-LICENSE-GA-02: the tier being purchased may be V1 or V2. Coupon RESTRICTIONS
  // (which tiers a coupon applies to) remain V1 until Wave 3; a V2 purchase simply won't
  // match a V1-only restriction.
  tier:                 AnyEventLicenseTier
  eventType:            string | null
  pricePaise:           number            // effective (config-aware) base price
  organizerRedemptions: number            // this organizer's prior paid redemptions of this code
  // Business-config caps (from LicensingConfig.coupons).
  couponsEnabled:       boolean
  maxPercentageDiscount: number           // 0–100
  maxFixedDiscountPaise: number           // paise; 0 = no cap
  allowFreeLicense:     boolean
}
