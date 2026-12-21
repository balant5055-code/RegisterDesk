// RD-EVENT-COMMERCE-02 · What a DRAFT has paid for, and pre-publish add-on orders. Server-only.
//
// ═══ COVERAGE ════════════════════════════════════════════════════════════════
// A draft's paid coverage is read ONLY from server-written records:
//   capacity  = the capacity on its PAID activation order (`lic_<draftId>`), raised by any
//               PAID add-on order (`add_<draftId>_<n>`) that bought more
//   services  = the event's service-allowance ledger (`eventServiceAllowances/<draftId>`)
// Nothing here reads the draft's own selection: a draft is client-writable, so it can only ever
// be the thing being CHECKED, never the thing that proves payment.
//
// ═══ ADD-ON ORDERS ═══════════════════════════════════════════════════════════
// `lic_<draftId>` is a singleton (the activation). An organizer who raises capacity or service
// quantities AFTER paying it — still before publishing — buys the DIFFERENCE through an add-on
// order. Capacity is priced as an INCREASE from the paid capacity under the terms frozen on the
// activation order (so a later rate change cannot reprice an activated draft); service units are
// priced from the current catalog. At most ONE add-on order is payable at a time
// (`pendingAddonOrderId` on the ledger); a changed selection supersedes an unpaid one, and a
// pending one that already has a captured payment is never superseded.

import { randomUUID } from 'node:crypto'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb }  from '@/lib/firebase/admin'
import { razorpay } from '@/lib/razorpay/client'
import {
  EVENT_LICENSES_COLLECTION, LICENSE_ORDERS_COLLECTION, LICENSE_HISTORY_COLLECTION, licenseOrderConverter, licenseHistoryConverter,
  type LicenseOrderDoc, type LicenseHistoryDoc,
} from './schema'
import {
  SERVICE_KINDS, sumServiceItems, isConsistentServiceItem, withMediaBaseCap,
  type ServiceSelection, type ServiceAllowancesConfig,
} from './serviceAllowances'
import { servicesBought, txnOpenCapacityOrderSelling } from './openServiceOrders'
import { ledgerRef, txnApplyServiceItems, viewOf, type ServiceLedgerDoc } from './serviceAllowanceLedger'
import { checkPhotoPurchase, mediaUnitsIn, paidPhotoCapacity } from './photoCapacity'
import { quoteAddon, readDraftCoverage, type DraftCoverage } from './draftCoverage'
import { licenceRegistrationBlock } from './licenceRegistrationBlock'
import { isReviewClosed } from '@/lib/events/lifecycleStateMachine'
import { isPurchaseEligibleLifecycle } from './capacityChange'
import { isCertificatePurchaseLifecycle, isCertificatesOnlyOrder } from './certificatePurchaseRules'
import { isLicenceCheckoutReusable } from './licenceOrderExpiry'
import { readDraftCommerceStage, DRAFT_ALREADY_SUBMITTED_MESSAGE } from './draftSubmission'
import { recordManualRefundHold, recordDuplicateLicensePayment, manualRefundHoldDoc } from './manualRefundHold'
export { readDraftCoverage, quoteAddon, type DraftCoverage } from './draftCoverage'
import type { AnyEventLicenseTier } from './eventLicense'
import { txnAssertNotRefundedBeforeSettlement } from './refundBeforeSettlement'
import { resolveCombinedCoupon } from './coupons/couponQuote'
import { buildPricedOrderFields, isPricedOrder, verifyPricedOrder } from './coupons/pricedOrder'
import {
  txnReadCouponRedemption, decideCombinedRedemption, txnWriteCouponRedemption, type CouponRedemptionRead, type RedemptionDecision,
} from './coupons/redemption'
import type { CouponSettlementRefusal } from './couponSettlement'

const now = () => FieldValue.serverTimestamp() as unknown as FirebaseFirestore.Timestamp

// ─── Add-on order lifecycle ───────────────────────────────────────────────────

const sameSelection = (a: LicenseOrderDoc['selection'] | undefined, capacity: number, services: ServiceSelection) =>
  !!a && a.capacity === capacity && SERVICE_KINDS.every(k => (a.services?.[k] ?? 0) === (services[k] ?? 0))

/** CERT-P1 — how long one request may hold the right to open an add-on checkout (a crashed one frees it). */
const ADDON_CLAIM_MS = 60_000
/** How long a request that lost that race waits for the winner's checkout before answering "processing". */
const ADDON_WAIT_ATTEMPTS = 12
const ADDON_WAIT_MS = 250

const sameUnits = (a: ServiceSelection, b: ServiceSelection) => SERVICE_KINDS.every(k => (a[k] ?? 0) === (b[k] ?? 0))

/** The workspace's live events for a draft (events/{slug}.draftId is written by publish only). */
const liveEventsForDraft = (draftId: string) => adminDb.collection('events').where('draftId', '==', draftId)

async function addonLicenceBlocked(draftId: string, organizerUid: string): Promise<boolean> {
  const live = (await liveEventsForDraft(draftId).get()).docs.filter(d => d.get('uid') === organizerUid)
  if (!live.length) return false
  const lics = await adminDb.getAll(...live.map(d => adminDb.collection(EVENT_LICENSES_COLLECTION).doc(d.id)))
  return lics.some(l => licenceRegistrationBlock(l.exists ? l.data() : undefined))
}

const ADDON_DRAFT_SUBMITTED = { kind: 'error', message: DRAFT_ALREADY_SUBMITTED_MESSAGE, submitted: true } as const

export type AddonPurchaseResult =
  | { kind: 'covered' }
  | { kind: 'checkout'; orderId: string; razorpayOrderId: string; amountPaise: number; reused: boolean; order: LicenseOrderDoc }
  /** RD-COUPON-COMBINED — a ₹0 combined-coupon add-on (allowFreeOrder): no Razorpay order; settled by confirm. */
  | { kind: 'free'; orderId: string; order: LicenseOrderDoc }
  /** CERT-P1 — `reason: 'unknown'`: Razorpay gave no trustworthy answer about the earlier payment. Nothing was created. */
  | { kind: 'processing'; reason?: 'in_progress' | 'unknown' }
  /** CERT-P1 — an earlier payment was found captured: its units were added just now ('applied'), or it was held for
   *  review ('held'). Nothing was created; the caller's figures are out of date. */
  | { kind: 'earlier_payment'; outcome: 'applied' | 'held' }
  /** RD-COUPON-COMBINED — the page showed a different total than the server now computes. Nothing was created. */
  | { kind: 'stale'; totalPaise: number }
  /** F-04 — `submitted`: a `draftOnly` caller's draft was submitted (or deleted); no order was created or reused.
   *  RD-COUPON-COMBINED — `couponFailure`: the coupon cannot be applied (organizer-facing message). */
  | { kind: 'error'; message: string; submitted?: true; couponFailure?: string; retryable?: boolean }

/**
 * Creates (or reuses) the single payable add-on order for a draft whose activation is PAID.
 * The caller has validated ownership, the capacity and every service quantity.
 */
export async function purchaseAddon(args: {
  draftId: string; organizerUid: string; tier: AnyEventLicenseTier
  capacity: number; services: ServiceSelection; catalog: ServiceAllowancesConfig
  coverage: DraftCoverage
  /** 2026-10-02 — the event's base photo limit now, recorded on any media line (withMediaBaseCap). */
  mediaBaseCap?: number | null
  /**
   * F-04 — the DRAFT purchase route (/api/licensing/purchase): only a never-submitted draft may open or reuse an
   * add-on here, re-checked inside the slot transaction (draftSubmission.ts). The event-dashboard route
   * (/api/licensing/published/purchase) applies its own lifecycle rule and does not pass this — unchanged.
   */
  draftOnly?: boolean
  /** CERT-P1 — the live event's slug: its open capacity order may already be selling the same service. */
  liveSlug?: string | null
  /** RD-COUPON-COMBINED — an optional licence coupon code (only a COMBINED coupon can apply to an add-on). */
  couponCode?: unknown
  /** The draft's event type (coupon event-type restriction). */
  eventType?: string | null
  /** RD-COUPON-COMBINED — the total the page displayed; a different server total is refused (`stale`). Optional. */
  expectedTotalPaise?: unknown
}): Promise<AddonPurchaseResult> {
  const r = await purchaseAddonOnce(args)
  // CERT-P1 — a DRAFT asks for totals, not for more: when the earlier payment already pays for everything asked, the
  // answer is "covered" and publishing continues. Otherwise the organizer reviews the new total first — a click that
  // applies an earlier payment never opens another one.
  if (r.kind !== 'earlier_payment' || r.outcome !== 'applied' || !args.draftOnly) return r
  const left = quoteAddon({ coverage: await readDraftCoverage(args.draftId, args.organizerUid), capacity: args.capacity, services: args.services, catalog: args.catalog })
  return left.ok && left.totalPaise <= 0 ? { kind: 'covered' } : r
}

async function purchaseAddonOnce(args: Parameters<typeof purchaseAddon>[0]): Promise<AddonPurchaseResult> {
  const { draftId, organizerUid, capacity, services, coverage } = args
  const quote = quoteAddon({ coverage, capacity, services, catalog: args.catalog })
  if (!quote.ok) return { kind: 'error', message: quote.message }
  if (quote.totalPaise <= 0) return { kind: 'covered' }
  const lineItems = withMediaBaseCap(quote.serviceItems, args.mediaBaseCap ?? null)

  // ── RD-COUPON-COMBINED · price the add-on with the ONE engine when a combined coupon is given ────────
  const coupon = await resolveCombinedCoupon({
    rawCode: args.couponCode, organizerUid, eventType: args.eventType ?? null, capacity: quote.capacityCharge, items: lineItems, nowMs: Date.now(),
  })
  if (coupon.kind === 'legacy') {
    return { kind: 'error', couponFailure: 'scope_not_applicable', message: 'This coupon applies only to the registration-capacity activation fee of a new event.' }
  }
  if (coupon.kind === 'refused') return { kind: 'error', couponFailure: coupon.failure, message: coupon.message, retryable: coupon.retryable }
  const v2Fields = coupon.kind === 'priced'
    ? buildPricedOrderFields({ lines: coupon.lines, totals: coupon.totals, application: coupon.application })
    : null
  const payablePaise = v2Fields ? v2Fields.amountPaise : quote.totalPaise
  if (args.expectedTotalPaise !== undefined && args.expectedTotalPaise !== null && args.expectedTotalPaise !== payablePaise) {
    return { kind: 'stale', totalPaise: payablePaise }
  }
  // F-04 — before any reuse or Razorpay order (the slot transaction below re-checks it authoritatively).
  if (args.draftOnly && (await readDraftCommerceStage(draftId, organizerUid)).stage !== 'never_submitted') return ADDON_DRAFT_SUBMITTED
  // RD-SA-COMMERCE-P1 — never open a checkout for a published event whose licence is inactive
  // (settlement re-checks in its transaction and holds any payment that still arrives).
  if (await addonLicenceBlocked(draftId, organizerUid)) {
    return { kind: 'error', message: "This event's licence is not active (suspended, cancelled or refunded), so nothing can be bought for it. Contact RegisterDesk support." }
  }

  // RD-PHOTO-01 — the photo units this order adds may never take the event above 3,000. Checked
  // against the ledger here (before any Razorpay order exists) and again in the pointer
  // transaction below and at settlement (activateAddonOrder).
  const mediaAdding = mediaUnitsIn(quote.serviceItems)
  const photoFits = (l: ServiceLedgerDoc | undefined) =>
    mediaAdding === 0 || checkPhotoPurchase(paidPhotoCapacity(l?.organizerUid === organizerUid ? l.media : undefined), mediaAdding)
  if (mediaAdding > 0) {
    const pre = await ledgerRef(draftId).get()
    const fits = photoFits(pre.exists ? pre.data() as ServiceLedgerDoc : undefined)
    if (fits !== true && !fits.ok) return { kind: 'error', message: fits.message }
  }

  // OP-A3 · LIC-8 — an open checkout is reused only inside its 30-minute window; an older one is superseded below like a
  // changed selection. RD-COUPON-COMBINED — and only for the same coupon and pricing version (never re-priced).
  const reuseOf = (o: LicenseOrderDoc | null): Extract<AddonPurchaseResult, { kind: 'checkout' }> | null =>
    o?.razorpayOrderId && sameSelection(o.selection, capacity, services) && o.amountPaise === payablePaise
      && (o.couponCode ?? null) === (v2Fields ? v2Fields.couponCode : null) && isPricedOrder(o) === (v2Fields !== null)
      && isLicenceCheckoutReusable(o.createdAt, Date.now())
      ? { kind: 'checkout', orderId: o.orderId, razorpayOrderId: o.razorpayOrderId, amountPaise: o.amountPaise, reused: true, order: o }
      : null

  const pending = coverage.pendingAddon
  if (pending?.razorpayOrderId) {
    // CERT-P1 — the earlier payment is checked FIRST, whatever is being asked for now. A captured one is settled here (its
    // browser never told us); one still in progress, or one Razorpay cannot answer for, stops a new payment. (Loaded here,
    // not at module load: that module settles through this one.)
    const earlier = await (await import('./pendingServicePayment')).resolvePendingServicePayment(pending.orderId)
    if (earlier.state === 'in_progress' || earlier.state === 'unknown') return { kind: 'processing', reason: earlier.state }
    if (earlier.state === 'applied' || earlier.state === 'held') return { kind: 'earlier_payment', outcome: earlier.state }
    const reuse = earlier.reusable ? reuseOf(pending) : null
    if (reuse) return reuse
    // Nothing was paid on it: supersede the unpaid order.
    // RD-M4 D3 — supersede ONLY if the add-on is still exactly what was checked (re-read in a
    // transaction: `created`, unheld, same Razorpay order). One settled meanwhile (now `paid`, its units
    // already in the ledger) is never flipped to "superseded".
    const pendingRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(pending.orderId)
    const superseded = await adminDb.runTransaction(async txn => {
      const cur = await txn.get(pendingRef)
      const c = cur.exists ? cur.data() as Record<string, unknown> : undefined
      if (!c || c.status !== 'created' || c.manualRefundHoldId != null || c.razorpayOrderId !== pending.razorpayOrderId) return false
      txn.set(pendingRef, { status: 'failed', failReason: 'superseded', updatedAt: now() }, { merge: true })
      return true
    })
    if (!superseded) return { kind: 'processing' }
  }

  // CERT-P1 — ONE request at a time may open a checkout. The claim is taken before Razorpay is called, so concurrent clicks
  // never create two payable orders; the loser waits briefly and is given the winner's checkout when it is the same purchase.
  // The purchased units are compared in the same transaction: a payment that settled since the coverage was read (webhook,
  // sweep, another tab) means this request was priced on old figures, and nothing is sold on them.
  const claimId = randomUUID()
  const buying = servicesBought(quote.serviceItems)
  /** The other kind of order (a capacity change carrying the same service), read in the caller's transaction. */
  const capacityOrderSelling = async (txn: FirebaseFirestore.Transaction) => {
    if (!args.liveSlug || !buying.length) return false
    const lic = await txn.get(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(args.liveSlug))
    return (await txnOpenCapacityOrderSelling(txn, lic.data(), args.liveSlug, organizerUid, buying)) !== null
  }
  const claimed = await adminDb.runTransaction<'ok' | 'busy' | 'changed' | 'submitted' | 'other_order'>(async txn => {
    const l = await txn.get(ledgerRef(draftId))
    const ld = l.exists ? l.data() as ServiceLedgerDoc : undefined
    if (args.draftOnly && (await readDraftCommerceStage(draftId, organizerUid, txn)).stage !== 'never_submitted') return 'submitted'
    if (ld?.organizerUid === organizerUid && !sameUnits(viewOf(ld).purchased, coverage.purchased)) return 'changed'
    if (ld?.addonCheckoutClaim && ld.addonCheckoutClaim.expiresAtMs > Date.now()) return 'busy'
    const current = ld?.pendingAddonOrderId ?? null
    if (current && current !== (pending?.orderId ?? null)) {
      // Another order took the slot. One that is no longer payable (superseded before its replacement was written) frees it.
      const cur = await txn.get(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(current))
      if (cur.exists && cur.get('status') === 'created') return 'busy'
    }
    if (await capacityOrderSelling(txn)) return 'other_order'
    txn.set(ledgerRef(draftId), {
      draftId, organizerUid, addonCheckoutClaim: { id: claimId, expiresAtMs: Date.now() + ADDON_CLAIM_MS, services: buying }, updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    return 'ok'
  })
  if (claimed === 'submitted') return ADDON_DRAFT_SUBMITTED
  if (claimed === 'changed') return { kind: 'earlier_payment', outcome: 'applied' }
  if (claimed === 'other_order') return { kind: 'processing', reason: 'in_progress' }
  if (claimed === 'busy') {
    for (let i = 0; i < ADDON_WAIT_ATTEMPTS; i++) {
      await new Promise(r => setTimeout(r, ADDON_WAIT_MS))
      const now = await readDraftCoverage(draftId, organizerUid)
      if (!sameUnits(now.purchased, coverage.purchased)) return { kind: 'earlier_payment', outcome: 'applied' }
      const reuse = reuseOf(now.pendingAddon)
      if (reuse) return reuse
    }
    return { kind: 'processing', reason: 'in_progress' }
  }
  const releaseClaim = () => adminDb.runTransaction(async txn => {
    const l = await txn.get(ledgerRef(draftId))
    if ((l.data() as ServiceLedgerDoc | undefined)?.addonCheckoutClaim?.id === claimId) txn.update(ledgerRef(draftId), { addonCheckoutClaim: null })
  }).catch(() => undefined)   // it expires by itself

  const orderId = `add_${draftId}_${Date.now().toString(36)}`
  // RD-COUPON-COMBINED — a ₹0 combined-coupon add-on has no Razorpay order (a ₹0 order is not payable).
  let razorpayOrderId: string | null = null
  if (payablePaise > 0) {
    try {
      const rz = await razorpay.orders.create({
        amount: payablePaise, currency: 'INR', receipt: orderId.slice(0, 40),
        notes: { kind: 'license', purpose: 'addon', eventId: draftId, organizerUid, orderId, ...(v2Fields ? { couponCode: v2Fields.couponCode ?? '', pricingVersion: 2 } : {}) },
      })
      razorpayOrderId = rz.id
    } catch {
      await releaseClaim()
      return { kind: 'error', message: 'Failed to create payment order' }
    }
  }
  const order: LicenseOrderDoc = {
    orderId, eventId: draftId, organizerUid, tier: args.tier, fromTier: null, purpose: 'addon',
    amountPaise: quote.totalPaise, currency: 'INR', status: 'created',
    razorpayOrderId, razorpayPaymentId: null, razorpayAmountPaise: quote.totalPaise,
    ...(quote.capacityCharge ? { commercialModel: 'capacity' as const, capacityChange: quote.capacityCharge } : {}),
    ...(quote.serviceItems.length ? { serviceItems: lineItems, servicesTotalPaise: sumServiceItems(quote.serviceItems) } : {}),
    selection: { capacity, services: { ...services } },
    // RD-COUPON-COMBINED — the version-2 record overrides the money fields with the engine's payable.
    ...(v2Fields ?? {}),
    createdAt: now(), updatedAt: now(), paidAt: null,
  }
  // The pointer and the order are written together; a racing request that already set a
  // different pointer wins, and this order is left unreferenced (unpayable through the UI).
  // CERT-P1 — and only while this request still holds the claim and the purchased units are the ones it was priced on.
  const lost = await adminDb.runTransaction<boolean | 'submitted' | 'changed'>(async txn => {
    const l = await txn.get(ledgerRef(draftId))
    // F-04 — the authoritative check, in the transaction that reserves the slot and writes the order.
    if (args.draftOnly && (await readDraftCommerceStage(draftId, organizerUid, txn)).stage !== 'never_submitted') return 'submitted'
    const ld = l.exists ? l.data() as ServiceLedgerDoc : undefined
    if (ld?.addonCheckoutClaim?.id !== claimId) return true
    if (!sameUnits(viewOf(ld).purchased, coverage.purchased)) return 'changed'
    if (await capacityOrderSelling(txn)) return true
    const current = ld.pendingAddonOrderId ?? null
    const fits = photoFits(l.exists ? l.data() as ServiceLedgerDoc : undefined)
    if (fits !== true && !fits.ok) return true
    // RD-COUPON-COMBINED — a pending FREE add-on (no Razorpay order, so nothing can ever be captured on it) that
    // this order replaces is closed here, atomically, so it can never be confirmed afterwards.
    if (current && pending && pending.orderId === current && !pending.razorpayOrderId) {
      const pRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(pending.orderId)
      const pSnap = await txn.get(pRef)
      if (pSnap.exists && pSnap.get('status') === 'created') txn.set(pRef, { status: 'failed', failReason: 'superseded', updatedAt: now() }, { merge: true })
    }
    txn.set(adminDb.collection(LICENSE_ORDERS_COLLECTION).withConverter(licenseOrderConverter).doc(orderId), order)
    txn.set(ledgerRef(draftId), { draftId, organizerUid, pendingAddonOrderId: orderId, addonCheckoutClaim: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    return false
  })
  if (lost) await releaseClaim()   // the Razorpay order just made was never handed out, so nobody can pay it
  if (lost === 'submitted') return ADDON_DRAFT_SUBMITTED
  if (lost === 'changed') return { kind: 'earlier_payment', outcome: 'applied' }
  if (lost) return { kind: 'processing' }
  if (!razorpayOrderId) return { kind: 'free', orderId, order }
  return { kind: 'checkout', orderId, razorpayOrderId, amountPaise: payablePaise, reused: false, order }
}

/**
 * RD-PHOTO-01 · 'over_capacity' — a captured add-on whose photo units would take the event above
 * 3,000 (a concurrent photo purchase settled first). Nothing is granted; the order is marked
 * superseded in the same transaction so the caller records the standard manual-refund hold.
 */
export type AddonActivationKind = 'ok' | 'already' | 'not_payable' | 'inconsistent' | 'over_capacity' | 'licence_inactive'
  | 'capacity_after_publish' | 'event_deleted'
  // RD-COUPON-COMBINED — the order's combined coupon can no longer be redeemed (D13 stops / limits). Nothing granted;
  // in the same transaction the order is failed (`coupon_exhausted`, `failDetail: coupon_<reason>`), the slot released
  // and — when money was captured — THE manual-refund hold created. A ₹0 free order is only failed (nothing to hold).
  | 'coupon_refused'

/** RD-COUPON-COMBINED — the failReason a refused combined coupon leaves on an add-on / capacity order. */
export const ORDER_COUPON_REFUSED = 'coupon_exhausted'

/**
 * F-03 · 'capacity_after_publish' — a CAPACITY add-on (priced against the draft's paid coverage) whose
 * payment arrived after the draft was published. Publish turned the draft's PAID coverage into
 * events/{slug}.totalCapacity and nothing reads that coverage afterwards, so marking the order paid
 * would report success while the live limit stayed unchanged. The live capacity changes only through
 * the capacity-change flow (cap_ orders: own live price, stale / lifecycle / sold-floor guards).
 * Refused in the settlement transaction itself: the order is failed with this reason, THE manual-refund
 * hold (failedRefunds/license_hold_{orderId}, reason 'addon_capacity_after_publish') is created and the
 * add-on slot is released — one atomic write, so order and hold can never disagree. Never refunded
 * automatically; a Super Admin refunds or resolves it from the Failed Refunds queue.
 */
export const ADDON_CAPACITY_AFTER_PUBLISH = 'capacity_after_publish'
export const ADDON_CAPACITY_AFTER_PUBLISH_HOLD_REASON = 'addon_capacity_after_publish' as const

/**
 * F-04 · 'event_deleted' — an add-on (capacity or services) whose payment was captured while its event is being
 * deleted (an `in_progress` eventDeletionGates/{slug} on the event bound to the draft) or after the deletion
 * completed (the draft and events/{slug} are gone; licenseOrders and the services ledger are RETAINED by deletion, so the
 * Razorpay order stays payable). Nothing can use the purchase: refused in the settlement transaction — order
 * failed, THE hold created (reason 'addon_event_deleted'), add-on slot released — atomically. Never refunded
 * automatically. Deletion itself is unchanged (F-01): it is never blocked by a pending order.
 */
export const ADDON_EVENT_DELETED = 'event_deleted'
export const ADDON_EVENT_DELETED_HOLD_REASON = 'addon_event_deleted' as const

/**
 * F-03 — the answer for a captured payment on an add-on refused as 'capacity_after_publish'. THE hold was
 * written by the refusing transaction: for THIS payment it is the answer; a different captured payment on
 * the same order is real money nothing else records — the payment-keyed duplicate hold. (A hold missing
 * for an order that names it is re-created, re-checked in its transaction.) Never granted, never refunded.
 */
export async function resolveCapacityAfterPublishHold(input: {
  orderId: string; razorpayOrderId: string; paymentId: string; amountPaise: number; eventId: string; organizerUid: string
  detectedBy: 'webhook' | 'confirm' | 'sweep'
}): Promise<{ holdId: string; duplicate: boolean; created: boolean }> {
  const holdId = `license_hold_${input.orderId}`
  let h = await adminDb.collection('failedRefunds').doc(holdId).get()
  if (!h.exists) {
    await recordManualRefundHold({
      orderDocId: input.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
      amountPaise: input.amountPaise, eventId: input.eventId, organizerUid: input.organizerUid,
      reason: ADDON_CAPACITY_AFTER_PUBLISH_HOLD_REASON, source: 'license', failReason: ADDON_CAPACITY_AFTER_PUBLISH,
      details: { currency: 'INR', purpose: 'addon', failDetail: 'hold_recreated', detectedBy: input.detectedBy },
      onlyIfOrder: (o, id) => o?.purpose === 'addon' && o?.status === 'failed' && o?.failReason === ADDON_CAPACITY_AFTER_PUBLISH
        && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === id) && o?.razorpayOrderId === input.razorpayOrderId,
    })
    h = await adminDb.collection('failedRefunds').doc(holdId).get()
  }
  const heldPayment = h.exists ? (h.data() as { paymentId?: unknown }).paymentId : null
  if (heldPayment === input.paymentId) return { holdId, duplicate: false, created: false }
  const dup = await recordDuplicateLicensePayment({
    orderDocId: input.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    creditedPaymentId: typeof heldPayment === 'string' ? heldPayment : null, amountPaise: input.amountPaise,
    eventId: input.eventId, organizerUid: input.organizerUid, detectedBy: input.detectedBy,
  })
  return { holdId: dup.holdId, duplicate: true, created: dup.created }
}

/**
 * RD-SA-COMMERCE-P1 · 'licence_inactive' — the published event's licence is suspended, cancelled,
 * refunded or mid-refund, so no units may be granted. The settlement transaction marks the order
 * failed with this reason and releases the add-on slot; the caller then records THE manual-refund
 * hold (holdLicenceInactiveAddon). A crash between the two leaves a failed, unheld order, and the
 * next delivery / confirm retry sees 'licence_inactive' again and completes the same hold.
 */
export const ADDON_LICENCE_INACTIVE = 'licence_inactive'
/** RD-REVIEW-02 — `failDetail` on an add-on refused because its event was closed during review. */
export const ADDON_EVENT_REVIEW_CLOSED = 'event_review_closed'
/**
 * OP-A3 · LIC-6 — `failDetail` on an add-on refused because its live event is no longer live (cancelled, archived,
 * completed, rejected, unpublished — the SAME rule capacity changes and the published purchase route already apply:
 * capacityChange.isPurchaseEligibleLifecycle). Same refusal and hold as an inactive licence.
 */
export const ADDON_EVENT_NOT_LIVE = 'event_not_live'

export async function holdLicenceInactiveAddon(input: {
  orderId: string; razorpayOrderId: string; paymentId: string; amountPaise: number; eventId: string; organizerUid: string
  detectedBy: 'webhook' | 'confirm'
}): Promise<{ holdId: string; created: boolean; skipped?: boolean }> {
  const held = await recordManualRefundHold({
    orderDocId: input.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    amountPaise: input.amountPaise, eventId: input.eventId, organizerUid: input.organizerUid,
    reason: 'lifecycle_ineligible', source: 'license', failReason: ADDON_LICENCE_INACTIVE,
    onlyIfOrder: (o, holdId) => o?.purpose === 'addon' && o?.status === 'failed' && o?.failReason === ADDON_LICENCE_INACTIVE
      && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === holdId) && o?.razorpayOrderId === input.razorpayOrderId,
  })
  if (held.created || held.skipped) return held
  // The order's hold already exists: for THIS payment it is the answer; a different captured payment on
  // the same order is real money nothing else records — held separately, never granted.
  const h = await adminDb.collection('failedRefunds').doc(held.holdId).get()
  const heldPayment = h.exists ? (h.data() as { paymentId?: unknown }).paymentId : null
  if (heldPayment === input.paymentId) return held
  const dup = await recordDuplicateLicensePayment({
    orderDocId: input.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    creditedPaymentId: typeof heldPayment === 'string' ? heldPayment : null, amountPaise: input.amountPaise,
    eventId: input.eventId, organizerUid: input.organizerUid, detectedBy: input.detectedBy,
  })
  return { holdId: dup.holdId, created: dup.created }
}

/**
 * The add-on settlement transaction — shared by /checkout/confirm and the webhook backstop.
 * The Razorpay payment is verified by the CALLER (signature and/or captured amount against
 * `razorpayAmountPaise`). Idempotent: a paid order returns `already` and writes nothing.
 */
export async function activateAddonOrder(input: {
  orderId: string; razorpayOrderId: string | null; razorpayPaymentId: string | null
  /** F-03 — recorded on a 'capacity_after_publish' hold (who found the payment). Optional. */
  detectedBy?: string
}): Promise<AddonActivationKind> {
  const orderRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).withConverter(licenseOrderConverter).doc(input.orderId)
  const historyRef = adminDb.collection(LICENSE_HISTORY_COLLECTION).withConverter(licenseHistoryConverter).doc()
  const holdRef = adminDb.collection('failedRefunds').doc(`license_hold_${input.orderId}`)
  return adminDb.runTransaction<AddonActivationKind>(async txn => {
    const snap = await txn.get(orderRef)
    const o = snap.exists ? snap.data() : undefined
    if (!o || o.purpose !== 'addon') return 'not_payable'
    if (o.status === 'paid') return 'already'
    // Refused earlier for an inactive licence: report it again so the caller (re)completes the hold.
    if (o.status === 'failed' && (o as { failReason?: unknown }).failReason === ADDON_LICENCE_INACTIVE) return 'licence_inactive'
    // F-03 — refused (and held, atomically) because the draft went live first: the same answer on every retry.
    if (o.status === 'failed' && (o as { failReason?: unknown }).failReason === ADDON_CAPACITY_AFTER_PUBLISH) return 'capacity_after_publish'
    // F-04 — refused (and held, atomically) because its event is being / was deleted: the same answer on every retry.
    if (o.status === 'failed' && (o as { failReason?: unknown }).failReason === ADDON_EVENT_DELETED) return 'event_deleted'
    // RD-COUPON-COMBINED — refused (and, with a payment, held) earlier for its coupon: the same answer on every retry.
    if (o.status === 'failed' && (o as { failReason?: unknown }).failReason === ORDER_COUPON_REFUSED && isPricedOrder(o)) return 'coupon_refused'
    if (o.status !== 'created') return 'not_payable'
    const items = o.serviceItems ?? []
    const cap = o.capacityChange ?? null
    const pricedV2 = isPricedOrder(o)
    if (pricedV2) {
      // RD-COUPON-COMBINED — a v2 order must re-derive EXACTLY from its own snapshot + frozen terms (never re-priced).
      if (!verifyPricedOrder(o).ok) return 'inconsistent'
    } else {
      const capOk = !cap || (cap.basePaise + cap.gstPaise === cap.totalPaise && cap.chargeableCapacity * cap.activationRatePaise === cap.basePaise)
      const total = (cap?.totalPaise ?? 0) + sumServiceItems(items)
      if (!capOk || !items.every(isConsistentServiceItem) || total !== o.amountPaise || o.razorpayAmountPaise !== o.amountPaise) return 'inconsistent'
      if (o.couponCode) return 'inconsistent'   // a v1 add-on never carries a coupon
    }
    // RD-COUPON-COMBINED — no payment ⇒ only a verified ₹0 FREE-coupon order may settle (never a payable one).
    if (!input.razorpayPaymentId && !(pricedV2 && o.amountPaise === 0 && o.settlementMode === 'free_coupon' && !o.razorpayOrderId)) return 'not_payable'
    if (pricedV2 && o.amountPaise === 0 && input.razorpayPaymentId) return 'not_payable'
    // RD-COUPON-COMBINED — the coupon is read + decided BEFORE any write (Firestore); its refusal is applied below,
    // after the lifecycle refusals (which keep their own, more specific holds).
    let redemptionRead: CouponRedemptionRead | null = null
    let redemptionOk: Extract<RedemptionDecision, { ok: true }> | null = null
    let couponRefusal: CouponSettlementRefusal | null = null
    if (pricedV2 && o.couponCode) {
      redemptionRead = await txnReadCouponRedemption(txn, {
        code: o.couponCode, organizerUid: o.organizerUid, orderId: o.orderId, razorpayOrderId: o.razorpayOrderId, orderCreatedAt: o.createdAt,
      })
      const decision = await decideCombinedRedemption(redemptionRead, { order: o })
      if (decision.ok) redemptionOk = decision
      else couponRefusal = decision.refusal
    }
    // OP-A3 · PAY-9 — a payment fully refunded (or about to be) BEFORE this activation commits never grants units or
    // capacity: read in THIS transaction, serialised with the refund recorder's write. Throws ⇒ nothing written.
    await txnAssertNotRefundedBeforeSettlement(txn, input.razorpayPaymentId, typeof o.razorpayAmountPaise === 'number' ? o.razorpayAmountPaise : null)
    const ledgerSnap = await txn.get(ledgerRef(o.eventId))
    // RD-SA-COMMERCE-P1 — the licence of this workspace's live event for the draft (events/{slug}.draftId
    // is server-written by publish). A draft that was never published has no live event and no licence.
    const live = (await txn.get(liveEventsForDraft(o.eventId))).docs.filter(d => d.get('uid') === o.organizerUid)
    const lics = await Promise.all(live.map(d => txn.get(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(d.id))))
    // CERT-P1 — a capacity order still open for a service this payment buys (read before any write; closed with the grant).
    const twins = (await Promise.all(live.map((d, i) => txnOpenCapacityOrderSelling(txn, lics[i].data(), d.id, o.organizerUid, servicesBought(items))))).filter(t => t !== null)
    // F-04 — being deleted or deleted: an owned eventDeletionGates record for this draft, in progress or completed
    // (draftSubmission.ts), read in this transaction.
    const deletion = (await readDraftCommerceStage(o.eventId, o.organizerUid, txn)).deletion
    const eventDeleted = deletion !== null
    // F-03 — read before any write: a capacity add-on on a live draft is held below, in this transaction.
    const holdSnap = (cap && live.length > 0) || eventDeleted || couponRefusal ? await txn.get(holdRef) : null
    // RD-REVIEW-02 — an event closed during review (owner closure or expired deadlines) is permanently
    // closed: a checkout opened before the closure but paid after it grants nothing. It takes the SAME
    // refusal as an inactive licence (order failed, slot released, the caller holds the captured
    // payment for a Super Admin decision — never an automatic refund); `failDetail` only lets the
    // organizer-facing message say why.
    const reviewClosed = live.some(d => isReviewClosed(d.data()))
    // OP-A3 · LIC-6 — the live event was cancelled / archived / completed (… ) after this checkout opened: the event
    // documents are read in THIS transaction (the lifecycle transition writes them), so a cancellation that commits
    // first is always seen here and one that commits second re-runs nothing granted before it. A services-only add-on
    // used to be granted here (only licence state, review closure and deletion were checked). Units already granted
    // and consumed are never touched.
    // A deletion (archived first, then deleted) keeps its own, more specific refusal below (F-04 event_deleted).
    // CERT-P1 — an order for certificates ONLY (read from the stored order) is also granted after registrations close and
    // after completion, exactly as it is sold then; cancelled / archived / … still refuse it, and any other line refuses all.
    const certificatesOnly = isCertificatesOnlyOrder(items, cap)
    const notLive = !eventDeleted && live.some(d => !(isPurchaseEligibleLifecycle(d.data()) || (certificatesOnly && isCertificatePurchaseLifecycle(d.data().lifecycleStatus))))
    if (reviewClosed || notLive || lics.some(l => licenceRegistrationBlock(l.exists ? l.data() : undefined))) {
      txn.set(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(o.orderId), {
        status: 'failed', failReason: ADDON_LICENCE_INACTIVE, updatedAt: now(),
        ...(reviewClosed ? { failDetail: ADDON_EVENT_REVIEW_CLOSED } : {}),
        ...(!reviewClosed && notLive ? { failDetail: ADDON_EVENT_NOT_LIVE } : {}),
      }, { merge: true })
      if ((ledgerSnap.data() as ServiceLedgerDoc | undefined)?.pendingAddonOrderId === o.orderId) {
        txn.set(ledgerRef(o.eventId), { pendingAddonOrderId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      }
      return 'licence_inactive'
    }
    // F-03 — a capacity add-on paid after the draft went live (see ADDON_CAPACITY_AFTER_PUBLISH): nothing is
    // granted — no paid order, no service lines, no events/{slug}.totalCapacity or eventLicenses capacity
    // write. The order is failed, THE hold created and the slot released in this one transaction. Race with
    // publish: publish re-reads AND writes this draft's ledger in its own transaction (publish/route.ts), so
    // whichever of the two commits second re-runs and sees the other — this one then finds the live event.
    if (cap && live.length > 0) {
      if (!input.razorpayPaymentId) return 'not_payable'   // fail closed: never granted without a payment to hold
      const liveEvent = live[0]
      const failDetail = `live_event:${liveEvent.id} live_capacity:${String(liveEvent.get('totalCapacity') ?? 'unset')} addon_capacity:${cap.previousCapacity ?? '?'}->${cap.capacity}`
      if (!holdSnap?.exists) {
        txn.create(holdRef, manualRefundHoldDoc({
          orderDocId: o.orderId, razorpayOrderId: input.razorpayOrderId ?? o.razorpayOrderId ?? null, paymentId: input.razorpayPaymentId,
          amountPaise: o.razorpayAmountPaise ?? o.amountPaise, eventId: o.eventId, organizerUid: o.organizerUid,
          reason: ADDON_CAPACITY_AFTER_PUBLISH_HOLD_REASON, source: 'license', failReason: ADDON_CAPACITY_AFTER_PUBLISH,
          details: { currency: 'INR', purpose: 'addon', failDetail, eventSlug: liveEvent.id, ...(input.detectedBy ? { detectedBy: input.detectedBy } : {}) },
        }))
      }
      // An existing hold under this id is never overwritten — the order is linked to it (the caller then
      // records a different payment as a duplicate).
      txn.set(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(o.orderId), {
        status: 'failed', failReason: ADDON_CAPACITY_AFTER_PUBLISH, failDetail, manualRefundHoldId: holdRef.id, updatedAt: now(),
      }, { merge: true })
      if ((ledgerSnap.data() as ServiceLedgerDoc | undefined)?.pendingAddonOrderId === o.orderId) {
        txn.set(ledgerRef(o.eventId), { pendingAddonOrderId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      }
      return 'capacity_after_publish'
    }
    // F-04 — the event is being / has been deleted: nothing is granted (no paid order, no service lines). The order is
    // failed, THE hold created and the slot released in this one transaction (F-03's branch above is unchanged and
    // still answers a capacity add-on whose live event exists).
    if (eventDeleted) {
      if (!input.razorpayPaymentId) return 'not_payable'   // fail closed: never granted without a payment to hold
      const failDetail = deletion === 'completed' ? 'deletion_completed' : `deletion_in_progress live_events:${live.map(d => d.id).join(',') || 'none'}`
      if (!holdSnap?.exists) {
        txn.create(holdRef, manualRefundHoldDoc({
          orderDocId: o.orderId, razorpayOrderId: input.razorpayOrderId ?? o.razorpayOrderId ?? null, paymentId: input.razorpayPaymentId,
          amountPaise: o.razorpayAmountPaise ?? o.amountPaise, eventId: o.eventId, organizerUid: o.organizerUid,
          reason: ADDON_EVENT_DELETED_HOLD_REASON, source: 'license', failReason: ADDON_EVENT_DELETED,
          details: { currency: 'INR', purpose: 'addon', failDetail, ...(live[0] ? { eventSlug: live[0].id } : {}), ...(input.detectedBy ? { detectedBy: input.detectedBy } : {}) },
        }))
      }
      txn.set(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(o.orderId), {
        status: 'failed', failReason: ADDON_EVENT_DELETED, failDetail, manualRefundHoldId: holdRef.id, updatedAt: now(),
      }, { merge: true })
      if ((ledgerSnap.data() as ServiceLedgerDoc | undefined)?.pendingAddonOrderId === o.orderId) {
        txn.set(ledgerRef(o.eventId), { pendingAddonOrderId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      }
      return 'event_deleted'
    }
    // RD-COUPON-COMBINED — the coupon can no longer be redeemed: nothing granted; failed + (with money) THE hold +
    // the slot released, all in this transaction.
    if (couponRefusal) {
      const failDetail = `coupon_${couponRefusal}`
      if (input.razorpayPaymentId && !holdSnap?.exists) {
        txn.create(holdRef, manualRefundHoldDoc({
          orderDocId: o.orderId, razorpayOrderId: input.razorpayOrderId ?? o.razorpayOrderId ?? null, paymentId: input.razorpayPaymentId,
          amountPaise: o.razorpayAmountPaise ?? o.amountPaise, eventId: o.eventId, organizerUid: o.organizerUid,
          reason: 'coupon_exhausted', source: 'license', failReason: ORDER_COUPON_REFUSED,
          details: { currency: 'INR', purpose: 'addon', failDetail, ...(input.detectedBy ? { detectedBy: input.detectedBy } : {}) },
        }))
      }
      txn.set(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(o.orderId), {
        status: 'failed', failReason: ORDER_COUPON_REFUSED, failDetail, ...(input.razorpayPaymentId ? { manualRefundHoldId: holdRef.id } : {}), updatedAt: now(),
      }, { merge: true })
      if ((ledgerSnap.data() as ServiceLedgerDoc | undefined)?.pendingAddonOrderId === o.orderId) {
        txn.set(ledgerRef(o.eventId), { pendingAddonOrderId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      }
      return 'coupon_refused'
    }
    const mediaAdding = mediaUnitsIn(items)
    if (mediaAdding > 0) {
      const l = ledgerSnap.exists ? ledgerSnap.data() as ServiceLedgerDoc : undefined
      if (!checkPhotoPurchase(paidPhotoCapacity(l?.media), mediaAdding).ok) {
        txn.set(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(o.orderId), { status: 'failed', failReason: 'superseded', updatedAt: now() }, { merge: true })
        // …and release the single payable add-on slot, or every later service purchase would wait on it.
        if (l?.pendingAddonOrderId === o.orderId) txn.set(ledgerRef(o.eventId), { pendingAddonOrderId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
        return 'over_capacity'
      }
    }

    txn.set(orderRef, { ...o, status: 'paid', razorpayOrderId: input.razorpayOrderId ?? o.razorpayOrderId, razorpayPaymentId: input.razorpayPaymentId, paidAt: now(), updatedAt: now() })
    // Applies the service lines (if any) and clears the pending pointer, exactly once.
    txnApplyServiceItems(txn, ledgerSnap, { draftId: o.eventId, organizerUid: o.organizerUid, orderId: o.orderId, items, clearPendingAddon: true })
    // CERT-P1 — that capacity order can no longer grant the same service again: a payment that still arrives on it is HELD
    // for review (exactly as for any superseded order), never credited and never refunded automatically.
    for (const t of twins) {
      txn.set(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(t.orderId), {
        status: 'failed', failReason: 'superseded', failDetail: `same_service_paid:${o.orderId}`, updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    }
    // RD-COUPON-COMBINED — redeem the coupon atomically with the grant, through the ONE redemption writer.
    if (redemptionRead && redemptionOk && o.couponCode) {
      txnWriteCouponRedemption(txn, redemptionRead, redemptionOk, {
        orderId: o.orderId, orderType: 'add', code: o.couponCode,
        couponVersion: typeof o.couponSnapshot?.version === 'number' ? o.couponSnapshot.version : null,
        scope: 'combined', organizerUid: o.organizerUid, eventId: o.eventId, pricingVersion: 2,
        discountTaxablePaise: o.pricingTotals?.discountTaxablePaise ?? null,
        payableReductionPaise: Math.max(0, (o.originalPricePaise ?? o.amountPaise) - o.amountPaise),
        payablePaise: o.amountPaise, settlementMode: o.amountPaise === 0 ? 'free_coupon' : 'razorpay',
        razorpayOrderId: input.razorpayOrderId ?? o.razorpayOrderId ?? null, razorpayPaymentId: input.razorpayPaymentId,
        settledBy: input.detectedBy ?? (input.razorpayPaymentId ? 'confirm' : 'free_confirm'),
      })
    }
    const history: LicenseHistoryDoc = {
      id: historyRef.id, eventId: o.eventId, organizerUid: o.organizerUid, action: 'purchased',
      fromTier: null, toTier: o.tier, source: 'self_serve', orderId: o.orderId, actorUid: o.organizerUid,
      note: `Add-on purchased — ${[cap ? `capacity ${cap.previousCapacity ?? '?'}→${cap.capacity}` : null, ...items.map(i => `${i.quantity} ${i.service}`)].filter(Boolean).join(', ')} · razorpay ${o.amountPaise}`,
      createdAt: now(),
      ...(cap ? { after: cap } : {}),
    }
    txn.set(historyRef, history)
    return 'ok'
  })
}
