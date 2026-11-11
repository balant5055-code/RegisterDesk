// OP-A3 · LIC-4 — a licence coupon that was valid when the order was CREATED but is no longer redeemable when the
// payment SETTLES never activates the licence at the discount — proved on REAL Firestore through the REAL routes:
// the purchase route validates the coupon and creates a genuine discounted `lic_` order + Razorpay order; the coupon
// then changes; the payment settles through the browser confirm, the signed webhook or the sweep entry.
//
// Covered: paused / expired / archived / disabled-by-config / free-not-allowed / terms changed / deleted between
// checkout and settlement (refused, nothing redeemed, captured money HELD with the reason); a non-financial edit
// (activates); a ₹0 coupon order (refused, nothing held, nothing charged); exhausted between checkout and settlement;
// two orders racing for the LAST redemption; duplicate webhook + confirm race; retry after an interrupted confirm;
// PAY-9 refund-before-settlement. No refund / payout call is made.

import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withPublishAgreement } from '../helpers/publishAgreement'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const SECRET = `lic4_key_${P}`
const WHSEC = `lic4_whsec_${P}`
const UID = `lic4-org-${P}`

const h = vi.hoisted(() => ({
  seq: 0, refundCalls: 0,
  orders: [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  cfg: { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `lic4_whsec_${process.pid}` }))
vi.mock('@/lib/licensing/coupons', async orig => ({ ...(await orig<typeof import('@/lib/licensing/coupons')>()), getLicenseCouponsConfig: async () => ({ ...h.cfg }) }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_lic4', RAZORPAY_KEY_SECRET: `lic4_key_${process.pid}`,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_lic4_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async () => ({ items: [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('refunds disabled in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `lic4-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = { callerUid: `lic4-org-${process.pid}`, workspaceUid: `lic4-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx, authorizeWorkspace: async () => ({ ...ctx, ok: true, status: 200, error: '' }) }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

describeEmu('OP-A3 · LIC-4 · a licence coupon is re-validated at settlement', () => {
  let db: import('firebase-admin/firestore').Firestore
  let webhook: (r: NextRequest) => Promise<Response>
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm: (r: NextRequest) => Promise<Response>
  let car: typeof import('@/lib/licensing/captureAfterRefund')
  let n = 0

  function draftDoc(id: string) {
    return {
      id, uid: UID, status: 'draft', lifecycleStatus: 'draft', currentStep: 7, completedValues: Array(9).fill(null),
      eventType: 'sports', eventSubtype: 'marathon', customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
      visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
      pricing: { eventType: 'paid', feeModel: 'organizer_pays', passes: [{ id: 'pass_0', name: '10K', type: 'paid', price: 1500, unlimited: true, quantity: null, status: 'active', salesStartDate: '2026-01-01', salesEndDate: '2099-12-30' }] },
      eventDetails: { info: { name: `Lic4 ${id}` }, schedule: { startDate: '2099-12-31', startTime: '06:00', endDate: '2099-12-31', endTime: '12:00', timezone: 'Asia/Kolkata' } },
      licenseTier: 'free', publishedAt: null, registrationCapacity: 250, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
  }
  const req = (body: unknown) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) })
  const couponRef = (code: string) => db.doc(`licenseCoupons/${code}`)
  /** A live coupon (the shape the Super Admin service writes). */
  async function seedCoupon(over: Record<string, unknown> = {}) {
    const code = `LIC4C${++n}X${P}`
    await couponRef(code).set({
      code, description: 'launch offer', type: 'percentage', value: 50, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
      activatesAt: null, expiresAt: null, usageLimit: null, perOrganizerLimit: null, currentUses: 0,
      restrictions: { tiers: [], eventTypes: [] }, enabled: true, paused: false, archived: false, priority: 0, stackable: false,
      visibility: 'private', campaign: 'lic4', internalNotes: '', version: 1, createdBy: 'lic4-admin', createdAt: new Date(), updatedAt: new Date(), ...over,
    })
    return code
  }
  /** A genuine PENDING discounted activation order (the real purchase route) for a never-submitted draft. */
  async function pending(code: string) {
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true }, { merge: true })
    const id = `lic4-d${++n}-${P}`
    await db.doc(`users/${UID}/eventDrafts/${id}`).set(draftDoc(id))
    const before = h.orders.length
    const r = await purchase(req({ eventId: id, capacity: 250, couponCode: code }))
    const body = await r.json() as { discountPaise?: number; pricePaise: number }
    expect(r.status, JSON.stringify(body)).toBe(200)
    expect(body.discountPaise).toBeGreaterThan(0)
    const ord = h.orders.length > before ? h.orders[before] : null
    return { id, orderDocId: `lic_${id}`, rzp: ord?.id ?? null, amount: ord?.amount ?? 0, discount: body.discountPaise! }
  }
  function capture(o: { rzp: string | null; amount: number }) {
    const paymentId = `pay_lic4x${++h.seq}x${P}`
    h.payments.set(paymentId, { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', amount_refunded: 0 })
    return paymentId
  }
  const confirmWith = (o: { id: string; rzp: string | null }, paymentId: string | null) => confirm(req(o.rzp && paymentId ? {
    eventId: o.id, razorpay_order_id: o.rzp, razorpay_payment_id: paymentId,
    razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${o.rzp}|${paymentId}`).digest('hex'),
  } : { eventId: o.id }))
  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let evn = 0
  const post = (body: string, eventId = `evt_lic4_${P}_${++evn}`) => webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': eventId } }))
  const captured = (o: { rzp: string | null; amount: number }, paymentId: string) => JSON.stringify({ entity: 'event', event: 'payment.captured', created_at: 1_790_000_000,
    payload: { payment: { entity: { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', notes: [] } } } })
  const refund = (o: { rzp: string | null }, paymentId: string, refundId: string, amount: number) => JSON.stringify({ entity: 'event', event: 'refund.processed', created_at: 1_790_000_000, payload: {
    refund: { entity: { id: refundId, payment_id: paymentId, amount, currency: 'INR', status: 'processed', created_at: 1_790_000_000 } },
    payment: { entity: { id: paymentId, order_id: o.rzp, amount, currency: 'INR', status: 'captured', notes: [] } } } })

  const order = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).data()!
  const uses = async (code: string) => (await couponRef(code).get()).get('currentUses') as number | undefined
  const history = async (draftId: string) => (await db.collection('licenseHistory').where('eventId', '==', draftId).get()).size
  /** Refused at settlement: nothing redeemed, no licence, and — when money was captured — THE hold, with the reason. */
  async function refused(o: { id: string; orderDocId: string; amount: number }, code: string, reason: string, paymentId: string | null) {
    const d = await order(o.orderDocId)
    expect(d.status).not.toBe('paid')
    expect(await history(o.id)).toBe(0)
    expect((await couponRef(code).get()).exists ? await uses(code) : 'gone').toEqual((await couponRef(code).get()).exists ? 0 : 'gone')
    if (paymentId) {
      expect(d).toMatchObject({ status: 'failed', failReason: 'coupon_exhausted', manualRefundHoldId: `license_hold_${o.orderDocId}` })
      expect((await db.doc(`failedRefunds/license_hold_${o.orderDocId}`).get()).data()).toMatchObject({
        status: 'open', paymentId, amountPaise: o.amount, reason: 'coupon_exhausted', failDetail: `coupon_${reason}`,
      })
    } else {
      expect(d.status).toBe('created')
      expect((await db.doc(`failedRefunds/license_hold_${o.orderDocId}`).get()).exists).toBe(false)
    }
  }
  async function activated(o: { id: string; orderDocId: string; discount: number }, code: string) {
    const d = await order(o.orderDocId)
    expect(d).toMatchObject({ status: 'paid', couponCode: code, discountPaise: o.discount })
    expect(await uses(code)).toBe(1)
    expect(await history(o.id)).toBe(1)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    car = await import('@/lib/licensing/captureAfterRefund')
  }, T)
  beforeEach(() => { h.cfg = { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false } })

  it('baseline: a coupon still valid at settlement activates once at the discount; replays redeem nothing more', async () => {
    const code = await seedCoupon({ usageLimit: 5 })
    const o = await pending(code)
    const pay = capture(o)
    expect((await confirmWith(o, pay)).status).toBe(200)
    expect((await post(captured(o, pay))).status).toBe(200)
    expect((await confirmWith(o, pay)).status).toBe(200)
    await activated(o, code)
  }, T)

  it('PAUSED between checkout and the capture webhook: refused, nothing redeemed, the payment HELD (coupon_not_active)', async () => {
    const code = await seedCoupon()
    const o = await pending(code)
    await couponRef(code).update({ paused: true })
    const pay = capture(o)
    expect((await post(captured(o, pay))).status).toBe(200)
    expect((await post(captured(o, pay))).status).toBe(200)              // redelivery: the same hold, nothing else
    await refused(o, code, 'not_active', pay)
  }, T)

  it('EXPIRED between checkout and the browser confirm: 409 with the reason, the payment HELD (coupon_expired)', async () => {
    const code = await seedCoupon()
    const o = await pending(code)
    await couponRef(code).update({ expiresAt: new Date(Date.now() - 60_000).toISOString() })
    const pay = capture(o)
    const r = await confirmWith(o, pay)
    expect(r.status).toBe(409)
    const body = await r.json() as { code: string; couponRefusal: string; error: string }
    expect(body).toMatchObject({ code: 'COUPON_NOT_REDEEMABLE', couponRefusal: 'expired' })
    expect(body.error).toMatch(/expired/)
    await refused(o, code, 'expired', pay)
  }, T)

  it('ARCHIVED between checkout and the recovery sweep: held; DISABLED by business config: held; FREE-licence coupons switched off: refused', async () => {
    const c1 = await seedCoupon()
    const a = await pending(c1)
    await couponRef(c1).update({ archived: true, paused: true })
    const p1 = capture(a)
    expect(await car.recoverLicensePaymentCapturedGuarded(a.rzp!, p1, a.amount, 'INR', 'sweep')).toBe('handled')
    await refused(a, c1, 'not_active', p1)

    const c2 = await seedCoupon()
    const b = await pending(c2)
    h.cfg.enabled = false
    const p2 = capture(b)
    expect((await confirmWith(b, p2)).status).toBe(409)
    await refused(b, c2, 'coupons_disabled', p2)

    h.cfg.enabled = true
    const c3 = await seedCoupon({ type: 'free', value: 0 })
    const c = await pending(c3)                                            // ₹0: no Razorpay order, no payment
    expect(c.rzp).toBeNull()
    h.cfg.allowFreeLicense = false
    const r = await confirmWith(c, null)
    expect(r.status).toBe(409)
    expect((await r.json() as { error: string }).error).toMatch(/Nothing was charged/)
    await refused(c, c3, 'free_not_allowed', null)
  }, T)

  it('TERMS changed (value edited) ⇒ refused; a NON-financial edit (description, version bump) ⇒ activates at the order\'s discount', async () => {
    const c1 = await seedCoupon()
    const a = await pending(c1)
    await couponRef(c1).update({ value: 60, version: 2 })
    const p1 = capture(a)
    expect((await confirmWith(a, p1)).status).toBe(409)
    await refused(a, c1, 'terms_changed', p1)

    const c2 = await seedCoupon()
    const b = await pending(c2)
    await couponRef(c2).update({ description: 'renamed', campaign: 'lic4-renamed', version: 2 })
    const p2 = capture(b)
    expect((await confirmWith(b, p2)).status).toBe(200)
    await activated(b, c2)
  }, T)

  it('a ₹0 coupon order confirmed AFTER the coupon was paused: not activated, nothing held, nothing charged', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    const o = await pending(code)
    expect(o.rzp).toBeNull()
    await couponRef(code).update({ paused: true })
    expect((await confirmWith(o, null)).status).toBe(409)
    await refused(o, code, 'not_active', null)
    await couponRef(code).update({ paused: false })                       // resumed ⇒ the same order activates (free)
    expect((await confirmWith(o, null)).status).toBe(200)
    expect(await uses(code)).toBe(1)
  }, T)

  it('a coupon DELETED before settlement is refused — and no phantom coupon document is created by the redemption', async () => {
    const code = await seedCoupon()
    const o = await pending(code)
    await couponRef(code).delete()
    const pay = capture(o)
    expect((await post(captured(o, pay))).status).toBe(200)
    await refused(o, code, 'not_found', pay)
    expect((await couponRef(code).get()).exists).toBe(false)
  }, T)

  it('EXHAUSTED between checkout and settlement: refused (usage_limit_reached), the limit never exceeded', async () => {
    const code = await seedCoupon({ usageLimit: 3 })
    const o = await pending(code)
    await couponRef(code).update({ currentUses: 3 })
    const pay = capture(o)
    expect((await confirmWith(o, pay)).status).toBe(409)
    expect(await uses(code)).toBe(3)
    expect((await db.doc(`failedRefunds/license_hold_${o.orderDocId}`).get()).get('failDetail')).toBe('coupon_usage_limit_reached')
  }, T)

  it('two orders racing for the LAST redemption (confirm ‖ webhook ‖ confirm): exactly one activates; the other is held; currentUses = limit', async () => {
    for (let i = 0; i < 2; i++) {
      const code = await seedCoupon({ usageLimit: 1 })
      const a = await pending(code), b = await pending(code)              // both validated while one use remained
      const pa = capture(a), pb = capture(b)
      const rs = await Promise.all([confirmWith(a, pa), post(captured(b, pb)), confirmWith(b, pb)])
      for (const r of rs) expect([200, 409, 500]).toContain(r.status)
      await post(captured(a, pa)); await post(captured(b, pb))           // redeliveries settle anything left
      expect(await uses(code)).toBe(1)
      const states = [(await order(a.orderDocId)).status, (await order(b.orderDocId)).status].sort()
      expect(states).toEqual(['failed', 'paid'])
      expect((await history(a.id)) + (await history(b.id))).toBe(1)
    }
  }, T)

  it('duplicate webhook ‖ browser confirm of one payment, and a retry after an interrupted confirm: one redemption', async () => {
    const code = await seedCoupon({ usageLimit: 10, perOrganizerLimit: 10 })
    const o = await pending(code)
    const pay = capture(o)
    const rs = await Promise.all([post(captured(o, pay)), post(captured(o, pay)), confirmWith(o, pay)])
    for (const r of rs) expect(r.status).toBe(200)
    await activated(o, code)
    expect((await db.doc(`licenseCoupons/${code}/organizerRedemptions/${UID}`).get()).get('count')).toBe(1)

    const { recoverLicensePaymentCaptured } = await import('@/lib/licensing/licencePaymentRecovery')
    const q = await pending(code)
    const p2 = capture(q)
    expect(await recoverLicensePaymentCaptured(q.rzp!, p2, q.amount, 'INR', 'webhook')).toBe('handled')   // committed; the confirm's response is "lost"
    expect((await confirmWith(q, p2)).status).toBe(200)                  // the retry: idempotent
    expect(await uses(code)).toBe(2)
    expect((await db.doc(`licenseCoupons/${code}/organizerRedemptions/${UID}`).get()).get('count')).toBe(2)
  }, T)

  it('PAY-9 preserved: a coupon order whose payment was fully refunded before settlement is never activated and redeems nothing', async () => {
    const code = await seedCoupon()
    const o = await pending(code)
    const pay = capture(o)
    expect((await post(refund(o, pay, `rfnd_lic4f${P}`, o.amount))).status).toBe(200)
    expect((await post(captured(o, pay))).status).toBe(200)
    expect(await order(o.orderDocId)).toMatchObject({ status: 'created', captureAfterRefund: { paymentIds: [pay], refund: 'full' } })
    expect(await uses(code)).toBe(0)
    expect(h.refundCalls).toBe(0)
  }, T)
})
