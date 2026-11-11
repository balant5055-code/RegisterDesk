// PL-A4B — donation BROWSER verification integrity (/api/donations/verify) on REAL Firestore, through the real routes.
//
//   • the browser path completes a donation (pending OR failed) only when the GATEWAY's own record shows THIS payment
//     captured on the donation's order for its exact amount in INR — authorized-only / timeout ⇒ 503, nothing written
//   • an INVALID checkout signature never fails, completes, refunds or otherwise changes a donation or its records
//   • concurrency with payment.captured / payment.failed and duplicate verifications ⇒ at most one completion
//
// Harness: the plA4DonationLifecycle head (built by the scratchpad pla4b_emu_build.mjs). Stubbed: the Razorpay SDK
// (in-memory gateway — no network, no real payment, no refund), fee config, rate limiter, Sentry. Synthetic data only.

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
  /** payments.fetch calls (the browser path's gateway lookup) */
  fetchCalls: 0,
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
        if (id !== 'warm') fx.fetchCalls++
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

describeEmu('PL-A4B · donation browser verification integrity (real routes, real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let webhook: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let svc: typeof import('@/lib/donations/donationService')
  let gw: typeof import('@/lib/razorpay/donationGateway')
  let n = 0

  /** A real donation: initiate → Razorpay order (pending). */
  async function newDonation(tag: string, opts: { organizerUid?: string } = {}) {
    const slug = `pla4b-camp-${P}-${++n}`
    const organizerUid = opts.organizerUid ?? `pla4b-org-${P}-${n}`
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

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    await import('@/lib/razorpay/client')
    const adapter = (await import('@/lib/payments/providers')).resolvePaymentProvider('razorpay')
    await adapter.fetchOrderPayments('warm').catch(() => undefined)
    await adapter.fetchPayment('warm').catch(() => undefined)
    ;({ POST: webhook } = await import('@/app/api/razorpay/webhook/route'))
    ;({ POST: verify } = await import('@/app/api/donations/verify/route'))
    svc = await import('@/lib/donations/donationService')
    gw = await import('@/lib/razorpay/donationGateway')
  }, T)
  beforeEach(() => { fx.fetchMode = 'normal'; fx.failCompletion = 0; vi.restoreAllMocks() })

  /** Every record a donation touches — compared before / after to prove a request changed NOTHING. */
  async function snapshot(d: { donationId: string; slug: string; organizerUid: string }) {
    const doc = await db.doc(`donations/${d.donationId}`).get()
    const pays = (await db.collection('donationPayments').where('donationId', '==', d.donationId).get()).docs.map(x => ({ id: x.id, t: x.updateTime.toMillis(), ...x.data() })).sort((a, b) => a.id.localeCompare(b.id))
    return {
      donation: { t: doc.updateTime?.toMillis() ?? null, ...doc.data() },
      payments: pays,
      receipts: (await receipts(d.donationId)).length,
      ptx: (await ptx(d.donationId)) ?? null,
      wallet: await wallet(d.organizerUid),
      counter: await counter(d.slug),
      flags: (await flags(d.donationId)).length,
      events: (await db.collection('paymentEvents').where('donationId', '==', d.donationId).get()).size,
    }
  }
  const authorized = (d: { donationId: string; orderId: string }, payId: string) => pay(d.orderId, payId, { status: 'authorized', donationId: d.donationId })
  const capturedAt = (d: { donationId: string; orderId: string }, payId: string, o: Parameters<typeof pay>[2] = {}) => pay(d.orderId, payId, { donationId: d.donationId, ...o })

  // ═══ capture verification on the browser path ═══════════════════════════════════════════════════════════════
  it('B1 · PENDING + authorized-only ⇒ 503, nothing written; once captured ⇒ completes exactly once', async () => {
    const d = await newDonation('B1')
    authorized(d, `pay_b1_${P}`)
    const before = await snapshot(d)
    const r = await json(await verify(verifyReq(d, `pay_b1_${P}`)))
    expect(r.status).toBe(503)
    expect(r.body.reason).toBe('PAYMENT_NOT_CAPTURED')
    expect(await snapshot(d)).toEqual(before)
    capturedAt(d, `pay_b1_${P}`)
    const ok = await json(await verify(verifyReq(d, `pay_b1_${P}`)))
    expect(ok.status).toBe(200)
    expect(ok.body.receiptId).toBe((await donation(d.donationId)).receiptId)
    await expectCompletedOnce(d, `pay_b1_${P}`)
  }, T)

  it('B2 · PENDING + captured, matching order / payment / amount / INR ⇒ completes; the gateway WAS consulted', async () => {
    const d = await newDonation('B2')
    capturedAt(d, `pay_b2_${P}`)
    const calls = fx.fetchCalls
    expect((await verify(verifyReq(d, `pay_b2_${P}`))).status).toBe(200)
    expect(fx.fetchCalls).toBe(calls + 1)
    await expectCompletedOnce(d, `pay_b2_${P}`)
  }, T)

  it('B3 · wrong order / amount / currency at the gateway, or an unknown payment ⇒ refused, NOTHING mutated', async () => {
    const cases: Array<[string, (d: { donationId: string; orderId: string }, id: string) => unknown, number]> = [
      ['order',    (d, id) => pay(`order_other_b3_${P}`, id, { donationId: d.donationId }), 409],
      ['under',    (d, id) => capturedAt(d, id, { amount: AMOUNT - 1 }), 409],
      ['over',     (d, id) => capturedAt(d, id, { amount: AMOUNT + 100 }), 409],
      ['currency', (d, id) => capturedAt(d, id, { currency: 'USD' }), 409],
      ['failed',   (d, id) => capturedAt(d, id, { status: 'failed' }), 409],
      ['unknown',  () => undefined, 503],
    ]
    for (const [tag, seed, status] of cases) {
      const d = await newDonation(`B3${tag}`)
      const id = `pay_b3_${tag}_${P}`
      seed(d, id)
      const before = await snapshot(d)
      expect((await verify(verifyReq(d, id))).status, tag).toBe(status)
      expect(await snapshot(d), tag).toEqual(before)
      expect((await donation(d.donationId)).status, tag).toBe('pending')
    }
    // a genuine signature for ANOTHER order (another donation's checkout) ⇒ 400, never completes this one
    const d = await newDonation('B3x')
    const otherOrder = `order_foreign_b3_${P}`
    pay(otherOrder, `pay_b3x_${P}`, { donationId: d.donationId })
    expect((await verify(verifyReq(d, `pay_b3x_${P}`, checkoutSig(otherOrder, `pay_b3x_${P}`), otherOrder))).status).toBe(400)
    await expectNotCompleted(d)
    expect((await donation(d.donationId)).status).toBe('pending')
  }, T)

  // ═══ invalid signatures never mutate ════════════════════════════════════════════════════════════════════════
  it('B4 · an INVALID signature against a pending, failed, successful or refunded donation changes NOTHING and reaches nothing', async () => {
    const pending = await newDonation('B4P')
    capturedAt(pending, `pay_b4p_${P}`)                                          // even with a real capture at the gateway
    const failed = await newDonation('B4F')
    await deliver(failedEv(failed, `pay_b4f_${P}`))
    const done = await newDonation('B4S')
    await deliver(captured(done, `pay_b4s_${P}`))
    const refunded = await newDonation('B4R')
    await deliver(captured(refunded, `pay_b4r_${P}`))
    await db.doc(`donations/${refunded.donationId}`).update({ status: 'refunded', paymentStatus: 'refunded' })

    for (const [d, payId] of [[pending, `pay_b4p_${P}`], [failed, `pay_b4f_${P}`], [done, `pay_b4s_${P}`], [refunded, `pay_b4r_${P}`]] as const) {
      const before = await snapshot(d)
      const calls = fx.fetchCalls
      for (const sig of ['a'.repeat(64), checkoutSig(d.orderId, 'pay_someone_else'), 'not-hex', '0'.repeat(63)]) {
        const r = await json(await verify(verifyReq(d, payId, sig)))
        expect(r.status).toBe(400)
        expect(r.body.receiptToken).toBeUndefined()                              // never leaks a receipt either
      }
      // concurrent forged requests too
      await Promise.all([1, 2, 3].map(() => verify(verifyReq(d, payId, 'b'.repeat(64)))))
      expect(await snapshot(d)).toEqual(before)
      expect(fx.fetchCalls).toBe(calls)                                          // the gateway is never reached
    }
    // the legitimate donor can still complete the pending one
    expect((await verify(verifyReq(pending, `pay_b4p_${P}`))).status).toBe(200)
    await expectCompletedOnce(pending, `pay_b4p_${P}`)
  }, T)

  // ═══ idempotency and concurrency ════════════════════════════════════════════════════════════════════════════
  it('B5 · two concurrent browser verifications ⇒ one completion, the same receipt', async () => {
    const d = await newDonation('B5')
    capturedAt(d, `pay_b5_${P}`)
    const [a, b] = await Promise.all([verify(verifyReq(d, `pay_b5_${P}`)).then(json), verify(verifyReq(d, `pay_b5_${P}`)).then(json)])
    expect(a.status).toBe(200); expect(b.status).toBe(200)
    expect(a.body.receiptId).toBe(b.body.receiptId)
    await expectCompletedOnce(d, `pay_b5_${P}`)
  }, T)

  it('B6 · browser verification racing payment.captured ⇒ one completion', async () => {
    const d = await newDonation('B6')
    const body = captured(d, `pay_b6_${P}`)
    const [v, w] = await Promise.all([verify(verifyReq(d, `pay_b6_${P}`)).then(json), deliver(body)])
    expect(v.status).toBe(200); expect(w.status).toBe(200)
    await expectCompletedOnce(d, `pay_b6_${P}`)
  }, T)

  it('B7 · browser verification racing payment.failed (of an earlier attempt) ⇒ completed, once', async () => {
    for (let i = 0; i < 3; i++) {
      const d = await newDonation(`B7${i}`)
      capturedAt(d, `pay_b7b_${i}_${P}`)
      const [v, w] = await Promise.all([verify(verifyReq(d, `pay_b7b_${i}_${P}`)).then(json), deliver(failedEv(d, `pay_b7a_${i}_${P}`))])
      expect(w.status).toBe(200)
      expect(v.status).toBe(200)
      await expectCompletedOnce(d, `pay_b7b_${i}_${P}`)
    }
  }, T)

  it('B8 · a FAILED donation retried on the same order completes through the browser (gateway-proven)', async () => {
    const d = await newDonation('B8')
    await deliver(failedEv(d, `pay_b8a_${P}`))
    expect((await donation(d.donationId)).status).toBe('failed')
    capturedAt(d, `pay_b8b_${P}`)
    expect((await verify(verifyReq(d, `pay_b8b_${P}`))).status).toBe(200)
    await expectCompletedOnce(d, `pay_b8b_${P}`)
  }, T)

  it('B9 · an already SUCCESSFUL donation: idempotent for its own order (no gateway call); another order ⇒ 400', async () => {
    const d = await newDonation('B9')
    await deliver(captured(d, `pay_b9_${P}`))
    const before = await snapshot(d)
    const calls = fx.fetchCalls
    const r = await json(await verify(verifyReq(d, `pay_b9_${P}`)))
    expect(r.status).toBe(200)
    expect(r.body.receiptId).toBe((await donation(d.donationId)).receiptId)
    expect(fx.fetchCalls).toBe(calls)
    const other = `order_b9_other_${P}`
    expect((await verify(verifyReq(d, `pay_b9x_${P}`, checkoutSig(other, `pay_b9x_${P}`), other))).status).toBe(400)
    expect(await snapshot(d)).toEqual(before)
    await expectCompletedOnce(d, `pay_b9_${P}`)
  }, T)

  it('B10 · a REFUNDED donation is never completed or changed from the browser', async () => {
    const d = await newDonation('B10')
    await deliver(captured(d, `pay_b10_${P}`))
    await db.doc(`donations/${d.donationId}`).update({ status: 'refunded', paymentStatus: 'refunded' })
    capturedAt(d, `pay_b10b_${P}`)
    const before = await snapshot(d)
    expect((await verify(verifyReq(d, `pay_b10b_${P}`))).status).toBe(409)
    expect((await verify(verifyReq(d, `pay_b10_${P}`))).status).toBe(409)
    expect(await snapshot(d)).toEqual(before)
  }, T)

  it('B11 · provider TIMEOUT / error ⇒ 503 (bounded), nothing written; the retry completes exactly once', async () => {
    const d = await newDonation('B11')
    capturedAt(d, `pay_b11_${P}`)
    const before = await snapshot(d)
    fx.fetchMode = 'hang'
    const t0 = Date.now()
    const r = await json(await verify(verifyReq(d, `pay_b11_${P}`)))
    expect(r.status).toBe(503)
    expect(Date.now() - t0).toBeLessThan(30_000)
    fx.fetchMode = 'throw'
    expect((await verify(verifyReq(d, `pay_b11_${P}`))).status).toBe(503)
    expect(await snapshot(d)).toEqual(before)
    fx.fetchMode = 'normal'
    expect((await verify(verifyReq(d, `pay_b11_${P}`))).status).toBe(200)
    expect((await verify(verifyReq(d, `pay_b11_${P}`))).status).toBe(200)
    await expectCompletedOnce(d, `pay_b11_${P}`)
  }, T)

  it('B12 · a TAKEN-DOWN campaign ⇒ 403, never completed (existing behaviour kept)', async () => {
    const d = await newDonation('B12')
    await db.doc(`donationCampaigns/${d.slug}`).set({ slug: d.slug, moderationStatus: 'taken_down', campaignDetails: { basics: { title: 'x' }, taxConfig: { enabled: false } } })
    capturedAt(d, `pay_b12_${P}`)
    const r = await json(await verify(verifyReq(d, `pay_b12_${P}`)))
    expect(r.status).toBe(403)
    expect(r.body.reason).toBe('CAMPAIGN_UNAVAILABLE')
    await expectNotCompleted(d)
  }, T)
})
