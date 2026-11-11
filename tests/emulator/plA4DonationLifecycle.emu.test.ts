// PL-A4 · P1-04…P1-07 — the donation payment lifecycle on REAL Firestore, through the REAL donation webhook
// (/api/razorpay/webhook), the REAL browser verify route (/api/donations/verify), the real donation service
// (initiate → gateway order → completeDonation / failDonation), the real ledger + organizer credit, and the real
// capture-recovery sweep.
//
//   P1-04  the event identity is the x-razorpay-event-id header (Razorpay's body has no top-level id)
//   P1-05  a captured payment after an earlier failed attempt completes the donation (never a refunded one)
//   P1-06  a late / duplicate / concurrent payment.failed never overwrites a successful donation
//   P1-07  a transient failure while completing a capture is retried (500 → redelivery) and swept, exactly once
//
// Stubbed: the Razorpay SDK (in-memory gateway — no network, no real payment, no refund), fee config, rate limiter,
// Sentry. Synthetic data only.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const WHSEC = 'pla4_webhook_secret'
const KEY = 'pla4_key_secret'
const AMOUNT_RUPEES = 500
const AMOUNT = AMOUNT_RUPEES * 100

const fx = vi.hoisted(() => ({
  seq: 0,
  /** orderId → payments at the gateway (Razorpay entity shape) */
  payments: new Map<string, Array<Record<string, unknown>>>(),
  fetchMode: 'normal' as 'normal' | 'throw' | 'hang',
  refundCalls: 0,
  /** fail the next N donation-completion transaction reads of donations/{id} */
  failCompletion: 0,
}))

vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC, RAZORPAY_KEY_SECRET: KEY }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pla4', RAZORPAY_KEY_SECRET: KEY,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_pla4_${process.pid}_${++fx.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => {
        if (fx.fetchMode === 'throw') throw new Error('gateway unavailable')
        if (fx.fetchMode === 'hang') return new Promise(() => undefined)
        return { items: fx.payments.get(orderId) ?? [] }
      },
    },
    payments: {
      fetch: async (id: string) => {
        if (fx.fetchMode === 'throw') throw new Error('gateway unavailable')
        if (fx.fetchMode === 'hang') return new Promise(() => undefined)
        for (const list of fx.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async () => { fx.refundCalls++; throw new Error('NO REFUNDS in this suite') },
    },
  },
}))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) }))
vi.mock('@/lib/platform/pricing/resolver', async orig => ({
  ...(await orig<typeof import('@/lib/platform/pricing/resolver')>()),
  resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }),
}))
vi.mock('@/lib/billing/feeEngine', async orig => ({
  ...(await orig<typeof import('@/lib/billing/feeEngine')>()),
  getFeePlanForOrganizer: async () => ({ planTier: 'starter', feeConfigId: 'plan:starter' }),
}))
vi.mock('@/lib/fees/resolveFeeConfig', async orig => ({
  ...(await orig<typeof import('@/lib/fees/resolveFeeConfig')>()),
  resolveFeeConfig: async () => ({ platformFeePercentBps: 200, platformFeeFixedPaise: 0, platformFeeMinPaise: 0, platformFeeMaxPaise: 0,
    gatewayFeePercentBps: 200, gatewayFeeFixedPaise: 0, gstRatePercent: 18 }),
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined }))
vi.mock('@/lib/crm/service', async orig => ({ ...(await orig<typeof import('@/lib/crm/service')>()), crmRecordDonation: () => undefined }))

const sigOf = (body: string) => crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
const checkoutSig = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY).update(`${orderId}|${payId}`).digest('hex')
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })

describeEmu('PL-A4 · donation payment lifecycle (real routes, real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let webhook: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let svc: typeof import('@/lib/donations/donationService')
  let gw: typeof import('@/lib/razorpay/donationGateway')
  let sweep: typeof import('@/lib/donations/capturedDonation').recoverCapturedDonations
  let identity: typeof import('@/lib/donations/donationWebhookIdentity')
  let n = 0

  /** A real donation: initiate → Razorpay order (pending). */
  async function newDonation(tag: string, opts: { organizerUid?: string } = {}) {
    const slug = `pla4-camp-${P}-${++n}`
    const organizerUid = opts.organizerUid ?? `pla4-org-${P}-${n}`
    const { donationId } = await svc.initiateDonation({
      campaignSlug: slug, campaignId: slug, campaignTitle: `Campaign ${n}`, organizerUid, is80G: false, amountRupees: AMOUNT_RUPEES,
      donorName: 'Donor', donorEmail: `${tag.toLowerCase()}-${n}@pla4.test`, donorPhone: null, isAnonymous: false, showAmountPublicly: true,
      campaignMinAmountRupees: 10, campaignMaxAmountRupees: null,
    } as never)
    const orderId = await svc.createDonationGatewayOrder(donationId, slug, AMOUNT, new gw.RazorpayDonationGateway())
    return { donationId, orderId, slug, organizerUid }
  }
  /** The donor pays at the gateway: a payment on the order (captured unless stated). */
  function pay(orderId: string, payId: string, o: { status?: string; amount?: number; currency?: string; donationId?: string; orderOverride?: string } = {}) {
    const p = { id: payId, entity: 'payment', order_id: o.orderOverride ?? orderId, status: o.status ?? 'captured', captured: (o.status ?? 'captured') === 'captured',
      amount: o.amount ?? AMOUNT, currency: o.currency ?? 'INR', notes: { donationId: o.donationId ?? '' }, created_at: Math.floor(Date.now() / 1000), fee: 1180, tax: 180 }
    const key = o.orderOverride ?? orderId
    fx.payments.set(key, [...(fx.payments.get(key) ?? []).filter(x => x.id !== payId), p])
    return p
  }
  /** A Razorpay-shaped webhook body — NO top-level id (the documented shape). */
  const eventBody = (event: string, payment: Record<string, unknown>) =>
    JSON.stringify({ entity: 'event', account_id: 'acc_pla4', event, contains: ['payment'], payload: { payment: { entity: payment } }, created_at: Math.floor(Date.now() / 1000) })
  function deliver(body: string, o: { eventId?: string | null; sig?: string } = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-razorpay-signature': o.sig ?? sigOf(body) }
    if (o.eventId !== null) headers['x-razorpay-event-id'] = o.eventId ?? `evt_pla4_${P}_${++n}`
    return webhook(new NextRequest('http://x/api/razorpay/webhook', { method: 'POST', headers, body }))
  }
  const captured = (d: { donationId: string; orderId: string }, payId: string, o: Parameters<typeof pay>[2] = {}) => eventBody('payment.captured', pay(d.orderId, payId, { donationId: d.donationId, ...o }))
  const failedEv = (d: { donationId: string; orderId: string }, payId: string) =>
    eventBody('payment.failed', { ...pay(d.orderId, payId, { status: 'failed', donationId: d.donationId }), error_code: 'BAD_REQUEST_ERROR', error_description: 'Payment failed' })
  const verifyReq = (d: { donationId: string; orderId: string }, payId: string, sig = checkoutSig(d.orderId, payId), orderId = d.orderId) =>
    new NextRequest('http://x/api/donations/verify', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sig, donationId: d.donationId }) })

  const donation = async (id: string) => (await db.doc(`donations/${id}`).get()).data() ?? {}
  const receipts = async (id: string) => (await db.collection('donationReceipts').where('donationId', '==', id).get()).docs.map(x => x.data())
  const paidRecords = async (id: string) => (await db.collection('donationPayments').where('donationId', '==', id).where('status', '==', 'paid').get()).size
  const ptx = async (id: string) => (await db.doc(`platformTransactions/ptx_${id}`).get()).data()
  const wallet = async (uid: string) => (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
  const counter = async (slug: string) => (await db.doc(`donationCounters/${slug}`).get()).data() ?? {}
  const flags = async (id: string) => (await db.collection('suspiciousPayments').where('entityId', '==', id).get()).docs.map(x => x.data())
  const eventDoc = async (key: string) => (await db.doc(`paymentEvents/${key}`).get()).data()

  /** Exactly ONE completion: successful, one receipt, one paid payment record, one ledger row, the wallet credited once. */
  async function expectCompletedOnce(d: { donationId: string; slug: string; organizerUid: string }, paymentId?: string) {
    const doc = await donation(d.donationId)
    expect(doc.status).toBe('successful')
    expect(doc.paymentStatus).toBe('paid')
    if (paymentId) expect(doc.razorpayPaymentId).toBe(paymentId)
    const rs = await receipts(d.donationId)
    expect(rs).toHaveLength(1)
    expect(rs[0].id).toBe(doc.receiptId)
    expect(rs[0].receiptNumber).toBe(doc.receiptNumber)
    expect(rs[0].amountPaise).toBe(AMOUNT)
    expect(await paidRecords(d.donationId)).toBe(1)
    const row = await ptx(d.donationId)
    expect(row).toBeTruthy()
    expect(row!.grossAmountPaise).toBe(AMOUNT)
    const w = await wallet(d.organizerUid)
    expect((w.pendingPaise ?? 0) + (w.availablePaise ?? 0)).toBe(row!.netSettlementPaise)     // credited exactly once
    const c = await counter(d.slug)
    expect(c.donationCount).toBe(1)
    expect(c.totalRaisedPaise).toBe(AMOUNT)
    expect(fx.refundCalls).toBe(0)
  }
  /** Nothing completed: no receipt, no paid record, no ledger row, no credit, no count. */
  async function expectNotCompleted(d: { donationId: string; slug: string; organizerUid: string }) {
    expect((await donation(d.donationId)).status).not.toBe('successful')
    expect(await receipts(d.donationId)).toHaveLength(0)
    expect(await paidRecords(d.donationId)).toBe(0)
    expect(await ptx(d.donationId)).toBeUndefined()
    const w = await wallet(d.organizerUid)
    expect((w.pendingPaise ?? 0) + (w.availablePaise ?? 0)).toBe(0)
    expect((await counter(d.slug)).donationCount ?? 0).toBe(0)
    expect(fx.refundCalls).toBe(0)
  }

  function injectCompletionFailure() {
    const orig = db.runTransaction.bind(db)
    vi.spyOn(db, 'runTransaction').mockImplementation((async (fn: (tx: FirebaseFirestore.Transaction) => unknown, opts?: never) =>
      orig(async tx => {
        const get = tx.get.bind(tx) as (q: unknown) => unknown
        ;(tx as unknown as { get: unknown }).get = (q: { path?: string }) => {
          const path = typeof q?.path === 'string' ? q.path : ''
          // the completion transaction is the only one that reads donations/{id} AND then writes a receipt; fail its read
          if (fx.failCompletion > 0 && path.startsWith('donations/') && (fn.toString().includes('donationReceiptRef') || fn.toString().includes('receiptId'))) {
            fx.failCompletion--
            return Promise.reject(new Error('simulated transient Firestore failure'))
          }
          return get(q)
        }
        return fn(tx)
      }, opts)) as never)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    await import('@/lib/razorpay/client')
    const adapter = (await import('@/lib/payments/providers')).resolvePaymentProvider('razorpay')
    await adapter.fetchOrderPayments('warm').catch(() => undefined)
    await adapter.fetchPayment('warm').catch(() => undefined)
    ;({ POST: webhook } = await import('@/app/api/razorpay/webhook/route'))
    ;({ POST: verify } = await import('@/app/api/donations/verify/route'))
    svc = await import('@/lib/donations/donationService')
    gw = await import('@/lib/razorpay/donationGateway')
    sweep = (await import('@/lib/donations/capturedDonation')).recoverCapturedDonations
    identity = await import('@/lib/donations/donationWebhookIdentity')
  }, T)
  beforeEach(() => { fx.fetchMode = 'normal'; fx.failCompletion = 0; vi.restoreAllMocks() })

  // ═══ P1-04 · event identity and payload ═══════════════════════════════════════════════════════════════════
  it('1 · a Razorpay body WITHOUT a top-level id is accepted; the delivery is keyed by the x-razorpay-event-id header', async () => {
    const d = await newDonation('I1')
    const body = captured(d, `pay_pla4_i1_${P}`)
    expect(JSON.parse(body).id).toBeUndefined()
    const eventId = `evt_pla4_i1_${P}`
    const r = await deliver(body, { eventId })
    expect(r.status).toBe(200)
    const key = identity.donationEventIdentity(Buffer.from(body), eventId).key
    const ev = await eventDoc(key)
    expect(ev).toMatchObject({ keySource: 'provider_event_id', providerEventId: eventId, result: 'processed', eventType: 'payment.captured' })
    await expectCompletedOnce(d, `pay_pla4_i1_${P}`)
  }, T)

  it('2 · no event-id header ⇒ the exact-body SHA-256 fallback; an identical redelivery is a duplicate', async () => {
    const d = await newDonation('I2')
    const body = captured(d, `pay_pla4_i2_${P}`)
    expect((await deliver(body, { eventId: null })).status).toBe(200)
    const id = identity.donationEventIdentity(Buffer.from(body), null)
    expect(id.source).toBe('body_sha256')
    expect(await eventDoc(id.key)).toMatchObject({ keySource: 'body_sha256', providerEventId: null, result: 'processed' })
    expect((await deliver(body, { eventId: null })).status).toBe(200)            // redelivery: duplicate, nothing new
    await expectCompletedOnce(d)
  }, T)

  it('3 · an invalid or missing signature is rejected BEFORE any processing or event record', async () => {
    const d = await newDonation('I3')
    const body = captured(d, `pay_pla4_i3_${P}`)
    const eventId = `evt_pla4_i3_${P}`
    expect((await deliver(body, { eventId, sig: 'f'.repeat(64) })).status).toBe(400)
    expect((await webhook(new NextRequest('http://x/api/razorpay/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-event-id': eventId }, body }))).status).toBe(400)
    expect(await eventDoc(identity.donationEventIdentity(Buffer.from(body), eventId).key)).toBeUndefined()
    await expectNotCompleted(d)
    expect((await donation(d.donationId)).status).toBe('pending')
  }, T)

  it('4 · the same delivery repeated (sequential AND concurrent) is processed once', async () => {
    const d = await newDonation('I4')
    const body = captured(d, `pay_pla4_i4_${P}`)
    const eventId = `evt_pla4_i4_${P}`
    expect((await deliver(body, { eventId })).status).toBe(200)
    const rs = await Promise.all([1, 2, 3].map(() => deliver(body, { eventId })))
    for (const r of rs) expect(r.status).toBe(200)
    await expectCompletedOnce(d)
  }, T)

  it('5 · the SAME provider event id with a DIFFERENT body is recorded as a conflict and NOT processed', async () => {
    const a = await newDonation('I5A'), b = await newDonation('I5B')
    const eventId = `evt_pla4_i5_${P}`
    const first = captured(a, `pay_pla4_i5a_${P}`)
    expect((await deliver(first, { eventId })).status).toBe(200)
    const other = captured(b, `pay_pla4_i5b_${P}`)                                 // a genuinely signed, different body
    expect((await deliver(other, { eventId })).status).toBe(200)
    const ev = await eventDoc(identity.donationEventIdentity(Buffer.from(first), eventId).key)
    expect(ev?.identityConflicts).toEqual([{ bodySha256: identity.donationEventIdentity(Buffer.from(other), eventId).bodySha256, eventType: 'payment.captured' }])
    await expectCompletedOnce(a)
    await expectNotCompleted(b)                                                    // never processed under a reused id
    expect((await donation(b.donationId)).status).toBe('pending')
  }, T)

  // ═══ P1-05 · recovery after a failed attempt, payment binding ══════════════════════════════════════════════
  it('6 · failed attempt (payment.failed) → captured retry on the SAME order ⇒ the webhook completes the donation', async () => {
    const d = await newDonation('R6')
    expect((await deliver(failedEv(d, `pay_pla4_r6a_${P}`))).status).toBe(200)
    expect((await donation(d.donationId)).status).toBe('failed')
    expect((await deliver(captured(d, `pay_pla4_r6b_${P}`))).status).toBe(200)
    await expectCompletedOnce(d, `pay_pla4_r6b_${P}`)
  }, T)

  it('7 · captured payment with the right order, amount and currency completes (browser verify)', async () => {
    const d = await newDonation('R7')
    pay(d.orderId, `pay_pla4_r7_${P}`, { donationId: d.donationId })
    const v = await json(await verify(verifyReq(d, `pay_pla4_r7_${P}`)))
    expect(v.status).toBe(200)
    expect(v.body.receiptId).toBe((await donation(d.donationId)).receiptId)
    await expectCompletedOnce(d, `pay_pla4_r7_${P}`)
  }, T)

  it('8 · a captured payment on the WRONG order is rejected and flagged; nothing completes', async () => {
    const d = await newDonation('R8')
    expect((await deliver(captured(d, `pay_pla4_r8_${P}`, { orderOverride: `order_elsewhere_${P}` }))).status).toBe(200)
    await expectNotCompleted(d)
    expect((await donation(d.donationId)).status).toBe('pending')
    expect((await flags(d.donationId)).map(f => f.reason)).toEqual(['amount_or_order_mismatch'])
    // the browser path with the other order is rejected too
    expect((await verify(verifyReq(d, `pay_pla4_r8_${P}`, checkoutSig(`order_elsewhere_${P}`, `pay_pla4_r8_${P}`), `order_elsewhere_${P}`))).status).toBe(400)
    await expectNotCompleted(d)
  }, T)

  it('9 · the WRONG amount is rejected (under and over)', async () => {
    for (const amount of [AMOUNT - 100, AMOUNT + 100]) {
      const d = await newDonation(`R9${amount}`)
      expect((await deliver(captured(d, `pay_pla4_r9_${amount}_${P}`, { amount }))).status).toBe(200)
      await expectNotCompleted(d)
      expect((await flags(d.donationId)).map(f => f.reason)).toEqual(['amount_or_order_mismatch'])
    }
  }, T)

  it('10 · the WRONG currency is rejected', async () => {
    const d = await newDonation('R10')
    expect((await deliver(captured(d, `pay_pla4_r10_${P}`, { currency: 'USD' }))).status).toBe(200)
    await expectNotCompleted(d)
    expect((await flags(d.donationId)).map(f => f.reason)).toEqual(['amount_or_order_mismatch'])
  }, T)

  it('11 · an invalid payment id is rejected: forged browser signature, and a failed donation whose payment the gateway does not know', async () => {
    const d = await newDonation('R11')
    expect((await verify(verifyReq(d, `pay_forged_${P}`, 'a'.repeat(64)))).status).toBe(400)
    await expectNotCompleted(d)
    expect((await donation(d.donationId)).status).toBe('pending')                   // PL-A4B · a forged signature changes nothing
    await deliver(failedEv(d, `pay_pla4_r11f_${P}`))                                 // a REAL (signed) failure does
    expect((await donation(d.donationId)).status).toBe('failed')
    const unknown = await json(await verify(verifyReq(d, `pay_unknown_${P}`)))       // valid HMAC, but no such payment at the gateway
    expect(unknown.status).toBe(503)
    expect(unknown.body.reason).toBe('PAYMENT_NOT_CAPTURED')
    // a gateway payment that is a DIFFERENT payment than claimed (or another order) is refused
    pay(`order_elsewhere_r11_${P}`, `pay_pla4_r11x_${P}`, { donationId: d.donationId })
    expect((await json(await verify(verifyReq(d, `pay_pla4_r11x_${P}`)))).body.reason).toBe('PAYMENT_MISMATCH')
    await expectNotCompleted(d)
    // …and the donation is still recoverable by its real capture
    expect((await deliver(captured(d, `pay_pla4_r11_${P}`))).status).toBe(200)
    await expectCompletedOnce(d, `pay_pla4_r11_${P}`)
  }, T)

  it('12 · duplicate payment.captured deliveries (different event ids, same payment) ⇒ one credit, one receipt', async () => {
    const d = await newDonation('R12')
    const body = captured(d, `pay_pla4_r12_${P}`)
    for (let i = 0; i < 3; i++) expect((await deliver(body)).status).toBe(200)
    await Promise.all([deliver(body), deliver(body)])
    await expectCompletedOnce(d)
  }, T)

  it('13 · concurrent browser verify + webhook ⇒ ONE completion', async () => {
    const d = await newDonation('R13')
    const body = captured(d, `pay_pla4_r13_${P}`)
    const [v, w1, w2] = await Promise.all([verify(verifyReq(d, `pay_pla4_r13_${P}`)).then(json), deliver(body), deliver(body)])
    expect(w1.status).toBe(200); expect(w2.status).toBe(200)
    expect(v.status).toBe(200)
    expect(v.body.receiptId).toBe((await donation(d.donationId)).receiptId)
    await expectCompletedOnce(d)
  }, T)

  it('14 · a failed donation is recovered by the browser ONLY with gateway-proven capture; a refunded donation is never revived', async () => {
    const d = await newDonation('R14')
    await deliver(failedEv(d, `pay_pla4_r14a_${P}`))
    expect((await donation(d.donationId)).status).toBe('failed')
    pay(d.orderId, `pay_pla4_r14b_${P}`, { status: 'authorized', donationId: d.donationId })
    expect((await verify(verifyReq(d, `pay_pla4_r14b_${P}`))).status).toBe(503)     // authorized only: not yet
    await expectNotCompleted(d)
    pay(d.orderId, `pay_pla4_r14b_${P}`, { donationId: d.donationId })               // now captured
    expect((await verify(verifyReq(d, `pay_pla4_r14b_${P}`))).status).toBe(200)
    await expectCompletedOnce(d, `pay_pla4_r14b_${P}`)

    // a REFUNDED donation: a late / other capture never flips it back to successful nor re-counts it
    const r = await newDonation('R14R')
    await deliver(captured(r, `pay_pla4_r14r_${P}`))
    await db.doc(`donations/${r.donationId}`).update({ status: 'refunded', paymentStatus: 'refunded' })
    expect((await deliver(captured(r, `pay_pla4_r14r2_${P}`))).status).toBe(200)
    expect((await donation(r.donationId)).status).toBe('refunded')
    expect((await counter(r.slug)).donationCount).toBe(1)
    expect(await receipts(r.donationId)).toHaveLength(1)
    expect((await flags(r.donationId)).map(f => f.reason)).toEqual(['capture_on_refunded_donation'])
    expect((await verify(verifyReq(r, `pay_pla4_r14r2_${P}`))).status).toBe(409)
  }, T)

  // ═══ P1-06 · out-of-order events ══════════════════════════════════════════════════════════════════════════
  it('15 · failed THEN captured ⇒ completed', async () => {
    const d = await newDonation('O15')
    await deliver(failedEv(d, `pay_pla4_o15a_${P}`))
    await deliver(captured(d, `pay_pla4_o15b_${P}`))
    await expectCompletedOnce(d, `pay_pla4_o15b_${P}`)
  }, T)

  it('16 · captured THEN failed ⇒ stays completed (the payment record stays paid)', async () => {
    const d = await newDonation('O16')
    await deliver(captured(d, `pay_pla4_o16b_${P}`))
    expect((await deliver(failedEv(d, `pay_pla4_o16a_${P}`))).status).toBe(200)
    await expectCompletedOnce(d, `pay_pla4_o16b_${P}`)
  }, T)

  it('17 · concurrent captured + failed deliveries ⇒ final state completed, once', async () => {
    for (let i = 0; i < 3; i++) {
      const d = await newDonation(`O17${i}`)
      await Promise.all([deliver(failedEv(d, `pay_pla4_o17a_${i}_${P}`)), deliver(captured(d, `pay_pla4_o17b_${i}_${P}`)), deliver(failedEv(d, `pay_pla4_o17c_${i}_${P}`))])
      await expectCompletedOnce(d, `pay_pla4_o17b_${i}_${P}`)
    }
  }, T)

  it('18 · duplicate late failures are harmless (successful and failed donations alike)', async () => {
    const d = await newDonation('O18')
    await deliver(captured(d, `pay_pla4_o18_${P}`))
    const late = failedEv(d, `pay_pla4_o18x_${P}`)
    for (let i = 0; i < 3; i++) expect((await deliver(late)).status).toBe(200)
    await expectCompletedOnce(d)
    const f = await newDonation('O18F')
    const fe = failedEv(f, `pay_pla4_o18f_${P}`)
    await deliver(fe); await deliver(fe); await deliver(failedEv(f, `pay_pla4_o18g_${P}`))
    expect((await donation(f.donationId)).status).toBe('failed')
    await expectNotCompleted(f)
  }, T)

  // ═══ P1-07 · transient failures ═════════════════════════════════════════════════════════════════════════════
  it('19–22 · a transient Firestore failure during completion does NOT consume the event; the redelivery completes it once', async () => {
    const d = await newDonation('T19')
    const body = captured(d, `pay_pla4_t19_${P}`)
    const eventId = `evt_pla4_t19_${P}`
    injectCompletionFailure()
    fx.failCompletion = 10                                                         // outlast the transaction's own retries
    const r1 = await deliver(body, { eventId })
    expect(r1.status).toBe(500)                                                    // 19 · Razorpay will redeliver
    const key = identity.donationEventIdentity(Buffer.from(body), eventId).key
    expect(await eventDoc(key)).toMatchObject({ result: 'failed', retryable: true })
    await expectNotCompleted(d)
    expect((await donation(d.donationId)).status).toBe('pending')
    fx.failCompletion = 0
    vi.restoreAllMocks()
    const r2 = await deliver(body, { eventId })                                   // 20 · the redelivery
    expect(r2.status).toBe(200)
    expect(await eventDoc(key)).toMatchObject({ result: 'processed', retryable: false })
    await expectCompletedOnce(d, `pay_pla4_t19_${P}`)                              // 21 / 22 · one credit, one receipt
    expect((await deliver(body, { eventId })).status).toBe(200)                   // a further redelivery: duplicate
    await db.doc(`donations/${d.donationId}`).update({ createdAt: FS.Timestamp.fromMillis(Date.now() - 30 * 60_000) })
    await sweep()                                                                  // and the sweep changes nothing
    await expectCompletedOnce(d)
  }, T)

  it('23 · the capture sweep completes a lost capture once — safe alongside the webhook; refuses when nothing is captured / the gateway is down', async () => {
    const back = (id: string) => db.doc(`donations/${id}`).update({ createdAt: FS.Timestamp.fromMillis(Date.now() - 30 * 60_000) })
    // (a) a failed attempt, then a capture whose webhook never arrived: the sweep completes it
    const a = await newDonation('S23A')
    await deliver(failedEv(a, `pay_pla4_s23a1_${P}`))
    pay(a.orderId, `pay_pla4_s23a2_${P}`, { donationId: a.donationId })
    await back(a.donationId)
    // (b) a pending donation with nothing captured: untouched
    const b = await newDonation('S23B')
    pay(b.orderId, `pay_pla4_s23b_${P}`, { status: 'authorized', donationId: b.donationId })
    await back(b.donationId)
    // (c) a capture the sweep and the webhook process at the same time
    const c = await newDonation('S23C')
    const cBody = captured(c, `pay_pla4_s23c_${P}`)
    await back(c.donationId)
    // gateway down first: nothing happens
    fx.fetchMode = 'throw'
    const down = await sweep()
    expect(down.unavailable).toBeGreaterThanOrEqual(3)
    expect(down.completed).toBe(0)
    await expectNotCompleted(a); await expectNotCompleted(b); await expectNotCompleted(c)
    fx.fetchMode = 'normal'
    const [res] = await Promise.all([sweep(), deliver(cBody), sweep()])
    expect(res.errors).toBe(0)
    await expectCompletedOnce(a, `pay_pla4_s23a2_${P}`)
    await expectCompletedOnce(c, `pay_pla4_s23c_${P}`)
    await expectNotCompleted(b)
    expect((await donation(b.donationId)).status).toBe('pending')
    expect(await flags(a.donationId)).toHaveLength(0)                              // the sweep never flags
  }, T)
})
