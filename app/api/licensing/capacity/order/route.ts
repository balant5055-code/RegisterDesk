// POST /api/licensing/capacity/order — RD-CAPACITY-01
//
// Commit to a capacity change: re-quote it transactionally, write the order, and (when it
// costs anything) create the Razorpay order for the WHOLE amount. The communication wallet
// is never involved (RD-LICENSE-PAYMENT-01).
//
// ═══ WHAT THE CLIENT IS ALLOWED TO SEND ══════════════════════════════════════
// `eventId` and `capacity` — plus, RD-COUPON-COMBINED, an optional `couponCode` (a code, never an amount) and the
// `expectedTotalPaise` the page showed with it (a different server payable is refused). Nothing else. The amount, the rate, the free allowance and the
// GST are all derived server-side from the event's effective commercial
// terms, inside the transaction that also claims the operation's sequence number — so two
// concurrent changes cannot both price against the same capacity.
//
// A change that costs nothing is applied immediately and NO Razorpay order is created: a
// ₹0 order is not payable and would leave the organizer holding a document they can never
// clear.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { RAZORPAY_KEY_ID }           from '@/lib/razorpay/client'
import { formatPaise }               from '@/lib/licensing/capacityPricing'
import { applyFreeCapacityChange, resolveCapacityEventSlug } from '@/lib/licensing/capacityChange'
import { openCapacityCheckout }      from '@/lib/licensing/capacityOrderCheckout'
import { adminDb }                   from '@/lib/firebase/admin'
import { gateCombinedCouponCode, type GatedCombinedCoupon } from '@/lib/licensing/coupons/couponQuote'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  let body: { eventId?: unknown; capacity?: unknown; couponCode?: unknown; expectedTotalPaise?: unknown }
  try { body = await req.json() as typeof body }
  catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }

  const requestedId = typeof body.eventId === 'string' ? body.eventId.trim() : ''
  if (!requestedId) return NextResponse.json({ error: 'eventId is required' }, { status: 400 })

  // RD-EVENT-COMMERCE-01 · D1 — the dashboard sends the DRAFT id; the live event is its slug.
  // Every order is keyed by the slug, exactly as before, so confirm/webhook are unchanged.
  const resolved = await resolveCapacityEventSlug(requestedId, uid)
  if (!resolved.ok) return NextResponse.json({ error: resolved.message, code: resolved.code }, { status: 404 })
  const eventId = resolved.slug

  // RD-L6 D1 — the SHARED transactional reuse / replace decision (same as the wizard route): an
  // identical pending order is reused, a different one goes through the M3 lookup + M4 supersede,
  // and a new request never leaves a second payable capacity order for this event.
  // RD-COUPON-COMBINED — an optional COMBINED licence coupon: gated here, priced inside the order transaction on the
  // capacity read there (the one engine). An activation-scope coupon never applies to a live event's capacity change.
  let gated: GatedCombinedCoupon | null = null
  if (typeof body.couponCode === 'string' && body.couponCode.trim()) {
    const draft = await adminDb.doc(`users/${uid}/eventDrafts/${requestedId}`).get()
    const et = draft.exists ? draft.get('eventType') : (await adminDb.collection('events').doc(eventId).get()).get('eventType')
    const g = await gateCombinedCouponCode({ rawCode: body.couponCode, organizerUid: uid, eventType: typeof et === 'string' ? et : null, nowMs: Date.now() })
    if (g.kind === 'legacy' || g.kind === 'refused') {
      const failure = g.kind === 'legacy' ? 'scope_not_applicable' : g.failure
      const message = g.kind === 'legacy' ? 'This coupon applies only to the registration-capacity activation fee of a new event.' : g.message
      return NextResponse.json({ error: message, code: 'INVALID_COUPON', couponFailure: failure }, { status: g.kind === 'refused' && g.retryable ? 503 : 422, headers: { 'Cache-Control': 'no-store' } })
    }
    if (g.kind === 'gated') gated = g.coupon
  }
  const opened = await openCapacityCheckout({
    eventId, organizerUid: uid, newCapacity: body.capacity, logTag: 'capacity',
    coupon: gated, ...(gated ? { expectedTotalPaise: body.expectedTotalPaise } : {}),
  })
  if (opened.kind === 'fail') {
    return NextResponse.json({ error: opened.message, code: opened.code, ...(opened.extra ?? {}) }, { status: opened.status, headers: { 'Cache-Control': 'no-store' } })
  }
  // RD-COUPON-COMBINED — ₹0 after the combined coupon: nothing to pay; the page confirms it (zeroPayable).
  if (opened.kind === 'free_coupon') {
    const o = (await adminDb.collection('licenseOrders').doc(opened.orderId).get()).data() as Record<string, unknown> | undefined
    return NextResponse.json({
      ok: true, paymentRequired: false, freeCoupon: true, orderId: opened.orderId, reused: opened.reused, quote: opened.quote, checkout: null,
      couponCode: o?.couponCode, discountPaise: o?.discountPaise, originalPricePaise: o?.originalPricePaise, pricing: { lines: o?.pricedLines, totals: o?.pricingTotals },
    }, { status: 200, headers: { 'Cache-Control': 'no-store' } })
  }
  const { quote, snapshot } = opened

  // ── Free path: apply now, create nothing payable ────────────────────────────
  if (opened.kind === 'free') {
    const applied = await applyFreeCapacityChange({ eventId, organizerUid: uid, snapshot })
    if (applied === 'stale') {
      return NextResponse.json(
        { error: 'The capacity changed while you were editing. Reload and try again.', code: 'STALE_CAPACITY' },
        { status: 409, headers: { 'Cache-Control': 'no-store' } },
      )
    }
    if (applied === 'not_found') {
      return NextResponse.json({ error: 'Event not found.', code: 'EVENT_NOT_FOUND' }, { status: 404 })
    }
    // RD-SA-COMMERCE-P1 — the licence went inactive between the quote and this change.
    if (applied === 'lifecycle_ineligible') {
      return NextResponse.json({ error: "This event's licence is not active (suspended, cancelled or refunded), so its capacity cannot be changed. Contact RegisterDesk support.", code: 'LICENCE_INACTIVE' }, { status: 409, headers: { 'Cache-Control': 'no-store' } })
    }
    console.info(`[capacity] applied free change · eventId=${eventId} ${snapshot.previousCapacity} → ${snapshot.capacity} (${applied})`)
    return NextResponse.json({
      ok: true, paymentRequired: false, applied: applied === 'ok', unchanged: applied === 'already',
      capacity: snapshot.capacity, quote, checkout: null,
    }, { status: 200, headers: { 'Cache-Control': 'no-store' } })
  }

  // ── A Razorpay order for the WHOLE total (RD-LICENSE-PAYMENT-01) ──────────────
  // There is no wallet share and no "covered without a gateway" branch: the communication
  // wallet never funds a capacity change. The Razorpay order (created or reused by the shared
  // helper) is for the server's own figure — never anything the client sent.
  const { orderId, razorpayOrderId, razorpayAmountPaise, reused } = opened
  console.info(`[capacity] order ${reused ? 'reused' : 'created'} · orderId=${orderId} ${snapshot.previousCapacity} → ${snapshot.capacity} razorpay=${razorpayAmountPaise}`)
  let v2: Record<string, unknown> = {}
  if (gated) {
    const o = (await adminDb.collection('licenseOrders').doc(orderId).get()).data() as Record<string, unknown> | undefined
    if (o?.pricingVersion === 2) v2 = { couponCode: o.couponCode, discountPaise: o.discountPaise, originalPricePaise: o.originalPricePaise, pricing: { lines: o.pricedLines, totals: o.pricingTotals } }
  }
  return NextResponse.json({
    ok: true, paymentRequired: true, orderId, reused, quote, razorpayAmountPaise, ...v2,
    checkout: { provider: 'razorpay', razorpayOrderId, amountPaise: razorpayAmountPaise, currency: 'INR', keyId: RAZORPAY_KEY_ID },
    display: { base: formatPaise(quote.basePaise), gst: formatPaise(quote.gstPaise), total: formatPaise(quote.totalPaise) },
  }, { status: 200, headers: { 'Cache-Control': 'no-store' } })
}
