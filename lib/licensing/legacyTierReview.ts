// OP-A3 · LIC-5 — a PAID historical TIER order (not a capacity order) is never turned into an entitlement by guesswork.
// Server-only.
//
// Licence orders carry NO licence version (schema.ts: "Orders carry no `version`"), and the tier ids `starter`,
// `professional` and `enterprise` exist in BOTH catalogs with different registrations and prices (V1 Professional =
// 5,000 at ₹2,499; V2 Professional = 2,500 at ₹1,499), while a V1-only id (`growth`) is not a V2 tier at all. Publish
// used to read every such order against the CURRENT (V2) catalog: a V1 buyer could publish with the wrong capacity,
// and a `growth` order was consumed with no entitlement and no licence link (so a later licence refund had no gateway
// leg). Which catalog a historical order bought cannot be proved from the order (a matching price is not proof).
//
// Business decision (LIC-5, 2026-11-10): FAIL CLOSED for every such order — publish refuses and records an open review
// on the order; nothing is granted, consumed or charged. A Super Admin decides, audited and idempotent per requestId:
//   honour_current — publish may proceed with the current reading of the order's tier (today's behaviour; a V1 buyer's
//                    capacity can then be corrected with the existing licence console after publish);
//   decline        — (₹0 orders only) the order is made terminal with no hold; the draft publishes as an unpaid draft;
//   refund_hold    — the order is made terminal with THE deterministic manual-refund hold (failedRefunds/license_hold_
//                    {orderId}, the existing Failed Refunds queue); the draft publishes like any unpaid draft.
// Capacity orders (`commercialModel: 'capacity'`) and the free compatibility stamp are never affected.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { stageAdminAudit } from '@/lib/admin/audit'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { CURRENT_LICENSE_VERSION, defaultLicenseTierForVersion } from './eventLicense'
import { LICENSE_ORDERS_COLLECTION } from './schema'
import { manualRefundHoldDoc } from './manualRefundHold'

export type LegacyTierDecision = 'honour_current' | 'refund_hold' | 'decline'

interface LegacyTierOrderFields {
  status?: unknown; commercialModel?: unknown; tier?: unknown; consumed?: unknown
  amountPaise?: unknown; razorpayPaymentId?: unknown; couponCode?: unknown; capacityChange?: unknown
  legacyTierReview?: { state?: unknown; decision?: unknown } | null
}

/** Money was taken for the order: a charged amount or a captured gateway payment (a wallet-funded legacy order has no id). */
export function orderCarriesMoney(o: LegacyTierOrderFields): boolean {
  return (typeof o.amountPaise === 'number' && o.amountPaise > 0) || (typeof o.razorpayPaymentId === 'string' && o.razorpayPaymentId !== '')
}
/** A capacity order's server-written price snapshot — what it grants. */
function hasCapacitySnapshot(o: LegacyTierOrderFields): boolean {
  const c = o.capacityChange as { capacity?: unknown } | null | undefined
  return !!c && typeof c.capacity === 'number' && Number.isInteger(c.capacity) && c.capacity > 0
}

/**
 * PURE — does this PAID, unconsumed `lic_` order need a Super Admin decision before publish may use it? The discriminator
 * is the server-written commercial model (`commercialModel: 'capacity'` + its `capacityChange` snapshot), never the tier
 * string alone (LIC-5 final verification):
 *   • a CAPACITY order is granted by its snapshot — held only when money was taken but the snapshot is missing (it would
 *     otherwise be linked and consumed while granting nothing). A ₹0 snapshot-less record grants nothing and is not held.
 *   • a historical TIER order with a real tier (starter / professional / enterprise / growth / business …) is held
 *     whatever its amount — a ₹0 V1 `starter` (free, 100) must never be read as V2 Starter (paid, 1,000).
 *   • a historical `free` tier order is held only when it carries money (a priced "free" tier can only come from a
 *     config override; it would otherwise be consumed for nothing). A ₹0 V2 free order grants nothing beyond the
 *     capacity model's own free allowance and keeps its licence link (amount 0) — not held.
 * An `honour_current` decision releases the order; `refund_hold` / `decline` make it terminal (no longer `paid`).
 */
export function legacyTierOrderNeedsReview(order: LegacyTierOrderFields | null | undefined): boolean {
  if (!order || order.status !== 'paid' || order.consumed === true) return false
  if (order.legacyTierReview?.state === 'resolved' && order.legacyTierReview.decision === 'honour_current') return false
  if (order.commercialModel === 'capacity') return orderCarriesMoney(order) && !hasCapacitySnapshot(order)
  if (typeof order.tier !== 'string' || !order.tier) return orderCarriesMoney(order)
  if (order.tier === defaultLicenseTierForVersion(CURRENT_LICENSE_VERSION)) return orderCarriesMoney(order)
  return true
}

/** Records the open review ON the order (idempotent; re-checked in the transaction). Never throws. */
export async function flagLegacyTierReview(orderDocId: string, detectedBy: 'publish'): Promise<void> {
  const ref = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(orderDocId)
  try {
    const flagged = await adminDb.runTransaction(async tx => {
      const s = await tx.get(ref)
      const o = s.exists ? s.data() as LegacyTierOrderFields & { amountPaise?: unknown; razorpayPaymentId?: unknown } : null
      if (!legacyTierOrderNeedsReview(o) || o?.legacyTierReview?.state === 'open') return false
      tx.set(ref, {
        legacyTierReview: {
          state: 'open', tier: o!.tier, amountPaise: typeof o!.amountPaise === 'number' ? o!.amountPaise : null,
          paymentId: typeof o!.razorpayPaymentId === 'string' ? o!.razorpayPaymentId : null,
          readAsVersion: CURRENT_LICENSE_VERSION, detectedBy, at: FieldValue.serverTimestamp(),
        },
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
      return true
    })
    if (flagged) captureFinancialError(new Error('paid historical licence tier order needs review before publish'), { scope: 'licence.legacy_tier_review', orderId: orderDocId })
  } catch (err) {
    captureFinancialError(err, { scope: 'licence.legacy_tier_review.flag_failed', orderId: orderDocId })
  }
}

/** The organizer-facing refusal while the review is open (nothing was published or charged). */
export const LEGACY_TIER_REVIEW_MESSAGE =
  'This event has a licence payment from an earlier pricing plan that needs a quick check by the RegisterDesk team before the event can be published. Nothing was published and nothing was charged — the team will resolve it and let you know.'

/** Orders waiting for a decision. */
export async function listLegacyTierReviews(limit = 50): Promise<Array<{ orderId: string; review: Record<string, unknown> }>> {
  const q = await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('legacyTierReview.state', '==', 'open').limit(Math.min(Math.max(limit, 1), 100)).get()
  return q.docs.map(d => ({ orderId: d.id, review: d.get('legacyTierReview') as Record<string, unknown> }))
}

const ID = /^lic_[A-Za-z0-9_-]{1,128}$/
const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/

/** A Super Admin decision on an open review. Audited in the SAME transaction; idempotent per requestId. */
export async function resolveLegacyTierReview(input: { orderId: string; adminUid: string; decision: unknown; reason: unknown; requestId: unknown }):
  Promise<{ ok: true; duplicate: boolean; decision: LegacyTierDecision; holdId?: string } | { ok: false; status: number; code: string; error: string }> {
  if (!ID.test(input.orderId)) return { ok: false, status: 400, code: 'INVALID_ORDER', error: 'A valid activation order id (lic_…) is required.' }
  if (input.decision !== 'honour_current' && input.decision !== 'refund_hold' && input.decision !== 'decline') return { ok: false, status: 400, code: 'INVALID_DECISION', error: 'decision must be honour_current, refund_hold or decline.' }
  const decision = input.decision
  const reason = parseFinancialReason(input.reason)
  if (!reason.ok) return { ok: false, status: 400, code: reason.code, error: reason.error }
  if (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) return { ok: false, status: 400, code: 'INVALID_REQUEST_ID', error: 'A requestId (8–80 letters, digits, _ or -) is required.' }
  const orderRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(input.orderId)
  const auditRef = adminDb.collection('adminAuditLogs').doc(`lic_legacy_tier_${input.requestId}`)
  const holdRef = adminDb.collection('failedRefunds').doc(`license_hold_${input.orderId}`)
  return adminDb.runTransaction(async tx => {
    const [a, o, h] = await Promise.all([tx.get(auditRef), tx.get(orderRef), tx.get(holdRef)])
    if (a.exists) {
      const m = a.get('metadata') as { orderId?: unknown; decision?: unknown } | undefined
      return m?.orderId === input.orderId && m?.decision === decision
        ? { ok: true as const, duplicate: true, decision }
        : { ok: false as const, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for another decision.' }
    }
    const d = o.exists ? o.data() as LegacyTierOrderFields & Record<string, unknown> : undefined
    if (!d || (d.legacyTierReview as { state?: unknown } | undefined)?.state !== 'open' || d.status !== 'paid' || d.consumed === true) {
      return { ok: false as const, status: 409, code: 'NO_OPEN_REVIEW', error: 'This order has no open licence-tier review (or it is no longer a paid, unused order).' }
    }
    const now = FieldValue.serverTimestamp()
    const money = orderCarriesMoney(d)
    // honour_current reads the tier against the CURRENT (V2) catalog. With no charge on the order and no coupon that
    // explains a ₹0 price, it cannot be a purchase of a paid current tier (e.g. a V1 Starter, which was free): refused.
    if (decision === 'honour_current' && !money && !(typeof d.couponCode === 'string' && d.couponCode)) {
      return { ok: false as const, status: 409, code: 'NO_CHARGE_FOR_TIER', error: 'Nothing was charged for this order, so it cannot be honoured as a paid tier — use decline.' }
    }
    // decline closes an order that took NO money (nothing to hold or refund); an order that took money uses refund_hold.
    if (decision === 'decline' && money) {
      return { ok: false as const, status: 409, code: 'ORDER_CARRIES_MONEY', error: 'This order took a payment — use refund_hold (or honour_current), never decline.' }
    }
    let holdId: string | undefined
    if (decision === 'refund_hold') {
      const paymentId = typeof d.razorpayPaymentId === 'string' ? d.razorpayPaymentId : null
      const amountPaise = typeof d.amountPaise === 'number' ? d.amountPaise : 0
      if (!paymentId || amountPaise <= 0) return { ok: false as const, status: 409, code: 'NOTHING_TO_REFUND', error: 'This order has no captured payment to hold for a refund — use honour_current.' }
      if (h.exists) return { ok: false as const, status: 409, code: 'HOLD_EXISTS', error: 'A refund hold already exists for this order.' }
      holdId = holdRef.id
      tx.create(holdRef, manualRefundHoldDoc({
        orderDocId: input.orderId, razorpayOrderId: typeof d.razorpayOrderId === 'string' ? d.razorpayOrderId : null, paymentId, amountPaise,
        eventId: String(d.eventId ?? ''), organizerUid: typeof d.organizerUid === 'string' ? d.organizerUid : undefined,
        reason: 'license_unresolved_tier', source: 'license', failReason: 'legacy_tier_unverified',
        details: { currency: 'INR', purpose: 'purchase', failDetail: `legacy_tier:${String(d.tier)}`, detectedBy: 'confirm' },
      }))
    }
    tx.set(orderRef, {
      legacyTierReview: { state: 'resolved', decision, resolvedBy: input.adminUid, resolvedReason: reason.reason, resolvedAt: now },
      ...(decision === 'refund_hold' ? { status: 'failed', failReason: 'legacy_tier_unverified', manualRefundHoldId: holdId } : {}),
      // decline — terminal with no hold (no money); the order keeps its tier and this review as the record.
      ...(decision === 'decline' ? { status: 'failed', failReason: 'legacy_tier_declined' } : {}),
      updatedAt: now,
    }, { merge: true })
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: 'license.legacy_tier_reviewed', entityType: 'license', entityId: input.orderId,
      reason: reason.reason, metadata: { orderId: input.orderId, requestId: input.requestId, decision, tier: d.tier ?? null, amountPaise: d.amountPaise ?? null, holdId: holdId ?? null },
      correlation: { orderId: input.orderId },
    }, auditRef.id)
    return { ok: true as const, duplicate: false, decision, ...(holdId ? { holdId } : {}) }
  })
}
