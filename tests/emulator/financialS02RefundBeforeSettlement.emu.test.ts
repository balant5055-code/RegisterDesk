// S-02 — a refund processed at the gateway BEFORE its payment was settled must never become a confirmed registration,
// a consumed seat, an organizer credit or withdrawable money. Proved on REAL Firestore (emulator) through the REAL
// routes: create-order, verify-payment, the Razorpay webhook (refund.processed / payment.captured), the one settlement,
// the ledger + revenue wallet, the capture sweep's recovery, and the Super Admin review route. The refund webhook stamps
// the refund on the payment intent; settlement reads it (and the payment's refund records) in its own transaction and
// parks the payment (settlement hold 'refunded_before_settlement') — never refunded automatically. The F-02 credit guard
// also reads refund records by PAYMENT, so a deferred credit replay with an unlinked refund is held.
// Stubbed: the Razorpay SDK (in memory — no money moves), fee config, rate limit, email, notifications, Sentry, admin
// identity. Isolated pid-suffixed ids.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `s02-owner-${P}`
const KEY_SECRET = 's02_key_secret'
const WHSEC = 's02_webhook_secret'
const PRICE = 50_000

const h = vi.hoisted(() => ({
  seq: 0,
  payments: new Map<string, Array<Record<string, unknown>>>(),
  refunds: new Map<string, Array<Record<string, unknown>>>(),
  refundCalls: 0,
  refundStatus: 'processed' as 'processed' | 'pending',
  failCreditOnce: false,
  /** D3 — when set, the gateway refund call waits on it (the route is then paused AFTER its paid → refund_pending claim). */
  gate: null as null | Promise<void>,
  /** S-02 — pause the refund handler AFTER its record is written and BEFORE the intent stamp. */
  stampGate: null as null | { reached: () => void; release: Promise<void> },
  /** S-02 — pause ONE transaction right after it reads `path` (deterministic interleaving). */
  pauseOnRead: null as null | { path: string; reached: () => void; release: Promise<void> },
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_s02', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_s02_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async (paymentId: string, opts: { amount: number }) => {
        if (h.gate) await h.gate
        h.refundCalls++
        const r = { id: `rfnd_s02r_${process.pid}_${h.refundCalls}`, amount: opts.amount, status: h.refundStatus, payment_id: paymentId }
        h.refunds.set(paymentId, [...(h.refunds.get(paymentId) ?? []), r])
        return r
      },
      fetchMultipleRefund: async (paymentId: string) => ({ entity: 'collection', count: (h.refunds.get(paymentId) ?? []).length, items: h.refunds.get(paymentId) ?? [] }),
    },
  },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) }))
// The refund route's in-memory limit (10 refunds / hour / organizer) — this suite makes more refunds than
// that for one organizer; the limit itself is not what is under test.
vi.mock('@/lib/rateLimit', async orig => {
  const real = await orig<typeof import('@/lib/rateLimit')>()
  return { ...real, checkRateLimit: (id: string, route: string, limit: number, windowMs: number) =>
    (route === 'organizer-refund' ? { limited: false, remaining: limit } as unknown as ReturnType<typeof real.checkRateLimit> : real.checkRateLimit(id, route, limit, windowMs)) }
})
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
vi.mock('@/lib/registrations/gate', async orig => ({ ...(await orig<typeof import('@/lib/registrations/gate')>()), checkRegistrationGate: async () => ({ allowed: true }) }))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifyPaymentReceived: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async (hd: string | null) => (hd === 'Bearer super' ? `s02-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hd: string | null) => (hd === 'Bearer super' ? `s02-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
// S-02 — the refund handler's intent stamp, gated for the deterministic race (default: no gate ⇒ unchanged).
vi.mock('@/lib/payments/preSettlementRefund', async orig => {
  const real = await orig<typeof import('@/lib/payments/preSettlementRefund')>()
  return { ...real, recordPreSettlementRefund: async (...a: Parameters<typeof real.recordPreSettlementRefund>) => {
    const g = h.stampGate
    if (g) { h.stampGate = null; g.reached(); await g.release }
    return real.recordPreSettlementRefund(...a)
  } }
})
// The documented transient post-commit ledger failure, once — it leaves the credit PENDING in
// registrationFinancialReconciliation (what the drain replays).
vi.mock('@/lib/firebase/firestore/platformTransactions', async orig => {
  const real = await orig<typeof import('@/lib/firebase/firestore/platformTransactions')>()
  return {
    ...real,
    recordPlatformTransactionAndCredit: async (...a: Parameters<typeof real.recordPlatformTransactionAndCredit>) => {
      if (h.failCreditOnce) { h.failCreditOnce = false; throw new Error('simulated transient ledger failure') }
      return real.recordPlatformTransactionAndCredit(...a)
    },
  }
})

const PASS = {
  id: 'p1', name: 'General', type: 'paid', price: PRICE / 100, earlyBirdEnabled: false, unlimited: false, quantity: 50,
  visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] },
}
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })

describeEmu('S-02 · a refund processed before settlement never becomes a registration, a seat or organizer money', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let realCredit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  const slug = `s02-${P}`
  let origGet: typeof import('firebase-admin/firestore').Transaction.prototype.get | undefined
  let n = 0

  async function paid(email: string, opts: { pendingCredit?: boolean } = {}) {
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: `s02p${P}x${++n}AAAAAAAAAA`, termsAccepted: true }),
    })))
    const orderId = o.body.orderId as string
    const payId = `pay_s02p_${P}_${n}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    h.failCreditOnce = !!opts.pendingCredit
    const v = await json(await verify(new NextRequest('http://x/api/registrations/verify-payment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) }),
    })))
    h.failCreditOnce = false
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    return { orderId, payId, id: v.body.registrationId as string }
  }
  function refundWebhook(o: { refundId: string; payId: string; orderId: string; amount: number }) {
    const body = JSON.stringify({ event: 'refund.processed', payload: {
      refund: { entity: { id: o.refundId, entity: 'refund', amount: o.amount, currency: 'INR', payment_id: o.payId, notes: {}, status: 'processed' } },
      payment: { entity: { id: o.payId, entity: 'payment', amount: PRICE, currency: 'INR', status: 'captured', order_id: o.orderId, amount_refunded: o.amount, refund_status: o.amount >= PRICE ? 'full' : 'partial' } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
  }
  /** The pending credit for this registration, replayed exactly as retryPendingRegistrationFinancials does per record. */
  async function replay(registrationId: string) {
    const recs = (await db.collection('registrationFinancialReconciliation').where('registrationId', '==', registrationId).get()).docs
    expect(recs.length).toBe(1)
    const d = recs[0].data() as { ledger: Parameters<typeof realCredit>[0]; credit: Parameters<typeof realCredit>[1] }
    return realCredit(d.ledger, d.credit)
  }
  const wallet = async () => {
    const d = (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data() ?? {}
    return { pending: (d.pendingPaise as number) ?? 0, available: (d.availablePaise as number) ?? 0 }
  }
  const ptx = async (id: string) => (await db.doc(`platformTransactions/ptx_${id}`).get()).data()

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    realCredit = (await vi.importActual<typeof import('@/lib/firebase/firestore/platformTransactions')>('@/lib/firebase/firestore/platformTransactions')).recordPlatformTransactionAndCredit
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 50,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: 'S-02' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    const { Transaction } = await import('firebase-admin/firestore')
    origGet = Transaction.prototype.get
    Transaction.prototype.get = async function (this: InstanceType<typeof Transaction>, ...a: unknown[]) {
      const r = await (origGet as (...x: unknown[]) => Promise<unknown>).apply(this, a)
      const g = h.pauseOnRead
      if (g && (a[0] as { path?: unknown })?.path === g.path) { h.pauseOnRead = null; g.reached(); await g.release }
      return r
    } as typeof Transaction.prototype.get
  }, T)
  beforeEach(() => { h.refundStatus = 'processed'; h.failCreditOnce = false; h.gate = null; h.stampGate = null; h.pauseOnRead = null; h.refundCalls = 0 })
  afterAll(async () => {
    if (origGet) { const { Transaction } = await import('firebase-admin/firestore'); Transaction.prototype.get = origGet }
    for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
      ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['registrationFinancialReconciliation', 'eventSlug'],
      ['refundLedgerReconciliation', 'eventSlug'], ['organizerDailyStats', 'eventSlug']] as const) {
      const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    for (const col of ['platformTransactions', 'registrationFinancialReconciliation', 'refundLedgerReconciliation', 'registrationRefunds', 'walletClawbacks', 'adminAuditLogs', 'organizerDailyStats']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
    for (const p of [`events/${slug}`, `organizerRevenueWallets/${OWNER}`, `users/${OWNER}`]) await db.doc(p).delete().catch(() => null)
  }, T)

  // ═══ S-02 helpers ═════════════════════════════════════════════════════════════════════════════════════════════
  async function order(email: string) {
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: `s02k${P}x${++n}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_s02_${P}_${n}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    return { orderId, payId }
  }
  const verifyCall = (orderId: string, payId: string) => verify(new NextRequest('http://x/api/registrations/verify-payment', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) }),
  })).then(json)
  function capturedWebhook(orderId: string, payId: string) {
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: payId, entity: 'payment', order_id: orderId, amount: PRICE, currency: 'INR', status: 'captured' } } } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })).then(r => r.status)
  }
  /** What Razorpay reports after the refund: the payment is refunded and the refund is listed. */
  const gatewayRefunded = (orderId: string, payId: string, refundId: string, amount = PRICE) => {
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: amount >= PRICE ? 'refunded' : 'captured', amount: PRICE, currency: 'INR', amount_refunded: amount, refund_status: amount >= PRICE ? 'full' : 'partial' }])
    h.refunds.set(payId, [{ id: refundId, amount, status: 'processed', payment_id: payId }])
  }
  const counter = async () => { const c = (await db.doc(`registrationCounters/${slug}`).get()).data() ?? {}; return { total: (c.totalCount as number) ?? 0, pass: ((c.passCounts as Record<string, number> | undefined)?.p1) ?? 0 } }
  const intentOf = async (orderId: string) => (await db.doc(`paymentIntents/${orderId}`).get()).data() ?? {}
  const regsFor = async (orderId: string) => (await db.collection('registrations').where('razorpayOrderId', '==', orderId).get()).docs
  const refundRecs = async (payId: string) => (await db.collection('registrationRefunds').where('gatewayPaymentId', '==', payId).get()).docs
  const holdOf = async (orderId: string) => (await db.doc(`failedRefunds/settlement_hold_${orderId}`).get()).data()
  const ledgerForOrder = async (orderId: string) => (await db.collection('platformTransactions').where('gatewayOrderId', '==', orderId).get()).docs

  /** The S-02 held state, asserted in full: no registration, no seat, no ledger, no wallet movement, one hold. */
  async function expectHeldBeforeSettlement(o: { orderId: string; payId: string }, refundIds: string[], before: { counter: { total: number; pass: number }; wallet: { pending: number; available: number } }) {
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect(await counter()).toEqual(before.counter)
    expect(await ledgerForOrder(o.orderId)).toHaveLength(0)
    expect(await wallet()).toEqual(before.wallet)
    const intent = await intentOf(o.orderId)
    expect(intent.status).toBe('registration_failed')
    expect(intent.failureReason).toBe('refunded_before_settlement')
    expect(intent.registrationId ?? null).toBeNull()
    expect(intent.capturedHold).toMatchObject({ holdId: `settlement_hold_${o.orderId}`, kind: 'settlement_hold', paymentId: o.payId })
    const hold = (await holdOf(o.orderId))!
    expect(hold).toMatchObject({ kind: 'settlement_hold', status: 'review', reason: 'refunded_before_settlement', orderId: o.orderId, paymentId: o.payId, amountPaise: PRICE, registrationId: null, organizerUid: OWNER })
    expect((hold.evidence as { refundIds: string[] }).refundIds).toEqual(expect.arrayContaining(refundIds))
    expect((await db.collection('failedRefunds').where('orderId', '==', o.orderId).get()).size).toBe(1)    // exactly one hold
    expect(h.refundCalls).toBe(0)                                                                      // never refunded here
    return intent
  }

  // ═══ 1 · full refund before the browser verify ═══════════════════════════════════════════════════════════════
  it('1 · full refund BEFORE verify-payment ⇒ 409 held refunded_before_settlement; no registration, seat, ledger or wallet credit', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-1@test.dev')
    const refundId = `rfnd_s02_1_${P}`
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    // the refund is on the intent (authoritative evidence) and recorded unlinked
    expect((await intentOf(o.orderId)).preSettlementRefunds).toMatchObject({ [refundId]: { paymentId: o.payId, amountPaise: PRICE, status: 'processed', source: 'webhook' } })
    const recs = await refundRecs(o.payId)
    expect(recs).toHaveLength(1)
    expect(recs[0].data()).toMatchObject({ registrationId: null, amountPaise: PRICE })
    gatewayRefunded(o.orderId, o.payId, refundId)
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('refunded_before_settlement')
    const intent = await expectHeldBeforeSettlement(o, [refundId], before)
    expect(intent.preSettlementRefunds).toMatchObject({ [refundId]: { amountPaise: PRICE } })     // evidence preserved
    // a browser retry changes nothing
    expect((await verifyCall(o.orderId, o.payId)).status).toBeGreaterThanOrEqual(400)
    await expectHeldBeforeSettlement(o, [refundId], before)
  }, T)

  // ═══ 2 · full refund before the capture webhook ══════════════════════════════════════════════════════════════
  it('2 · full refund BEFORE payment.captured (and a redelivery) ⇒ held once, never settled', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-2@test.dev')
    const refundId = `rfnd_s02_2_${P}`
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    gatewayRefunded(o.orderId, o.payId, refundId)
    expect(await capturedWebhook(o.orderId, o.payId)).toBe(200)
    await expectHeldBeforeSettlement(o, [refundId], before)
    expect(await capturedWebhook(o.orderId, o.payId)).toBe(200)
    await expectHeldBeforeSettlement(o, [refundId], before)
  }, T)

  // ═══ 3 · duplicate refund webhook; concurrent capture + verify ══════════════════════════════════════════════
  it('3 · duplicate refund deliveries ⇒ one record, one stamp; concurrent capture + verify ⇒ one hold, no registration', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-3@test.dev')
    const refundId = `rfnd_s02_3_${P}`
    for (let i = 0; i < 3; i++) expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    expect(await refundRecs(o.payId)).toHaveLength(1)
    expect(Object.keys((await intentOf(o.orderId)).preSettlementRefunds as object)).toEqual([refundId])
    gatewayRefunded(o.orderId, o.payId, refundId)
    const [c, v] = await Promise.all([capturedWebhook(o.orderId, o.payId), verifyCall(o.orderId, o.payId)])
    expect(c).toBe(200)
    expect(v.status).toBe(409)
    await expectHeldBeforeSettlement(o, [refundId], before)
  }, T)

  // ═══ 4 · partial refund before settlement ═══════════════════════════════════════════════════════════════════
  it('4 · a PARTIAL refund before settlement ⇒ held for review, never confirmed', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-4@test.dev')
    const refundId = `rfnd_s02_4_${P}`
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: 10_000 })).status).toBe(200)
    gatewayRefunded(o.orderId, o.payId, refundId, 10_000)
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(409)
    const intent = await expectHeldBeforeSettlement(o, [refundId], before)
    expect(intent.preSettlementRefunds).toMatchObject({ [refundId]: { amountPaise: 10_000 } })
  }, T)

  // ═══ 5 · deterministic refund-versus-settlement races ═══════════════════════════════════════════════════════
  it('5a · race: the refund RECORD is written, settlement runs before the intent stamp ⇒ the record alone holds it; the stamp then completes', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-5a@test.dev')
    const refundId = `rfnd_s02_5a_${P}`
    let reached!: () => void; const reachedP = new Promise<void>(r => { reached = r })
    let release!: () => void; const releaseP = new Promise<void>(r => { release = r })
    h.stampGate = { reached, release: releaseP }
    const refunding = refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })
    await reachedP                                                                     // record written, stamp not yet
    gatewayRefunded(o.orderId, o.payId, refundId)
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(409)
    release()
    expect((await refunding).status).toBe(200)
    // PL-A2 · P1-01 — verify now reads the gateway FIRST; it reports the payment refunded, so the hold is written by the
    // existing S-02b park (the sweep's) on that gateway evidence, before the stamp exists: no refund id is named yet.
    await expectHeldBeforeSettlement(o, [], before)
    expect((await holdOf(o.orderId))!.evidence).toMatchObject({ sources: ['gateway_payment_refunded'], gatewayPaymentStatus: 'refunded', paymentId: o.payId })
  }, T)

  it('5b · race: settlement transaction paused AFTER reading the intent while the refund webhook runs ⇒ held, or settled-then-reversed — never paid and creditable', async () => {
    const o = await order('s02-5b@test.dev')
    const refundId = `rfnd_s02_5b_${P}`
    let reached!: () => void; const reachedP = new Promise<void>(r => { reached = r })
    let release!: () => void; const releaseP = new Promise<void>(r => { release = r })
    h.pauseOnRead = { path: `paymentIntents/${o.orderId}`, reached, release: releaseP }
    const settling = verifyCall(o.orderId, o.payId)
    await reachedP
    const refunding = refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })
    await Promise.race([refunding, new Promise(r => setTimeout(r, 4_000))])
    release()
    const [v, rf] = await Promise.all([settling, refunding])
    let status = rf.status
    for (let i = 0; i < 3 && status !== 200; i++) status = (await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status   // Razorpay redelivers a non-2xx
    expect(status).toBe(200)
    const regs = await regsFor(o.orderId)
    if (regs.length === 0) {
      expect(v.status).toBe(409)
      expect((await holdOf(o.orderId))!.reason).toBe('refunded_before_settlement')
    } else {
      // settled first: the refund then took the ordinary post-settlement path — refunded and never releasable
      expect(regs).toHaveLength(1)
      expect(regs[0].get('paymentStatus')).toBe('refunded')
      const p = await ptx(regs[0].id)
      expect(p === undefined || p.status === 'refunded' || p.releaseStatus === 'held' || !!p.releaseHold).toBe(true)
    }
  }, T)

  // ═══ 6 · a FAILED refund does not block settlement ═══════════════════════════════════════════════════════════
  it('6 · a refund recorded FAILED before settlement ⇒ settles normally (confirmed, seat taken, credited)', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-6@test.dev')
    const refundId = `rfnd_s02_6_${P}`
    await db.doc(`registrationRefunds/${refundId}`).set({ id: refundId, razorpayRefundId: refundId, gatewayPaymentId: o.payId, gatewayOrderId: o.orderId, amountPaise: PRICE, status: 'failed', registrationId: null, eventSlug: slug, organizerUid: OWNER })
    await db.doc(`paymentIntents/${o.orderId}`).update({ [`preSettlementRefunds.${refundId}`]: { paymentId: o.payId, amountPaise: PRICE, currency: 'INR', status: 'failed', source: 'webhook' } })
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    const reg = (await db.doc(`registrations/${v.body.registrationId}`).get()).data()!
    expect(reg).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
    expect(await counter()).toEqual({ total: before.counter.total + 1, pass: before.counter.pass + 1 })
    const p = (await ptx(String(v.body.registrationId)))!
    expect(p).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(p.releaseHold ?? null).toBeNull()
    expect((await wallet()).pending).toBeGreaterThan(before.wallet.pending)
    expect(await holdOf(o.orderId)).toBeUndefined()
  }, T)

  // ═══ 7 · deferred credit replay with an UNLINKED refund of the same payment ═════════════════════════════════════
  it('7 · F-02 extension: a pending credit replayed with an unlinked refund of the SAME payment ⇒ held, never releasable', async () => {
    const w0 = await wallet()
    const r = await paid('s02-7@test.dev', { pendingCredit: true })                   // a registration settled before the fix, credit pending
    const refundId = `rfnd_s02_7_${P}`
    await db.doc(`registrationRefunds/${refundId}`).set({ id: refundId, razorpayRefundId: refundId, gatewayPaymentId: r.payId, gatewayOrderId: r.orderId, amountPaise: PRICE, status: 'unlinked', registrationId: null, eventSlug: slug, organizerUid: OWNER })
    const out = await replay(r.id)
    expect(out).toMatchObject({ created: true })
    const p = (await ptx(r.id))!
    expect(p.releaseStatus === 'held' || !!p.releaseHold).toBe(true)
    expect((p.releaseHold as { refundIds?: string[] } | undefined)?.refundIds ?? []).toContain(refundId)
    expect((await wallet()).available).toBe(w0.available)                              // nothing withdrawable
  }, T)

  // ═══ 8 · capture sweep: gateway says refunded ══════════════════════════════════════════════════════════════
  it('8 · capture sweep with the gateway reporting REFUNDED ⇒ not settled (unchanged)', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-8@test.dev')
    const refundId = `rfnd_s02_8_${P}`
    await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })
    gatewayRefunded(o.orderId, o.payId, refundId)
    const { recoverOrphanedCapture } = await import('@/lib/payments/recoverOrphanedCapture')
    expect(await recoverOrphanedCapture({ orderId: o.orderId, paymentId: o.payId } as never)).toMatchObject({ ok: false, reason: 'payment_not_captured' })
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect(await counter()).toEqual(before.counter)
    expect(await wallet()).toEqual(before.wallet)
  }, T)

  // ═══ 9 / 10 · unchanged paths ═══════════════════════════════════════════════════════════════════════════════
  it('9 · a refund AFTER settlement ⇒ the ordinary reversal (registration refunded, ledger refunded, linked record)', async () => {
    const o = await order('s02-9@test.dev')
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(200)
    const refundId = `rfnd_s02_9_${P}`
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    expect((await db.doc(`registrations/${v.body.registrationId}`).get()).get('paymentStatus')).toBe('refunded')
    expect((await ptx(String(v.body.registrationId)))!.status).toBe('refunded')
    expect((await refundRecs(o.payId))[0].get('registrationId')).toBe(v.body.registrationId)
    expect((await intentOf(o.orderId)).preSettlementRefunds).toBeUndefined()            // no pre-settlement stamp
    expect(await holdOf(o.orderId)).toBeUndefined()
  }, T)

  it('10 · an ordinary payment with no refund ⇒ confirmed, seat taken, credited and release-eligible (unchanged)', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-10@test.dev')
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(200)
    expect((await db.doc(`registrations/${v.body.registrationId}`).get()).data()).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
    expect(await counter()).toEqual({ total: before.counter.total + 1, pass: before.counter.pass + 1 })
    const p = (await ptx(String(v.body.registrationId)))!
    expect(p).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(p.releaseHold ?? null).toBeNull()                                            // release-eligible after the hold period
    expect((await wallet()).pending).toBeGreaterThan(before.wallet.pending)
  }, T)

  // ═══ 11 · Super Admin review and resolution ═══════════════════════════════════════════════════════════════
  it('11 · Super Admin: the hold is listed for review; resolving it on the gateway refund evidence grants nothing; a later settlement stays refused', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02-11@test.dev')
    const refundId = `rfnd_s02_11_${P}`
    await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })
    gatewayRefunded(o.orderId, o.payId, refundId)
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(409)
    const holdId = `settlement_hold_${o.orderId}`
    const { GET } = await import('@/app/api/admin/failed-refunds/route')
    const list = await (await GET(new NextRequest('http://x/api/admin/failed-refunds?status=review&pageSize=50', { headers: { authorization: 'Bearer super' } }))).json() as Record<string, unknown>
    const all = JSON.stringify(list)
    expect(all).toContain(holdId)
    expect(all).toContain('refunded_before_settlement')
    const { POST: review } = await import('@/app/api/admin/failed-refunds/[id]/review/route')
    const res = await review(new NextRequest(`http://x/api/admin/failed-refunds/${holdId}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer super' },
      body: JSON.stringify({ action: 'resolve', reason: 'Refunded at the gateway before settlement (S-02 test).' }),
    }), { params: Promise.resolve({ id: holdId }) } as never)
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200)
    expect((await holdOf(o.orderId))!.status).toBe('resolved')
    // a late capture / verify after the decision: still nothing
    expect(await capturedWebhook(o.orderId, o.payId)).toBe(200)
    expect((await verifyCall(o.orderId, o.payId)).status).toBeGreaterThanOrEqual(400)
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect(await counter()).toEqual(before.counter)
    expect(await wallet()).toEqual(before.wallet)
    expect(h.refundCalls).toBe(0)
  }, T)
})
