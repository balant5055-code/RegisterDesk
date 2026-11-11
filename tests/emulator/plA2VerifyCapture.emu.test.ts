// PL-A2 · P1-01 / P1-02 — browser payment verification on REAL Firestore and the REAL routes.
//
//   P1-01 — verify-payment settles only a payment the GATEWAY reports captured, on this order, for the intent's exact
//           amount in INR. Authorized / unreachable ⇒ 503 transient (nothing settled); mismatch ⇒ 409, nothing settled.
//   P1-02 — a captured retry on an order an earlier failed attempt marked registration_failed is recovered by the
//           browser verify through the ONE shared settlement (recovery proof); holds still win; once only.
//
// Harness: the registrationFinanceIntegrity head (built by the scratchpad pla2_emu_build.mjs). Stubbed: the Razorpay SDK
// (an in-memory gateway — no network, no real payment, no refund), fee config, rate limiter, email, inbox, Sentry.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const OWNER = `pla2-owner-${P}`
const KEY_SECRET = 'finint_key_secret'
const WHSEC = 'finint_webhook_secret'
const PRICE_RUPEES = 500
const PRICE = PRICE_RUPEES * 100

const h = vi.hoisted(() => ({
  seq: 0,
  ordersCreated: [] as Array<{ id: string; amount: number }>,
  payments: new Map<string, Array<Record<string, unknown>>>(),   // orderId → gateway payments
  emails: [] as string[],
  emailThrows: false,
  gateOverride: null as null | { allowed: boolean; reason?: string },
  fetchMode: 'normal' as 'normal' | 'hang' | 'throw',   // payments.fetch: answer / never answer / fail
  fetchCalls: 0,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_finint', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => {
        const id = `order_finint_${process.pid}_${++h.seq}`
        h.ordersCreated.push({ id, amount: o.amount })
        return { id, amount: o.amount, currency: o.currency, status: 'created' }
      },
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => {
        if (id !== 'warm') h.fetchCalls++
        if (h.fetchMode === 'hang') return new Promise(() => undefined)
        if (h.fetchMode === 'throw') throw new Error('gateway unavailable')
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async () => { throw new Error('NO REFUNDS in this suite') },
    },
  },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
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
  resolveFeeConfig: async () => ({ platformFeePercentBps: 200, platformFeeFixedPaise: 500, platformFeeMinPaise: 500, platformFeeMaxPaise: 0,
    gatewayFeePercentBps: 200, gatewayFeeFixedPaise: 0, gstRatePercent: 18 }),
}))
vi.mock('@/lib/registrations/gate', async orig => {
  const real = await orig<typeof import('@/lib/registrations/gate')>()
  return { ...real, checkRegistrationGate: async () => h.gateOverride ?? { allowed: true } }
})
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({
  sendConfirmationEmail: async (r: { registrationId?: string; id?: string }) => {
    if (h.emailThrows) throw new Error('SES down')
    h.emails.push(String(r?.registrationId ?? r?.id ?? 'x'))
  },
  // PL-A8B — a paid confirmation is delivered through the durable outbox, which calls these (same counter)
  sendConfirmationEmailOutcome: async (r: { registrationId?: string; id?: string }) => {
    if (h.emailThrows) throw new Error('SES down')
    h.emails.push(String(r?.registrationId ?? r?.id ?? 'x'))
    return { kind: 'sent' }
  },
  sendConfirmationWhatsApp: async () => undefined,
}))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({
  ...(await orig<typeof import('@/lib/monitoring/sentry')>()),
  captureFinancialError: () => undefined,
}))

const PASS = (quantity: number) => ({
  id: 'p1', name: 'General', type: 'paid', price: PRICE_RUPEES, earlyBirdEnabled: false, unlimited: false, quantity,
  visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] },
})
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })

describeEmu('PL-A2 · verify-payment confirms the capture at the gateway and recovers a captured retry (real routes, real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let lib: {
    settle: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
    getIntent: typeof import('@/lib/firebase/firestore/paymentIntents').getPaymentIntent
    cancel: typeof import('@/lib/firebase/firestore/registrations').cancelRegistration
    ledger: typeof import('@/lib/finance/financeAnalytics').getLedgerTotals
    statusCounts: typeof import('@/lib/firebase/firestore/registrationCounters').aggregateRegistrationStatusCounts
    daily: typeof import('@/lib/dashboard/dailyStatsAdmin').readDailyStats
    dayKey: typeof import('@/lib/dashboard/dailyStats').dayKey
  }
  let n = 0
  let slug = ''

  async function seedEvent(quantity: number, totalCapacity = quantity) {
    slug = `pla2-${P}-${++n}`
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS(quantity)], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: `Integrity ${n}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
  }
  const orderReq = (key: string, email: string, extra: Record<string, unknown> = {}) => new NextRequest('http://x/api/registrations/create-order', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: key, termsAccepted: true, ...extra }),
  })
  async function order(key: string, email: string, extra: Record<string, unknown> = {}) {
    const r = await json(await createOrder(orderReq(key, email, extra)))
    return r
  }
  /** The attendee pays at the gateway: the order now carries a captured payment. */
  function capture(orderId: string, payId: string, amount = PRICE) {
    const p = { id: payId, order_id: orderId, status: 'captured', amount, currency: 'INR', fee: 1180, tax: 180, method: 'upi' }
    h.payments.set(orderId, [...(h.payments.get(orderId) ?? []).filter(x => x.id !== payId), p])
    return p
  }
  const verifyReq = (orderId: string, payId: string, sig = sign(orderId, payId)) => new NextRequest('http://x/api/registrations/verify-payment', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sig }),
  })
  /**
   * Exactly what verify-payment does once the HMAC is valid (route.ts: settleCapturedRegistration
   * with source 'verify' and the freshly read intent). Used for the CONCURRENT cases: vitest's
   * mocker can load the real Razorpay client for a dynamic import issued under concurrency, so the
   * signature step (covered sequentially above) is not raced here — the settlement transaction is.
   */
  async function verifySettle(orderId: string, paymentId: string) {
    const intent = (await lib.getIntent(orderId))!
    return lib.settle({ orderId, paymentId, intent, source: 'verify' })
  }
  function hook(event: string, entity: Record<string, unknown>) {
    const body = JSON.stringify({ event, payload: { payment: { entity } } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
  }

  /** Every independent source for one event, read the way the product reads it. */
  async function sources() {
    const regs = (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs.map(d => ({ id: d.id, ...d.data() } as Record<string, unknown>))
    const intents = (await db.collection('paymentIntents').where('eventSlug', '==', slug).get()).docs.map(d => d.data())
    const ptx = (await db.collection('platformTransactions').where('entityId', '==', slug).get()).docs.map(d => d.data())
    const counter = (await db.doc(`registrationCounters/${slug}`).get()).data() ?? {}
    const ledger = await lib.ledger({ organizerUid: OWNER, eventSlug: slug, from: null, to: null })
    const status = await lib.statusCounts(OWNER, slug)
    const [today] = await lib.daily(OWNER, slug, [lib.dayKey(Date.now())])
    const holds = (await db.collection('failedRefunds').where('eventSlug', '==', slug).get()).docs.map(d => d.data())
    const confirmed = regs.filter(r => r.status === 'confirmed')
    return {
      regs, confirmed, intents, ptx, counter, ledger, status, today, holds,
      paidIntents: intents.filter(i => i.status === 'paid').length,
      sumConfirmedAmount: confirmed.reduce((s, r) => s + (r.amount as number), 0),
    }
  }
  /** The release-blocking invariants: every independent source tells the same story. */
  function expectReconciled(s: Awaited<ReturnType<typeof sources>>, paid: number, capacity: number) {
    expect(s.confirmed).toHaveLength(paid)                                         // registrations
    expect(s.paidIntents).toBe(paid)                                               // verified payments
    expect(s.ptx.filter(t => t.status !== 'refunded')).toHaveLength(paid)          // finance ledger rows
    expect(s.counter.totalCount ?? 0).toBe(paid)                                   // dashboard counter
    expect((s.counter.passCounts as Record<string, number> | undefined)?.p1 ?? 0).toBe(paid)
    expect(s.counter.revenuePaise ?? 0).toBe(paid * PRICE)                         // dashboard ticket revenue
    expect(s.sumConfirmedAmount).toBe(paid * PRICE)                                // analytics Σ amount
    expect(s.ledger.transactions).toBe(paid)
    expect(s.ledger.grossPaise).toEqual({ ok: true, paise: paid * PRICE })         // finance ticket value
    expect(s.status.confirmed).toBe(paid)                                          // registrations-page stats
    expect(capacity - (s.counter.totalCount as number ?? 0)).toBeGreaterThanOrEqual(0)
    // every registration is backed by exactly one paid intent and one ledger row, and vice versa
    for (const r of s.confirmed) {
      expect(s.intents.filter(i => i.registrationId === r.id && i.status === 'paid'), `intent for ${r.id}`).toHaveLength(1)
      expect(s.ptx.filter(t => t.sourceId === r.id || t.registrationId === r.id), `ledger for ${r.id}`).toHaveLength(1)
    }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    // The Razorpay adapter loads its client LAZILY (dynamic import). Concurrent first-time dynamic
    // imports race vitest's mock registration and can load the REAL client (which demands live
    // keys). Load the mocked module once, up front — a harness concern, not a product one.
    await import('@/lib/razorpay/client')
    const rzpAdapter = (await import('@/lib/payments/providers')).resolvePaymentProvider('razorpay')
    await rzpAdapter.verifyCheckoutSignature({ providerOrderId: 'warm', providerPaymentId: 'warm', signature: '00' })
    await rzpAdapter.fetchOrderPayments('warm')
    ;({ POST: createOrder }= await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    lib = {
      settle: (await import('@/lib/payments/settleCapturedRegistration')).settleCapturedRegistration,
      getIntent: (await import('@/lib/firebase/firestore/paymentIntents')).getPaymentIntent,
      cancel: (await import('@/lib/firebase/firestore/registrations')).cancelRegistration,
      ledger: (await import('@/lib/finance/financeAnalytics')).getLedgerTotals,
      statusCounts: (await import('@/lib/firebase/firestore/registrationCounters')).aggregateRegistrationStatusCounts,
      daily: (await import('@/lib/dashboard/dailyStatsAdmin')).readDailyStats,
      dayKey: (await import('@/lib/dashboard/dailyStats')).dayKey,
    }
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)

  beforeEach(() => { h.emails.length = 0; h.emailThrows = false; h.gateOverride = null; h.fetchMode = 'normal'; h.fetchCalls = 0 })

  const intentOf = async (orderId: string) => (await db.doc(`paymentIntents/${orderId}`).get()).data()!
  const ticketClaims = async (regId: string) => (await db.collection('ticketCodeClaims').where('registrationId', '==', regId).get()).size
  /** Nothing about this order became a registration, a seat, revenue or a ledger row. */
  async function expectNothingSettled() {
    const s = await sources()
    expect(s.regs).toHaveLength(0)
    expect(s.ptx).toHaveLength(0)
    expect(s.counter.totalCount ?? 0).toBe(0)
    expect(s.counter.revenuePaise ?? 0).toBe(0)
    expect(s.paidIntents).toBe(0)
    expect(h.emails).toHaveLength(0)
    return s
  }
  /** ONE registration, ONE ticket code, ONE ledger row, ONE confirmation — and every source agrees. */
  async function expectSettledOnce(registrationId: string) {
    const s = await sources()
    expectReconciled(s, 1, 100)
    expect(s.confirmed[0].id).toBe(registrationId)
    expect(typeof s.confirmed[0].ticketCode).toBe('string')
    expect(await ticketClaims(registrationId)).toBe(1)
    expect(h.emails).toHaveLength(1)
    return s
  }
  const newOrder = async (tag: string) => {
    await seedEvent(100)
    return (await order(`plA2Key${tag}`.padEnd(17, 'A'), `${tag.toLowerCase()}@pla2.test`)).body.orderId as string
  }

  // ═══ Part 1 · P1-01 — the gateway must confirm the CAPTURE ════════════════════════════════════════════════
  it('C1 · AUTHORIZED only ⇒ 503 transient, nothing settled; once captured ⇒ verify settles exactly once', async () => {
    const orderId = await newOrder('C1')
    const payId = `pay_pla2_c1_${P}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'authorized', amount: PRICE, currency: 'INR', captured: false }])
    const v = await json(await verify(verifyReq(orderId, payId)))
    expect(v.status).toBe(503)
    expect(v.body.reason).toBe('PAYMENT_NOT_CAPTURED')
    expect(v.body.success).toBe(false)
    await expectNothingSettled()
    expect((await intentOf(orderId)).status).toBe('created')                          // untouched — no failure, no hold
    expect((await db.collection('failedRefunds').where('orderId', '==', orderId).get()).size).toBe(0)

    capture(orderId, payId)                                                             // Razorpay captures it
    const ok = await json(await verify(verifyReq(orderId, payId)))
    expect(ok.status).toBe(200)
    await expectSettledOnce(ok.body.registrationId as string)
  }, T)

  it('C2 · captured, matching order / payment / amount / INR ⇒ settles', async () => {
    const orderId = await newOrder('C2')
    const pay = capture(orderId, `pay_pla2_c2_${P}`)
    const v = await json(await verify(verifyReq(orderId, pay.id)))
    expect(v.status).toBe(200)
    expect(h.fetchCalls).toBe(1)                                                        // the gateway WAS consulted
    await expectSettledOnce(v.body.registrationId as string)
  }, T)

  it('C3 · captured for the WRONG amount (under and over) ⇒ 409 PAYMENT_MISMATCH, nothing settled, intent not mutated', async () => {
    for (const amount of [PRICE - 100, PRICE + 100]) {
      const orderId = await newOrder(`C3${amount}`)
      const pay = capture(orderId, `pay_pla2_c3_${amount}_${P}`, amount)
      const v = await json(await verify(verifyReq(orderId, pay.id)))
      expect(v.status).toBe(409)
      expect(v.body.reason).toBe('PAYMENT_MISMATCH')
      await expectNothingSettled()
      expect((await intentOf(orderId)).status).toBe('created')
    }
  }, T)

  it('C4 · captured in another CURRENCY ⇒ 409 PAYMENT_MISMATCH, nothing settled', async () => {
    const orderId = await newOrder('C4')
    const payId = `pay_pla2_c4_${P}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'USD', captured: true }])
    const v = await json(await verify(verifyReq(orderId, payId)))
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('PAYMENT_MISMATCH')
    await expectNothingSettled()
  }, T)

  it('C5 · the gateway says the payment belongs to ANOTHER order ⇒ 409 PAYMENT_MISMATCH, nothing settled', async () => {
    const orderId = await newOrder('C5')
    const payId = `pay_pla2_c5_${P}`
    h.payments.set(`order_elsewhere_${P}`, [{ id: payId, order_id: `order_elsewhere_${P}`, status: 'captured', amount: PRICE, currency: 'INR', captured: true }])
    const v = await json(await verify(verifyReq(orderId, payId)))
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('PAYMENT_MISMATCH')
    await expectNothingSettled()
    expect((await intentOf(orderId)).status).toBe('created')
  }, T)

  it('C6 · an INVALID signature ⇒ 400 before the gateway or the database is consulted', async () => {
    const orderId = await newOrder('C6')
    const pay = capture(orderId, `pay_pla2_c6_${P}`)
    const v = await json(await verify(verifyReq(orderId, pay.id, 'a'.repeat(64))))
    expect(v.status).toBe(400)
    expect(v.body.reason).toBe('INVALID_SIGNATURE')
    expect(h.fetchCalls).toBe(0)
    await expectNothingSettled()
  }, T)

  it('C7 · the gateway TIMES OUT ⇒ 503 transient, nothing settled; the gateway THROWS ⇒ 503; later reachable ⇒ settles once', async () => {
    const orderId = await newOrder('C7')
    const pay = capture(orderId, `pay_pla2_c7_${P}`)
    h.fetchMode = 'hang'
    const t0 = Date.now()
    const timedOut = await json(await verify(verifyReq(orderId, pay.id)))
    expect(timedOut.status).toBe(503)
    expect(timedOut.body.reason).toBe('PAYMENT_NOT_CAPTURED')
    expect(Date.now() - t0).toBeLessThan(30_000)                                         // bounded, never hangs the attendee
    await expectNothingSettled()
    h.fetchMode = 'throw'
    expect((await verify(verifyReq(orderId, pay.id))).status).toBe(503)
    await expectNothingSettled()
    expect((await intentOf(orderId)).status).toBe('created')
    h.fetchMode = 'normal'
    const ok = await json(await verify(verifyReq(orderId, pay.id)))
    expect(ok.status).toBe(200)
    await expectSettledOnce(ok.body.registrationId as string)
  }, T)

  it('C8 · duplicate verify (sequential AND concurrent) ⇒ ONE registration, ticket, ledger row and email', async () => {
    const orderId = await newOrder('C8')
    const pay = capture(orderId, `pay_pla2_c8_${P}`)
    const first = await json(await verify(verifyReq(orderId, pay.id)))
    expect(first.status).toBe(200)
    const calls = h.fetchCalls
    const again = await json(await verify(verifyReq(orderId, pay.id)))
    expect(again.body.registrationId).toBe(first.body.registrationId)
    expect(h.fetchCalls).toBe(calls)                                                     // a settled replay needs no gateway call
    // concurrent replays: the real route raced against the settlement it calls (the harness races settlement-level calls —
    // vitest's mocker can load the REAL Razorpay client for several concurrent dynamic imports of the mocked module)
    const [r1, s1, s2] = await Promise.all([verify(verifyReq(orderId, pay.id)).then(json), verifySettle(orderId, pay.id), verifySettle(orderId, pay.id)])
    expect(r1.status).toBe(200); expect(r1.body.registrationId).toBe(first.body.registrationId)
    for (const o of [s1, s2]) expect(o).toEqual({ kind: 'already_settled', registrationId: first.body.registrationId })
    await expectSettledOnce(first.body.registrationId as string)
  }, T)

  it('C9 · concurrent FIRST settlement (route verify + two webhooks + a settlement-level verify) ⇒ exactly one registration', async () => {
    const orderId = await newOrder('C9')
    const pay = capture(orderId, `pay_pla2_c9_${P}`)
    const [v, w1, w2, s1] = await Promise.all([verify(verifyReq(orderId, pay.id)).then(json), hook('payment.captured', pay), hook('payment.captured', pay), verifySettle(orderId, pay.id)])
    expect(w1.status).toBe(200); expect(w2.status).toBe(200)
    expect(v.status).toBe(200)
    expect(['settled', 'already_settled']).toContain(s1.kind)
    await expectSettledOnce(v.body.registrationId as string)
  }, T)

  it('C10 · a payment REFUNDED at the gateway before settlement ⇒ never settled; parked once for review (no refund issued)', async () => {
    const orderId = await newOrder('C10')
    const payId = `pay_pla2_c10_${P}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'refunded', amount: PRICE, currency: 'INR', captured: true, amount_refunded: PRICE }])
    const v = await json(await verify(verifyReq(orderId, payId)))
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('refunded_before_settlement')
    await expectNothingSettled()
    const holds = await db.collection('failedRefunds').where('orderId', '==', orderId).get()
    expect(holds.size).toBe(1)
    expect(holds.docs[0].get('status')).toBe('review')
    const again = await json(await verify(verifyReq(orderId, payId)))                    // replay: still refused, still ONE hold
    expect(again.status).toBe(409)
    expect((await db.collection('failedRefunds').where('orderId', '==', orderId).get()).size).toBe(1)
    await expectNothingSettled()
  }, T)

  it('C11 · a payment the gateway reports FAILED ⇒ 409 PAYMENT_FAILED (final), nothing settled', async () => {
    const orderId = await newOrder('C11')
    const payId = `pay_pla2_c11_${P}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'failed', amount: PRICE, currency: 'INR', captured: false }])
    const v = await json(await verify(verifyReq(orderId, payId)))
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('PAYMENT_FAILED')
    await expectNothingSettled()
  }, T)

  // ═══ Part 2 · P1-02 — a captured retry after a failed attempt is recovered ═══════════════════════════════
  it('R1 · failed attempt → registration_failed → captured retry on the SAME order → browser verify recovers; registration, ticket and ledger ONCE', async () => {
    const orderId = await newOrder('R1')
    expect((await hook('payment.failed', { id: `pay_pla2_r1a_${P}`, order_id: orderId, status: 'failed', amount: PRICE, currency: 'INR' })).status).toBe(200)
    expect((await intentOf(orderId)).status).toBe('registration_failed')
    const pay = capture(orderId, `pay_pla2_r1b_${P}`)
    const v = await json(await verify(verifyReq(orderId, pay.id)))
    expect(v.status).toBe(200)
    expect(v.body.success).toBe(true)
    const regId = v.body.registrationId as string
    const intent = await intentOf(orderId)
    expect(intent).toMatchObject({ status: 'paid', registrationId: regId, paymentId: pay.id })
    // the late webhook and a verify replay change nothing
    expect((await hook('payment.captured', pay)).status).toBe(200)
    const again = await json(await verify(verifyReq(orderId, pay.id)))
    expect(again.body.registrationId).toBe(regId)
    const s = await expectSettledOnce(regId)
    expect(s.confirmed[0]).toMatchObject({ paymentId: pay.id, amount: PRICE, paymentStatus: 'paid' })
  }, T)

  it('R2 · recovery: concurrent webhook + verify ⇒ settled ONCE', async () => {
    const orderId = await newOrder('R2')
    await hook('payment.failed', { id: `pay_pla2_r2a_${P}`, order_id: orderId, status: 'failed', amount: PRICE, currency: 'INR' })
    const pay = capture(orderId, `pay_pla2_r2b_${P}`)
    const [v, w1, v2, w2] = await Promise.all([
      json(await verify(verifyReq(orderId, pay.id))), hook('payment.captured', pay),
      verify(verifyReq(orderId, pay.id)).then(json), hook('payment.captured', pay),
    ])
    expect(w1.status).toBe(200); expect(w2.status).toBe(200)
    const s = await sources()
    expectReconciled(s, 1, 100)
    const regId = s.confirmed[0].id as string
    for (const r of [v, v2]) if (r.status === 200) expect(r.body.registrationId).toBe(regId)
    expect(await ticketClaims(regId)).toBe(1)
    expect(h.emails).toHaveLength(1)
  }, T)

  it('R3 · recovery refused when the retry is only AUTHORIZED ⇒ 503, the intent stays failed, nothing settled', async () => {
    const orderId = await newOrder('R3')
    await hook('payment.failed', { id: `pay_pla2_r3a_${P}`, order_id: orderId, status: 'failed', amount: PRICE, currency: 'INR' })
    const payId = `pay_pla2_r3b_${P}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'authorized', amount: PRICE, currency: 'INR', captured: false }])
    expect((await verify(verifyReq(orderId, payId))).status).toBe(503)
    expect((await intentOf(orderId)).status).toBe('registration_failed')
    await expectNothingSettled()
  }, T)

  it('R4 · an unrelated / mismatched payment cannot revive a failed order (other order, wrong amount, failed attempt itself)', async () => {
    const orderId = await newOrder('R4')
    const failedId = `pay_pla2_r4a_${P}`
    await hook('payment.failed', { id: failedId, order_id: orderId, status: 'failed', amount: PRICE, currency: 'INR' })
    h.payments.set(orderId, [{ id: failedId, order_id: orderId, status: 'failed', amount: PRICE, currency: 'INR', captured: false }])
    // (a) the FAILED attempt itself, correctly signed
    expect((await json(await verify(verifyReq(orderId, failedId)))).body.reason).toBe('PAYMENT_FAILED')
    // (b) a captured payment that belongs to ANOTHER order, signed against this one
    const foreign = `pay_pla2_r4b_${P}`
    h.payments.set(`order_other_${P}`, [{ id: foreign, order_id: `order_other_${P}`, status: 'captured', amount: PRICE, currency: 'INR', captured: true }])
    expect((await json(await verify(verifyReq(orderId, foreign)))).body.reason).toBe('PAYMENT_MISMATCH')
    // (c) a captured retry on THIS order for the wrong amount
    const cheap = `pay_pla2_r4c_${P}`
    capture(orderId, cheap, PRICE - 1)
    expect((await json(await verify(verifyReq(orderId, cheap)))).body.reason).toBe('PAYMENT_MISMATCH')
    // (d) a forged signature for a real captured retry
    const real = capture(orderId, `pay_pla2_r4d_${P}`)
    expect((await verify(verifyReq(orderId, real.id, 'b'.repeat(64)))).status).toBe(400)
    expect((await intentOf(orderId)).status).toBe('registration_failed')
    await expectNothingSettled()
  }, T)

  it('R5 · a terminal intent PARKED for review (settlement hold) is never revived by a later valid capture', async () => {
    const orderId = await newOrder('R5')
    const pay = capture(orderId, `pay_pla2_r5_${P}`)
    h.gateOverride = { allowed: false, reason: 'EVENT_CANCELLED' }
    const held = await json(await verify(verifyReq(orderId, pay.id)))
    expect(held.status).toBe(409)
    expect((await intentOf(orderId)).status).toBe('registration_failed')
    const holds = await db.collection('failedRefunds').where('orderId', '==', orderId).get()
    expect(holds.size).toBe(1)
    h.gateOverride = null                                                                // the blocking condition clears
    const retry = await json(await verify(verifyReq(orderId, pay.id)))
    expect(retry.status).toBe(409)
    expect(retry.body.reason).toBe('PAYMENT_REFUNDED')                                   // the terminal answer, unchanged
    await expectNothingSettled()
    expect((await db.collection('failedRefunds').where('orderId', '==', orderId).get()).size).toBe(1)
  }, T)

  it('R6 · a terminal intent that already has a registration, or refund evidence, is refused BEFORE the gateway', async () => {
    const orderId = await newOrder('R6')
    const pay = capture(orderId, `pay_pla2_r6_${P}`)
    await db.doc(`paymentIntents/${orderId}`).update({ status: 'registration_failed', refundStatus: 'processed', refundId: `rfnd_pla2_${P}` })
    const v = await json(await verify(verifyReq(orderId, pay.id)))
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('PAYMENT_REFUNDED')
    expect(h.fetchCalls).toBe(0)
    await expectNothingSettled()
  }, T)
})
