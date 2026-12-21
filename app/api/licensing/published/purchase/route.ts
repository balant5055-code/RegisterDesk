// POST /api/licensing/published/purchase — RD-EVENT-COMMERCE-03
//
// Buy MORE for an event that is already submitted (published or pending review), from the
// License & Services step itself — no dashboard redirect. One Razorpay payment covers:
//
//   • a capacity change      → the existing concurrency-safe capacity-change order (`cap_`),
//                              now also carrying any prepaid service lines; confirmed through
//                              /api/licensing/capacity/confirm and the webhook backstop, both
//                              of which apply capacity AND service lines in ONE transaction.
//   • services only          → a pre-publish-style add-on order (`add_`), confirmed through
//                              /api/licensing/checkout/confirm and the webhook backstop.
//
//   body  { eventId: <draftId>, capacity: <target capacity>, services: { <kind>: <ADDITIONAL units> },
//           expectedTotalPaise?: <the total the page displayed>,
//           purchasedSeen?: { <kind>: <units the page showed as already purchased> } }
//
// CERT-P1 — after registrations close or the event completes, ONLY certificates are sold here (capacity unchanged, no
// other service); the event itself is never changed. An earlier payment is always resolved with Razorpay before a new
// checkout is opened, and a page whose purchased figures are out of date (its own earlier payment was applied in the
// meantime) is refused instead of being sold the same units again.
//
// Quantities only. Every amount is computed here from the event's own commercial terms (capacity)
// and the Business Configuration catalog (services). Guards: workspace permission, draft ownership,
// server-written submitted status, live lifecycle, sold-count floor, per-service availability and
// range, media base cap, stale-quote, and reuse of an identical unpaid order (no duplicate orders).

import { NextRequest, NextResponse } from 'next/server'
import { checkDraftCommerceOwnership, DRAFT_COMMERCE_FORBIDDEN_MESSAGE } from '@/lib/licensing/draftOwnership'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { adminDb } from '@/lib/firebase/admin'
import { RAZORPAY_KEY_ID } from '@/lib/razorpay/client'
import {
  resolveCapacityEventSlug, loadCapacityChangeContext, applyFreeCapacityChange,
  isPurchaseEligibleLifecycle, readSoldCount, supersedeCapacityOrder,
} from '@/lib/licensing/capacityChange'
import {
  isCertificatePurchaseLifecycle, isCertificatesOnlySelection, CERTIFICATES_ONLY_MESSAGE, CERTIFICATE_REQUEST_OPEN_MESSAGE, NOTHING_TO_SELL_MESSAGE,
} from '@/lib/licensing/certificatePurchaseRules'
import {
  resolvePendingServicePayment, pendingCapacityOrderSelling, pendingPaymentRefusal, supersedePendingAddon,
} from '@/lib/licensing/pendingServicePayment'
import { servicesBought } from '@/lib/licensing/openServiceOrders'
import { hasOpenServiceRequest } from '@/lib/wallet/serviceRequests'
import { openCapacityCheckout } from '@/lib/licensing/capacityOrderCheckout'
import { gateCombinedCouponCode, type GatedCombinedCoupon } from '@/lib/licensing/coupons/couponQuote'
import { quoteCapacityChange } from '@/lib/licensing/capacityPricing'
import {
  SERVICE_KINDS, parseServiceSelection, validateServiceQuantity, priceServiceItem, sumServiceItems, withMediaBaseCap,
  selectionIsEmpty, type ServiceSelection,
} from '@/lib/licensing/serviceAllowances'
import { getServiceAllowancesConfig } from '@/lib/licensing/serviceAllowanceConfig'
import { readDraftCoverage, purchaseAddon } from '@/lib/licensing/draftCommerce'
import { mediaBasePhotoCap } from '@/lib/licensing/mediaAllowance'
import { readEventPhotoLedger, checkPhotoSelection } from '@/lib/licensing/photoCapacityServer'
import { defaultLicenseTierForVersion, CURRENT_LICENSE_VERSION } from '@/lib/licensing/eventLicense'
import { isSubmittedDraftStatus } from '@/lib/events/builder/stepRegistry'

export const dynamic = 'force-dynamic'
const noStore = { 'Cache-Control': 'no-store' }
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ ok: false, code, message, ...extra }, { status, headers: noStore })

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  let body: { eventId?: unknown; capacity?: unknown; services?: unknown; expectedTotalPaise?: unknown; couponCode?: unknown; purchasedSeen?: unknown }
  try { body = await req.json() as typeof body } catch { return fail(400, 'BAD_JSON', 'Invalid JSON body') }

  const draftId = typeof body.eventId === 'string' ? body.eventId.trim() : ''
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(draftId)) return fail(400, 'BAD_EVENT', 'A valid eventId is required')

  // ── Ownership + SUBMITTED status (server-written; clients cannot write it) ──────────
  const draftSnap = await adminDb.doc(`users/${uid}/eventDrafts/${draftId}`).get()
  if (!draftSnap.exists) return fail(404, 'EVENT_NOT_FOUND', 'Event not found.')
  if (!isSubmittedDraftStatus(draftSnap.get('status'))) {
    return fail(409, 'NOT_SUBMITTED', 'This event has not been submitted yet — pay for it from the draft flow.')
  }
  const resolved = await resolveCapacityEventSlug(draftId, uid)
  if (!resolved.ok) return fail(404, resolved.code, resolved.message)
  const slug = resolved.slug

  const evSnap = await adminDb.collection('events').doc(slug).get()
  const ev = evSnap.exists ? evSnap.data() as Record<string, unknown> : undefined
  if (!ev || ev.uid !== uid) return fail(404, 'EVENT_NOT_FOUND', 'Event not found.')
  // RD-HIGH-2 — additional services are granted into the ledger keyed by this draft id; it (and
  // every order / event under the id) must be this workspace's.
  const ownership = await checkDraftCommerceOwnership(draftId, uid)
  if (!ownership.ok) return fail(403, 'FORBIDDEN', DRAFT_COMMERCE_FORBIDDEN_MESSAGE)
  const certificatesOnly = !isPurchaseEligibleLifecycle(ev)
  if (certificatesOnly && !isCertificatePurchaseLifecycle(ev.lifecycleStatus)) return fail(409, 'LIFECYCLE_INELIGIBLE', NOTHING_TO_SELL_MESSAGE)

  // ── Services: ADDITIONAL units, validated against the catalog ─────────────────────────
  const parsed = parseServiceSelection(body.services)
  if (!parsed.ok) return fail(400, 'INVALID_SERVICES', parsed.message)
  const additional: ServiceSelection = parsed.selection
  if (certificatesOnly && !selectionIsEmpty(additional) && !isCertificatesOnlySelection(additional)) return fail(409, 'LIFECYCLE_INELIGIBLE', CERTIFICATES_ONLY_MESSAGE)
  const catalog = await getServiceAllowancesConfig()
  for (const k of SERVICE_KINDS) {
    const c = validateServiceQuantity(k, additional[k], catalog[k])
    if (!c.ok) return fail(422, c.code, c.message, { service: k })
  }
  // RD-PHOTO-01 — ADDITIONAL photo units may never take the event above 3,000 (server rule; the
  // slider only mirrors it). The base each media line records is 0: there are no free photos.
  const mediaBase = additional.media > 0 ? await mediaBasePhotoCap({ organizerUid: uid, draftId, eventSlug: slug }) : null
  if (additional.media > 0) {
    const fits = checkPhotoSelection('published', additional.media, await readEventPhotoLedger(uid, draftId))
    if (!fits.ok) return fail(422, fits.code, fits.message, { service: 'media', maxAdditional: fits.maxAdditional })
  }
  // The media line records the base limit it sits on top of (withMediaBaseCap) — the Wallet's refund basis.
  const serviceItems = withMediaBaseCap(SERVICE_KINDS.filter(k => additional[k] > 0).map(k => priceServiceItem(k, additional[k], catalog[k])), mediaBase)
  const servicesTotal = sumServiceItems(serviceItems)

  // ── Capacity: target vs the ENFORCED capacity, never below registrations taken ────────
  const loaded = await loadCapacityChangeContext(slug, uid)
  if (!loaded.ok) return fail(loaded.code === 'FORBIDDEN' ? 403 : loaded.code === 'LICENCE_INACTIVE' ? 409 : 422, loaded.code, loaded.message)
  const { currentCapacity, terms } = loaded.ctx
  const target = body.capacity === undefined || body.capacity === null ? currentCapacity : body.capacity
  const q = quoteCapacityChange({ currentCapacity, newCapacity: target, terms })
  if (!q.ok) return fail(422, q.code, q.message)
  const sold = await readSoldCount(slug)
  if (q.quote.capacity < sold) {
    return fail(422, 'BELOW_SOLD', `${sold.toLocaleString('en-IN')} registrations are already taken, so capacity cannot go below ${sold.toLocaleString('en-IN')}.`, { sold })
  }
  const capacityChanges = q.quote.kind !== 'unchanged'
  if (certificatesOnly && capacityChanges) return fail(409, 'LIFECYCLE_INELIGIBLE', CERTIFICATES_ONLY_MESSAGE)
  if (!capacityChanges && selectionIsEmpty(additional)) return fail(400, 'NOTHING_TO_BUY', 'Choose more capacity or additional services to buy.')

  const coverage = await readDraftCoverage(draftId, uid)
  if (additional.certificates > 0 && await hasOpenServiceRequest(draftId, 'certificates')) return fail(409, 'REQUEST_OPEN', CERTIFICATE_REQUEST_OPEN_MESSAGE)
  const buying = SERVICE_KINDS.filter(k => additional[k] > 0)
  if (buying.length > 0) {
    // CERT-P1 — two kinds of order can sell a service for this event (an add-on; a capacity change carrying it). The OTHER
    // kind's open order for the SAME service is resolved here, and the capacity kind's own one too (purchaseAddon resolves
    // an add-on's), so a payment that may still arrive always stops a second one. The transactions that reserve the new
    // order check again (openServiceOrders). An open order for a different service is left alone.
    const capacityOrder = await pendingCapacityOrderSelling(slug, uid, buying)
    if (capacityOrder) {
      const refusal = pendingPaymentRefusal((await resolvePendingServicePayment(capacityOrder.orderId)).state)
      if (refusal) return fail(409, refusal.code, refusal.message)
      if (!capacityChanges && !(await supersedeCapacityOrder(capacityOrder.orderId, capacityOrder.razorpayOrderId ?? null))) {
        return fail(409, 'PAYMENT_PROCESSING', pendingPaymentRefusal('in_progress')!.message)
      }
    }
    const addonOrder = coverage.pendingAddon
    if (capacityChanges && addonOrder && servicesBought(addonOrder.serviceItems).some(k => buying.includes(k))) {
      const refusal = pendingPaymentRefusal((await resolvePendingServicePayment(addonOrder.orderId)).state)
      if (refusal) return fail(409, refusal.code, refusal.message)
      if (!(await supersedePendingAddon(addonOrder))) return fail(409, 'PAYMENT_PROCESSING', pendingPaymentRefusal('in_progress')!.message)
    }
  }
  // CERT-P1 — the page says what it showed as already purchased. It can only STOP a sale: if the event has more (or fewer)
  // units now, an earlier payment was applied after the page was loaded, and the same click must not buy them twice.
  const seen = body.purchasedSeen && typeof body.purchasedSeen === 'object' ? body.purchasedSeen as Record<string, unknown> : null
  if (seen && SERVICE_KINDS.some(k => typeof seen[k] === 'number' && seen[k] !== coverage.purchased[k])) {
    const r = pendingPaymentRefusal('applied')!
    return fail(409, r.code, 'This event’s purchased units changed since this page was loaded — an earlier payment was confirmed. No new payment was started; check the updated totals before buying more.')
  }

  const payable = (capacityChanges ? q.quote.totalPaise : 0) + servicesTotal
  // RD-COUPON-COMBINED — with a coupon the page shows the DISCOUNTED total; each branch below re-prices with the
  // coupon (the one engine) and refuses a differing total itself, before any Razorpay order exists.
  const couponCode = typeof body.couponCode === 'string' && body.couponCode.trim() ? body.couponCode : null
  const eventType = typeof draftSnap.get('eventType') === 'string' ? draftSnap.get('eventType') as string : null
  const quoteChanged = (currentTotalPaise: number) =>
    fail(409, 'QUOTE_CHANGED', 'The price changed since it was shown. Review the updated total and try again — nothing was charged.', { currentTotalPaise })
  if (!couponCode && body.expectedTotalPaise !== undefined && body.expectedTotalPaise !== null && body.expectedTotalPaise !== payable) {
    return quoteChanged(payable)
  }
  const couponFail = (r: { couponFailure?: string; message: string; retryable?: boolean }) =>
    fail(r.retryable ? 503 : 422, 'INVALID_COUPON', r.message, { couponFailure: r.couponFailure })

  // ── Services only → add-on order (reuse / supersede handled there) ────────────────────
  if (!capacityChanges) {
    const cumulative = { ...coverage.purchased }
    for (const k of SERVICE_KINDS) cumulative[k] += additional[k]
    const addon = await purchaseAddon({
      draftId, organizerUid: uid, liveSlug: slug, tier: defaultLicenseTierForVersion(CURRENT_LICENSE_VERSION),
      capacity: coverage.paidCapacity ?? 0, services: cumulative, catalog, coverage, mediaBaseCap: mediaBase,
      couponCode, eventType, ...(couponCode ? { expectedTotalPaise: body.expectedTotalPaise } : {}),
    })
    if (addon.kind === 'covered') return fail(400, 'NOTHING_TO_BUY', 'Nothing to buy.')
    if (addon.kind === 'processing' || addon.kind === 'earlier_payment') {
      const r = pendingPaymentRefusal(addon.kind === 'earlier_payment' ? addon.outcome : addon.reason ?? 'in_progress')!
      return fail(409, r.code, r.message)
    }
    if (addon.kind === 'stale') return quoteChanged(addon.totalPaise)
    if (addon.kind === 'error' && addon.couponFailure) return couponFail(addon)
    if (addon.kind === 'error') return fail(422, 'INVALID', addon.message)
    const v2 = addon.order.pricingVersion === 2
      ? { couponCode: addon.order.couponCode, discountPaise: addon.order.discountPaise, originalPricePaise: addon.order.originalPricePaise,
          pricing: { lines: addon.order.pricedLines, totals: addon.order.pricingTotals } }
      : {}
    if (addon.kind === 'free') {
      return NextResponse.json({ ok: true, confirmVia: 'checkout', orderId: addon.orderId, reused: false, checkout: null,
        settlementMode: 'free_coupon', serviceItems: addon.order.serviceItems ?? [], pricePaise: 0, ...v2 }, { headers: noStore })
    }
    return NextResponse.json({
      ok: true, confirmVia: 'checkout', orderId: addon.orderId, reused: addon.reused,
      checkout: { provider: 'razorpay', razorpayOrderId: addon.razorpayOrderId, amountPaise: addon.amountPaise, currency: 'INR', keyId: RAZORPAY_KEY_ID },
      serviceItems: addon.order.serviceItems ?? [], pricePaise: addon.amountPaise, ...v2,
    }, { headers: noStore })
  }

  // ── Capacity change (+ service lines) → capacity-change order ─────────────────────────
  // RD-L6 D1 — the SHARED transactional reuse / replace decision (same as the dashboard route): an
  // identical unpaid order is REUSED (double click, retry, or an order the dashboard created); a
  // different one is replaced only after the M3 capture lookup says "none" and the M4 transactional
  // re-check still finds it created, unheld and on the same Razorpay order. Never a second payable order.
  // RD-COUPON-COMBINED — the combined coupon is gated here (I/O) and priced INSIDE the order transaction on the
  // capacity read there (the one engine); an activation-scope coupon never applies to a published purchase.
  let gated: GatedCombinedCoupon | null = null
  if (couponCode) {
    const g = await gateCombinedCouponCode({ rawCode: couponCode, organizerUid: uid, eventType, nowMs: Date.now() })
    if (g.kind === 'legacy') return couponFail({ couponFailure: 'scope_not_applicable', message: 'This coupon applies only to the registration-capacity activation fee of a new event.' })
    if (g.kind === 'refused') return couponFail({ couponFailure: g.failure, message: g.message, retryable: g.retryable })
    if (g.kind === 'gated') gated = g.coupon
  }
  const opened = await openCapacityCheckout({
    eventId: slug, organizerUid: uid, newCapacity: target, serviceItems, draftId, purchasedUnits: coverage.purchased,
    notes: { services: String(serviceItems.length) }, logTag: 'published-purchase',
    coupon: gated, ...(gated ? { expectedTotalPaise: body.expectedTotalPaise } : {}),
  })
  if (opened.kind === 'fail') return fail(opened.status, opened.code, opened.message, opened.extra ?? {})
  if (opened.kind === 'free_coupon') {
    const o = (await adminDb.collection('licenseOrders').doc(opened.orderId).get()).data() as Record<string, unknown> | undefined
    return NextResponse.json({
      ok: true, confirmVia: 'capacity', orderId: opened.orderId, reused: opened.reused, checkout: null, settlementMode: 'free_coupon',
      capacityCharge: opened.snapshot, serviceItems, pricePaise: 0,
      couponCode: o?.couponCode, discountPaise: o?.discountPaise, originalPricePaise: o?.originalPricePaise,
      pricing: { lines: o?.pricedLines, totals: o?.pricingTotals },
    }, { headers: noStore })
  }

  if (opened.kind === 'free') {
    // A free capacity change with no service lines: applied now, nothing payable.
    const applied = await applyFreeCapacityChange({ eventId: slug, organizerUid: uid, snapshot: opened.snapshot })
    if (applied === 'stale') return fail(409, 'STALE_CAPACITY', 'The capacity changed while you were editing. Refresh and try again.')
    if (applied === 'not_found') return fail(404, 'EVENT_NOT_FOUND', 'Event not found.')
    // RD-SA-COMMERCE-P1 — the licence went inactive between the quote and this change.
    if (applied === 'lifecycle_ineligible') return fail(409, 'LICENCE_INACTIVE', "This event's licence is not active (suspended, cancelled or refunded), so its capacity cannot be changed. Contact RegisterDesk support.")
    return NextResponse.json({ ok: true, confirmVia: null, applied: true, capacity: opened.snapshot.capacity, checkout: null }, { headers: noStore })
  }

  const { orderId, razorpayOrderId, razorpayAmountPaise, snapshot, reused } = opened
  console.info(`[published-purchase] order ${orderId} ${reused ? 'reused' : 'created'} · ${snapshot.previousCapacity}→${snapshot.capacity} services=${serviceItems.length} amount=${razorpayAmountPaise}`)
  let v2: Record<string, unknown> = {}
  if (gated) {
    const o = (await adminDb.collection('licenseOrders').doc(orderId).get()).data() as Record<string, unknown> | undefined
    if (o?.pricingVersion === 2) v2 = { couponCode: o.couponCode, discountPaise: o.discountPaise, originalPricePaise: o.originalPricePaise, pricing: { lines: o.pricedLines, totals: o.pricingTotals } }
  }
  return NextResponse.json({
    ok: true, confirmVia: 'capacity', orderId, reused,
    checkout: { provider: 'razorpay', razorpayOrderId, amountPaise: razorpayAmountPaise, currency: 'INR', keyId: RAZORPAY_KEY_ID },
    capacityCharge: snapshot, serviceItems, pricePaise: razorpayAmountPaise, ...v2,
  }, { headers: noStore })
}
