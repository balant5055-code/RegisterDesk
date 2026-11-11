// OP-A2 — shared checkout / Razorpay webhook integrity, on REAL Firestore through the REAL webhook routes:
//   PAY-4  a donation refund applies ONLY to the donation's own stored payment (notes are a routing hint, never
//          ownership); a mismatch changes nothing about the donation and is recorded durably for review
//   PAY-5  a captured registration payment with a mismatched amount is acknowledged only once its review record
//          durably exists (idempotent per payment); a failed write ⇒ non-2xx ⇒ redelivery records it
//   PAY-6  a missing / empty webhook secret refuses processing on BOTH webhook URLs; the value is never logged
//   PAY-8  the donation webhook's event document keeps ids / money facts only — no payer personal data — and an
//          event that names no donation writes nothing at all
// Synthetic data only; the Razorpay client is a stub that refuses every call (no gateway traffic).

import crypto from 'crypto'
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const WHSEC = `opa2_whsec_${P}_do_not_log`

const h = vi.hoisted(() => ({ secret: '', logs: [] as string[], gatewayCalls: 0 }))
vi.mock('@/lib/env', async orig => {
  const real = await orig<typeof import('@/lib/env')>()
  return { ...real, get RAZORPAY_WEBHOOK_SECRET() { return h.secret } }
})
vi.mock('@/lib/razorpay/client', () => {
  const refuse = async () => { h.gatewayCalls++; throw new Error('gateway disabled in this suite') }
  return {
    RAZORPAY_KEY_ID: 'rzp_test_opa2', RAZORPAY_KEY_SECRET: 'opa2_key_secret',
    razorpay: { payments: { fetch: refuse, refund: refuse, fetchMultipleRefund: refuse }, orders: { fetch: refuse, fetchPayments: refuse } },
  }
})
vi.mock('@/lib/monitoring/sentry', async orig => {
  const rec = (...a: unknown[]) => { h.logs.push(JSON.stringify(a, (_k, v) => (v instanceof Error ? v.message : v))) }
  return { ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: rec, captureError: rec, captureWebhookError: rec }
})
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))

describeEmu('OP-A2 · shared checkout / Razorpay webhook integrity', () => {
  let db: import('firebase-admin/firestore').Firestore
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let svc: typeof import('@/lib/donations/refundService')
  let flags: typeof import('@/lib/payments/flagSuspicious')
  let donationHook: (r: NextRequest) => Promise<Response>
  let registrationHook: (r: NextRequest) => Promise<Response>
  let n = 0
  const consoleSpies: Array<{ mockRestore: () => void }> = []

  const org = () => `opa2-org-${P}-${++n}`
  const don = async (id: string) => (await db.doc(`donations/${id}`).get()).data() ?? {}
  const wallet = async (uid: string) => (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
  const reversals = async (donationId: string) => (await db.collection('platformTransactions').where('parentTransactionId', '==', `ptx_${donationId}`).get()).size
  const gwRefund = async (id: string) => (await db.doc(`gatewayRefunds/${id}`).get()).data()
  const refundRec = async (id: string) => (await db.doc(`donationRefunds/${id}`).get()).exists

  /** A completed donation with its settlement row — the donation's OWN payment is `pay_${id}`. */
  async function donation(uid: string, gross: number, o: { storedPayment?: boolean } = {}) {
    const id = `opa2d${P}x${++n}`
    await credit({
      id: `ptx_${id}`, type: 'donation', category: 'donation', organizerUid: uid, entityId: `opa2-camp-${P}`, entityType: 'campaign',
      sourceId: id, sourceType: 'donation', payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: gross, platformFeeBasePaise: 0,
      platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: gross, feeModel: 'organizer_pays',
      planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `pay_${id}`, gatewayOrderId: `order_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: gross, feesTotalPaise: 0, netSettlementPaise: gross } as never)
    await db.doc(`donations/${id}`).set({
      amountPaise: gross, campaignId: `opa2-camp-${P}`, campaignSlug: `opa2-camp-${P}`, organizerUid: uid, donorEmail: `d${n}@opa2.invalid`, donorName: 'D',
      isAnonymous: false, status: 'successful', refundedAmountPaise: 0, pendingRefundPaise: 0, razorpayOrderId: `order_${id}`,
      ...(o.storedPayment === false ? {} : { razorpayPaymentId: `pay_${id}` }),
    })
    return { id, paymentId: `pay_${id}`, orderId: `order_${id}` }
  }

  const sign = (body: string) => crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
  function post(hook: (r: NextRequest) => Promise<Response>, url: string, body: string, eventId?: string) {
    return hook(new NextRequest(url, { method: 'POST', body, headers: {
      'content-type': 'application/json', 'x-razorpay-signature': sign(body), ...(eventId ? { 'x-razorpay-event-id': eventId } : {}),
    } }))
  }
  /** A signed refund event; the PAYMENT entity's notes name `notesDonationId` (what a browser checkout can set). */
  function refundBody(event: 'refund.processed' | 'refund.failed', o: { refundId: string; paymentId: string; orderId: string; amount: number; notesDonationId?: string; extraPayment?: Record<string, unknown> }) {
    return JSON.stringify({ entity: 'event', event, created_at: 1_790_000_000, payload: {
      refund:  { entity: { id: o.refundId, payment_id: o.paymentId, amount: o.amount, currency: 'INR', status: event === 'refund.failed' ? 'failed' : 'processed', created_at: 1_790_000_000, ...(event === 'refund.failed' ? { error_description: 'bank rejected' } : {}) } },
      payment: { entity: { id: o.paymentId, order_id: o.orderId, amount: o.amount, currency: 'INR', status: 'captured', notes: o.notesDonationId ? { donationId: o.notesDonationId } : [], ...(o.extraPayment ?? {}) } },
    } })
  }
  const donationEvent = (body: string, eventId: string) => post(donationHook, 'http://x/api/razorpay/webhook', body, eventId)
  const registrationEvent = (body: string) => post(registrationHook, 'http://x/api/webhooks/razorpay', body, `evt_reg_${P}_${++n}`)
  let ev = 0
  const eid = () => `evt_opa2_${P}_${++ev}`

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    h.secret = WHSEC
    for (const m of ['log', 'warn', 'error', 'info'] as const) {
      consoleSpies.push(vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { h.logs.push(a.map(x => (x instanceof Error ? x.message : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')) }))
    }
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    credit = (await import('@/lib/firebase/firestore/platformTransactions')).recordPlatformTransactionAndCredit
    svc = await import('@/lib/donations/refundService')
    flags = await import('@/lib/payments/flagSuspicious')
    ;({ POST: donationHook } = await import('@/app/api/razorpay/webhook/route'))
    ;({ POST: registrationHook } = await import('@/app/api/webhooks/razorpay/route'))
  }, T)
  beforeEach(() => { h.secret = WHSEC })
  afterAll(() => {
    // PAY-6 — across EVERY path this suite drove (accepted, refused, mismatched, failed writes), the secret never logged
    expect(h.logs.join('\n')).not.toContain(WHSEC)
    for (const s of consoleSpies) s.mockRestore()
  })

  // ─── PAY-4 ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('PAY-4 · donation refund ↔ the donation\'s own payment', () => {
    it('a refund of the donation\'s OWN payment is applied exactly once (duplicates and concurrent deliveries add nothing)', async () => {
      const uid = org(); const d = await donation(uid, 50_000)
      const body = refundBody('refund.processed', { refundId: `rfnd_opa2ok${P}${n}`, paymentId: d.paymentId, orderId: d.orderId, amount: 20_000, notesDonationId: d.id })
      const res = await Promise.all([donationEvent(body, eid()), donationEvent(body, eid()), donationEvent(body, eid())])
      expect(res.map(r => r.status)).toEqual([200, 200, 200])
      expect((await don(d.id)).refundedAmountPaise).toBe(20_000)
      expect(await reversals(d.id)).toBe(1)
      expect(await gwRefund(`rfnd_opa2ok${P}${n}`)).toBeUndefined()   // a bound refund is NOT a review item
      // the same event id again: a duplicate, nothing changes
      const again = await donationEvent(body, `evt_opa2_${P}_${ev}`)
      expect(again.status).toBe(200)
      expect((await don(d.id)).refundedAmountPaise).toBe(20_000)
      expect(await reversals(d.id)).toBe(1)
    }, T)

    async function expectUntouched(d: { id: string }, uid: string, before: Record<string, unknown>) {
      const after = await don(d.id)
      expect(after.refundedAmountPaise).toBe(0)
      expect(after.status).toBe('successful')
      expect(after.pendingRefundPaise ?? 0).toBe(0)
      expect(await reversals(d.id)).toBe(0)
      const w = await wallet(uid)
      expect({ pending: w.pendingPaise, available: w.availablePaise }).toEqual({ pending: before.pendingPaise, available: before.availablePaise })
    }

    it('a refund of a DIFFERENT payment whose notes name the donation (duplicate capture on its order) changes nothing — recorded for review', async () => {
      const uid = org(); const d = await donation(uid, 50_000)
      const before = await wallet(uid)
      const refundId = `rfnd_opa2dup${P}${n}`
      const body = refundBody('refund.processed', { refundId, paymentId: `pay_opa2dup${P}${n}`, orderId: d.orderId, amount: 50_000, notesDonationId: d.id })
      const r = await donationEvent(body, eid())
      expect(r.status).toBe(200)
      await expectUntouched(d, uid, before)
      expect(await refundRec(refundId)).toBe(false)          // no donation refund record ⇒ no drain / retry can ever apply it
      const g = await gwRefund(refundId)
      expect(g).toMatchObject({ status: 'processed', entitlementAction: 'none_recording_only', review: { state: 'open' } })
      expect(g!.problems).toContain('donation_refund_donation_payment_mismatch')
      // redelivered (a NEW event id) and replayed (same id): still nothing applied, still ONE review record
      expect((await donationEvent(body, eid())).status).toBe(200)
      expect((await donationEvent(body, `evt_opa2_${P}_${ev}`)).status).toBe(200)
      await expectUntouched(d, uid, before)
      expect(((await gwRefund(refundId))!.history as unknown[]).length).toBe(1)
    }, T)

    it('a REGISTRATION payment refund carrying manipulated donation notes, delivered to BOTH webhook URLs, never touches the donation', async () => {
      const uid = org(); const d = await donation(uid, 30_000)
      const before = await wallet(uid)
      const refundId = `rfnd_opa2reg${P}${n}`
      const body = refundBody('refund.processed', { refundId, paymentId: `pay_opa2reg${P}${n}`, orderId: `order_opa2reg${P}${n}`, amount: 30_000, notesDonationId: d.id })
      const [a, b] = await Promise.all([donationEvent(body, eid()), registrationEvent(body)])
      expect(a.status).toBe(200)
      expect(b.status).toBeLessThan(500)
      await expectUntouched(d, uid, before)
      expect(await refundRec(refundId)).toBe(false)
      expect((await gwRefund(refundId))!.problems).toContain('donation_refund_donation_payment_mismatch')
    }, T)

    it('concurrent deliveries of a mismatched refund apply nothing and record one review item', async () => {
      const uid = org(); const d = await donation(uid, 40_000)
      const before = await wallet(uid)
      const refundId = `rfnd_opa2cc${P}${n}`
      const body = refundBody('refund.processed', { refundId, paymentId: `pay_opa2cc${P}${n}`, orderId: d.orderId, amount: 40_000, notesDonationId: d.id })
      const res = await Promise.all([1, 2, 3, 4].map(() => donationEvent(body, eid())))
      for (const r of res) expect([200, 500]).toContain(r.status)   // a lost transaction race is released (500) and redelivered — never applied
      await expectUntouched(d, uid, before)
      expect(await gwRefund(refundId)).toBeDefined()
    }, T)

    it('a refund.failed for another payment changes nothing (recorded as a failed gateway refund for review)', async () => {
      const uid = org(); const d = await donation(uid, 25_000)
      const before = await wallet(uid)
      const refundId = `rfnd_opa2f${P}${n}`
      const r = await donationEvent(refundBody('refund.failed', { refundId, paymentId: `pay_opa2f${P}${n}`, orderId: d.orderId, amount: 25_000, notesDonationId: d.id }), eid())
      expect(r.status).toBe(200)
      await expectUntouched(d, uid, before)
      expect(await refundRec(refundId)).toBe(false)
      expect(await gwRefund(refundId)).toMatchObject({ status: 'failed' })
    }, T)

    it('a donation with NO recorded payment, and a malformed refund payment id, both fail closed', async () => {
      const uid = org(); const d = await donation(uid, 10_000, { storedPayment: false })
      const before = await wallet(uid)
      const refundId = `rfnd_opa2nr${P}${n}`
      expect((await donationEvent(refundBody('refund.processed', { refundId, paymentId: d.paymentId, orderId: d.orderId, amount: 10_000, notesDonationId: d.id }), eid())).status).toBe(200)
      await expectUntouched(d, uid, before)
      expect((await gwRefund(refundId))!.problems).toContain('donation_refund_donation_payment_unrecorded')

      const d2 = await donation(uid, 10_000)
      const before2 = await wallet(uid)
      const bad = `rfnd_opa2bad${P}${n}`
      const evId = eid()
      expect((await donationEvent(refundBody('refund.processed', { refundId: bad, paymentId: 'not a payment id', orderId: d2.orderId, amount: 10_000, notesDonationId: d2.id }), evId)).status).toBe(200)
      await expectUntouched(d2, uid, before2)
      expect(await refundRec(bad)).toBe(false)
      const evDoc = (await db.collection('paymentEvents').where('providerEventId', '==', evId).get()).docs[0]?.data()
      expect(evDoc).toMatchObject({ result: 'failed' })
      expect(String(evDoc!.resultDetail)).toContain('refund_payment_mismatch_unrecordable:refund_payment_id_invalid')
    }, T)

    it('recovery paths cannot apply a mismatched refund: the outcome service refuses, and a legacy mismatched record is never accounted', async () => {
      const uid = org(); const d = await donation(uid, 60_000)
      const before = await wallet(uid)
      // the organizer / recovery entry point with another payment id: refused, nothing written
      const r = await svc.settleDonationRefundOutcome({ donationId: d.id, refundId: `rfnd_opa2rec${P}${n}`, paymentId: `pay_other${P}${n}`, amountPaise: 60_000,
        gatewayStatus: 'processed', evidence: 'webhook_refund_processed', source: 'recovery' })
      expect(r).toMatchObject({ record: 'payment_mismatch', applied: false, mismatch: 'donation_payment_mismatch' })
      expect(await refundRec(`rfnd_opa2rec${P}${n}`)).toBe(false)
      // a record that a pre-fix delivery could have written for another payment: the accounting refuses it
      const legacy = `rfnd_opa2leg${P}${n}`
      await db.doc(`donationRefunds/${legacy}`).set({ id: legacy, donationId: d.id, campaignId: `opa2-camp-${P}`, campaignSlug: `opa2-camp-${P}`, organizerUid: uid,
        razorpayRefundId: legacy, razorpayPaymentId: `pay_other${P}${n}`, amountPaise: 60_000, reason: 'gateway_refund', status: 'pending', initiatedBy: 'webhook', createdAt: new Date() })
      await expect(svc.applyDonationRefundAccounting(legacy)).rejects.toThrow(/REFUND_PAYMENT_MISMATCH/)
      await expectUntouched(d, uid, before)
      expect((await db.doc(`donationRefunds/${legacy}`).get()).get('status')).toBe('pending')
    }, T)
  })

  // ─── PAY-8 ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('PAY-8 · stored webhook events', () => {
    it('a donation event keeps ids and money facts only — no payer personal data', async () => {
      const uid = org(); const d = await donation(uid, 15_000)
      const evId = eid()
      const body = refundBody('refund.processed', { refundId: `rfnd_opa2p8${P}${n}`, paymentId: d.paymentId, orderId: d.orderId, amount: 5_000, notesDonationId: d.id,
        extraPayment: { email: 'payer.private@opa2.invalid', contact: '+919812345678', vpa: 'payer@okbank', card: { last4: '4242', name: 'Card Holder' },
          bank: 'HDFC', description: 'Donation by Card Holder', acquirer_data: { rrn: '123456789012' }, notes: { donationId: d.id, donorName: 'Private Name' } } })
      expect((await donationEvent(body, evId)).status).toBe(200)
      const doc = (await db.collection('paymentEvents').where('providerEventId', '==', evId).get()).docs[0]?.data()
      expect(doc).toBeDefined()
      const stored = JSON.stringify(doc!.rawPayload)
      for (const pii of ['payer.private@opa2.invalid', '+919812345678', 'payer@okbank', '4242', 'Card Holder', 'Private Name', 'HDFC']) expect(stored).not.toContain(pii)
      expect(doc!.rawPayload).toMatchObject({ event: 'refund.processed', payment: { id: d.paymentId, order_id: d.orderId, amount: 5_000, acquirer_data: { rrn: '123456789012' }, notes: { donationId: d.id } }, refund: { id: `rfnd_opa2p8${P}${n}`, amount: 5_000 } })
      expect(typeof doc!.bodySha256).toBe('string')
    }, T)

    it('an event that names no donation is acknowledged and NOTHING is stored', async () => {
      const evId = eid()
      const body = JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: { id: `pay_opa2reg${P}`, order_id: `order_opa2reg${P}`, amount: 100, currency: 'INR', status: 'captured', email: 'someone@opa2.invalid', notes: [] } } } })
      expect((await donationEvent(body, evId)).status).toBe(200)
      expect((await db.collection('paymentEvents').where('providerEventId', '==', evId).get()).size).toBe(0)
    }, T)
  })

  // ─── PAY-6 ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('PAY-6 · missing / empty webhook secret', () => {
    for (const label of ['empty', 'missing'] as const) {
      it(`${label} secret: both webhook URLs refuse; no payment or refund state changes`, async () => {
        const uid = org(); const d = await donation(uid, 12_000)
        const before = await wallet(uid)
        const body = refundBody('refund.processed', { refundId: `rfnd_opa2s${P}${n}`, paymentId: d.paymentId, orderId: d.orderId, amount: 12_000, notesDonationId: d.id })
        const evId = eid()
        const sig = sign(body)
        h.secret = label === 'empty' ? '' : (undefined as unknown as string)
        // a body "signed" with the empty key, and one signed with the real key: neither is processed
        const emptySig = crypto.createHmac('sha256', '').update(body).digest('hex')
        for (const s of [sig, emptySig]) {
          const dr = await donationHook(new NextRequest('http://x/api/razorpay/webhook', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': s, 'x-razorpay-event-id': evId } }))
          expect(dr.status).toBe(503)
          const rr = await registrationHook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': s } }))
          expect(rr.status).toBe(400)
        }
        h.secret = WHSEC
        expect((await db.collection('paymentEvents').where('providerEventId', '==', evId).get()).size).toBe(0)
        await (async () => { const a = await don(d.id); expect(a.refundedAmountPaise).toBe(0); expect(await reversals(d.id)).toBe(0); const w = await wallet(uid); expect(w.availablePaise).toBe(before.availablePaise) })()
        expect(await refundRec(`rfnd_opa2s${P}${n}`)).toBe(false)
      }, T)
    }
  })

  // ─── PAY-5 ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('PAY-5 · amount-mismatch capture on the registration webhook', () => {
    async function intent() {
      const orderId = `order_opa2p5_${P}_${++n}`
      const { Timestamp } = await import('firebase-admin/firestore')
      await db.doc(`paymentIntents/${orderId}`).set({
        orderId, eventSlug: `opa2-ev-${P}`, passId: 'p', passName: 'Pass', passCapacity: null, eventName: 'OPA2', organizerUid: `opa2-org-${P}`,
        amount: 10_000, currency: 'INR', attendee: { name: 'A', email: `a${n}@opa2.invalid`, formResponses: {} }, status: 'created',
        createdAt: Timestamp.fromMillis(Date.now() - 20 * 60_000), updatedAt: Timestamp.now(),
      })
      return orderId
    }
    const captured = (orderId: string, paymentId: string, amount: number) => JSON.stringify({ entity: 'event', event: 'payment.captured',
      payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency: 'INR', status: 'captured', notes: [] } } } })
    const flagKey = (paymentId: string) => flags.suspiciousPaymentKey({ source: 'registration', reason: 'amount_mismatch', paymentId })!
    const regsFor = async (orderId: string) => (await db.collection('registrations').where('razorpayOrderId', '==', orderId).get()).size

    it('records ONE durable review flag and acknowledges; a replay adds nothing and creates no registration', async () => {
      const orderId = await intent(); const paymentId = `pay_opa2p5a${P}${n}`
      expect((await registrationEvent(captured(orderId, paymentId, 9_900))).status).toBe(200)
      expect((await db.doc(`suspiciousPayments/${flagKey(paymentId)}`).get()).data()).toMatchObject({ source: 'registration', reason: 'amount_mismatch', expectedAmountPaise: 10_000, actualAmountPaise: 9_900, reviewed: false })
      expect((await db.doc(`paymentIntents/${orderId}`).get()).get('status')).toBe('registration_failed')   // markPaymentIntentFailed's terminal state
      expect((await registrationEvent(captured(orderId, paymentId, 9_900))).status).toBe(200)
      expect((await db.collection('suspiciousPayments').where('paymentId', '==', paymentId).get()).size).toBe(1)
      expect(await regsFor(orderId)).toBe(0)
    }, T)

    it('a FAILED flag write is never acknowledged (500 ⇒ redelivery); the redelivery records it and acknowledges', async () => {
      const orderId = await intent(); const paymentId = `pay_opa2p5b${P}${n}`
      const orig = db.runTransaction.bind(db)
      const spy = vi.spyOn(db, 'runTransaction').mockImplementation((async (fn: (tx: FirebaseFirestore.Transaction) => unknown, opts?: never) =>
        orig(async tx => {
          const get = tx.get.bind(tx) as (q: unknown) => unknown
          ;(tx as unknown as { get: unknown }).get = (q: { path?: string }) => (typeof q?.path === 'string' && q.path.startsWith('suspiciousPayments/')
            ? Promise.reject(new Error('simulated Firestore outage')) : get(q))
          return fn(tx)
        }, opts)) as never)
      try {
        expect((await registrationEvent(captured(orderId, paymentId, 12_345))).status).toBe(500)
        expect((await db.doc(`suspiciousPayments/${flagKey(paymentId)}`).get()).exists).toBe(false)
      } finally { spy.mockRestore() }
      expect((await registrationEvent(captured(orderId, paymentId, 12_345))).status).toBe(200)
      expect((await db.doc(`suspiciousPayments/${flagKey(paymentId)}`).get()).exists).toBe(true)
      expect(await regsFor(orderId)).toBe(0)
    }, T)
  })

  it('no Razorpay call was made by any path in this suite', () => { expect(h.gatewayCalls).toBe(0) })
})
