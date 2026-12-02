// RD-COUPON-COMBINED · F1 — a COMBINED licence coupon on a draft's FIRST activation, proved on REAL Firestore
// through the REAL routes (purchase → Razorpay order stub → confirm / signed webhook):
//   • one discount across the pre-GST subtotal of every eligible line, incl. a service-only purchase at a free
//     capacity; the stored v2 record matches the engine to the paisa; Razorpay is asked for exactly the payable
//   • exactly-once redemption (confirm + webhook + confirm replay) with ONE immutable redemption record
//   • D13: frozen terms honoured after an edit / an expiry; refused (and the payment HELD) when paused
//   • the last use raced by two orders: one activates, the other is held
//   • a tampered v2 order never activates (pricing_mismatch → held)
//   • ₹0 orders only behind allowFreeOrder (default OFF); a free order settles with no payment, once
//   • a payable below ₹1 is refused before any order exists (never silently adjusted)
//   • a legacy ACTIVATION coupon is unchanged (v1 order; refused on a service-only purchase)
// No refund / payout call is made.

import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withPublishAgreement } from '../helpers/publishAgreement'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const SECRET = `cc1_key_${P}`
const WHSEC = `cc1_whsec_${P}`
const UID = `cc1-org-${P}`

const h = vi.hoisted(() => ({
  seq: 0, refundCalls: 0,
  orders: [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  cfg: { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false, allowFreeOrder: false },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `cc1_whsec_${process.pid}` }))
vi.mock('@/lib/licensing/coupons/store', async orig => ({ ...(await orig<typeof import('@/lib/licensing/coupons/store')>()), getLicenseCouponsConfig: async () => ({ ...h.cfg }) }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_cc1', RAZORPAY_KEY_SECRET: `cc1_key_${process.pid}`,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_cc1_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async () => ({ items: [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('refunds disabled in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `cc1-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = { callerUid: `cc1-org-${process.pid}`, workspaceUid: `cc1-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx, authorizeWorkspace: async () => ({ ...ctx, ok: true, status: 200, error: '' }) }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

describeEmu('RD-COUPON-COMBINED · F1 · combined coupon on a first activation', () => {
  let db: import('firebase-admin/firestore').Firestore
  let webhook: (r: NextRequest) => Promise<Response>
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm: (r: NextRequest) => Promise<Response>
  let quote: (r: NextRequest) => Promise<Response>
  let engine: typeof import('@/lib/licensing/coupons/combinedPricing')
  let n = 0

  function draftDoc(id: string, eventType = 'sports') {
    return {
      id, uid: UID, status: 'draft', lifecycleStatus: 'draft', currentStep: 7, completedValues: Array(9).fill(null),
      eventType, eventSubtype: 'marathon', customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
      visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
      pricing: { eventType: 'paid', feeModel: 'organizer_pays', passes: [{ id: 'pass_0', name: '10K', type: 'paid', price: 1500, unlimited: true, quantity: null, status: 'active', salesStartDate: '2026-01-01', salesEndDate: '2099-12-30' }] },
      eventDetails: { info: { name: `CC1 ${id}` }, schedule: { startDate: '2099-12-31', startTime: '06:00', endDate: '2099-12-31', endTime: '12:00', timezone: 'Asia/Kolkata' } },
      licenseTier: 'free', publishedAt: null, registrationCapacity: 250, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
  }
  const req = (body: unknown) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) })
  const couponRef = (code: string) => db.doc(`licenseCoupons/${code}`)
  async function seedCoupon(over: Record<string, unknown> = {}) {
    const code = `CC1C${++n}X${P}`
    await couponRef(code).set({
      code, scope: 'combined', description: 'four-service offer', type: 'percentage', value: 20, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
      activatesAt: null, expiresAt: null, usageLimit: null, perOrganizerLimit: null, currentUses: 0,
      restrictions: { tiers: [], eventTypes: [] }, enabled: true, paused: false, archived: false, priority: 0, stackable: false,
      visibility: 'private', campaign: 'cc1', internalNotes: '', version: 1, createdBy: 'cc1-admin', createdAt: new Date(), updatedAt: new Date(), ...over,
    })
    return code
  }
  async function newDraft(eventType = 'sports') {
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true }, { merge: true })
    const id = `cc1-d${++n}-${P}`
    await db.doc(`users/${UID}/eventDrafts/${id}`).set(draftDoc(id, eventType))
    return id
  }
  type Sel = { capacity: number; services?: Record<string, number> }
  /** A genuine PENDING v2 activation order through the REAL purchase route. */
  async function pending(code: string, sel: Sel = { capacity: 250, services: { certificates: 400, whatsapp: 200 } }) {
    const id = await newDraft()
    const before = h.orders.length
    const r = await purchase(req({ eventId: id, ...sel, couponCode: code }))
    const body = await r.json() as Record<string, unknown>
    expect(r.status, JSON.stringify(body)).toBe(200)
    const ord = h.orders.length > before ? h.orders[before] : null
    return { id, orderDocId: `lic_${id}`, rzp: ord?.id ?? null, amount: ord?.amount ?? 0, body }
  }
  function capture(o: { rzp: string | null; amount: number }) {
    const paymentId = `pay_cc1x${++h.seq}x${P}`
    h.payments.set(paymentId, { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', amount_refunded: 0 })
    return paymentId
  }
  const confirmWith = (o: { id: string; rzp: string | null }, paymentId: string | null) => confirm(req(o.rzp && paymentId ? {
    eventId: o.id, razorpay_order_id: o.rzp, razorpay_payment_id: paymentId,
    razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${o.rzp}|${paymentId}`).digest('hex'),
  } : { eventId: o.id }))
  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let evn = 0
  const post = (body: string) => webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': `evt_cc1_${P}_${++evn}` } }))
  const captured = (o: { rzp: string | null; amount: number }, paymentId: string) => JSON.stringify({ entity: 'event', event: 'payment.captured', created_at: 1_790_000_000,
    payload: { payment: { entity: { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', notes: [] } } } })
  const order = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).data()!
  const uses = async (code: string) => (await couponRef(code).get()).get('currentUses') as number | undefined
  const redemptions = async (orderDocId: string) => (await db.collection('licenseCouponRedemptions').where('orderId', '==', orderDocId).get()).docs.map(d => d.data())
  const counter = async (code: string) => (await db.doc(`licenseCoupons/${code}/organizerRedemptions/${UID}`).get()).get('count') as number | undefined
  /** A ₹0 free-coupon lic_ order through the REAL purchase route (allowFreeOrder ON), its server createdAt then aged. */
  async function freeOrderAged(code: string, ageMs: number) {
    h.cfg.allowFreeOrder = true
    const id = await newDraft()
    expect((await purchase(req({ eventId: id, capacity: 250, services: { certificates: 400 }, couponCode: code }))).status).toBe(200)
    const ref = db.doc(`licenseOrders/lic_${id}`)
    const created = ((await ref.get()).get('createdAt') as import('firebase-admin/firestore').Timestamp).toMillis()
    await ref.update({ createdAt: new Date(created - ageMs) })        // the server timestamp, moved back (the test's clock stand-in)
    return id
  }
  async function held(o: { orderDocId: string; amount: number }, paymentId: string, reason: string) {
    const d = await order(o.orderDocId)
    expect(d).toMatchObject({ status: 'failed', failReason: 'coupon_exhausted', manualRefundHoldId: `license_hold_${o.orderDocId}` })
    expect((await db.doc(`failedRefunds/license_hold_${o.orderDocId}`).get()).data()).toMatchObject({ status: 'open', paymentId, amountPaise: o.amount, failDetail: `coupon_${reason}` })
    expect(await redemptions(o.orderDocId)).toHaveLength(0)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    ;({ POST: quote } = await import('@/app/api/licensing/checkout/quote/route'))
    engine = await import('@/lib/licensing/coupons/combinedPricing')
  }, T)
  beforeEach(() => { h.cfg = { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false, allowFreeOrder: false } })

  it('prices every eligible line, records a verifiable v2 order, charges exactly the payable, redeems once', async () => {
    const code = await seedCoupon({ usageLimit: 10, perOrganizerLimit: 3 })
    const o = await pending(code)
    const d = await order(o.orderDocId)
    // capacity 250 → 150 chargeable × ₹1.50 = ₹225; certificates 400 × ₹1.50 = ₹600; WhatsApp 200 × ₹0.20 = ₹40.
    expect(d.pricingVersion).toBe(2)
    expect(d.pricedLines.map((l: { line: string }) => l.line)).toEqual(['capacity', 'whatsapp', 'certificates'])
    const re = engine.priceFromSnapshots(d.capacityChange, d.serviceItems, d.couponApplication.terms, d.couponApplication.config)
    if (!re.ok) throw new Error(re.failure)
    expect(re.totals).toEqual(d.pricingTotals)
    expect(d.pricingTotals).toMatchObject({ eligibleTaxablePaise: 86500, discountTaxablePaise: 17300, netTaxablePaise: 69200, netGstPaise: 12456, payablePaise: 81656 })
    expect(o.amount).toBe(81656)                                       // Razorpay asked for EXACTLY the payable
    expect(d).toMatchObject({ amountPaise: 81656, razorpayAmountPaise: 81656, finalPricePaise: 81656, couponCode: code, settlementMode: 'razorpay' })
    expect(d.discountPaise).toBe(d.originalPricePaise - 81656)
    const pay = capture(o)
    expect((await confirmWith(o, pay)).status).toBe(200)
    expect((await post(captured(o, pay))).status).toBe(200)           // webhook replay
    expect((await confirmWith(o, pay)).status).toBe(200)              // confirm replay
    const paid = await order(o.orderDocId)
    expect(paid).toMatchObject({ status: 'paid', pricingVersion: 2, couponCode: code, amountPaise: 81656 })
    expect(paid.pricedLines).toEqual(d.pricedLines)                   // the v2 record survives settlement verbatim
    expect(await uses(code)).toBe(1)
    const red = await redemptions(o.orderDocId)
    expect(red).toHaveLength(1)
    expect(red[0]).toMatchObject({ orderType: 'lic', code, scope: 'combined', pricingVersion: 2, discountTaxablePaise: 17300, payablePaise: 81656, settlementMode: 'razorpay', razorpayPaymentId: pay })
    expect((await db.doc(`licenseCoupons/${code}/organizerRedemptions/${UID}`).get()).get('count')).toBe(1)
    const ledger = (await db.doc(`eventServiceAllowances/${o.id}`).get()).data()
    expect(ledger?.certificates?.purchased).toBe(400)
  }, T)

  it('a service-only purchase at a FREE capacity is discounted (no capacity fee needed)', async () => {
    const code = await seedCoupon()
    const o = await pending(code, { capacity: 100, services: { certificates: 1000 } })
    const d = await order(o.orderDocId)
    expect(d.pricedLines.map((l: { line: string }) => l.line)).toEqual(['certificates'])
    expect(d.pricingTotals).toMatchObject({ eligibleTaxablePaise: 150000, discountTaxablePaise: 30000, payablePaise: 141600 })
    const pay = capture(o)
    expect((await confirmWith(o, pay)).status).toBe(200)
    expect(await uses(code)).toBe(1)
  }, T)

  it('the live quote shows the SAME figures the purchase charges', async () => {
    const code = await seedCoupon()
    const id = await newDraft()
    const r = await quote(req({ eventId: id, capacity: 250, services: { certificates: 400, whatsapp: 200 }, couponCode: code }))
    const q = await r.json() as { coupon: { state: string; totals: { payablePaise: number } } }
    expect(q.coupon).toMatchObject({ state: 'applied', totals: { payablePaise: 81656 } })
  }, T)

  it('D13 — an edit and an expiry AFTER the order was priced are honoured; a pause is refused and the payment held', async () => {
    const c1 = await seedCoupon()
    const a = await pending(c1)
    await couponRef(c1).update({ value: 5, maxDiscountPaise: 1, version: 2, expiresAt: new Date(Date.now() - 1000).toISOString() })
    const p1 = capture(a)
    expect((await confirmWith(a, p1)).status).toBe(200)
    expect(await order(a.orderDocId)).toMatchObject({ status: 'paid', amountPaise: 81656 })   // frozen terms, never re-priced

    const c2 = await seedCoupon()
    const b = await pending(c2)
    await couponRef(c2).update({ paused: true })
    const p2 = capture(b)
    const r = await confirmWith(b, p2)
    expect(r.status).toBe(409)
    await held(b, p2, 'not_active')
    expect(await uses(c2)).toBe(0)
  }, T)

  it('the LAST use raced by two orders: exactly one activates, the other is held (usage_limit_reached)', async () => {
    const code = await seedCoupon({ usageLimit: 1 })
    const a = await pending(code)
    const b = await pending(code)
    const pa = capture(a), pb = capture(b)
    const [ra, rb] = await Promise.all([confirmWith(a, pa), confirmWith(b, pb)])
    expect([ra.status, rb.status].sort()).toEqual([200, 409])
    expect(await uses(code)).toBe(1)
    const loser = ra.status === 409 ? { ...a, pay: pa } : { ...b, pay: pb }
    await held(loser, loser.pay, 'usage_limit_reached')
  }, T)

  it('a tampered v2 order never activates (pricing_mismatch → held)', async () => {
    const code = await seedCoupon()
    const o = await pending(code)
    const d = await order(o.orderDocId)
    d.pricedLines[0].discountPaise += 100
    await db.doc(`licenseOrders/${o.orderDocId}`).update({ pricedLines: d.pricedLines })
    const pay = capture(o)
    expect((await confirmWith(o, pay)).status).toBe(409)
    await held(o, pay, 'pricing_mismatch')
  }, T)

  it('₹0 orders: refused while allowFreeOrder is OFF; with it ON the free order settles with no payment, once', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    const id = await newDraft()
    const off = await purchase(req({ eventId: id, capacity: 250, services: { certificates: 400 }, couponCode: code }))
    expect(off.status).toBe(422)
    expect(await off.json()).toMatchObject({ couponFailure: 'free_not_allowed' })
    expect((await db.doc(`licenseOrders/lic_${id}`).get()).exists).toBe(false)

    h.cfg.allowFreeOrder = true
    const before = h.orders.length
    const on = await purchase(req({ eventId: id, capacity: 250, services: { certificates: 400 }, couponCode: code }))
    expect(on.status).toBe(200)
    expect(await on.json()).toMatchObject({ pricePaise: 0, checkout: null, settlementMode: 'free_coupon' })
    expect(h.orders.length).toBe(before)                                 // no Razorpay order
    expect(await order(`lic_${id}`)).toMatchObject({ status: 'created', amountPaise: 0, razorpayOrderId: null, settlementMode: 'free_coupon' })
    expect((await confirmWith({ id, rzp: null }, null)).status).toBe(200)
    expect((await confirmWith({ id, rzp: null }, null)).status).toBe(200)
    expect(await order(`lic_${id}`)).toMatchObject({ status: 'paid', amountPaise: 0, settlementMode: 'free_coupon' })
    expect(await uses(code)).toBe(1)
    expect(await redemptions(`lic_${id}`)).toEqual([expect.objectContaining({ settlementMode: 'free_coupon', razorpayPaymentId: null })])
  }, T)

  it('a free order is NOT settled if allowFreeOrder was switched OFF after it was created (nothing charged, nothing held)', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    h.cfg.allowFreeOrder = true
    const id = await newDraft()
    expect((await purchase(req({ eventId: id, capacity: 250, couponCode: code }))).status).toBe(200)
    h.cfg.allowFreeOrder = false
    expect((await confirmWith({ id, rzp: null }, null)).status).toBe(409)
    expect(await order(`lic_${id}`)).toMatchObject({ status: 'created' })
    expect((await db.doc(`failedRefunds/license_hold_lic_${id}`).get()).exists).toBe(false)
    expect(await uses(code)).toBe(0)
  }, T)

  it('a payable below ₹1 is refused before any order exists — the discount is never silently reduced', async () => {
    const code = await seedCoupon({ type: 'fixed', value: 2000 })        // ₹20 off ₹20.40 of WhatsApp
    const id = await newDraft()
    const before = h.orders.length
    const r = await purchase(req({ eventId: id, capacity: 100, services: { whatsapp: 102 }, couponCode: code }))
    expect(r.status).toBe(422)
    expect(await r.json()).toMatchObject({ couponFailure: 'below_gateway_minimum' })
    expect(h.orders.length).toBe(before)
    expect((await db.doc(`licenseOrders/lic_${id}`).get()).exists).toBe(false)
  }, T)

  it('a legacy ACTIVATION coupon is unchanged: v1 order on a paid capacity; refused on a service-only purchase', async () => {
    // A coupon written BEFORE this change: no `scope` field at all.
    const code = await seedCoupon({ value: 50 })
    await couponRef(code).update({ scope: (await import('firebase-admin/firestore')).FieldValue.delete() })
    const o = await pending(code, { capacity: 250 })
    const d = await order(o.orderDocId)
    expect(d.pricingVersion).toBeUndefined()
    expect(d.couponCode).toBe(code)
    expect(d.amountPaise).toBe(13275)                                   // ₹265.50 activation, 50% off → ₹132.75 (GST-inclusive, v1 maths)
    const id = await newDraft()
    const r = await purchase(req({ eventId: id, capacity: 100, services: { certificates: 400 }, couponCode: code }))
    expect(r.status).toBe(422)
    expect((await r.json() as { message: string }).message).toMatch(/activation fee only/)
  }, T)

  // ── Final hardening (post Stage 9) ──────────────────────────────────────────────────────────────────────────

  it('HARDENING · a FAILED payment, then a successful retry on a NEW Razorpay order for the same licence: one redemption, +1 global, +1 organizer', async () => {
    const code = await seedCoupon({ usageLimit: 5, perOrganizerLimit: 2 })
    const a = await pending(code)
    // Attempt A: the payment FAILS (nothing captured). Nothing is redeemed and the order stays payable.
    const failedPay = `pay_cc1f${++h.seq}x${P}`
    h.payments.set(failedPay, { id: failedPay, order_id: a.rzp, amount: a.amount, currency: 'INR', status: 'failed', amount_refunded: 0 })
    const failedEvt = JSON.stringify({ entity: 'event', event: 'payment.failed', created_at: 1_790_000_000,
      payload: { payment: { entity: { id: failedPay, order_id: a.rzp, amount: a.amount, currency: 'INR', status: 'failed', notes: [] } } } })
    expect((await post(failedEvt)).status).toBeLessThan(500)
    expect(await order(a.orderDocId)).toMatchObject({ status: 'created', razorpayOrderId: a.rzp })
    expect(await uses(code)).toBe(0)
    // The organizer returns after the reuse window: the purchase route issues attempt B — a NEW Razorpay order on the same lic_.
    await db.doc(`licenseOrders/${a.orderDocId}`).update({ createdAt: new Date(Date.now() - 26 * 60_000) })
    const before = h.orders.length
    const r = await purchase(req({ eventId: a.id, capacity: 250, services: { certificates: 400, whatsapp: 200 }, couponCode: code }))
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(200)
    expect(h.orders.length).toBe(before + 1)
    const b = { id: a.id, orderDocId: a.orderDocId, rzp: h.orders[before].id, amount: h.orders[before].amount }
    expect(b.rzp).not.toBe(a.rzp)
    expect(b.amount).toBe(a.amount)                                        // the same frozen payable
    // Attempt B succeeds; the browser confirm and the capture webhook race, then both replay.
    const pay = capture(b)
    const [r1, r2] = await Promise.all([confirmWith(b, pay), post(captured(b, pay))])
    expect([r1.status, r2.status]).toEqual([200, 200])
    expect((await confirmWith(b, pay)).status).toBe(200)
    expect((await post(captured(b, pay))).status).toBe(200)
    expect(await order(a.orderDocId)).toMatchObject({ status: 'paid', razorpayOrderId: b.rzp })
    expect(await uses(code)).toBe(1)
    expect(await counter(code)).toBe(1)
    const red = await redemptions(a.orderDocId)
    expect(red).toHaveLength(1)
    expect(red[0]).toMatchObject({ redemptionId: `${a.orderDocId}__${b.rzp}`, razorpayOrderId: b.rzp, razorpayPaymentId: pay, settlementMode: 'razorpay' })
    expect((await db.doc(`licenseCouponRedemptions/${a.orderDocId}__${a.rzp}`).get()).exists).toBe(false)
  }, T)

  it('HARDENING · a confirmed FULL refund, then a new coupon purchase on the SAME licence: a second, separate attempt-level redemption', async () => {
    const code = await seedCoupon({ usageLimit: 5, perOrganizerLimit: 1 })
    const a = await pending(code)
    const p1 = capture(a)
    expect((await confirmWith(a, p1)).status).toBe(200)
    expect([await uses(code), await counter(code)]).toEqual([1, 1])
    // The confirmed full licence refund's committed end state (licenseAdminService RD-M5 / D5; the refund machinery itself is
    // proved in licenceRefundOutcome.emu): the order → 'refunded' and THIS organizer's existing counter − 1 in the same
    // transaction; the global currentUses is deliberately NOT decremented.
    await db.doc(`licenseOrders/${a.orderDocId}`).update({ status: 'refunded', refundClaimedFrom: 'paid' })
    await db.doc(`licenseCoupons/${code}/organizerRedemptions/${UID}`).set({ count: 0 }, { merge: true })
    expect([await uses(code), await counter(code)]).toEqual([1, 0])
    // A NEW checkout on the same licence order id, same coupon (perOrganizerLimit 1 is free again).
    const before = h.orders.length
    const r = await purchase(req({ eventId: a.id, capacity: 250, services: { certificates: 400, whatsapp: 200 }, couponCode: code }))
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(200)
    const b = { id: a.id, orderDocId: a.orderDocId, rzp: h.orders[before].id, amount: h.orders[before].amount }
    expect(b.rzp).not.toBe(a.rzp)
    const p2 = capture(b)
    expect((await confirmWith(b, p2)).status).toBe(200)
    expect((await post(captured(b, p2))).status).toBe(200)               // replay
    expect(await order(a.orderDocId)).toMatchObject({ status: 'paid', razorpayOrderId: b.rzp })
    expect(await uses(code)).toBe(2)                                      // never decremented, +1 for the new sale
    expect(await counter(code)).toBe(1)                                   // restored to 0, then +1
    const ids = (await redemptions(a.orderDocId)).map(x => x.redemptionId).sort()
    expect(ids).toEqual([`${a.orderDocId}__${a.rzp}`, `${a.orderDocId}__${b.rzp}`].sort())
    // a THIRD settlement attempt of the same paid checkout redeems nothing more
    expect((await confirmWith(b, p2)).status).toBe(200)
    expect(await uses(code)).toBe(2)
  }, T)

  it('HARDENING · D14 at confirmation: a ₹0 order confirmed 31 minutes after its server createdAt is refused — no grant, redemption or usage', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    const id = await freeOrderAged(code, 31 * 60_000)
    const r = await confirmWith({ id, rzp: null }, null)
    expect(r.status).toBe(409)
    const d = await order(`lic_${id}`)
    expect(d.status).not.toBe('paid')
    expect(d.manualRefundHoldId ?? null).toBeNull()
    expect((await db.doc(`failedRefunds/license_hold_lic_${id}`).get()).exists).toBe(false)   // nothing charged ⇒ nothing held
    expect(await uses(code)).toBe(0)
    expect(await counter(code)).toBeUndefined()
    expect(await redemptions(`lic_${id}`)).toHaveLength(0)
    expect((await db.doc(`eventServiceAllowances/${id}`).get()).get('certificates.purchased') ?? 0).toBe(0)
    expect(h.refundCalls).toBe(0)
    // a retry gives the same answer (the cron being late, halted or absent changes nothing)
    expect((await confirmWith({ id, rzp: null }, null)).status).toBe(409)
    expect(await uses(code)).toBe(0)
  }, T)

  it('HARDENING · D14 boundary: 29 minutes after createdAt a ₹0 order still settles (once); 30 minutes exactly is refused', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    const young = await freeOrderAged(code, 29 * 60_000)
    expect((await confirmWith({ id: young, rzp: null }, null)).status).toBe(200)
    expect(await order(`lic_${young}`)).toMatchObject({ status: 'paid', settlementMode: 'free_coupon' })
    expect(await uses(code)).toBe(1)
    expect(await redemptions(`lic_${young}`)).toHaveLength(1)
    const edge = await freeOrderAged(code, 30 * 60_000)
    expect((await confirmWith({ id: edge, rzp: null }, null)).status).toBe(409)
    expect(await uses(code)).toBe(1)
    expect(await redemptions(`lic_${edge}`)).toHaveLength(0)
  }, T)
})
