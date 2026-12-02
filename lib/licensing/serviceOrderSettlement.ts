// ─── Financial remediation Phase 2 · shared settlement of CAPTURED capacity and add-on payments ──
//
// The capacity-change and add-on branches of the Razorpay webhook, extracted so that one function
// decides what a captured payment on such an order becomes. The webhook is the only caller today;
// Phase 3 (recovery sweep, checkout self-heal) will call the same functions. Nothing here schedules
// a job, calls the gateway, or refunds anything — RegisterDesk never refunds automatically.
//
// ═══ CONTRACT ═════════════════════════════════════════════════════════════════
// The CALLER has established that the payment is CAPTURED (webhook: a signed `payment.captured`;
// later the sweep: a gateway lookup). `gatewayStatus` is required and anything other than
// 'captured' is refused with `not_captured` — nothing is written, and an unknown or authorised-only
// payment is never treated as unpaid (that decision belongs to the Phase 3 sweep, not here).
//
// Every call ends in exactly one of:
//   applied          — the entitlement was granted now (the existing apply transaction flipped the
//                      order `created → paid` atomically with the grant).
//   already_applied  — the order was already paid by this settlement path (idempotent replay).
//   held             — the payment can never be applied; it is recorded as a durable, idempotent
//                      Super Admin hold (failedRefunds/license_hold_{orderId} on the order, or
//                      license_review_{paymentId} / license_dup_{paymentId} keyed by the payment).
//                      Nothing was granted; nothing was refunded.
//   no_action        — nothing to do for THIS payment (the order is already terminal and its money is
//                      already accounted for, or the payment is not captured).
// A TRANSIENT failure (Firestore/transaction error, a hold write that failed) is THROWN, never
// swallowed: the webhook answers non-2xx so Razorpay redelivers, and every step is idempotent, so a
// redelivery completes the work exactly once.
//
// ═══ BEHAVIOUR PRESERVED FROM THE WEBHOOK (pure extraction) ══════════════════
// The applied / already / stale / lifecycle-ineligible / superseded / over-capacity / licence-
// inactive outcomes are the webhook's previous code, moved verbatim. What is NEW (P2-3 / S-D6):
//   • capacity `not_found` (event or snapshot gone) and `underpaid` → hold (was: alert only)
//   • add-on `inconsistent` → hold, plus the existing suspicious flag (was: flag only, order left
//     `created` forever)
//   • a PERMANENT error thrown inside the apply transaction by txnApplyServiceItems
//     (LEDGER_OWNER_MISMATCH, SERVICE_NOT_RELEASED, PHOTO_CAPACITY_EXCEEDED) → hold (was: thrown ⇒
//     non-2xx ⇒ Razorpay retried until it gave up, the order stayed `created`, nothing recorded)
//   • amount / currency / Razorpay-order mismatch → payment-keyed review hold (was: an un-
//     deduplicated suspicious row only)
//   • a DIFFERENT captured payment on an order already held → payment-keyed duplicate hold
//   • a captured payment on an order that can no longer take one (refunded, refunding, expired, failed
//     without a hold) or that vanished mid-settlement → payment-keyed review hold (was: acknowledged
//     with nothing recorded); the order's own payment arriving again stays a no-op
//   • licence activation's own permanent outcomes (unresolved tier, underpaid, a permanent apply error)
//     are held in the webhook's licence branch with the same order hold (route.ts holdUnfulfillableLicence)

import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { flagSuspiciousPayment } from '@/lib/payments/flagSuspicious'
import { LICENSE_ORDERS_COLLECTION, licenseOrderConverter, isCapacityChangePurpose, type LicenseOrderDoc } from './schema'
import {
  holdSupersededPayment, isSupersededUnheld, recordManualRefundHold, recordDuplicateLicensePayment,
  recordLicensePaymentReview, type LicensePaymentReviewReason, resolveOrderHoldPayment,
} from './manualRefundHold'
import { applyCapacityChange, holdStaleCapacityRemainder } from './capacityChange'
import { activateAddonOrder, ORDER_COUPON_REFUSED, holdLicenceInactiveAddon, ADDON_LICENCE_INACTIVE, resolveCapacityAfterPublishHold, ADDON_CAPACITY_AFTER_PUBLISH_HOLD_REASON, ADDON_EVENT_DELETED, ADDON_EVENT_DELETED_HOLD_REASON } from './draftCommerce'

// ─── Outcomes ─────────────────────────────────────────────────────────────────

export type SettlementSource = 'webhook' | 'sweep' | 'self_heal'

export type ServiceOrderSettlement =
  | { kind: 'applied';         detail: string; newCapacity?: number | null }
  | { kind: 'already_applied'; detail: string }
  | { kind: 'held';            reason: string; holdId: string; created: boolean }
  | { kind: 'no_action';       reason: string }

export interface CapturedPaymentInput {
  /** The order as read by the caller (looked up by its Razorpay order id). */
  order:           LicenseOrderDoc & Record<string, unknown>
  /** The Razorpay order id the payment was captured on. */
  razorpayOrderId: string
  paymentId:       string
  /** As reported by the gateway — validated here, never trusted blindly. */
  amountPaise:     number | undefined
  currency:        string | undefined
  /** Only 'captured' settles. Anything else (authorized, failed, unknown) ⇒ no_action, no write. */
  gatewayStatus:   string
  source:          SettlementSource
}

// ─── Permanent errors thrown inside an apply transaction ────────────────────────
//
// txnApplyServiceItems (serviceAllowanceLedger.ts) ABORTS the whole payment transaction with these
// messages. They describe the order and the ledger, not the moment: a retry produces the same error
// forever. They are therefore permanent — held, then acknowledged. Every other error is transient.
// (Pinned against the throw sites by tests/unit/financialPhase2Settlement.test.ts.)
export const PERMANENT_APPLY_ERRORS = ['LEDGER_OWNER_MISMATCH', 'SERVICE_NOT_RELEASED', 'PHOTO_CAPACITY_EXCEEDED'] as const
export type PermanentApplyError = (typeof PERMANENT_APPLY_ERRORS)[number]

export function permanentApplyError(err: unknown): PermanentApplyError | null {
  const m = err instanceof Error ? err.message : null
  return (PERMANENT_APPLY_ERRORS as readonly string[]).includes(m ?? '') ? m as PermanentApplyError : null
}

// ─── Shared guards ──────────────────────────────────────────────────────────────

/**
 * The captured payment must match THIS order exactly: same Razorpay order, INR, and the whole amount
 * Razorpay was asked for. A mismatch is never applied; it is held for review, keyed by the payment.
 * Returns null when everything matches.
 */
async function holdIfMismatched(input: CapturedPaymentInput, expectedPaise: number): Promise<ServiceOrderSettlement | null> {
  const { order } = input
  let reason: LicensePaymentReviewReason | null = null
  if (order.razorpayOrderId !== input.razorpayOrderId) reason = 'order_mismatch'
  else if (input.currency !== 'INR') reason = 'currency_mismatch'
  else if (input.amountPaise !== expectedPaise || expectedPaise <= 0) reason = 'amount_mismatch'
  if (!reason) return null
  captureFinancialError(`${isCapacityChangePurpose(order.purpose) ? 'capacity' : 'addon'}_${reason}`, {
    scope: 'license.settlement_mismatch', orderId: input.razorpayOrderId, paymentId: input.paymentId,
    expected: expectedPaise, got: input.amountPaise, currency: input.currency, purpose: order.purpose,
  })
  const held = await recordLicensePaymentReview({
    orderDocId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    amountPaise: typeof input.amountPaise === 'number' && Number.isFinite(input.amountPaise) ? input.amountPaise : 0,
    currency: input.currency ?? 'unknown', expectedAmountPaise: expectedPaise, expectedCurrency: 'INR',
    ...(reason === 'order_mismatch' ? { expectedRazorpayOrderId: order.razorpayOrderId ?? null } : {}),
    purpose: String(order.purpose ?? ''), eventId: order.eventId ?? null, organizerUid: order.organizerUid ?? null,
    reason, detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
  })
  return { kind: 'held', reason, holdId: held.holdId, created: held.created }
}

/**
 * A hold ON THE ORDER for a payment that can never be applied. Re-checked inside the hold's
 * transaction: the order must still be `created`, unheld, on this Razorpay order and amount — so a
 * racing settlement that applied it, or another hold, wins and nothing is overwritten.
 */
async function holdUnfulfillable(
  input: CapturedPaymentInput,
  amountPaise: number,
  reason: 'capacity_event_missing' | 'order_underpaid' | 'addon_unapplicable' | 'capacity_service_unapplicable',
  failDetail: string,
): Promise<ServiceOrderSettlement> {
  const { order } = input
  const isAddon = order.purpose === 'addon'
  const held = await recordManualRefundHold({
    orderDocId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    amountPaise, eventId: order.eventId, organizerUid: order.organizerUid,
    reason, source: isAddon ? 'license' : 'license_capacity', failReason: reason,
    details: { currency: 'INR', purpose: String(order.purpose), failDetail, detectedBy: input.source },
    ...(isAddon ? { releaseAddonSlotDraftId: order.eventId } : {}),
    onlyIfOrder: (o, holdId) => o?.status === 'created'
      && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === holdId)
      && o?.razorpayOrderId === input.razorpayOrderId && o?.razorpayAmountPaise === amountPaise,
  })
  if (held.skipped) {
    // The order moved under us (settled, superseded or held by a racing call). Decide on its latest state.
    return settleOnLatestState(input, amountPaise)
  }
  if (!held.created) {
    // THE hold already exists. For this payment it is the answer; a different payment is real money
    // nothing else records — held separately, keyed by the payment, never granted.
    return duplicateOrSame(input, held.holdId, amountPaise, reason)
  }
  captureFinancialError(`license_${reason}`, {
    scope: 'license.settlement_held', orderId: input.razorpayOrderId, paymentId: input.paymentId,
    eventId: order.eventId, purpose: order.purpose, failDetail, amount: amountPaise,
  })
  return { kind: 'held', reason, holdId: held.holdId, created: true }
}

async function duplicateOrSame(input: CapturedPaymentInput, holdId: string, amountPaise: number, reason: string): Promise<ServiceOrderSettlement> {
  const h = await adminDb.collection('failedRefunds').doc(holdId).get()
  const heldPayment = h.exists ? (h.data() as { paymentId?: unknown }).paymentId : null
  if (heldPayment === input.paymentId) return { kind: 'held', reason, holdId, created: false }
  const dup = await recordDuplicateLicensePayment({
    orderDocId: input.order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    creditedPaymentId: typeof heldPayment === 'string' ? heldPayment : null, amountPaise,
    eventId: input.order.eventId, organizerUid: input.order.organizerUid,
    detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
  })
  return { kind: 'held', reason: 'duplicate_payment', holdId: dup.holdId, created: dup.created }
}

/**
 * The order is no longer `created`. Decide on its LATEST state, without granting anything:
 *   paid by THIS payment      ⇒ already_applied
 *   paid by ANOTHER payment   ⇒ duplicate hold (the second payment is real money)
 *   superseded, unheld        ⇒ the RD-F2 superseded hold
 *   held for this payment     ⇒ held (replay)
 *   held for another payment  ⇒ duplicate hold
 *   anything else             ⇒ no_action (failed/refunded with its money already accounted for)
 */
async function settleOnLatestState(input: CapturedPaymentInput, amountPaise: number): Promise<ServiceOrderSettlement> {
  const snap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).withConverter(licenseOrderConverter).doc(input.order.orderId).get()
  const latest = snap.exists ? snap.data() as LicenseOrderDoc & Record<string, unknown> : undefined
  if (!latest) return holdForReview(input, 'order_missing', Math.max(0, input.order.razorpayAmountPaise ?? 0))
  if (latest.status === 'paid') {
    if (latest.razorpayPaymentId === input.paymentId) return { kind: 'already_applied', detail: 'paid_by_this_payment' }
    // RD-CE-FIX M4 — a SECOND captured payment on a paid order: held, keyed by the payment, never granted.
    const dup = await recordDuplicateLicensePayment({
      orderDocId: latest.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
      creditedPaymentId: latest.razorpayPaymentId ?? null, amountPaise,
      eventId: latest.eventId, organizerUid: latest.organizerUid,
      detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
    })
    return { kind: 'held', reason: 'duplicate_payment', holdId: dup.holdId, created: dup.created }
  }
  if (isSupersededUnheld(latest as never, `license_hold_${latest.orderId}`)) {
    const held = await holdSupersededPayment({
      orderDocId: latest.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, amountPaise,
      eventId: latest.eventId, organizerUid: latest.organizerUid,
      source: isCapacityChangePurpose(latest.purpose) ? 'license_capacity' : 'license',
      detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
    })
    if (held.skipped) return { kind: 'no_action', reason: 'superseded_order_changed' }
    // F-05b follow-up — a different payment is now recorded by holdSupersededPayment itself: the same answer as before.
    if (held.duplicate) return { kind: 'held', reason: 'duplicate_payment', holdId: held.holdId, created: held.created }
    if (!held.created) return duplicateOrSame(input, held.holdId, amountPaise, 'superseded_paid')
    return { kind: 'held', reason: 'superseded_paid', holdId: held.holdId, created: true }
  }
  const holdId = (latest as { manualRefundHoldId?: unknown }).manualRefundHoldId
  if (typeof holdId === 'string' && holdId) return duplicateOrSame(input, holdId, amountPaise, String(latest.failReason ?? 'held'))
  // Phase 2 — never an unrecorded acknowledgement: refunded / refunding / expired / failed-without-hold
  // takes the payment-keyed review hold (or is the order's own, already accounted payment).
  const terminal = await holdPaymentOnUnpayableOrder({ ...input, order: latest })
  if (terminal) return terminal
  // Back to `created` after the apply refused it: the state is unstable — throw ⇒ the caller retries.
  throw new Error('SETTLEMENT_STATE_UNSTABLE')
}

/** A payment-keyed REVIEW hold for an outcome no order-level hold can describe (the order is untouched). */
async function holdForReview(input: CapturedPaymentInput, reason: LicensePaymentReviewReason, expectedPaise: number): Promise<ServiceOrderSettlement> {
  const { order } = input
  captureFinancialError(`license_${reason}`, { scope: 'license.settlement_review', orderId: input.razorpayOrderId, paymentId: input.paymentId, status: order.status, purpose: order.purpose })
  const held = await recordLicensePaymentReview({
    orderDocId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    amountPaise: typeof input.amountPaise === 'number' && Number.isFinite(input.amountPaise) ? input.amountPaise : 0,
    currency: input.currency ?? 'unknown', expectedAmountPaise: expectedPaise, expectedCurrency: 'INR',
    purpose: String(order.purpose ?? ''), eventId: order.eventId ?? null, organizerUid: order.organizerUid ?? null,
    reason, detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
  })
  return { kind: 'held', reason, holdId: held.holdId, created: held.created }
}

// ─── A captured payment on an order that can no longer take one ──────────────────
//
// An order that is neither `created` nor `paid` and carries no hold (refunded, refunding — a licence
// refund in flight —, expired, or failed for a reason that wrote no hold) cannot be settled. Already
// accounted for, so nothing is written: its OWN payment arriving again (a redelivery); the payment of a
// pre-04B stale order refunded under the old rule (`staleRefundId`); and — the existing RD-L6 D2 rule —
// the payment on a refunded / refunding order that records no other payment (the refund is for it).
// Any other captured payment is real money nothing else would record: a payment-keyed REVIEW hold —
// never granted, never refunded automatically.
// Returns null for a `created` or `paid` order (the caller's other branches own those).
export async function holdPaymentOnUnpayableOrder(input: CapturedPaymentInput): Promise<ServiceOrderSettlement | null> {
  const o = input.order as LicenseOrderDoc & { staleRefundId?: unknown; razorpayPaymentId?: unknown }
  if (o.status === 'created' || o.status === 'paid') return null
  if (input.gatewayStatus !== 'captured') return { kind: 'no_action', reason: 'not_captured' }
  const credited = typeof o.razorpayPaymentId === 'string' && o.razorpayPaymentId ? o.razorpayPaymentId : null
  const refundCovers = (o.status === 'refunded' || (o.status as string) === 'refunding') && credited === null
  if (credited === input.paymentId || o.staleRefundId != null || refundCovers) return { kind: 'no_action', reason: 'payment_already_accounted' }
  return holdForReview(input, 'order_not_payable', Math.max(0, o.razorpayAmountPaise ?? 0))
}

// ─── Capacity change ────────────────────────────────────────────────────────────

/**
 * Settle a captured payment on a capacity-change order (`cap_{slug}_{seq}`). The order is expected
 * to be `created` (the caller's branch for already-paid, superseded and refused orders runs first).
 * Throws on a transient failure.
 */
export async function settleCapturedCapacityPayment(input: CapturedPaymentInput): Promise<ServiceOrderSettlement> {
  const { order } = input
  if (input.gatewayStatus !== 'captured') return { kind: 'no_action', reason: 'not_captured' }
  if (!isCapacityChangePurpose(order.purpose)) return { kind: 'no_action', reason: 'not_a_capacity_order' }
  const razorpayAmountPaise = Math.max(0, order.razorpayAmountPaise ?? 0)

  const mismatch = await holdIfMismatched(input, razorpayAmountPaise)
  if (mismatch) return mismatch

  let applied: Awaited<ReturnType<typeof applyCapacityChange>>
  try {
    applied = await applyCapacityChange({
      eventId:           order.eventId,
      organizerUid:      order.organizerUid,
      orderId:           order.orderId,
      razorpayOrderId:   input.razorpayOrderId,
      razorpayPaymentId: input.paymentId,
    })
  } catch (err) {
    // S-D6 — the bundled service lines can never be applied (the apply transaction aborted, nothing
    // was written): hold instead of failing every redelivery. Anything else is transient: rethrow.
    const code = permanentApplyError(err)
    if (!code) throw err
    return holdUnfulfillable(input, razorpayAmountPaise, 'capacity_service_unapplicable', code.toLowerCase())
  }

  if (applied.kind === 'stale' || applied.kind === 'lifecycle_ineligible') {
    // Unchanged (RD-F1 / RD-L6 D3): the apply transaction made the order terminal; record THE hold.
    // An order refunded under the pre-04B behaviour (staleRefundId) gets no hold — its money is
    // already back with the organizer.
    if ((order as { staleRefundId?: string }).staleRefundId != null || razorpayAmountPaise <= 0) {
      return { kind: 'no_action', reason: 'previously_refunded' }
    }
    await holdStaleCapacityRemainder({
      orderId: order.orderId, eventId: order.eventId, paymentId: input.paymentId, remainderPaise: razorpayAmountPaise,
      priorRefundId: (order as { staleRefundId?: string }).staleRefundId ?? null,
      reason: applied.kind === 'stale' ? 'capacity_stale' : 'lifecycle_ineligible',
    }, { rethrow: true })   // RD-F3 — a failed hold write ⇒ throw ⇒ retry, never a silent 200
    return { kind: 'held', reason: applied.kind === 'stale' ? 'capacity_stale' : 'lifecycle_ineligible', holdId: `license_hold_${order.orderId}`, created: true }
  }
  // RD-COUPON-COMBINED — the order's combined coupon could no longer be redeemed: terminal in the apply transaction;
  // record THE hold for the captured payment (same writer as a stale order, reason coupon_exhausted).
  if (applied.kind === 'coupon_refused') {
    if (razorpayAmountPaise <= 0) return { kind: 'no_action', reason: 'free_order_refused' }
    const fd = (await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(order.orderId).get().catch(() => null))?.get('failDetail')
    await holdStaleCapacityRemainder({
      orderId: order.orderId, eventId: order.eventId, paymentId: input.paymentId, remainderPaise: razorpayAmountPaise,
      reason: 'coupon_exhausted', ...(typeof fd === 'string' && fd.startsWith('coupon_') ? { couponRefusal: fd.slice(7) } : {}),
    }, { rethrow: true })
    return { kind: 'held', reason: 'coupon_exhausted', holdId: `license_hold_${order.orderId}`, created: true }
  }
  if (applied.kind === 'ineligible') {
    // RD-L6 D2 — `created` when the caller read it, not when the apply transaction ran.
    return settleOnLatestCapacityState(input, razorpayAmountPaise)
  }
  if (applied.kind === 'not_found') {
    // P2-3 — the order exists but its event (or its price snapshot) does not. The entitlement can never
    // be applied; the captured money is held for a Super Admin decision (was: alert only).
    return holdUnfulfillable(input, razorpayAmountPaise, 'capacity_event_missing', 'event_or_snapshot_missing')
  }
  if (applied.kind === 'underpaid') {
    // P2-3 — RD-LICENSE-PAYMENT-01: an order whose Razorpay amount is only part of its total. Never applied at
    // a discount, never topped up from a wallet — and now held, so the captured money is in the queue.
    return holdUnfulfillable(input, razorpayAmountPaise, 'order_underpaid', 'razorpay_amount_below_total')
  }
  if (applied.kind === 'already') return confirmAlready(input, razorpayAmountPaise, 'capacity_already_applied')
  return { kind: 'applied', detail: 'capacity_applied', newCapacity: applied.newCapacity }
}

/** The capacity form of settleOnLatestState: also completes a refused (stale / not-live) order's hold. */
async function settleOnLatestCapacityState(input: CapturedPaymentInput, amountPaise: number): Promise<ServiceOrderSettlement> {
  const snap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).withConverter(licenseOrderConverter).doc(input.order.orderId).get()
  const latest = snap.exists ? snap.data() as LicenseOrderDoc & Record<string, unknown> : undefined
  const failReason = latest?.failReason
  if (latest && latest.status === 'failed' && latest.manualRefundHoldId == null
      && (failReason === 'capacity_stale' || failReason === 'lifecycle_ineligible' || failReason === 'coupon_exhausted')) {
    // RD-F3 / RD-L6 — terminal without its hold (an earlier hold write failed): complete THE hold.
    const held = await recordManualRefundHold({
      orderDocId: latest.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, amountPaise,
      eventId: latest.eventId, organizerUid: latest.organizerUid,
      reason: failReason, source: 'license_capacity', failReason,
      onlyIfOrder: (o, holdId) => o?.status === 'failed' && o?.failReason === failReason
        && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === holdId)
        && o?.razorpayOrderId === input.razorpayOrderId && o?.razorpayAmountPaise === amountPaise,
    })
    if (held.skipped) return { kind: 'no_action', reason: 'refused_order_changed' }
    return { kind: 'held', reason: failReason, holdId: held.holdId, created: held.created }
  }
  return settleOnLatestState(input, amountPaise)
}

// ─── Add-on ─────────────────────────────────────────────────────────────────────

/**
 * Settle a captured payment on a pre-publish / live-event ADD-ON order (`add_{draftId}_{ts}`).
 * Throws on a transient failure.
 */
export async function settleCapturedAddonPayment(input: CapturedPaymentInput): Promise<ServiceOrderSettlement> {
  const { order } = input
  if (input.gatewayStatus !== 'captured') return { kind: 'no_action', reason: 'not_captured' }
  if (order.purpose !== 'addon') return { kind: 'no_action', reason: 'not_an_addon_order' }
  const razorpayAmountPaise = Math.max(0, order.razorpayAmountPaise ?? 0)

  const mismatch = await holdIfMismatched(input, razorpayAmountPaise)
  if (mismatch) return mismatch

  let r: Awaited<ReturnType<typeof activateAddonOrder>>
  try {
    r = await activateAddonOrder({ orderId: order.orderId, razorpayOrderId: input.razorpayOrderId, razorpayPaymentId: input.paymentId, detectedBy: input.source })
  } catch (err) {
    // S-D6 — LEDGER_OWNER_MISMATCH / SERVICE_NOT_RELEASED / PHOTO_CAPACITY_EXCEEDED abort the add-on
    // transaction. They cannot succeed on a retry: hold the payment and release the add-on slot.
    const code = permanentApplyError(err)
    if (!code) throw err
    return holdUnfulfillable(input, razorpayAmountPaise, 'addon_unapplicable', code.toLowerCase())
  }

  // RD-PHOTO-01 — would exceed the event's 3,000-photo maximum: nothing granted, order superseded in
  // that transaction; hold the captured payment for a manual refund decision. (Unchanged.)
  if (r === 'over_capacity') {
    const held = await holdSupersededPayment({
      orderDocId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, amountPaise: razorpayAmountPaise,
      eventId: order.eventId, organizerUid: order.organizerUid, source: 'license',
      detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
    })
    return { kind: 'held', reason: 'photo_capacity_exceeded', holdId: held.holdId, created: held.created }
  }
  // RD-SA-COMMERCE-P1 — the event's licence is inactive: nothing granted, order failed; hold. (Unchanged.)
  if (r === 'licence_inactive') {
    const held = await holdLicenceInactiveAddon({
      orderId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, amountPaise: razorpayAmountPaise,
      eventId: order.eventId, organizerUid: order.organizerUid, detectedBy: input.source === 'webhook' ? 'webhook' : 'confirm',
    })
    return { kind: 'held', reason: 'licence_inactive', holdId: held.holdId, created: held.created }
  }
  // F-03 — a capacity add-on paid after its draft went live: nothing granted; the order was failed and THE
  // hold written in that transaction. This payment ⇒ that hold; a different payment ⇒ its duplicate hold.
  if (r === 'capacity_after_publish') {
    captureFinancialError('license_addon_capacity_after_publish', {
      scope: 'license.settlement_held', orderId: input.razorpayOrderId, paymentId: input.paymentId, eventId: order.eventId, amount: razorpayAmountPaise,
    })
    const held = await resolveCapacityAfterPublishHold({
      orderId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, amountPaise: razorpayAmountPaise,
      eventId: order.eventId, organizerUid: order.organizerUid, detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
    })
    return held.duplicate
      ? { kind: 'held', reason: 'duplicate_payment', holdId: held.holdId, created: held.created }
      : { kind: 'held', reason: ADDON_CAPACITY_AFTER_PUBLISH_HOLD_REASON, holdId: held.holdId, created: true }
  }
  // F-04 — its event is being / was deleted: nothing granted; the order was failed and THE hold written in that
  // transaction. This payment ⇒ that hold; a different payment ⇒ its duplicate hold.
  if (r === 'event_deleted') {
    captureFinancialError('license_addon_event_deleted', {
      scope: 'license.settlement_held', orderId: input.razorpayOrderId, paymentId: input.paymentId, eventId: order.eventId, amount: razorpayAmountPaise,
    })
    const held = await resolveOrderHoldPayment({
      orderId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, amountPaise: razorpayAmountPaise,
      eventId: order.eventId, organizerUid: order.organizerUid, detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
      failReason: ADDON_EVENT_DELETED, reason: ADDON_EVENT_DELETED_HOLD_REASON, purpose: 'addon',
    })
    return held.duplicate
      ? { kind: 'held', reason: 'duplicate_payment', holdId: held.holdId, created: held.created }
      : { kind: 'held', reason: ADDON_EVENT_DELETED_HOLD_REASON, holdId: held.holdId, created: true }
  }
  // RD-COUPON-COMBINED — the order's combined coupon could no longer be redeemed: nothing granted; the order was
  // failed and THE hold written in that transaction. This payment ⇒ that hold; a different payment ⇒ its duplicate.
  if (r === 'coupon_refused') {
    const held = await resolveOrderHoldPayment({
      orderId: order.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, amountPaise: razorpayAmountPaise,
      eventId: order.eventId, organizerUid: order.organizerUid, detectedBy: input.source === 'self_heal' ? 'confirm' : input.source,
      failReason: ORDER_COUPON_REFUSED, reason: 'coupon_exhausted', purpose: 'addon',
    })
    return held.duplicate
      ? { kind: 'held', reason: 'duplicate_payment', holdId: held.holdId, created: held.created }
      : { kind: 'held', reason: 'coupon_exhausted', holdId: held.holdId, created: true }
  }
  if (r === 'inconsistent') {
    // The order's own lines do not add up (or the Razorpay amount is not the order total). It can never
    // be applied. The suspicious flag is kept (unchanged) and — P2-3 — the payment is now HELD.
    captureFinancialError('addon_inconsistent', { scope: 'razorpay.addon_inconsistent', orderId: input.razorpayOrderId, paymentId: input.paymentId })
    const held = await holdUnfulfillable(input, razorpayAmountPaise, 'addon_unapplicable', 'order_inconsistent')
    if (held.kind === 'held' && held.created) {
      await flagSuspiciousPayment({
        source: 'license', reason: 'addon_inconsistent', paymentId: input.paymentId, orderId: input.razorpayOrderId, entityId: order.eventId,
        expectedAmountPaise: razorpayAmountPaise, actualAmountPaise: input.amountPaise, expectedCurrency: 'INR', actualCurrency: input.currency,
      })
    }
    return held
  }
  if (r === 'not_payable') return settleOnLatestState(input, razorpayAmountPaise)
  if (r === 'already') return confirmAlready(input, razorpayAmountPaise, 'addon_already_applied')
  return { kind: 'applied', detail: 'addon_applied' }
}

/**
 * Phase 3 — the apply transaction said "already paid". That is only THIS payment's answer when the order
 * records THIS payment; a different payment on a paid order (two captures on one Razorpay order, a sweep
 * settling them one by one) is real money and takes the payment-keyed duplicate hold (settleOnLatestState).
 */
async function confirmAlready(input: CapturedPaymentInput, amountPaise: number, detail: string): Promise<ServiceOrderSettlement> {
  const latest = await settleOnLatestState(input, amountPaise)
  return latest.kind === 'already_applied' ? { kind: 'already_applied', detail } : latest
}

// ─── Phase 3 · one entry point for a captured payment on a capacity / add-on order in ANY state ──────
//
// The recovery sweep (serviceOrderSweep.ts) finds captured payments at the gateway; the order may be in any
// state by then. One dispatcher, so every caller decides exactly as the webhook does:
//   created                       ⇒ settleCapturedCapacityPayment / settleCapturedAddonPayment
//   add-on refused (licence inactive), hold missing ⇒ the add-on settlement (it completes THE hold)
//   anything else                 ⇒ the mismatch check, then the order's LATEST state: paid by this
//                                   payment ⇒ already_applied; another payment ⇒ duplicate hold; superseded,
//                                   held, refused-capacity or unpayable ⇒ the same holds as the webhook
// Never grants outside the existing apply transactions; never refunds. Throws on a transient failure.
export async function settleServiceOrderCapture(input: CapturedPaymentInput): Promise<ServiceOrderSettlement> {
  if (input.gatewayStatus !== 'captured') return { kind: 'no_action', reason: 'not_captured' }
  const o = input.order
  const capacity = isCapacityChangePurpose(o.purpose)
  if (!capacity && o.purpose !== 'addon') return { kind: 'no_action', reason: 'not_a_service_order' }
  if (o.status === 'created') return capacity ? settleCapturedCapacityPayment(input) : settleCapturedAddonPayment(input)
  if (!capacity && o.status === 'failed' && (o as { failReason?: unknown }).failReason === ADDON_LICENCE_INACTIVE) return settleCapturedAddonPayment(input)
  const amount = Math.max(0, o.razorpayAmountPaise ?? 0)
  const mismatch = await holdIfMismatched(input, amount)
  if (mismatch) return mismatch
  return capacity ? settleOnLatestCapacityState(input, amount) : settleOnLatestState(input, amount)
}

// ─── A further payment on an order that is ALREADY held ───────────────────────────
//
// An order made terminal with a hold (stale, not live, licence inactive, unapplicable, underpaid, …)
// keeps its Razorpay order payable, so a second payment can still be captured on it. That money is
// recorded as the payment-keyed duplicate hold (never granted, never refunded automatically); the
// SAME payment again is a replay and changes nothing. Returns null when the order has no hold.
export async function holdFurtherPaymentOnHeldOrder(input: CapturedPaymentInput): Promise<ServiceOrderSettlement | null> {
  const holdId = (input.order as { manualRefundHoldId?: unknown }).manualRefundHoldId
  if (input.order.status !== 'failed' || typeof holdId !== 'string' || !holdId) return null
  if (input.gatewayStatus !== 'captured') return { kind: 'no_action', reason: 'not_captured' }
  const amount = Math.max(0, input.order.razorpayAmountPaise ?? 0)
  const mismatch = await holdIfMismatched(input, amount)
  if (mismatch) return mismatch
  return duplicateOrSame(input, holdId, amount, String(input.order.failReason ?? 'held'))
}
