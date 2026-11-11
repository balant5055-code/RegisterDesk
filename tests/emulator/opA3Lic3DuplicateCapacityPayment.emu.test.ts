// OP-A3 · LIC-3 — a capacity-change payment moves an event's capacity EXACTLY ONCE, and every captured payment on a
// capacity order is accounted for, whichever path sees it first — proved on REAL Firestore through the REAL routes:
// the capacity order route opens a genuine `cap_` order + Razorpay order; captures and refunds arrive through the
// signed registration webhook; the browser confirm and the sweep's guarded entry run on a mocked Razorpay.
//
// Covered: duplicate webhook delivery; duplicate (and concurrent) browser confirms; concurrent webhook + confirm;
// concurrent sweep + webhook; one payment presented against another order; a SECOND payment on one order (the LIC-3
// defect: the confirm answered it as a success and recorded nothing); retry after an interrupted confirm; capacity,
// licence history and the duplicate hold idempotent; PAY-9 full / partial refund; LIC-1 reversal + a refunded
// duplicate never reversing the credited order. No refund / payout call is made.

import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const SECRET = `lic3_key_${P}`
const WHSEC = `lic3_whsec_${P}`
const UID = `lic3-org-${P}`

const h = vi.hoisted(() => ({
  seq: 0, refundCalls: 0,
  orders: [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `lic3_whsec_${process.pid}` }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_lic3', RAZORPAY_KEY_SECRET: `lic3_key_${process.pid}`,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_lic3_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async () => ({ items: [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('refunds disabled in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `lic3-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = { callerUid: `lic3-org-${process.pid}`, workspaceUid: `lic3-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx, authorizeWorkspace: async () => ({ ...ctx, ok: true, status: 200, error: '' }) }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

describeEmu('OP-A3 · LIC-3 · a capacity payment applies exactly once; every capture is accounted for', () => {
  let db: import('firebase-admin/firestore').Firestore
  let webhook: (r: NextRequest) => Promise<Response>
  let capacityOrder: (r: NextRequest) => Promise<Response>
  let capacityConfirm: (r: NextRequest) => Promise<Response>
  let car: typeof import('@/lib/licensing/captureAfterRefund')
  let n = 0

  const req = (body: unknown) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) })

  /** A live capacity-model event at 1,206 and a genuine pending `cap_` order for 2,000 (the real order route). */
  async function pendingIncrease(from = 1206, to = 2000, slug?: string) {
    const ev = slug ?? `lic3-ev${++n}-${P}`
    if (!slug) {
      await db.doc(`events/${ev}`).set({ uid: UID, draftId: ev, totalCapacity: from, pricing: { eventType: 'paid' } })
      await db.doc(`eventLicenses/${ev}`).set({ eventId: ev, organizerUid: UID, tier: 'free', status: 'active', version: 2, amountPaise: 195_762, orderId: `lic_${ev}`, commercialModel: 'capacity', capacity: from })
    }
    const before = h.orders.length
    const r = await capacityOrder(req({ eventId: ev, capacity: to }))
    expect(r.status).toBe(200)
    const body = await r.json() as { orderId: string }
    const rzp = h.orders[before]
    return { ev, orderId: body.orderId, rzp: rzp.id, amount: rzp.amount, to }
  }
  /** A payment captured at Razorpay on the order (the organizer paid in the modal). */
  function capture(o: { rzp: string; amount: number }, over: Record<string, unknown> = {}) {
    const paymentId = `pay_lic3x${++h.seq}x${P}`
    h.payments.set(paymentId, { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', amount_refunded: 0, ...over })
    return paymentId
  }
  const confirmWith = (o: { ev: string; orderId: string; rzp: string }, paymentId: string, rzpOrderId = o.rzp) => capacityConfirm(req({
    eventId: o.ev, orderId: o.orderId, razorpay_order_id: rzpOrderId, razorpay_payment_id: paymentId,
    razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${rzpOrderId}|${paymentId}`).digest('hex'),
  }))
  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let evn = 0
  const post = (body: string, eventId = `evt_lic3_${P}_${++evn}`) => webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': eventId } }))
  const captured = (o: { rzp: string; amount: number }, paymentId: string) => JSON.stringify({ entity: 'event', event: 'payment.captured', created_at: 1_790_000_000,
    payload: { payment: { entity: { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', notes: [] } } } })
  const refund = (o: { rzp: string }, paymentId: string, refundId: string, amount: number) => JSON.stringify({ entity: 'event', event: 'refund.processed', created_at: 1_790_000_000, payload: {
    refund: { entity: { id: refundId, payment_id: paymentId, amount, currency: 'INR', status: 'processed', created_at: 1_790_000_000 } },
    payment: { entity: { id: paymentId, order_id: o.rzp, amount, currency: 'INR', status: 'captured', notes: [] } } } })
  const sweep = async (o: { orderId: string; rzp: string; amount: number }, paymentId: string) => {
    const order = { orderId: o.orderId, ...(await db.doc(`licenseOrders/${o.orderId}`).get()).data() } as never
    return car.settleServiceOrderCaptureGuarded({ order, razorpayOrderId: o.rzp, paymentId, amountPaise: o.amount, currency: 'INR', gatewayStatus: 'captured', source: 'sweep' })
  }

  const order = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).data()!
  const capacity = async (ev: string) => ({
    event: (await db.doc(`events/${ev}`).get()).get('totalCapacity') as number,
    licence: (await db.doc(`eventLicenses/${ev}`).get()).get('capacity') as number,
  })
  const history = async (orderId: string) => (await db.collection('licenseHistory').where('orderId', '==', orderId).get()).size
  const dupHold = async (paymentId: string) => (await db.doc(`failedRefunds/license_dup_${paymentId}`).get()).data()
  /** The invariant: applied once, by ONE credited payment; every other verified capture on the order is a duplicate hold. */
  async function appliedOnce(o: { ev: string; orderId: string; to: number }, payments: string[]) {
    expect(await capacity(o.ev)).toEqual({ event: o.to, licence: o.to })
    expect(await history(o.orderId)).toBe(1)
    const d = await order(o.orderId)
    expect(d.status).toBe('paid')
    expect(payments).toContain(d.razorpayPaymentId)
    for (const p of payments) {
      if (p === d.razorpayPaymentId) expect(await dupHold(p)).toBeUndefined()
      else expect(await dupHold(p)).toMatchObject({ kind: 'license_duplicate_payment', status: 'open', licenseOrderId: o.orderId, creditedPaymentId: d.razorpayPaymentId })
    }
    return d.razorpayPaymentId as string
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    ;({ POST: capacityOrder } = await import('@/app/api/licensing/capacity/order/route'))
    ;({ POST: capacityConfirm } = await import('@/app/api/licensing/capacity/confirm/route'))
    car = await import('@/lib/licensing/captureAfterRefund')
  }, T)

  it('duplicate webhook delivery (replay + redelivery under a new event id): capacity moves once, one history row, no duplicate hold', async () => {
    const o = await pendingIncrease()
    const a = capture(o)
    const body = captured(o, a)
    for (const id of [`evt_lic3_rep_${P}`, `evt_lic3_rep_${P}`, undefined, undefined]) expect((await post(body, id)).status).toBe(200)
    await appliedOnce(o, [a])
  }, T)

  it('duplicate browser confirms — sequential and concurrent — of the SAME payment: one apply, every answer a success', async () => {
    const o = await pendingIncrease()
    const a = capture(o)
    const rs = await Promise.all([confirmWith(o, a), confirmWith(o, a), confirmWith(o, a)])
    rs.push(await confirmWith(o, a))
    for (const r of rs) expect(r.status).toBe(200)
    const bodies = await Promise.all(rs.map(r => r.json() as Promise<{ alreadyApplied: boolean }>))
    expect(bodies.filter(b => !b.alreadyApplied)).toHaveLength(1)
    await appliedOnce(o, [a])
  }, T)

  it('concurrent webhook + browser confirm of the same payment, and concurrent sweep + webhook: applied once', async () => {
    const o = await pendingIncrease()
    const a = capture(o)
    const [w, c] = await Promise.all([post(captured(o, a)), confirmWith(o, a)])
    expect(w.status).toBe(200); expect(c.status).toBe(200)
    await appliedOnce(o, [a])

    const q = await pendingIncrease(2000, 2500, o.ev)
    const b = capture(q)
    const [s, w2] = await Promise.all([sweep(q, b), post(captured(q, b))])
    expect(['applied', 'already_applied']).toContain(s.kind)
    expect(w2.status).toBe(200)
    await appliedOnce(q, [b])
    expect(await capacity(o.ev)).toEqual({ event: 2500, licence: 2500 })
  }, T)

  it('LIC-3 · a SECOND verified payment on an already-paid order via the browser confirm: HELD (409), never applied, never acknowledged as success', async () => {
    const o = await pendingIncrease()
    const a = capture(o)
    expect((await post(captured(o, a))).status).toBe(200)
    const b = capture(o)                                                  // a second tab paid the same Razorpay order
    const r = await confirmWith(o, b)
    expect(r.status).toBe(409)
    expect(await r.json()).toMatchObject({ code: 'PAYMENT_HELD' })
    expect((await confirmWith(o, b)).status).toBe(409)                   // a retry: the same hold, not a second one
    expect(await dupHold(b)).toMatchObject({ detectedBy: ['confirm'] })
    // its webhook arriving later converges on THE SAME payment-keyed hold; the credited payment's confirm stays a success
    expect((await post(captured(o, b))).status).toBe(200)
    expect((await dupHold(b))!.detectedBy).toEqual(expect.arrayContaining(['confirm', 'webhook']))
    expect((await confirmWith(o, a)).status).toBe(200)
    expect((await db.collection('suspiciousPayments').where('paymentId', '==', b).get()).size).toBe(1)
    await appliedOnce(o, [a, b])
  }, T)

  it('conflicting payments racing on one order (confirm B ‖ webhook A ‖ sweep B): exactly one credited, the other held, capacity once', async () => {
    for (let i = 0; i < 3; i++) {
      const o = await pendingIncrease()
      const a = capture(o), b = capture(o)
      const [c, w, s] = await Promise.all([confirmWith(o, b), post(captured(o, a)), sweep(o, b)])
      expect([200, 409]).toContain(c.status)
      expect([200, 500]).toContain(w.status)
      expect(['applied', 'already_applied', 'held']).toContain(s.kind)
      await post(captured(o, a)); await post(captured(o, b))              // Razorpay redelivers anything unacknowledged
      const credited = await appliedOnce(o, [a, b])
      // the confirm told the truth: success only when B is the credited payment
      expect(c.status).toBe(credited === b ? 200 : 409)
    }
  }, T)

  it('one payment presented against ANOTHER order: refused by the confirm and held for review by the sweep — never applied there', async () => {
    const o = await pendingIncrease()
    const a = capture(o)
    expect((await confirmWith(o, a)).status).toBe(200)
    const q = await pendingIncrease(2000, 3000, o.ev)
    expect((await confirmWith(q, a, q.rzp)).status).toBe(400)            // fetched payment belongs to o's Razorpay order
    expect((await confirmWith(q, a, o.rzp)).status).toBe(400)            // o's Razorpay order is not q's
    const s = await sweep({ orderId: q.orderId, rzp: o.rzp, amount: q.amount }, a)
    expect(s).toMatchObject({ kind: 'held', reason: expect.stringMatching(/mismatch/) })
    expect((await order(q.orderId)).status).toBe('created')
    expect(await capacity(o.ev)).toEqual({ event: 2000, licence: 2000 })
    expect(await history(q.orderId)).toBe(0)
  }, T)

  it('retry after an interrupted confirm (apply committed, response lost): the retry is an idempotent success; nothing applied twice', async () => {
    const { applyCapacityChange } = await import('@/lib/licensing/capacityChange')
    const o = await pendingIncrease()
    const a = capture(o)
    expect((await applyCapacityChange({ eventId: o.ev, organizerUid: UID, orderId: o.orderId, razorpayOrderId: o.rzp, razorpayPaymentId: a })).kind).toBe('ok')
    const r = await confirmWith(o, a)
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ alreadyApplied: true, capacity: 2000 })
    expect((await post(captured(o, a))).status).toBe(200)
    expect((await sweep(o, a)).kind).toBe('already_applied')
    await appliedOnce(o, [a])
  }, T)

  it('PAY-9 preserved: a full refund before the confirm ⇒ 400 PAYMENT_REFUNDED, nothing applied; a partial refund ⇒ applied under LIC-1 review', async () => {
    const o = await pendingIncrease()
    const a = capture(o)
    expect((await post(refund(o, a, `rfnd_lic3f${P}`, o.amount))).status).toBe(200)
    const r = await confirmWith(o, a)
    expect(r.status).toBe(400)
    expect(await r.json()).toMatchObject({ code: 'PAYMENT_REFUNDED' })
    expect(await capacity(o.ev)).toEqual({ event: 1206, licence: 1206 })
    expect(await order(o.orderId)).toMatchObject({ status: 'created', captureAfterRefund: { paymentIds: [a], refund: 'full' } })

    const q = await pendingIncrease()
    const b = capture(q)
    expect((await post(refund(q, b, `rfnd_lic3p${P}`, 1_000))).status).toBe(200)
    expect((await confirmWith(q, b)).status).toBe(200)
    await appliedOnce(q, [b])
    expect((await order(q.orderId)).paymentReversal).toMatchObject({ state: 'partial', refundedPaise: 1_000, reviewOpen: true })
  }, T)

  it('LIC-1 preserved: the credited payment refunded ⇒ reversal hold; the DUPLICATE refunded (its hold resolved) never reverses the credited order', async () => {
    const o = await pendingIncrease()
    const a = capture(o), b = capture(o)
    expect((await confirmWith(o, a)).status).toBe(200)
    expect((await confirmWith(o, b)).status).toBe(409)
    expect((await post(refund(o, b, `rfnd_lic3d${P}`, o.amount))).status).toBe(200)   // Super Admin refunded the duplicate
    expect((await order(o.orderId)).paymentReversal).toBeUndefined()
    expect((await db.doc(`eventLicenses/${o.ev}`).get()).get(`paymentReversals.${o.orderId}`)).toBeUndefined()
    expect((await post(refund(o, a, `rfnd_lic3c${P}`, o.amount))).status).toBe(200)
    expect((await order(o.orderId)).paymentReversal).toMatchObject({ state: 'reversed', refundedPaise: o.amount })
    expect((await db.doc(`eventLicenses/${o.ev}`).get()).get(`paymentReversals.${o.orderId}`)).toBeTruthy()
    expect(await capacity(o.ev)).toEqual({ event: 2000, licence: 2000 })   // LIC-1 never lowers capacity; it blocks new seats
    expect(h.refundCalls).toBe(0)
  }, T)
})
