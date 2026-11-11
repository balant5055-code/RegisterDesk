// S-02b — a refund CREATED at the gateway (refund.created, pending) BEFORE its payment was settled must never let that
// payment become a confirmed registration, a consumed seat, an organizer credit or releasable money before the refund's
// outcome is known. Proved on REAL Firestore (emulator) through the REAL routes and jobs: create-order, verify-payment,
// the Razorpay webhook (refund.created / refund.failed / refund.processed / payment.captured), the one settlement, the
// capture sweep, the late stranded-capture pass, the release job and the Super Admin failed-refunds list. Pending-only
// evidence DEFERS settlement (nothing written); processed evidence parks it (S-02); failed evidence settles it. The
// gateway's refund list (fetchMultipleRefund — a read) settles a pending stamp when the outcome webhook never arrives;
// a failed refund reopens the reconciliation case even after retry exhaustion; a payment the gateway reports REFUNDED
// is parked, never settled. Nothing is ever refunded automatically.
// Stubbed: the Razorpay SDK (in memory — no money moves), fee config, rate limit, email, notifications, Sentry, admin
// identity. Isolated pid-suffixed ids. Runs global jobs (sweep, late pass, release): a PRIVATE emulator namespace only.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { Timestamp } from 'firebase-admin/firestore'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `s02b-owner-${P}`
const KEY_SECRET = 's02b_key_secret'
const WHSEC = 's02b_webhook_secret'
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
  /** S-02b — orders whose payment lookup fails (a gateway outage). */
  fetchFail: new Set<string>(),
  /** S-02b — the NEXT transaction read of this path throws (a transient transaction error), once. */
  failReadPath: null as null | string,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_s02b', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_s02b_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => {
        if (h.fetchFail.has(orderId)) throw new Error('gateway unreachable (test)')
        return { items: h.payments.get(orderId) ?? [] }
      },
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async (paymentId: string, opts: { amount: number }) => {
        if (h.gate) await h.gate
        h.refundCalls++
        const r = { id: `rfnd_s02bx_${process.pid}_${h.refundCalls}`, amount: opts.amount, status: h.refundStatus, payment_id: paymentId }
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
  resolveAdminUid:      async (hd: string | null) => (hd === 'Bearer super' ? `s02b-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hd: string | null) => (hd === 'Bearer super' ? `s02b-super-${process.pid}` : null),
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

describeEmu('S-02b · a refund pending at the gateway before settlement never becomes a registration, a seat or releasable money', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  const slug = `s02b-${P}`
  let origGet: typeof import('firebase-admin/firestore').Transaction.prototype.get | undefined
  let n = 0

  function refundWebhook(o: { refundId: string; payId: string; orderId: string; amount: number }) {
    const body = JSON.stringify({ event: 'refund.processed', payload: {
      refund: { entity: { id: o.refundId, entity: 'refund', amount: o.amount, currency: 'INR', payment_id: o.payId, notes: {}, status: 'processed' } },
      payment: { entity: { id: o.payId, entity: 'payment', amount: PRICE, currency: 'INR', status: 'captured', order_id: o.orderId, amount_refunded: o.amount, refund_status: o.amount >= PRICE ? 'full' : 'partial' } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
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
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 50,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: 'S-02b' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    const { Transaction } = await import('firebase-admin/firestore')
    origGet = Transaction.prototype.get
    Transaction.prototype.get = async function (this: InstanceType<typeof Transaction>, ...a: unknown[]) {
      if (h.failReadPath && (a[0] as { path?: unknown })?.path === h.failReadPath) { h.failReadPath = null; throw new Error('simulated transaction failure') }
      const r = await (origGet as (...x: unknown[]) => Promise<unknown>).apply(this, a)
      const g = h.pauseOnRead
      if (g && (a[0] as { path?: unknown })?.path === g.path) { h.pauseOnRead = null; g.reached(); await g.release }
      return r
    } as typeof Transaction.prototype.get
  }, T)
  beforeEach(() => { h.refundStatus = 'processed'; h.failCreditOnce = false; h.gate = null; h.stampGate = null; h.pauseOnRead = null; h.refundCalls = 0; h.fetchFail.clear(); h.failReadPath = null })
  afterAll(async () => {
    if (origGet) { const { Transaction } = await import('firebase-admin/firestore'); Transaction.prototype.get = origGet }
    for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
      ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['registrationFinancialReconciliation', 'eventSlug'],
      ['refundLedgerReconciliation', 'eventSlug'], ['organizerDailyStats', 'eventSlug'], ['paymentReconciliationCases', 'eventSlug']] as const) {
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
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: `s2bk${P}x${++n}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_s02b_${P}_${n}`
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

  // ═══ S-02b helpers ═════════════════════════════════════════════════════════════════════════════════════════════
  function refundEvent(event: 'refund.created' | 'refund.failed' | 'refund.processed', o: { refundId: string; payId: string; orderId: string; amount?: number; status?: string }) {
    const amount = o.amount ?? PRICE
    const status = o.status ?? (event === 'refund.created' ? 'pending' : event === 'refund.failed' ? 'failed' : 'processed')
    const body = JSON.stringify({ event, payload: {
      refund: { entity: { id: o.refundId, entity: 'refund', amount, currency: 'INR', payment_id: o.payId, notes: {}, status, created_at: Math.floor(Date.now() / 1000) } },
      payment: { entity: { id: o.payId, entity: 'payment', amount: PRICE, currency: 'INR', status: 'captured', order_id: o.orderId } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })).then(r => r.status)
  }
  const created = (o: { orderId: string; payId: string }, refundId: string, amount = PRICE) => refundEvent('refund.created', { ...o, refundId, amount })
  const failedEv = (o: { orderId: string; payId: string }, refundId: string, amount = PRICE) => refundEvent('refund.failed', { ...o, refundId, amount })
  /** What the gateway's refund list (fetchMultipleRefund) reports for the payment. */
  const gatewayRefundList = (payId: string, items: Array<{ id: string; amount?: number; status: string; payment_id?: string; currency?: string }>) =>
    h.refunds.set(payId, items.map(i => ({ amount: PRICE, payment_id: payId, currency: 'INR', ...i })))
  /** A captured payment the gateway then refunded in full (its own captured flag set), with the refund listed. */
  const gatewayFullyRefunded = (o: { orderId: string; payId: string }, refundId: string) => {
    h.payments.set(o.orderId, [{ id: o.payId, order_id: o.orderId, status: 'refunded', captured: true, amount: PRICE, currency: 'INR', amount_refunded: PRICE, refund_status: 'full' }])
    gatewayRefundList(o.payId, [{ id: refundId, status: 'processed' }])
  }
  const caseOf = async (orderId: string) => (await db.doc(`paymentReconciliationCases/${orderId}`).get()).data()
  const stampOf = async (orderId: string, refundId: string) => ((await intentOf(orderId)).preSettlementRefunds as Record<string, Record<string, unknown>> | undefined)?.[refundId]
  const backdate = (orderId: string, ms: number) => db.doc(`paymentIntents/${orderId}`).update({ createdAt: Timestamp.fromMillis(Date.now() - ms) })
  /** The late pass's clock, past the capture sweep's 24 h window. */
  const LATE = () => Date.now() + 25 * 3_600_000
  const reconciliation = () => import('@/lib/payments/registrationReconciliation')

  /** The S-02b deferred state: nothing written — no registration, seat, ledger row, wallet movement or hold. */
  async function expectDeferred(o: { orderId: string; payId: string }, before: { counter: { total: number; pass: number }; wallet: { pending: number; available: number } }) {
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect(await counter()).toEqual(before.counter)
    expect(await ledgerForOrder(o.orderId)).toHaveLength(0)
    expect(await wallet()).toEqual(before.wallet)
    const intent = await intentOf(o.orderId)
    expect(intent.status).toBe('created')
    expect(intent.registrationId ?? null).toBeNull()
    expect(intent.paymentId ?? null).toBeNull()
    expect(await holdOf(o.orderId)).toBeUndefined()
    expect(h.refundCalls).toBe(0)
  }
  async function expectSettled(orderId: string, before: { counter: { total: number; pass: number } }) {
    const regs = await regsFor(orderId)
    expect(regs).toHaveLength(1)
    expect(regs[0].data()).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
    expect(await counter()).toEqual({ total: before.counter.total + 1, pass: before.counter.pass + 1 })
    const p = (await ptx(regs[0].id))!
    expect(p).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(await holdOf(orderId)).toBeUndefined()
    return regs[0].id
  }

  // ═══ 1 · pending refund, then the browser verify ═════════════════════════════════════════════════════════════
  it('1 · refund.created (pending) BEFORE verify ⇒ 503 deferred; nothing written; stranded case for the late pass', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-1@test.dev')
    const refundId = `rfnd_s02b_1_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect(await stampOf(o.orderId, refundId)).toMatchObject({ paymentId: o.payId, amountPaise: PRICE, status: 'pending', source: 'webhook' })
    expect(await refundRecs(o.payId)).toHaveLength(0)
    gatewayRefundList(o.payId, [{ id: refundId, status: 'pending' }])
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status, JSON.stringify(v.body)).toBe(503)
    await expectDeferred(o, before)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'actionable', reason: 'deferred:refund_pending_at_gateway', paymentState: 'captured', paymentId: o.payId, strandedState: 'open', strandedEvidence: 'captured' })
    // the capture webhook (and a redelivery) defers too
    expect(await capturedWebhook(o.orderId, o.payId)).toBe(200)
    expect(await capturedWebhook(o.orderId, o.payId)).toBe(200)
    await expectDeferred(o, before)
    expect(await stampOf(o.orderId, refundId)).toMatchObject({ status: 'pending' })
  }, T)

  // ═══ 2 · pending → processed ⇒ S-02 hold ═════════════════════════════════════════════════════════════════════
  it('2 · pending → processed, then settlement ⇒ parked refunded_before_settlement (S-02 behaviour)', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-2@test.dev')
    const refundId = `rfnd_s02b_2_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    const st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'processed', paymentId: o.payId, amountPaise: PRICE })
    expect(st.transitions).toEqual([expect.objectContaining({ from: 'pending', to: 'processed', source: 'webhook' })])
    expect(st.conflict ?? null).toBeNull()
    gatewayRefunded(o.orderId, o.payId, refundId)
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('refunded_before_settlement')
    await expectHeldBeforeSettlement(o, [refundId], before)
  }, T)

  // ═══ 3 · pending → failed ⇒ normal settlement ═════════════════════════════════════════════════════════════════
  it('3 · pending → failed, then settlement ⇒ settles normally (confirmed, seat, credit)', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-3@test.dev')
    const refundId = `rfnd_s02b_3_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect(await failedEv(o, refundId)).toBe(200)
    expect(await stampOf(o.orderId, refundId)).toMatchObject({ status: 'failed', transitions: [expect.objectContaining({ from: 'pending', to: 'failed' })] })
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    await expectSettled(o.orderId, before)
    expect((await wallet()).pending).toBeGreaterThan(before.wallet.pending)
  }, T)

  // ═══ 4 · duplicate refund.created ══════════════════════════════════════════════════════════════════════════════
  it('4 · duplicate refund.created (sequential and concurrent) ⇒ one stamp, no transition, no conflict', async () => {
    const o = await order('s02b-4@test.dev')
    const refundId = `rfnd_s02b_4_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect(await Promise.all([created(o, refundId), created(o, refundId)])).toEqual([200, 200])
    const stamps = (await intentOf(o.orderId)).preSettlementRefunds as Record<string, Record<string, unknown>>
    expect(Object.keys(stamps)).toEqual([refundId])
    expect(stamps[refundId]).toMatchObject({ status: 'pending' })
    expect(stamps[refundId].transitions).toBeUndefined()
    expect(stamps[refundId].conflict).toBeUndefined()
  }, T)

  // ═══ 5 · pending refund racing settlement ═════════════════════════════════════════════════════════════════════
  it('5 · race: settlement paused AFTER reading the intent while refund.created runs ⇒ deferred, or settled with no stamp — never both', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-5@test.dev')
    const refundId = `rfnd_s02b_5_${P}`
    let reached!: () => void; const reachedP = new Promise<void>(r => { reached = r })
    let release!: () => void; const releaseP = new Promise<void>(r => { release = r })
    h.pauseOnRead = { path: `paymentIntents/${o.orderId}`, reached, release: releaseP }
    const settling = verifyCall(o.orderId, o.payId)
    await reachedP
    const refunding = created(o, refundId)
    await Promise.race([refunding, new Promise(r => setTimeout(r, 4_000))])
    release()
    const [v, rf] = await Promise.all([settling, refunding])
    let status = rf
    for (let i = 0; i < 3 && status !== 200; i++) status = await created(o, refundId)   // Razorpay redelivers a non-2xx
    expect(status).toBe(200)
    const regs = await regsFor(o.orderId)
    const stamp = await stampOf(o.orderId, refundId)
    expect(regs.length > 0 && stamp !== undefined).toBe(false)                         // never settled AND stamped
    if (regs.length === 0) {
      // the refund committed first: the settlement re-ran against it and deferred (or a later verify does)
      const v2 = v.status === 503 ? v : await verifyCall(o.orderId, o.payId)
      expect(v2.status).toBe(503)
      expect(stamp).toMatchObject({ status: 'pending' })
      await expectDeferred(o, before)
    } else {
      // the settlement committed first: the refund found the intent settled (S-02c territory — out of scope here)
      expect(v.status).toBe(200)
      expect(regs).toHaveLength(1)
    }
  }, T)

  // ═══ 6 · capture sweep; refund-list reconciliation when refund.failed never arrives ══════════════════════════════
  it('6 · capture sweep with gateway captured + pending refund ⇒ deferred; the refund list then reports FAILED (no webhook) ⇒ the next sweep settles', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-6@test.dev')
    const refundId = `rfnd_s02b_6_${P}`
    expect(await created(o, refundId)).toBe(200)
    gatewayRefundList(o.payId, [{ id: refundId, status: 'pending' }])
    await backdate(o.orderId, 30 * 60_000)
    const { recoverCapturedPaymentIntents } = await reconciliation()
    await recoverCapturedPaymentIntents(200)
    await expectDeferred(o, before)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'actionable', reason: 'deferred:refund_pending_at_gateway', strandedState: 'open' })
    // the refund fails at the gateway; refund.failed is never delivered — only the refund list says so
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }])
    await recoverCapturedPaymentIntents(200)
    await expectSettled(o.orderId, before)
    const st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'failed', source: 'webhook' })
    expect(st.transitions).toEqual([expect.objectContaining({ from: 'pending', to: 'failed', source: 'reconciliation' })])
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved' })
  }, T)

  // ═══ 6b · refund-list identity is exact ══════════════════════════════════════════════════════════════════════════
  it('6b · the refund list changes a stamp only for the SAME refund id, payment and amount', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-6b@test.dev')
    const refundId = `rfnd_s02b_6b_${P}`
    expect(await created(o, refundId)).toBe(200)
    gatewayRefundList(o.payId, [
      { id: refundId, status: 'failed', amount: PRICE - 100 },                // wrong amount
      { id: refundId, status: 'failed', payment_id: `pay_other_${P}` },        // wrong payment
      { id: `${refundId}x`, status: 'failed' },                               // another refund
    ])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    await expectDeferred(o, before)
    expect(await stampOf(o.orderId, refundId)).toMatchObject({ status: 'pending' })
    expect((await stampOf(o.orderId, refundId))!.transitions).toBeUndefined()
    expect((await stampOf(o.orderId, refundId))!.reconciliationDiagnostic).toMatchObject({ reason: 'identity_mismatch', source: 'reconciliation' })
  }, T)

  // ═══ 7 · late pass after 24 h ══════════════════════════════════════════════════════════════════════════════════
  it('7 · late pass after the 24 h window: refund completed ⇒ parked; refund failed ⇒ settled', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const a = await order('s02b-7a@test.dev')
    const b = await order('s02b-7b@test.dev')
    const ra = `rfnd_s02b_7a_${P}`, rb = `rfnd_s02b_7b_${P}`
    const PART = 10_000
    expect(await created(a, ra, PART)).toBe(200)
    expect(await created(b, rb)).toBe(200)
    expect((await verifyCall(a.orderId, a.payId)).status).toBe(503)
    expect((await verifyCall(b.orderId, b.payId)).status).toBe(503)
    // a: a PARTIAL refund completes (the payment stays captured); b: the refund fails — neither webhook arrives
    gatewayRefundList(a.payId, [{ id: ra, status: 'processed', amount: PART }])
    gatewayRefundList(b.payId, [{ id: rb, status: 'failed' }])
    const { recoverStrandedCaptures } = await reconciliation()
    await recoverStrandedCaptures(25, LATE())
    // a ⇒ the S-02 hold
    expect(await regsFor(a.orderId)).toHaveLength(0)
    expect(await ledgerForOrder(a.orderId)).toHaveLength(0)
    expect((await holdOf(a.orderId))!).toMatchObject({ status: 'review', reason: 'refunded_before_settlement', paymentId: a.payId })
    expect(await stampOf(a.orderId, ra)).toMatchObject({ status: 'processed' })
    expect(await caseOf(a.orderId)).toMatchObject({ status: 'requires_review', reason: 'late_recovery:held:refunded_before_settlement', strandedState: 'held' })
    // b ⇒ settled
    await expectSettled(b.orderId, before)
    expect(await caseOf(b.orderId)).toMatchObject({ status: 'resolved', strandedState: 'resolved' })
    expect(h.refundCalls).toBe(0)
  }, T)

  // ═══ 8 · out-of-order: processed before pending; failure after processed ════════════════════════════════════════
  it('8 · processed BEFORE the late refund.created ⇒ stays processed; refund.failed after processed ⇒ kept as a conflict, still held', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-8@test.dev')
    const refundId = `rfnd_s02b_8_${P}`
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    expect(await created(o, refundId)).toBe(200)
    let st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'processed' })
    expect(st.transitions).toBeUndefined()
    expect(await failedEv(o, refundId)).toBe(200)
    st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'processed', conflict: true })
    expect(st.conflicts).toEqual([expect.objectContaining({ status: 'failed', paymentId: o.payId, amountPaise: PRICE })])
    gatewayRefunded(o.orderId, o.payId, refundId)
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(409)
    await expectHeldBeforeSettlement(o, [refundId], before)
  }, T)

  // ═══ 9 · release job ═══════════════════════════════════════════════════════════════════════════════════════════
  it('9 · release job: a deferred payment has nothing to release', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-9@test.dev')
    const refundId = `rfnd_s02b_9_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    const { releaseEligibleFunds } = await import('@/lib/settlements/releaseFunds')
    await releaseEligibleFunds({ limit: 500 })
    await expectDeferred(o, before)
    expect((await db.collection('settlementReleases').where('organizerUid', '==', OWNER).get()).size).toBe(0)
  }, T)

  // ═══ 10 · unchanged paths ═════════════════════════════════════════════════════════════════════════════════════
  it('10a · an ordinary payment with no refund ⇒ confirmed, seat, credit, release-eligible (unchanged)', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-10a@test.dev')
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(200)
    await expectSettled(o.orderId, before)
    expect((await ptx((await regsFor(o.orderId))[0].id))!.releaseHold ?? null).toBeNull()
    expect((await intentOf(o.orderId)).preSettlementRefunds).toBeUndefined()
  }, T)

  it('10b · S-02: refund.processed BEFORE verify ⇒ 409 held (unchanged)', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-10b@test.dev')
    const refundId = `rfnd_s02b_10b_${P}`
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    expect(await stampOf(o.orderId, refundId)).toMatchObject({ status: 'processed', source: 'webhook' })
    gatewayRefunded(o.orderId, o.payId, refundId)
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(409)
    await expectHeldBeforeSettlement(o, [refundId], before)
  }, T)

  it('10c · after settlement: refund.created changes nothing (S-02c, separate); refund.processed ⇒ the ordinary reversal (unchanged)', async () => {
    const o = await order('s02b-10c@test.dev')
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(200)
    const refundId = `rfnd_s02b_10c_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect((await intentOf(o.orderId)).preSettlementRefunds).toBeUndefined()
    expect((await db.doc(`registrations/${v.body.registrationId}`).get()).get('paymentStatus')).toBe('paid')
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    expect((await db.doc(`registrations/${v.body.registrationId}`).get()).get('paymentStatus')).toBe('refunded')
    expect((await ptx(String(v.body.registrationId)))!.status).toBe('refunded')
    expect((await intentOf(o.orderId)).preSettlementRefunds).toBeUndefined()
    expect(await holdOf(o.orderId)).toBeUndefined()
  }, T)

  // ═══ 11 · refund.failed after retry exhaustion ═══════════════════════════════════════════════════════════════
  it('11 · retry exhaustion of a pending-refund deferral ⇒ Super Admin review, still watched; refund.failed then reopens it ⇒ the next pass settles', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-11@test.dev')
    const refundId = `rfnd_s02b_11_${P}`
    expect(await created(o, refundId)).toBe(200)
    gatewayRefundList(o.payId, [{ id: refundId, status: 'pending' }])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    const { recoverStrandedCaptures, STRANDED_MAX_CHECKS } = await reconciliation()
    await db.doc(`paymentReconciliationCases/${o.orderId}`).update({ strandedChecks: STRANDED_MAX_CHECKS - 1, strandedNextCheckAt: Timestamp.fromMillis(Date.now() - 1_000) })
    const late = LATE()
    await recoverStrandedCaptures(25, late)
    await expectDeferred(o, before)
    let c = (await caseOf(o.orderId))!
    expect(c).toMatchObject({ status: 'requires_review', reason: 'late_recovery:refund_pending_at_gateway:review', strandedState: 'open',
      strandedReviewReason: 'retry_exhausted:deferred:refund_pending_at_gateway', strandedChecks: STRANDED_MAX_CHECKS })
    expect((c.strandedNextCheckAt as Timestamp).toMillis()).toBeGreaterThanOrEqual(late + 23 * 3_600_000)    // still watched (daily)
    // the refund fails; the webhook arrives after the escalation
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }])
    expect(await failedEv(o, refundId)).toBe(200)
    c = (await caseOf(o.orderId))!
    expect(c).toMatchObject({ status: 'actionable', reason: 'deferred:refund_failed_at_gateway', strandedState: 'open', strandedChecks: 0, strandedReopenReason: `refund_failed:${refundId}` })
    expect(c.strandedReviewReason).toBeUndefined()
    expect((c.strandedNextCheckAt as Timestamp).toMillis()).toBeLessThanOrEqual(Date.now() + 60_000)          // due now
    await recoverStrandedCaptures(25, LATE())
    await expectSettled(o.orderId, before)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', strandedState: 'resolved' })
  }, T)

  // ═══ 12 · full refund: gateway status REFUNDED ══════════════════════════════════════════════════════════════════
  it('12a · gateway REFUNDED + captured:true, no refund webhook at all ⇒ the sweep parks it (never settled or credited); listed for Super Admin', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-12a@test.dev')
    const refundId = `rfnd_s02b_12a_${P}`
    gatewayFullyRefunded(o, refundId)
    await backdate(o.orderId, 30 * 60_000)
    const { recoverCapturedPaymentIntents } = await reconciliation()
    await recoverCapturedPaymentIntents(200)
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect(await counter()).toEqual(before.counter)
    expect(await ledgerForOrder(o.orderId)).toHaveLength(0)
    expect(await wallet()).toEqual(before.wallet)
    const hold = (await holdOf(o.orderId))!
    expect(hold).toMatchObject({ kind: 'settlement_hold', status: 'review', reason: 'refunded_before_settlement', paymentId: o.payId, registrationId: null })
    expect(hold.evidence).toMatchObject({ gatewayPaymentStatus: 'refunded', sources: ['gateway_payment_refunded'], paymentId: o.payId })
    expect(await intentOf(o.orderId)).toMatchObject({ status: 'registration_failed', failureReason: 'refunded_before_settlement' })
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'requires_review', reason: 'held:refunded_before_settlement', paymentId: o.payId })
    const { GET } = await import('@/app/api/admin/failed-refunds/route')
    const list = JSON.stringify(await (await GET(new NextRequest('http://x/api/admin/failed-refunds?status=review&pageSize=50', { headers: { authorization: 'Bearer super' } }))).json())
    expect(list).toContain(`settlement_hold_${o.orderId}`)
    // a re-run and a late verify change nothing: one hold, no registration
    await recoverCapturedPaymentIntents(200)
    expect((await verifyCall(o.orderId, o.payId)).status).toBeGreaterThanOrEqual(400)
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect((await db.collection('failedRefunds').where('orderId', '==', o.orderId).get()).size).toBe(1)
    expect(h.refundCalls).toBe(0)
  }, T)

  it('12b · gateway REFUNDED while the refund is still PENDING ⇒ deferred (not parked); once processed ⇒ parked', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-12b@test.dev')
    const refundId = `rfnd_s02b_12b_${P}`
    expect(await created(o, refundId)).toBe(200)
    h.payments.set(o.orderId, [{ id: o.payId, order_id: o.orderId, status: 'refunded', captured: true, amount: PRICE, currency: 'INR', amount_refunded: PRICE, refund_status: 'full' }])
    gatewayRefundList(o.payId, [{ id: refundId, status: 'pending' }])
    await backdate(o.orderId, 30 * 60_000)
    const { recoverCapturedPaymentIntents } = await reconciliation()
    await recoverCapturedPaymentIntents(200)
    await expectDeferred(o, before)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'actionable', reason: 'deferred:refund_pending_at_gateway' })
    gatewayRefundList(o.payId, [{ id: refundId, status: 'processed' }])
    await recoverCapturedPaymentIntents(200)
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect((await holdOf(o.orderId))!).toMatchObject({ status: 'review', reason: 'refunded_before_settlement' })
    expect(await stampOf(o.orderId, refundId)).toMatchObject({ status: 'processed', transitions: [expect.objectContaining({ from: 'pending', to: 'processed', source: 'reconciliation' })] })
  }, T)

  it('12c · late pass: gateway REFUNDED after the 24 h window ⇒ parked, case closed held', async () => {
    const o = await order('s02b-12c@test.dev')
    const refundId = `rfnd_s02b_12c_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    gatewayFullyRefunded(o, refundId)                      // captured, refunded; the list reports the refund processed
    const { recoverStrandedCaptures } = await reconciliation()
    await recoverStrandedCaptures(25, LATE())
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect((await holdOf(o.orderId))!).toMatchObject({ status: 'review', reason: 'refunded_before_settlement', paymentId: o.payId })
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'requires_review', reason: 'late_recovery:held:refunded_before_settlement', strandedState: 'held' })
  }, T)

  // ═══ 13 · duplicate and out-of-order transitions ═══════════════════════════════════════════════════════════════
  it('13a · pending → failed, a duplicate failure, then processed ⇒ one transition, then a kept contradiction ⇒ held', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-13a@test.dev')
    const refundId = `rfnd_s02b_13a_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect(await failedEv(o, refundId)).toBe(200)
    expect(await failedEv(o, refundId)).toBe(200)
    expect(await created(o, refundId)).toBe(200)                                      // a late created: nothing
    let st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'failed' })
    expect(st.transitions).toHaveLength(1)
    expect((await refundWebhook({ refundId, payId: o.payId, orderId: o.orderId, amount: PRICE })).status).toBe(200)
    st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'processed', conflict: true })
    expect(st.transitions).toHaveLength(2)
    gatewayRefunded(o.orderId, o.payId, refundId)
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(409)
    await expectHeldBeforeSettlement(o, [refundId], before)
  }, T)

  it('13b · the same refund id reported for another amount ⇒ kept as a conflict (never merged) ⇒ held for review', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-13b@test.dev')
    const refundId = `rfnd_s02b_13b_${P}`
    expect(await created(o, refundId)).toBe(200)
    expect(await created(o, refundId, PRICE - 5_000)).toBe(200)
    const st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'pending', amountPaise: PRICE, conflict: true })
    expect(st.conflicts).toEqual([expect.objectContaining({ amountPaise: PRICE - 5_000, status: 'pending' })])
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(409)
    expect(v.body.reason).toBe('refunded_before_settlement')
    expect(await regsFor(o.orderId)).toHaveLength(0)
    expect(await counter()).toEqual(before.counter)
    expect((await holdOf(o.orderId))!).toMatchObject({ status: 'review', reason: 'refunded_before_settlement' })
  }, T)
  // ═══ 14 · refunded + captured:false (late authorization) ══════════════════════════════════════════════════════
  it('14 · gateway REFUNDED with captured:false ⇒ no hold (no_matching_payment, unchanged); a later valid payment on the SAME order settles', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-14@test.dev')
    // attempt 1: authorized too late, refunded by the gateway WITHOUT being captured
    h.payments.set(o.orderId, [{ id: o.payId, order_id: o.orderId, status: 'refunded', captured: false, amount: PRICE, currency: 'INR', amount_refunded: PRICE, refund_status: 'full' }])
    gatewayRefundList(o.payId, [{ id: `rfnd_s02b_14_${P}`, status: 'processed' }])
    await backdate(o.orderId, 30 * 60_000)
    const { recoverCapturedPaymentIntents } = await reconciliation()
    await recoverCapturedPaymentIntents(200)
    expect(await holdOf(o.orderId)).toBeUndefined()
    expect((await db.collection('failedRefunds').where('orderId', '==', o.orderId).get()).size).toBe(0)
    expect(await intentOf(o.orderId)).toMatchObject({ status: 'created' })
    expect((await intentOf(o.orderId)).capturedHold).toBeUndefined()
    expect(await caseOf(o.orderId)).toMatchObject({ paymentState: 'not_captured', status: 'requires_review', reason: 'no_matching_payment' })
    // captured flag ABSENT (unknown) is not proof either
    h.payments.set(o.orderId, [{ id: o.payId, order_id: o.orderId, status: 'refunded', amount: PRICE, currency: 'INR' }])
    await recoverCapturedPaymentIntents(200)
    expect(await holdOf(o.orderId)).toBeUndefined()
    // attempt 2 on the same order: captured ⇒ settles normally (nothing blocks it)
    const pay2 = `${o.payId}_b`
    h.payments.set(o.orderId, [
      { id: o.payId, order_id: o.orderId, status: 'refunded', captured: false, amount: PRICE, currency: 'INR' },
      { id: pay2, order_id: o.orderId, status: 'captured', captured: true, amount: PRICE, currency: 'INR' },
    ])
    const v = await verifyCall(o.orderId, pay2)
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    await expectSettled(o.orderId, before)
    expect((await intentOf(o.orderId)).paymentId).toBe(pay2)
  }, T)

  // ═══ 15 · the daily watch survives transient results after retry exhaustion ═════════════════════════════════════
  /** A strand driven past the cap while its refund is pending: watched (requires_review, re-checked daily). */
  async function watchedStrand(email: string, refundId: string) {
    const o = await order(email)
    expect(await created(o, refundId)).toBe(200)
    gatewayRefundList(o.payId, [{ id: refundId, status: 'pending' }])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    const { recoverStrandedCaptures, STRANDED_MAX_CHECKS } = await reconciliation()
    await db.doc(`paymentReconciliationCases/${o.orderId}`).update({ strandedChecks: STRANDED_MAX_CHECKS - 1, strandedNextCheckAt: Timestamp.fromMillis(Date.now() - 1_000) })
    await recoverStrandedCaptures(25, LATE())
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'requires_review', strandedState: 'open', strandedRefundWatch: true,
      strandedReviewReason: 'retry_exhausted:deferred:refund_pending_at_gateway' })
    return o
  }
  const makeDue = (orderId: string) => db.doc(`paymentReconciliationCases/${orderId}`).update({ strandedNextCheckAt: Timestamp.fromMillis(Date.now() - 1_000) })
  async function expectStillWatched(orderId: string, late: number, note: string) {
    const c = (await caseOf(orderId))!
    expect(c).toMatchObject({ status: 'requires_review', strandedState: 'open', strandedRefundWatch: true, strandedNote: note,
      strandedReviewReason: 'retry_exhausted:deferred:refund_pending_at_gateway' })
    expect(c.strandedClosedAt ?? null).toBeNull()
    expect((c.strandedNextCheckAt as Timestamp).toMillis()).toBeGreaterThanOrEqual(late + 23 * 3_600_000)   // daily, never rapid
  }

  it('15a · watched strand + GATEWAY OUTAGE ⇒ still watched daily (not closed); the refund list later reports FAILED ⇒ settled, no webhook needed', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const refundId = `rfnd_s02b_15a_${P}`
    const o = await watchedStrand('s02b-15a@test.dev', refundId)
    const { recoverStrandedCaptures } = await reconciliation()
    h.fetchFail.add(o.orderId)
    await makeDue(o.orderId)
    let late = LATE()
    await recoverStrandedCaptures(25, late)
    await expectStillWatched(o.orderId, late, 'gateway_unreachable')
    // a second outage day: still watched
    await makeDue(o.orderId)
    late = LATE()
    await recoverStrandedCaptures(25, late)
    await expectStillWatched(o.orderId, late, 'gateway_unreachable')
    await expectDeferred(o, before)
    // the gateway is back; the refund failed (no refund.failed webhook)
    h.fetchFail.delete(o.orderId)
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }])
    await makeDue(o.orderId)
    await recoverStrandedCaptures(25, LATE())
    await expectSettled(o.orderId, before)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', strandedState: 'resolved' })
  }, T)

  it('15b · watched strand + TRANSACTION ERROR ⇒ still watched daily; a later refund.failed reopens it ⇒ settled', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const refundId = `rfnd_s02b_15b_${P}`
    const o = await watchedStrand('s02b-15b@test.dev', refundId)
    const { recoverStrandedCaptures } = await reconciliation()
    h.failReadPath = `paymentIntents/${o.orderId}`          // the settlement transaction's first read throws once
    await makeDue(o.orderId)
    const late = LATE()
    await recoverStrandedCaptures(25, late)
    expect(h.failReadPath).toBeNull()                        // the failure was injected
    await expectStillWatched(o.orderId, late, 'deferred:transaction_error')
    await expectDeferred(o, before)
    // refund.failed arrives later ⇒ reopened (due now) ⇒ the next pass settles; a redelivery changes nothing
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }])
    expect(await failedEv(o, refundId)).toBe(200)
    expect(await failedEv(o, refundId)).toBe(200)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'actionable', strandedState: 'open', strandedChecks: 0, strandedReopenReason: `refund_failed:${refundId}` })
    await recoverStrandedCaptures(25, LATE())
    await expectSettled(o.orderId, before)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', strandedState: 'resolved' })
  }, T)

  // ═══ 16 · refund-list currency ═════════════════════════════════════════════════════════════════════════════════
  it('16 · refund list with a MISSING or MISMATCHED currency ⇒ the pending stamp is unchanged; a diagnostic is kept', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-16@test.dev')
    const refundId = `rfnd_s02b_16_${P}`
    expect(await created(o, refundId)).toBe(200)
    // currency missing ⇒ the whole response is rejected
    h.refunds.set(o.payId, [{ id: refundId, amount: PRICE, status: 'failed', payment_id: o.payId }])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    let st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'pending', reconciliationDiagnostic: { reason: 'malformed_response', source: 'reconciliation' } })
    expect(st.transitions).toBeUndefined()
    // currency mismatched
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed', currency: 'USD' }])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'pending', reconciliationDiagnostic: { reason: 'currency_mismatch' } })
    expect(st.transitions).toBeUndefined()
    await expectDeferred(o, before)
    // a correct list then clears it as before
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(200)
    await expectSettled(o.orderId, before)
  }, T)

  // ═══ 17 · ambiguous refund-list responses ══════════════════════════════════════════════════════════════════════
  it('17 · DUPLICATE refund ids with conflicting statuses, or a malformed entry ⇒ the pending stamp is unchanged; a diagnostic is kept', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-17@test.dev')
    const refundId = `rfnd_s02b_17_${P}`
    expect(await created(o, refundId)).toBe(200)
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }, { id: refundId, status: 'processed' }])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    let st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'pending', reconciliationDiagnostic: { reason: 'duplicate_refund_id' } })
    expect(st.transitions).toBeUndefined()
    expect(st.conflict).toBeUndefined()
    // an unknown status on ANOTHER entry: the whole response is rejected, even though this refund's entry looks valid
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }, { id: `${refundId}x`, status: 'weird' }])
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    st = (await stampOf(o.orderId, refundId))!
    expect(st).toMatchObject({ status: 'pending', reconciliationDiagnostic: { reason: 'malformed_response' } })
    expect(st.transitions).toBeUndefined()
    await expectDeferred(o, before)
  }, T)
  it('14b · late pass: gateway REFUNDED with captured:false ⇒ no hold (review: no_matching_payment, unchanged); a later valid payment on the SAME order settles', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const o = await order('s02b-14b@test.dev')
    // a strand: a capture this order's verify could not settle (a transient transaction error)
    h.failReadPath = `paymentIntents/${o.orderId}`
    expect((await verifyCall(o.orderId, o.payId)).status).toBe(503)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'actionable', reason: 'deferred:transaction_error', strandedState: 'open' })
    // by the late pass, that attempt reads refunded WITHOUT having been captured
    h.payments.set(o.orderId, [{ id: o.payId, order_id: o.orderId, status: 'refunded', captured: false, amount: PRICE, currency: 'INR' }])
    gatewayRefundList(o.payId, [{ id: `rfnd_s02b_14b_${P}`, status: 'processed' }])
    const { recoverStrandedCaptures } = await reconciliation()
    await recoverStrandedCaptures(25, LATE())
    expect(await holdOf(o.orderId)).toBeUndefined()
    expect((await db.collection('failedRefunds').where('orderId', '==', o.orderId).get()).size).toBe(0)
    expect(await intentOf(o.orderId)).toMatchObject({ status: 'created' })
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'requires_review', reason: 'late_recovery:no_matching_payment', strandedState: 'review' })
    const pay2 = `${o.payId}_b`
    h.payments.set(o.orderId, [
      { id: o.payId, order_id: o.orderId, status: 'refunded', captured: false, amount: PRICE, currency: 'INR' },
      { id: pay2, order_id: o.orderId, status: 'captured', captured: true, amount: PRICE, currency: 'INR' },
    ])
    expect((await verifyCall(o.orderId, pay2)).status).toBe(200)
    await expectSettled(o.orderId, before)
  }, T)

  it('15c · watched strand whose check THROWS ⇒ recorded, still watched daily (not closed); later settles', async () => {
    const before = { counter: await counter(), wallet: await wallet() }
    const refundId = `rfnd_s02b_15c_${P}`
    const o = await watchedStrand('s02b-15c@test.dev', refundId)
    const { recoverStrandedCaptures } = await reconciliation()
    // a transient defect in the case: the settlement throws (no attendee on the intent)
    const attendee = (await intentOf(o.orderId)).attendee
    await db.doc(`paymentIntents/${o.orderId}`).update({ attendee: null })
    await makeDue(o.orderId)
    const late = LATE()
    await recoverStrandedCaptures(25, late)
    const c = (await caseOf(o.orderId))!
    expect(c).toMatchObject({ status: 'requires_review', strandedState: 'open', strandedRefundWatch: true, strandedReviewReason: 'retry_exhausted:deferred:refund_pending_at_gateway' })
    expect(typeof c.strandedLastError).toBe('string')
    expect(c.strandedClosedAt ?? null).toBeNull()
    expect((c.strandedNextCheckAt as Timestamp).toMillis()).toBeGreaterThanOrEqual(late + 23 * 3_600_000)
    await expectDeferred(o, before)
    // repaired; the refund failed (refund list only)
    await db.doc(`paymentIntents/${o.orderId}`).update({ attendee })
    gatewayRefundList(o.payId, [{ id: refundId, status: 'failed' }])
    await makeDue(o.orderId)
    await recoverStrandedCaptures(25, LATE())
    await expectSettled(o.orderId, before)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', strandedState: 'resolved' })
  }, T)
})
