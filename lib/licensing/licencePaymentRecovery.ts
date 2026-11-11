// F-05 — the licence-family capture recovery, SHARED by the payment.captured webhook (app/api/webhooks/razorpay/route.ts)
// and the service-order sweep's activation walk (lib/licensing/serviceOrderSweep.ts). Moved here VERBATIM from the webhook
// route (Next.js route files may export only route handlers); the one change is `via`, which only names who found the
// payment on the records written. Every rule — badge orders first, paid / superseded / refused / held / unpayable orders,
// capacity and add-on dispatch, amount + currency against the order, the shared activation with its F-04 lifecycle guard —
// is the webhook's, unchanged. Source contracts for it are pinned against this file and the route together.

import { adminDb } from '@/lib/firebase/admin'
import { scheduleServicePurchaseNotification } from '@/lib/notifications/servicePurchase'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { LICENSE_ORDERS_COLLECTION, licenseOrderConverter, isCapacityChangePurpose } from '@/lib/licensing/schema'
import { holdSupersededPayment, isSupersededUnheld, recordManualRefundHold, recordDuplicateLicensePayment, recordLicensePaymentReview, resolveOrderHoldPayment, recordSkippedSupersededPayment } from '@/lib/licensing/manualRefundHold'
import { settleCapturedCapacityPayment, settleCapturedAddonPayment, holdFurtherPaymentOnHeldOrder, holdPaymentOnUnpayableOrder, permanentApplyError, type ServiceOrderSettlement } from '@/lib/licensing/serviceOrderSettlement'
import { getEffectiveDefinitionForVersion } from '@/lib/licensing/resolveCatalog'
import { CURRENT_LICENSE_VERSION } from '@/lib/licensing/eventLicense'
import { activateLicenseOrder, holdExhaustedCouponRemainder, holdPhotoCapacityExceeded, orderListPricePaise, LIFECYCLE_HOLD_REASON } from '@/lib/licensing/finalizeLicensePurchase'
import { holdLicenceInactiveAddon, ADDON_LICENCE_INACTIVE } from '@/lib/licensing/draftCommerce'
import { settleBadgePayment } from '@/lib/licensing/printBadgePurchase/settle'

/**
 * GA-8 P1-1 — recover a captured LICENSE payment whose client-driven
 * /checkout/confirm never ran. Looks up the licenseOrders doc by its Razorpay order
 * id; if it's still `created`, verifies the captured amount/currency against the
 * persisted Razorpay amount (the WHOLE price) and runs the SAME shared activation the confirm route uses
 * (idempotent — a replay short-circuits on `paid`). Returns 'handled' for a license order
 * that was settled, held or safely ignored; 'not_license' when it isn't one (caller ignores);
 * 'retry' when processing genuinely FAILED (RD-F3 — the caller answers non-2xx). Never throws.
 */
/** RD-F3 — 'retry' ⇒ a genuine processing failure: answer non-2xx so Razorpay redelivers (the sweep: revisit next run). */
export type LicenseRecovery = 'handled' | 'not_license' | 'retry'
/** Who is settling: the payment.captured webhook, or the service-order sweep (F-05). */
export type LicenceRecoveryVia = 'webhook' | 'sweep'
type DropFirst<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never

/**
 * RD-F3 / RD-L6 — a capacity order ALREADY made terminal by the apply transaction (F1: stale capacity;
 * L6 D3: event no longer live) whose hold is missing (the hold write failed on an earlier delivery):
 * complete THE deterministic hold, re-checked in its transaction (still terminal for the same reason,
 * same Razorpay order + amount, no other hold). Returns false when the order is not such an order.
 * A failed write throws (⇒ 'retry').
 */
async function completeRefusedCapacityHold(
  order: { orderId: string; eventId: string; organizerUid: string; purpose?: unknown; status?: unknown; razorpayAmountPaise?: number | null },
  razorpayOrderId: string, paymentId: string, paymentAmount: number | undefined, paymentCurrency: string | undefined,
): Promise<boolean> {
  const failReason = (order as { failReason?: unknown }).failReason
  if (!isCapacityChangePurpose(order.purpose) || order.status !== 'failed'
      || (failReason !== 'capacity_stale' && failReason !== 'lifecycle_ineligible')
      || (order as { manualRefundHoldId?: unknown }).manualRefundHoldId != null) return false
  const amount = Math.max(0, order.razorpayAmountPaise ?? 0)
  if (paymentCurrency === 'INR' && paymentAmount === amount && amount > 0) {
    await recordManualRefundHold({
      orderDocId: order.orderId, razorpayOrderId, paymentId, amountPaise: amount,
      eventId: order.eventId, organizerUid: order.organizerUid,
      reason: failReason, source: 'license_capacity', failReason,
      onlyIfOrder: (o, holdId) => o?.status === 'failed' && o?.failReason === failReason
        && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === holdId)
        && o?.razorpayOrderId === razorpayOrderId && o?.razorpayAmountPaise === amount,
    })
    console.warn('[licence-recovery] capacity recovery — refused order hold completed on retry:', { orderId: razorpayOrderId, eventId: order.eventId, reason: failReason })
  }
  return true
}

/** Phase 2 — one log line per shared-settlement outcome (no behaviour). */
function logSettlement(what: string, orderId: string, paymentId: string, eventId: string, r: ServiceOrderSettlement): void {
  const line = { orderId, paymentId, eventId, result: r.kind, ...('reason' in r ? { reason: r.reason } : {}), ...('holdId' in r ? { holdId: r.holdId, created: r.created } : {}) }
  if (r.kind === 'held') console.warn(`[licence-recovery] ${what} — payment HELD for review:`, line)
  else console.log(`[licence-recovery] ${what} settled via recovery:`, line)
}

/**
 * Phase 2 (P2-3) — a captured LICENCE-ACTIVATION payment that can never be applied (tier no longer
 * resolves; the order does not cover its full price). THE deterministic order hold, re-checked in its
 * transaction (still `created`, unheld, same Razorpay order + amount). A hold that already exists for
 * a DIFFERENT payment ⇒ that payment is held as a duplicate. Throws on a write failure (⇒ 'retry').
 */
async function holdUnfulfillableLicenceVia(
  via: LicenceRecoveryVia,
  persisted: { orderId: string; eventId: string; organizerUid: string; purpose?: unknown },
  razorpayOrderId: string, paymentId: string, amountPaise: number,
  reason: 'license_unresolved_tier' | 'order_underpaid' | 'license_service_unapplicable', failDetail: string,
): Promise<void> {
  const held = await recordManualRefundHold({
    orderDocId: persisted.orderId, razorpayOrderId, paymentId, amountPaise,
    eventId: persisted.eventId, organizerUid: persisted.organizerUid,
    reason, source: 'license', failReason: reason,
    details: { currency: 'INR', purpose: String(persisted.purpose ?? 'activation'), failDetail, detectedBy: via },
    onlyIfOrder: (o, holdId) => o?.status === 'created'
      && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === holdId)
      && o?.razorpayOrderId === razorpayOrderId && o?.razorpayAmountPaise === amountPaise,
  })
  if (held.created || held.skipped) return
  const h = await adminDb.collection('failedRefunds').doc(held.holdId).get()
  const heldPayment = h.exists ? (h.data() as { paymentId?: unknown }).paymentId : null
  if (heldPayment === paymentId) return
  await recordDuplicateLicensePayment({
    orderDocId: persisted.orderId, razorpayOrderId, paymentId,
    creditedPaymentId: typeof heldPayment === 'string' ? heldPayment : null, amountPaise,
    eventId: persisted.eventId, organizerUid: persisted.organizerUid, detectedBy: via,
  })
}

/**
 * Phase 2 (P2-3) — a captured licence payment whose amount or currency disagrees with its order: never
 * applied; recorded as a durable review hold keyed by the PAYMENT (status 'review'), with the suspicious
 * flag written once. The order is not touched. Throws on a write failure (⇒ 'retry').
 */
async function holdMismatchedLicensePaymentVia(
  via: LicenceRecoveryVia,
  persisted: { orderId: string; eventId: string; organizerUid: string; purpose?: unknown },
  razorpayOrderId: string, paymentId: string, paymentAmount: number | undefined, paymentCurrency: string | undefined, expected: number,
): Promise<void> {
  await recordLicensePaymentReview({
    orderDocId: persisted.orderId, razorpayOrderId, paymentId,
    amountPaise: typeof paymentAmount === 'number' && Number.isFinite(paymentAmount) ? paymentAmount : 0,
    currency: paymentCurrency ?? 'unknown', expectedAmountPaise: expected, expectedCurrency: 'INR',
    purpose: String(persisted.purpose ?? 'activation'), eventId: persisted.eventId, organizerUid: persisted.organizerUid,
    reason: paymentCurrency !== 'INR' ? 'currency_mismatch' : 'amount_mismatch', detectedBy: via,
  })
}

export async function recoverLicensePaymentCaptured(
  orderId:         string,
  paymentId:       string,
  paymentAmount:   number | undefined,
  paymentCurrency: string | undefined,
  via:             LicenceRecoveryVia = 'webhook',
): Promise<LicenseRecovery> {
  // Every record below names who found the payment; the helpers' call sites are unchanged.
  const holdUnfulfillableLicence = (...a: DropFirst<Parameters<typeof holdUnfulfillableLicenceVia>>) => holdUnfulfillableLicenceVia(via, ...a)
  const holdMismatchedLicensePayment = (...a: DropFirst<Parameters<typeof holdMismatchedLicensePaymentVia>>) => holdMismatchedLicensePaymentVia(via, ...a)
  try {
    const snap = await adminDb.collection(LICENSE_ORDERS_COLLECTION)
      .withConverter(licenseOrderConverter)
      .where('razorpayOrderId', '==', orderId)
      .limit(1)
      .get()
    if (snap.empty) return 'not_license'    // not a license order — caller ignores
    const persisted = snap.docs[0].data()

    // RD-PRINT-BILL-P4 · an ID-badge purchase order is settled ONLY by its own shared settlement
    // (activate once, or a durable hold — duplicates, superseded and expired orders included). Any
    // throw lands in the catch below ⇒ 'retry' ⇒ non-2xx, so Razorpay redelivers.
    if (persisted.purpose === 'print_badges') {
      const settled = await settleBadgePayment({
        orderId: persisted.orderId, razorpayOrderId: orderId, paymentId,
        amountPaise: paymentAmount, currency: paymentCurrency, via,
      })
      console.log(`[licence-recovery:${via}] badge purchase settled via recovery:`, { orderId, paymentId, result: settled.kind })
      return 'handled'
    }

    if (persisted.status === 'paid') {
      // RD-CE-FIX M4 — the SAME payment again is a replay: idempotent ack. A DIFFERENT captured payment
      // on an order that is already paid is real money that nothing would otherwise record: it is held
      // for Super Admin review (no second entitlement, nothing revoked, no automatic refund).
      const credited = (persisted as { razorpayPaymentId?: string | null }).razorpayPaymentId ?? null
      // A PAID order keeps the final charged amount in amountPaise (licensing is Razorpay-only, full amount).
      const expected = Math.max(0, persisted.razorpayAmountPaise ?? (persisted as { amountPaise?: number }).amountPaise ?? 0)
      if (paymentId && paymentId !== credited && paymentCurrency === 'INR' && expected > 0 && paymentAmount === expected) {
        const dup = await recordDuplicateLicensePayment({
          orderDocId: persisted.orderId, razorpayOrderId: orderId, paymentId, creditedPaymentId: credited,
          amountPaise: expected, eventId: persisted.eventId, organizerUid: persisted.organizerUid, detectedBy: via,
        })
        console.warn(`[licence-recovery:${via}] SECOND payment on an already-paid licence order — HELD for review:`, { orderId, paymentId, credited, created: dup.created })
      }
      return 'handled'   // already activated — never activated twice
    }

    // RD-F2 — a payment CAPTURED on an order that was already SUPERSEDED (e.g. a late UPI approval).
    // Never applied (F1); the money is recorded as the same idempotent manual-refund hold the confirm
    // routes use, so it is not lost if the organizer never comes back to confirm. Add-on and
    // capacity-change orders keep their Razorpay order id when superseded, so they are found here.
    if (isSupersededUnheld(persisted as never, `license_hold_${persisted.orderId}`)) {
      const heldAmount = Math.max(0, persisted.razorpayAmountPaise ?? 0)
      if (paymentCurrency !== 'INR' || paymentAmount !== heldAmount || heldAmount <= 0) {
        captureFinancialError('superseded_amount_mismatch', { scope: 'razorpay.superseded_mismatch', orderId, expected: heldAmount, got: paymentAmount, currency: paymentCurrency })
        await holdMismatchedLicensePayment(persisted, orderId, paymentId, paymentAmount, paymentCurrency, heldAmount)
        return 'handled'
      }
      const held = await holdSupersededPayment({
        orderDocId: persisted.orderId, razorpayOrderId: orderId, paymentId, amountPaise: heldAmount,
        eventId: persisted.eventId, organizerUid: persisted.organizerUid,
        source: isCapacityChangePurpose(persisted.purpose) ? 'license_capacity' : 'license', detectedBy: via,
      })
      // F-05b follow-up — the order changed under the hold transaction (nothing was written): never acknowledged
      // unrecorded. 'retry' ⇒ 500 ⇒ Razorpay redelivers, and the redelivery decides on the order's new state.
      if (held.skipped) {
        console.warn(`[licence-recovery:${via}] superseded-order hold skipped (the order changed) — retrying:`, { orderId, paymentId, eventId: persisted.eventId })
        return 'retry'
      }
      console.warn(`[licence-recovery:${via}] payment captured on a SUPERSEDED licence order — HELD for review:`, { orderId, paymentId, eventId: persisted.eventId, created: held.created, duplicate: held.duplicate === true })
      return 'handled'
    }
    // RD-F3 — a capacity order ALREADY made terminal as stale (F1 marks it inside the apply transaction)
    // whose hold write failed on an earlier delivery: this retry completes the hold. Same deterministic
    // hold, re-checked in its transaction (still stale, same Razorpay order + amount, no other hold).
    // RD-L6 D3 — the same for an order made terminal because its event is no longer live.
    if (await completeRefusedCapacityHold(persisted, orderId, paymentId, paymentAmount, paymentCurrency)) return 'handled'
    // RD-SA-COMMERCE-P1 — an add-on refused for an inactive licence: complete THE same deterministic hold if
    // an earlier delivery's write failed (re-checked in its transaction); a different payment on an order
    // already held is recorded as a duplicate. Never granted.
    if (persisted.purpose === 'addon' && persisted.status === 'failed'
        && (persisted as { failReason?: unknown }).failReason === ADDON_LICENCE_INACTIVE) {
      const amount = Math.max(0, persisted.razorpayAmountPaise ?? 0)
      if (paymentCurrency === 'INR' && paymentAmount === amount && amount > 0) {
        await holdLicenceInactiveAddon({ orderId: persisted.orderId, razorpayOrderId: orderId, paymentId, amountPaise: amount, eventId: persisted.eventId, organizerUid: persisted.organizerUid, detectedBy: 'webhook' })
        console.warn(`[licence-recovery:${via}] add-on licence-inactive hold completed on retry:`, { orderId, eventId: persisted.eventId })
      }
      return 'handled'
    }
    // Financial remediation Phase 2 (P2-3) — a DIFFERENT captured payment on an order that is already held
    // is real money nothing else would record: held, keyed by the payment. The same payment is a replay.
    const further = await holdFurtherPaymentOnHeldOrder({
      order: persisted as never, razorpayOrderId: orderId, paymentId, amountPaise: paymentAmount, currency: paymentCurrency,
      gatewayStatus: 'captured', source: via,
    })
    if (further) { logSettlement('held order', orderId, paymentId, persisted.eventId, further); return 'handled' }
    // Phase 2 — refunded / refunding / expired / failed-without-hold: the order's own payment again is a
    // no-op; any OTHER captured payment is a payment-keyed review hold (was: acknowledged, unrecorded).
    const unpayable = await holdPaymentOnUnpayableOrder({
      order: persisted as never, razorpayOrderId: orderId, paymentId, amountPaise: paymentAmount, currency: paymentCurrency,
      gatewayStatus: 'captured', source: via,
    })
    if (unpayable) { logSettlement('terminal order', orderId, paymentId, persisted.eventId, unpayable); return 'handled' }

    const razorpayAmountPaise = Math.max(0, persisted.razorpayAmountPaise ?? 0)

    // ══ RD-CAPACITY-01 · a CAPACITY CHANGE is settled by its own transaction ═══════
    //
    // This lookup is by Razorpay order id across the whole collection, so it also finds
    // capacity-change orders. They must NOT go through activateLicenseOrder: that function
    // settles the event's single activation order at `lic_<eventId>`, so a capacity payment
    // routed into it would be written onto the WRONG document — and, because that document
    // is already `paid`, silently swallowed as an idempotent replay. The organizer would be
    // charged and get no capacity. Dispatching on the stored purpose is what prevents it.
    if (isCapacityChangePurpose(persisted.purpose)) {
      // Financial remediation Phase 2 — the shared settlement (lib/licensing/serviceOrderSettlement):
      // applied / already applied / durably held; a transient failure THROWS ⇒ catch below ⇒ 'retry'.
      const capacity = await settleCapturedCapacityPayment({
        order: persisted as never, razorpayOrderId: orderId, paymentId, amountPaise: paymentAmount, currency: paymentCurrency,
        gatewayStatus: 'captured', source: via,
      })
      // Wallet-02 — purchase notifications, once per order (claim-deduplicated; never throws).
      if (capacity.kind === 'applied' || capacity.kind === 'already_applied') scheduleServicePurchaseNotification(persisted.orderId)
      logSettlement('capacity change', orderId, paymentId, persisted.eventId, capacity)
      return 'handled'
    }

    // RD-EVENT-COMMERCE-02 · a pre-publish ADD-ON order is settled by its own shared
    // transaction — never by activateLicenseOrder, which only settles `lic_<draftId>`.
    if (persisted.purpose === 'addon') {
      const addon = await settleCapturedAddonPayment({
        order: persisted as never, razorpayOrderId: orderId, paymentId, amountPaise: paymentAmount, currency: paymentCurrency,
        gatewayStatus: 'captured', source: via,
      })
      if (addon.kind === 'applied' || addon.kind === 'already_applied') scheduleServicePurchaseNotification(persisted.orderId)   // Wallet-02 — purchase notifications, once per order (claim-deduplicated; never throws).
      logSettlement('add-on', orderId, paymentId, persisted.eventId, addon)
      return 'handled'
    }

    // Defense-in-depth: the captured amount/currency must match the persisted order
    // Razorpay amount (same guard as the confirm route). On mismatch, flag + ack (never activate).
    if (paymentCurrency !== 'INR' || paymentAmount !== razorpayAmountPaise) {
      captureFinancialError('license_amount_mismatch', { scope: 'razorpay.license_mismatch', orderId, expected: razorpayAmountPaise, got: paymentAmount, currency: paymentCurrency })
      // Phase 2 — the payment is also a durable review hold now (keyed by the payment; the order is untouched).
      await holdMismatchedLicensePayment(persisted, orderId, paymentId, paymentAmount, paymentCurrency, razorpayAmountPaise)
      return 'handled'
    }

    // `persisted` is a stored license ORDER (no version field, current-version artifact) →
    // resolve its tier against CURRENT_LICENSE_VERSION. Identical at version 1.
    const def = await getEffectiveDefinitionForVersion(persisted.tier, CURRENT_LICENSE_VERSION)
    if (!def) {
      // A permanent configuration problem, not a transient one: a retry cannot fix it. P2-3 — the captured
      // payment is now HELD (order failed + failedRefunds/license_hold_{orderId}) and acknowledged; a hold
      // write failure throws ⇒ 'retry'. Never activated against a guessed tier.
      captureFinancialError('license_unresolved_tier', { scope: 'razorpay.license_unresolved_tier', orderId, paymentId })
      console.error(`[webhook] license activation: unresolved tier ${String(persisted.tier)}`)
      await holdUnfulfillableLicence(persisted, orderId, paymentId, razorpayAmountPaise, 'license_unresolved_tier', `tier:${String(persisted.tier)}`)
      return 'handled'
    }

    // RD-CAPACITY-01 · a capacity-priced order is priced by its OWN immutable snapshot, not
    // by a tier. Without this the backstop would settle a captured capacity payment against
    // the free tier's zero price and record a zero activation for real money. The snapshot
    // travels on the order precisely so this recovery path needs no quote, no configuration
    // read, and no second pricing implementation.
    const capacityCharge = persisted.commercialModel === 'capacity' ? persisted.capacityChange ?? null : null
    let activation: Awaited<ReturnType<typeof activateLicenseOrder>>
    try {
      activation = await activateLicenseOrder({
        eventId:           persisted.eventId,
        uid:               persisted.organizerUid,
        tier:              persisted.tier,
        licenseName:       capacityCharge ? 'Event activation' : def.name,
        basePricePaise:    orderListPricePaise(persisted, def.licensePricePaise),
        persisted,
        razorpayOrderId:   orderId,
        razorpayPaymentId: paymentId,
        detectedBy:        via,
        ...(capacityCharge ? { capacitySnapshot: capacityCharge } : {}),
      })
    } catch (err) {
      // Financial remediation Phase 2 (S-D6, licence path) — the activation's bundled service lines can
      // never be applied (txnApplyServiceItems aborted the transaction: nothing was written). A retry
      // fails the same way forever, so the captured payment is HELD and acknowledged. Any other error
      // is transient: rethrown ⇒ catch below ⇒ 'retry'.
      const code = permanentApplyError(err)
      if (!code) throw err
      captureFinancialError(`license_${code.toLowerCase()}`, { scope: 'razorpay.license_service_unapplicable', orderId, paymentId })
      await holdUnfulfillableLicence(persisted, orderId, paymentId, razorpayAmountPaise, 'license_service_unapplicable', code.toLowerCase())
      console.warn(`[licence-recovery:${via}] license recovery — service lines can never be applied, payment HELD for review:`, { orderId, eventId: persisted.eventId, code })
      return 'handled'
    }
    // F-04 — the event was already submitted (or deleted): nothing applied; the order was failed and THE hold written
    // in the activation transaction. This payment ⇒ that hold; a different payment ⇒ its duplicate hold. A failed
    // write throws ⇒ 'retry' (a redelivery is answered by holdFurtherPaymentOnHeldOrder above).
    if (activation.kind === 'lifecycle_held') {
      const failReason = activation.heldFailReason ?? 'activation_after_submission'
      const held = await resolveOrderHoldPayment({
        orderId: persisted.orderId, razorpayOrderId: orderId, paymentId, amountPaise: razorpayAmountPaise,
        eventId: persisted.eventId, organizerUid: persisted.organizerUid, detectedBy: via,
        failReason, reason: LIFECYCLE_HOLD_REASON[failReason], purpose: 'purchase',
      })
      captureFinancialError('license_activation_lifecycle_held', { scope: 'razorpay.license_lifecycle_held', orderId, paymentId, failReason })
      console.warn(`[licence-recovery:${via}] license activation after submission/deletion — payment HELD for review:`, { orderId, eventId: persisted.eventId, failReason, holdId: held.holdId, duplicate: held.duplicate })
      return 'handled'
    }
    if (activation.kind === 'superseded') {
      // RD-M4 D1 — the activation order was replaced between the lookup above and the activation
      // transaction. Nothing was written. Retry (F3): the redelivery's lookup by Razorpay order id finds
      // only the F2A archive now, and the superseded-payment hold runs there.
      console.warn(`[licence-recovery:${via}] license recovery raced an order replacement — retrying:`, { orderId, eventId: persisted.eventId })
      return 'retry'
    }
    if (activation.kind === 'photo_capacity_exceeded') {
      await holdPhotoCapacityExceeded({ eventId: persisted.eventId, orderId, paymentId, amountPaise: razorpayAmountPaise }, { rethrow: true })
      console.warn(`[licence-recovery:${via}] license recovery — would exceed the 3,000-photo maximum, payment HELD for review:`, { orderId, eventId: persisted.eventId })
      return 'handled'
    }
    if (activation.kind === 'coupon_exhausted') {
      await holdExhaustedCouponRemainder({ eventId: persisted.eventId, orderId, paymentId, remainderPaise: razorpayAmountPaise, persisted, couponRefusal: activation.couponRefusal }, { rethrow: true })   // RD-F3 · LIC-4 reason
      console.warn(`[licence-recovery:${via}] license recovery — coupon exhausted, payment HELD for a manual refund decision:`, { orderId, eventId: persisted.eventId })
      return 'handled'
    }
    if (activation.kind === 'underpaid') {
      // RD-LICENSE-PAYMENT-01 · a pre-change order whose Razorpay amount was only part of the
      // price (the rest was planned from the communication wallet). It is never activated at
      // a discount and never topped up from a wallet — left `created` for manual review.
      captureFinancialError('license_underpaid_order', { scope: 'razorpay.license_underpaid', orderId, paymentId, amount: razorpayAmountPaise })
      // P2-3 — now durably HELD (was: left `created` with an alert only). A hold write failure ⇒ 'retry'.
      await holdUnfulfillableLicence(persisted, orderId, paymentId, razorpayAmountPaise, 'order_underpaid', 'razorpay_amount_below_price')
      console.warn(`[licence-recovery:${via}] license recovery — order does not cover its full price, payment HELD for review:`, { orderId, eventId: persisted.eventId })
      return 'handled'
    }
    // F-05 — the activation answered 'already' (paid — by THIS payment, or by another one that won a race) or 'ineligible'
    // (the order changed after the reads above, or a created order carries a hold). Never acknowledged unrecorded: unless
    // the order is paid by THIS payment, it is recorded on the order's CURRENT state — its hold, its own payment-keyed
    // duplicate, or a payment-keyed review (manualRefundHold.recordSkippedSupersededPayment); unknowable ⇒ 'retry'.
    if (activation.kind === 'already' || activation.kind === 'ineligible') {
      const latest = (await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(persisted.orderId).get()).data() as { status?: unknown; razorpayPaymentId?: unknown } | undefined
      if (!(latest?.status === 'paid' && latest.razorpayPaymentId === paymentId)) {
        const recorded = await recordSkippedSupersededPayment({
          orderDocId: persisted.orderId, razorpayOrderId: orderId, paymentId, amountPaise: razorpayAmountPaise,
          currency: paymentCurrency ?? 'unknown', eventId: persisted.eventId, organizerUid: persisted.organizerUid,
          source: 'license', detectedBy: via,
        })
        if ('retry' in recorded) return 'retry'
        console.warn('[licence-recovery] captured payment the activation refused — recorded for review:', { orderId, paymentId, via, kind: activation.kind, record: recorded.holdId, created: recorded.created })
        return 'handled'
      }
    }
    // Wallet-02 — purchase notifications, once per order (claim-deduplicated; never throws).
    scheduleServicePurchaseNotification(persisted.orderId)
    console.log(`[licence-recovery:${via}] license activated via recovery:`, { orderId, paymentId, eventId: persisted.eventId, result: activation.kind })
    return 'handled'
  } catch (err) {
    // RD-F3 — a GENUINE processing failure (Firestore / transaction error, a hold write that failed…).
    // It used to be returned as "not a licence order" and acknowledged with 200, so Razorpay never
    // retried and the captured payment stayed unsettled (no licensing sweep exists). The caller now
    // answers non-2xx; every step above is idempotent, so the retry completes the work exactly once.
    captureFinancialError(err, { scope: 'razorpay.license_recovery', orderId, paymentId })
    return 'retry'
  }
}

/**
 * F-05 — a captured payment on a licence order whose DOCUMENT identity cannot be trusted (the sweep found it under a
 * document that is neither `lic_<eventId>` nor that order's superseded archive). Never settled: a payment-keyed review
 * ('order_mismatch', idempotent per payment). Throws on a write failure.
 */
export async function reviewUntrustedLicenceOrderPayment(input: {
  orderDocId: string; razorpayOrderId: string; paymentId: string; amountPaise: number; currency: string
  expectedAmountPaise: number | null; eventId: string | null; organizerUid: string | null
}): Promise<{ holdId: string; created: boolean }> {
  const r = await recordLicensePaymentReview({
    orderDocId: input.orderDocId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    amountPaise: input.amountPaise, currency: input.currency, expectedAmountPaise: input.expectedAmountPaise, expectedCurrency: 'INR',
    purpose: 'purchase', eventId: input.eventId, organizerUid: input.organizerUid, reason: 'order_mismatch', detectedBy: 'sweep',
  })
  return { holdId: r.holdId, created: r.created }
}
