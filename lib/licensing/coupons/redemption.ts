// RD-COUPON-COMBINED · the ONE place a licence coupon is redeemed. Server-only.
//
// Every settlement transaction that grants an order carrying a licence coupon — activateLicenseOrder (lic_),
// activateAddonOrder (add_), applyCapacityChange (cap_), whether reached from the browser confirm, the
// webhook, the recovery sweep, the purchase/publish self-heal or the ₹0 free-order confirm — calls these
// three functions, in this order, inside its own Firestore transaction:
//
//   1. txnReadCouponRedemption   READS ONLY (Firestore requires every read before the first write):
//                                the coupon, this organizer's counter (seeded from paid orders when missing,
//                                exactly as before), and this checkout's redemption record.
//   2. decideLegacyRedemption | decideCombinedRedemption
//                                PURE decision on what was read (v1 rules unchanged; v2 = D13).
//   3. txnWriteCouponRedemption  WRITES, all-or-nothing with the caller's own grant: currentUses + 1, the
//                                organizer counter (absolute value), and ONE immutable redemption record.
//
// Exactly once: the caller's order goes `created → paid` in the same transaction, and the redemption record is
// keyed by the checkout (order id + its Razorpay order, or `free_<createdAt>` for a ₹0 order) and written with
// `create`, so a replay can never count twice. Two transactions racing for a coupon's LAST use both read and
// write the coupon document; Firestore serialises them and the loser re-runs, sees the limit reached, and is
// refused — nothing is written for it and its captured payment is held by the caller.
//
// Global `currentUses` is never decremented anywhere. The per-organizer counter is released only by a
// confirmed full licence refund (licenseAdminService, unchanged — D5).

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { licenseCouponRef, organizerRedemptionCounterRef, organizerPaidRedemptionsQuery, getLicenseCouponsConfig } from './store'
import type { LicenseCouponDoc } from './types'
import { couponScopeOf } from './types'
import { combinedSettlementRefusal, revalidateCouponAtSettlement, type CouponSettlementRefusal } from '@/lib/licensing/couponSettlement'
import type { LicenseOrderDoc } from '@/lib/licensing/schema'

export const LICENSE_COUPON_REDEMPTIONS_COLLECTION = 'licenseCouponRedemptions'

type Txn = FirebaseFirestore.Transaction

function millisOf(ts: unknown): number | null {
  const t = ts as { toMillis?: () => number } | null | undefined
  return t && typeof t.toMillis === 'function' ? t.toMillis() : null
}

/** The redemption record's id: one per CHECKOUT (a re-created order for the same id gets a new record). */
export function couponRedemptionId(orderId: string, razorpayOrderId: string | null | undefined, createdAt: unknown): string {
  return `${orderId}__${razorpayOrderId ? razorpayOrderId : `free_${millisOf(createdAt) ?? 0}`}`
}
export function couponRedemptionRef(id: string) {
  return adminDb.collection(LICENSE_COUPON_REDEMPTIONS_COLLECTION).doc(id)
}

export interface CouponRedemptionRead {
  code:            string
  organizerUid:    string
  redemptionId:    string
  coupon:          LicenseCouponDoc | null
  counterRef:      FirebaseFirestore.DocumentReference
  /** This organizer's prior redemptions as the counter / seed query says, or null when no counter is kept. */
  organizerUsed:   number | null
  redemptionExists: boolean
}

/** READS ONLY. Call before the transaction's first write. */
export async function txnReadCouponRedemption(txn: Txn, a: {
  code: string; organizerUid: string; orderId: string; razorpayOrderId: string | null | undefined; orderCreatedAt: unknown
}): Promise<CouponRedemptionRead> {
  const couponSnap = await txn.get(licenseCouponRef(a.code))
  const coupon = couponSnap.exists ? (couponSnap.data() as LicenseCouponDoc) : null
  const counterRef = organizerRedemptionCounterRef(a.code, a.organizerUid)
  const counterSnap = await txn.get(counterRef)
  const redemptionId = couponRedemptionId(a.orderId, a.razorpayOrderId, a.orderCreatedAt)
  const redemptionSnap = await txn.get(couponRedemptionRef(redemptionId))
  let organizerUsed: number | null = null
  if (coupon) {
    const limit = typeof coupon.perOrganizerLimit === 'number' && Number.isFinite(coupon.perOrganizerLimit) ? coupon.perOrganizerLimit : null
    const stored = counterSnap.exists ? (counterSnap.data() as { count?: unknown }).count : undefined
    const storedOk = typeof stored === 'number' && Number.isInteger(stored) && stored >= 0
    // RD-M5 D1 (unchanged) — only coupons WITH a limit create a counter; an existing one is always kept current.
    // A missing / unreadable counter is seeded from this organizer's PAID redemptions, read INSIDE the
    // transaction (never assumed to be 0). The current order is still `created`, so it is not part of the seed.
    if (limit !== null || counterSnap.exists) {
      organizerUsed = storedOk ? stored as number : (await txn.get(organizerPaidRedemptionsQuery(a.code, a.organizerUid))).size
    }
  }
  return { code: a.code, organizerUid: a.organizerUid, redemptionId, coupon, counterRef, organizerUsed, redemptionExists: redemptionSnap.exists }
}

export type RedemptionDecision =
  | { ok: true; organizerCounterNext: number | null }
  | { ok: false; refusal: CouponSettlementRefusal }

/**
 * VERSION-1 rules — exactly the checks activateLicenseOrder ran inline before this module existed, in the same
 * order: missing → not_found; global limit; per-organizer limit; then the full re-validation of the coupon AS READ
 * against the order's activation-only terms (couponSettlementRefusal). Reads nothing new.
 */
export async function decideLegacyRedemption(read: CouponRedemptionRead, a: {
  order: LicenseOrderDoc | null; eventType: unknown; fallbackListPricePaise: number; nowMs: number
}): Promise<RedemptionDecision> {
  const c = read.coupon
  if (!c) return { ok: false, refusal: 'not_found' }
  if (c.usageLimit != null && (c.currentUses ?? 0) >= c.usageLimit) return { ok: false, refusal: 'usage_limit_reached' }
  const limit = typeof c.perOrganizerLimit === 'number' && Number.isFinite(c.perOrganizerLimit) ? c.perOrganizerLimit : null
  if (limit !== null && read.organizerUsed !== null && read.organizerUsed >= limit) return { ok: false, refusal: 'per_organizer_limit_reached' }
  const organizerCounterNext = read.organizerUsed !== null ? read.organizerUsed + 1 : null
  const refusal = await revalidateCouponAtSettlement({
    coupon: c as never, order: a.order, organizerRedemptions: organizerCounterNext !== null ? organizerCounterNext - 1 : 0,
    eventType: a.eventType, fallbackListPricePaise: a.fallbackListPricePaise, nowMs: a.nowMs,
  })
  if (refusal) return { ok: false, refusal }
  if (read.redemptionExists) return { ok: false, refusal: 'redemption_conflict' }
  return { ok: true, organizerCounterNext }
}

/**
 * VERSION-2 rules (D13) on a combined-coupon order that the caller has ALREADY verified with verifyPricedOrder.
 * The order's frozen terms are honoured; only the stops and hard limits refuse (combinedSettlementRefusal).
 */
export async function decideCombinedRedemption(read: CouponRedemptionRead, a: { order: LicenseOrderDoc; nowMs?: number }): Promise<RedemptionDecision> {
  const config = await getLicenseCouponsConfig()
  if (read.coupon && couponScopeOf(read.coupon) !== 'combined') return { ok: false, refusal: 'scope_not_applicable' }
  // D14 — the server clock now; `a.order` is the order AS READ in the caller's transaction (its server createdAt).
  const refusal = combinedSettlementRefusal({
    coupon: read.coupon, order: a.order, config, organizerRedemptions: read.organizerUsed ?? 0, nowMs: a.nowMs ?? Date.now(),
  })
  if (refusal) return { ok: false, refusal }
  if (read.redemptionExists) return { ok: false, refusal: 'redemption_conflict' }
  return { ok: true, organizerCounterNext: read.organizerUsed !== null ? read.organizerUsed + 1 : null }
}

export interface CouponRedemptionRecord {
  orderId:               string
  orderType:             'lic' | 'add' | 'cap'
  code:                  string
  couponVersion:         number | null
  scope:                 'activation' | 'combined'
  organizerUid:          string
  eventId:               string
  pricingVersion:        1 | 2
  /** Pre-GST discount (v2) — null for a v1 order, whose discount is GST-inclusive. */
  discountTaxablePaise:  number | null
  /** List total − amount charged (both versions). */
  payableReductionPaise: number
  payablePaise:          number
  settlementMode:        'razorpay' | 'free_coupon'
  razorpayOrderId:       string | null
  razorpayPaymentId:     string | null
  settledBy:             string
}

/** WRITES. Only after txnRead + an ok decision; all-or-nothing with the caller's grant. */
export function txnWriteCouponRedemption(txn: Txn, read: CouponRedemptionRead, decision: Extract<RedemptionDecision, { ok: true }>, record: CouponRedemptionRecord): void {
  txn.set(licenseCouponRef(read.code), { currentUses: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
  if (decision.organizerCounterNext !== null) {
    txn.set(read.counterRef, { count: decision.organizerCounterNext, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
  }
  txn.create(couponRedemptionRef(read.redemptionId), { ...record, redemptionId: read.redemptionId, createdAt: FieldValue.serverTimestamp() })
}

export function orderTypeOf(orderId: string): 'lic' | 'add' | 'cap' {
  return orderId.startsWith('add_') ? 'add' : orderId.startsWith('cap_') ? 'cap' : 'lic'
}
