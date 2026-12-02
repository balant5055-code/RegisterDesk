// RD-COUPON-COMBINED · version-2 order fields and their integrity check. PURE (no I/O).
//
// buildPricedOrderFields  — what an order creator writes for a combined-coupon order (one function for
//                           lic_ / add_ / cap_, so the three can never record different shapes).
// verifyPricedOrder       — what every settlement transaction runs BEFORE granting anything: the stored
//                           pricing must re-derive EXACTLY from the order's own list snapshots and its OWN
//                           frozen coupon terms + caps (never the live coupon / live config), and every
//                           money field must agree with it. A one-paisa difference refuses the order.
//
// An order WITHOUT `pricingVersion` is version 1: these functions are not used for it and every v1 path is
// unchanged.

import type { LicenseOrderDoc, CapacityChargeSnapshot, CouponApplicationDoc, LicenseCouponSnapshotDoc } from '@/lib/licensing/schema'
import { isConsistentServiceItem } from '@/lib/licensing/serviceAllowances'
import {
  priceFromSnapshots, samePricing, GATEWAY_MIN_PAISE,
  COMBINED_PRICING_ENGINE, COMBINED_ALLOCATION_METHOD, COMBINED_PRICING_VERSION,
  type CombinedCouponTerms, type CombinedCouponConfig, type PricedLine, type PricingTotals,
} from './combinedPricing'

export function isPricedOrder(o: { pricingVersion?: unknown } | null | undefined): boolean {
  return o?.pricingVersion === COMBINED_PRICING_VERSION
}

export function buildCouponApplication(a: {
  terms: CombinedCouponTerms; config: CombinedCouponConfig; pricedAtMs: number; businessConfigVersion: number | null
}): CouponApplicationDoc {
  return {
    code: a.terms.code, scope: 'combined', terms: { ...a.terms, eventTypes: [...a.terms.eventTypes] }, config: { ...a.config },
    pricedAtMs: a.pricedAtMs, engine: COMBINED_PRICING_ENGINE, allocationMethod: COMBINED_ALLOCATION_METHOD,
    businessConfigVersion: a.businessConfigVersion,
  }
}

/** The version-2 fields of a combined-coupon order. `lines`/`totals` MUST come from combinedPricing. */
export function buildPricedOrderFields(a: {
  lines: readonly PricedLine[]; totals: PricingTotals; application: CouponApplicationDoc
}): Pick<LicenseOrderDoc,
  'pricingVersion' | 'couponScope' | 'pricedLines' | 'pricingTotals' | 'couponApplication' | 'settlementMode'
  | 'amountPaise' | 'razorpayAmountPaise' | 'finalPricePaise' | 'originalPricePaise' | 'discountPaise'
  | 'couponCode' | 'campaign' | 'couponSnapshot'> {
  const payable = a.totals.payablePaise
  const snapshot: LicenseCouponSnapshotDoc = {
    code: a.application.code, type: a.application.terms.type, value: a.application.terms.value,
    description: a.application.terms.description, campaign: a.application.terms.campaign,
    version: a.application.terms.couponVersion, scope: 'combined',
  }
  return {
    pricingVersion: COMBINED_PRICING_VERSION, couponScope: 'combined',
    pricedLines: a.lines.map(l => ({ ...l })), pricingTotals: { ...a.totals }, couponApplication: a.application,
    settlementMode: payable === 0 ? 'free_coupon' : 'razorpay',
    amountPaise: payable, razorpayAmountPaise: payable, finalPricePaise: payable,
    originalPricePaise: a.totals.listTotalPaise, discountPaise: a.totals.listTotalPaise - payable,
    couponCode: a.application.code, campaign: a.application.terms.campaign || null, couponSnapshot: snapshot,
  }
}

/** The stored capacity snapshot still adds up (the same rule capacity/confirm applies). */
export function isConsistentCapacitySnapshot(c: CapacityChargeSnapshot | null | undefined): boolean {
  if (!c) return true
  const ints = [c.basePaise, c.gstPaise, c.totalPaise, c.chargeableCapacity, c.activationRatePaise]
  if (!ints.every(n => typeof n === 'number' && Number.isInteger(n) && n >= 0)) return false
  if (c.basePaise + c.gstPaise !== c.totalPaise) return false
  return c.chargeableCapacity * c.activationRatePaise === (c.operation === 'decrease' ? (c.removedCapacityValuePaise ?? -1) : c.basePaise)
}

export type PricedOrderCheck =
  | { ok: true; payablePaise: number; totals: PricingTotals }
  | { ok: false; reason: 'not_v2' | 'missing_fields' | 'inconsistent_snapshot' | 'reprice_failed' | 'pricing_mismatch' | 'amount_mismatch' | 'mode_mismatch' }

/**
 * Re-derive the order's pricing from ITS OWN snapshots and frozen terms, and require every stored figure to
 * match. Trusts nothing the browser sent: everything compared here was written by the server at creation.
 */
export function verifyPricedOrder(o: LicenseOrderDoc | null | undefined): PricedOrderCheck {
  if (!o || !isPricedOrder(o)) return { ok: false, reason: 'not_v2' }
  const app = o.couponApplication
  if (o.couponScope !== 'combined' || !app || app.scope !== 'combined' || !Array.isArray(o.pricedLines) || !o.pricingTotals
    || app.engine !== COMBINED_PRICING_ENGINE || app.allocationMethod !== COMBINED_ALLOCATION_METHOD
    || typeof app.pricedAtMs !== 'number' || !app.terms || !app.config) return { ok: false, reason: 'missing_fields' }
  const items = o.serviceItems ?? []
  if (!items.every(isConsistentServiceItem) || !isConsistentCapacitySnapshot(o.capacityChange)) return { ok: false, reason: 'inconsistent_snapshot' }
  const re = priceFromSnapshots(o.capacityChange ?? null, items, app.terms, app.config)
  if (!re.ok || !re.couponApplied) return { ok: false, reason: 'reprice_failed' }
  if (!samePricing(re, { lines: o.pricedLines, totals: o.pricingTotals })) return { ok: false, reason: 'pricing_mismatch' }
  const payable = re.totals.payablePaise
  if (o.amountPaise !== payable || (o.razorpayAmountPaise ?? null) !== payable || o.finalPricePaise !== payable
    || o.originalPricePaise !== re.totals.listTotalPaise || o.discountPaise !== re.totals.listTotalPaise - payable
    || o.couponCode !== app.code) return { ok: false, reason: 'amount_mismatch' }
  if (payable === 0) {
    if (o.settlementMode !== 'free_coupon' || o.razorpayOrderId != null || app.config.allowFreeOrder !== true) return { ok: false, reason: 'mode_mismatch' }
  } else if (o.settlementMode !== 'razorpay' || payable < GATEWAY_MIN_PAISE) {
    return { ok: false, reason: 'mode_mismatch' }
  }
  return { ok: true, payablePaise: payable, totals: re.totals }
}

/**
 * The per-line NET value a refund of a v2 order is measured against (D-refunds): the stored pricedLines
 * figure, never a current price. null for a v1 order (callers keep their v1 valuation).
 */
export function netLineTotalPaise(o: Pick<LicenseOrderDoc, 'pricingVersion' | 'pricedLines'> | null | undefined, line: PricedLine['line']): number | null {
  if (!o || !isPricedOrder(o) || !Array.isArray(o.pricedLines)) return null
  const l = o.pricedLines.find(x => x.line === line)
  return l ? l.netTotalPaise : null
}
