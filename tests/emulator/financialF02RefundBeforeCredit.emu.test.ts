// F-02 — a refund accounted while the organizer credit is still pending must never be followed by a credit
// for that refunded money, on REAL Firestore (private emulator). Real: create-order, verify-payment, the one
// settlement, the Super Admin refund route, the Razorpay webhook (refund.processed), the ledger + revenue
// wallet. Stubbed: the Razorpay SDK (in memory — no money moves), fee config, rate limit, email,
// notifications, Sentry, admin identity. The pending credit is the documented transient post-commit
// failure (simulated once); the replay is exactly what the drain does per record.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `f02-owner-${P}`
const KEY_SECRET = 'f02_key_secret'
const WHSEC = 'f02_webhook_secret'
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
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f02', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_f02_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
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
        const r = { id: `rfnd_f02_${process.pid}_${h.refundCalls}`, amount: opts.amount, status: h.refundStatus, payment_id: paymentId }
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
  resolveAdminUid:      async (hd: string | null) => (hd === 'Bearer super' ? `f02-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hd: string | null) => (hd === 'Bearer super' ? `f02-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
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

describeEmu('F-02 · a refund before a pending organizer credit is never followed by that credit', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let refundRoute: (r: NextRequest, c: never) => Promise<Response>
  let realCredit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  const slug = `f02-${P}`
  let n = 0

  async function paid(email: string, opts: { pendingCredit?: boolean } = {}) {
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: `f02k${P}x${++n}AAAAAAAAAA`, termsAccepted: true }),
    })))
    const orderId = o.body.orderId as string
    const payId = `pay_f02_${P}_${n}`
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
  const refund = (registrationId: string) => refundRoute(new NextRequest('http://x', { method: 'POST',
    headers: { authorization: 'Bearer super', 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'F-02 regression refund' }) }),
    { params: Promise.resolve({ registrationId }) } as never).then(json)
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
    ;({ POST: refundRoute } = await import('@/app/api/organizer/registrations/[registrationId]/refund/route') as never)
    realCredit = (await vi.importActual<typeof import('@/lib/firebase/firestore/platformTransactions')>('@/lib/firebase/firestore/platformTransactions')).recordPlatformTransactionAndCredit
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 50,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: 'F-02' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
  }, T)
  beforeEach(() => { h.refundStatus = 'processed'; h.failCreditOnce = false; h.gate = null })
  afterAll(async () => {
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

  it('A · refund before the pending credit is replayed ⇒ no organizer credit for the refunded money', async () => {
    const w0 = await wallet()
    const r = await paid('f02-a@test.dev', { pendingCredit: true })
    expect(await ptx(r.id)).toBeUndefined()
    expect(await wallet()).toEqual(w0)
    const rf = await refund(r.id)
    expect(rf).toMatchObject({ status: 200, body: { success: true } })
    expect((await db.doc(`registrations/${r.id}`).get()).get('paymentStatus')).toBe('refunded')
    const out = await replay(r.id)
    expect(out).toEqual({ created: false, skipped: 'registration_refunded' })
    expect(await ptx(r.id)).toBeUndefined()
    expect(await wallet()).toEqual(w0)
  }, T)

  it('B · duplicate refund processing (route twice, webhook redelivered twice) ⇒ one refund, no ledger accounting', async () => {
    const w0 = await wallet()
    const calls0 = h.refundCalls
    const r = await paid('f02-b@test.dev', { pendingCredit: true })
    const first = await refund(r.id)
    expect(first.status).toBe(200)
    // a duplicate request resolves to the SAME completed refund (existing route behaviour) — no second gateway call
    const second = await refund(r.id)
    expect(second).toMatchObject({ status: 200, body: { success: true, refundId: first.body.refundId } })
    const refundId = (await db.doc(`registrations/${r.id}`).get()).get('refundId') as string
    for (let i = 0; i < 2; i++) expect((await refundWebhook({ refundId, payId: r.payId, orderId: r.orderId, amount: PRICE })).status).toBe(200)
    expect(h.refundCalls - calls0).toBe(1)
    expect((await db.collection('registrationRefunds').where('registrationId', '==', r.id).get()).size).toBe(1)
    expect(await replay(r.id)).toEqual({ created: false, skipped: 'registration_refunded' })
    expect(await ptx(r.id)).toBeUndefined()
    expect(await wallet()).toEqual(w0)
  }, T)

  it('C · the pending credit replayed repeatedly ⇒ never credited', async () => {
    const w0 = await wallet()
    const r = await paid('f02-c@test.dev', { pendingCredit: true })
    expect((await refund(r.id)).status).toBe(200)
    const outs = await Promise.all([replay(r.id), replay(r.id), replay(r.id)])
    outs.push(await replay(r.id))
    for (const o of outs) expect(o).toEqual({ created: false, skipped: 'registration_refunded' })
    expect(await ptx(r.id)).toBeUndefined()
    expect(await wallet()).toEqual(w0)
  }, T)

  // ═══ deterministic orderings ═══════════════════════════════════════════════════════════════════
  it('D1 · CREDIT FIRST, then the refund ⇒ the existing reversal takes it back; wallet net zero', async () => {
    const w0 = await wallet()
    const r = await paid('f02-d1@test.dev', { pendingCredit: true })
    expect(await replay(r.id)).toEqual({ created: true })
    expect(await ptx(r.id)).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect((await refund(r.id)).status).toBe(200)
    expect(await ptx(r.id)).toMatchObject({ status: 'refunded' })
    expect(await wallet()).toEqual(w0)
  }, T)

  it('D2 · REFUND FIRST, then the credit ⇒ skipped; nothing written', async () => {
    const w0 = await wallet()
    const r = await paid('f02-d2@test.dev', { pendingCredit: true })
    expect((await refund(r.id)).status).toBe(200)
    expect(await replay(r.id)).toEqual({ created: false, skipped: 'registration_refunded' })
    expect(await ptx(r.id)).toBeUndefined()
    expect(await wallet()).toEqual(w0)
  }, T)

  it('D3 · the credit lands WHILE the refund is in flight (route paused after its claim) ⇒ held, then reversed when the refund completes', async () => {
    const w0 = await wallet()
    const r = await paid('f02-d3@test.dev', { pendingCredit: true })
    let open!: () => void
    h.gate = new Promise<void>(res => { open = res })
    const routeDone = refund(r.id)
    const deadline = Date.now() + 20_000
    while ((await db.doc(`registrations/${r.id}`).get()).get('paymentStatus') !== 'refund_pending') {
      if (Date.now() > deadline) throw new Error('route never claimed the refund')
      await new Promise(res => setTimeout(res, 25))
    }
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    expect(await ptx(r.id)).toMatchObject({ status: 'completed', releaseStatus: 'held', releaseHold: { reason: 'refund_review', creditHoldReason: 'refund_in_progress' } })
    open()
    expect(await routeDone).toMatchObject({ status: 200, body: { success: true } })
    expect((await db.doc(`registrations/${r.id}`).get()).get('paymentStatus')).toBe('refunded')
    expect(await ptx(r.id)).toMatchObject({ status: 'refunded' })
    expect(await wallet()).toEqual(w0)
  }, T)

  it('D4 · refund accepted but PENDING at the gateway, credit held, then refund.processed ⇒ reversed; wallet net zero', async () => {
    const w0 = await wallet()
    const r = await paid('f02-d4@test.dev', { pendingCredit: true })
    h.refundStatus = 'pending'
    const rf = await refund(r.id)
    expect(rf).toMatchObject({ status: 200, body: { pending: true } })
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    expect((await refundWebhook({ refundId: rf.body.refundId as string, payId: r.payId, orderId: r.orderId, amount: PRICE })).status).toBe(200)
    expect((await db.doc(`registrations/${r.id}`).get()).get('paymentStatus')).toBe('refunded')
    expect(await ptx(r.id)).toMatchObject({ status: 'refunded' })
    expect(await wallet()).toEqual(w0)
  }, T)

  // ═══ amount-based evidence ═════════════════════════════════════════════════════════════════════
  it('AMT-a · two partial webhook refunds that together equal the charge ⇒ skipped (each counted once)', async () => {
    const w0 = await wallet()
    const r = await paid('f02-amta@test.dev', { pendingCredit: true })
    for (const k of [1, 2]) expect((await refundWebhook({ refundId: `rfnd_f02_amta${k}_${P}`, payId: r.payId, orderId: r.orderId, amount: PRICE / 2 })).status).toBe(200)
    expect((await db.doc(`registrations/${r.id}`).get()).data()).toMatchObject({ paymentStatus: 'refunded', refundAmount: PRICE })
    expect(await replay(r.id)).toEqual({ created: false, skipped: 'registration_refunded' })
    expect(await ptx(r.id)).toBeUndefined()
    expect(await wallet()).toEqual(w0)
  }, T)

  it('AMT-b · two partial webhook refunds that total LESS than the charge ⇒ held (partial_refund)', async () => {
    const r = await paid('f02-amtb@test.dev', { pendingCredit: true })
    for (const k of [1, 2]) expect((await refundWebhook({ refundId: `rfnd_f02_amtb${k}_${P}`, payId: r.payId, orderId: r.orderId, amount: 10_000 })).status).toBe(200)
    expect((await db.doc(`registrations/${r.id}`).get()).get('paymentStatus')).toBe('paid')
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', creditHoldReason: 'partial_refund', refundIds: [`rfnd_f02_amtb1_${P}`, `rfnd_f02_amtb2_${P}`] } })
  }, T)

  it('AMT-c · a PROCESSED PARTIAL refund on a registration marked refunded ⇒ held, never skipped', async () => {
    const r = await paid('f02-amtc@test.dev', { pendingCredit: true })
    const refundId = `rfnd_f02_amtc_${P}`
    await db.doc(`registrationRefunds/${refundId}`).set({ id: refundId, razorpayRefundId: refundId, gatewayPaymentId: r.payId, gatewayOrderId: r.orderId,
      registrationId: r.id, eventSlug: slug, organizerUid: OWNER, amountPaise: 10_000, status: 'processed', origin: 'webhook', initiatedBy: 'webhook', reason: 'seed', createdAt: new Date() })
    await db.doc(`registrations/${r.id}`).update({ paymentStatus: 'refunded', refundId, refundAmount: 10_000 })
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', releaseHold: { creditHoldReason: 'refund_partial_or_unproven', refundIds: [refundId] } })
  }, T)

  it('AMT-e · a genuine full refund by the webhook ⇒ skipped', async () => {
    const w0 = await wallet()
    const r = await paid('f02-amte@test.dev', { pendingCredit: true })
    expect((await refundWebhook({ refundId: `rfnd_f02_amte_${P}`, payId: r.payId, orderId: r.orderId, amount: PRICE })).status).toBe(200)
    expect(await replay(r.id)).toEqual({ created: false, skipped: 'registration_refunded' })
    expect(await wallet()).toEqual(w0)
  }, T)

  it('AMT-x · contradictory evidence: a refund record of ANOTHER payment ⇒ held (refund_payment_unverified), never excluded silently', async () => {
    const r = await paid('f02-amtx@test.dev', { pendingCredit: true })
    expect((await refund(r.id)).status).toBe(200)   // a genuine full refund of THIS payment …
    const otherId = `rfnd_f02_other_${P}`
    await db.doc(`registrationRefunds/${otherId}`).set({ id: otherId, razorpayRefundId: otherId, gatewayPaymentId: 'pay_some_other_payment', gatewayOrderId: r.orderId,
      registrationId: r.id, eventSlug: slug, organizerUid: OWNER, amountPaise: PRICE, status: 'processed', origin: 'webhook', initiatedBy: 'webhook', reason: 'seed', createdAt: new Date() })
    expect(await replay(r.id)).toEqual({ created: true, held: true })   // … plus evidence that does not belong to it
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', releaseHold: { creditHoldReason: 'refund_payment_unverified' } })
  }, T)

  // ═══ rev. 2 correction · identity and intent.refundId consistency (real route refund, then one field made unverifiable) ═══
  /** A genuine Super Admin full refund; resolves once the route's fire-and-forget intent update has landed. */
  async function routeRefunded(email: string) {
    const r = await paid(email, { pendingCredit: true })
    const rf = await refund(r.id)
    expect(rf.status).toBe(200)
    const deadline = Date.now() + 10_000
    while ((await db.doc(`paymentIntents/${r.orderId}`).get()).get('refundId') !== rf.body.refundId) {
      if (Date.now() > deadline) throw new Error('intent refund fields never written')
      await new Promise(res => setTimeout(res, 25))
    }
    return r
  }
  it('ID-a · a full route refund whose intent has NO paymentId ⇒ held (refund_payment_unverified), never skipped', async () => {
    const { FieldValue } = await import('firebase-admin/firestore')
    const r = await routeRefunded('f02-ida@test.dev')
    await db.doc(`paymentIntents/${r.orderId}`).update({ paymentId: FieldValue.delete() })
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', creditHoldReason: 'refund_payment_unverified' } })
  }, T)

  it('ID-b · a full route refund whose intent.refundId is NOT among the counted refunds ⇒ held, never skipped', async () => {
    const r = await routeRefunded('f02-idb@test.dev')
    await db.doc(`paymentIntents/${r.orderId}`).update({ refundId: `rfnd_f02_unknown_${P}`, refundStatus: 'pending' })
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', creditHoldReason: 'refund_partial_or_unproven' } })
  }, T)

  it('D-soak · refund and credit replay started at staggered moments ⇒ the final state never holds a credit for the refunded money', async () => {
    // the replay starts 0–450 ms after the refund, so both orderings (credit first / refund first) occur
    for (let i = 0; i < 4; i++) {
      const w0 = await wallet()
      const r = await paid(`f02-d${i}@test.dev`, { pendingCredit: true })
      const [rf, cr] = await Promise.allSettled([refund(r.id), new Promise(res => setTimeout(res, i * 150)).then(() => replay(r.id))])
      expect(rf.status).toBe('fulfilled')
      expect(cr.status).toBe('fulfilled')
      const reg = (await db.doc(`registrations/${r.id}`).get()).data()!
      const row = await ptx(r.id)
      expect(reg.paymentStatus).toBe('refunded')
      // either the credit never happened, or it happened first and the refund reversed it
      if (row) expect(row.status).toBe('refunded')
      expect(await wallet(), `iteration ${i} · credit=${JSON.stringify(cr.status === 'fulfilled' ? cr.value : null)} · ptx=${row?.status ?? 'none'}`).toEqual(w0)
    }
  }, T * 2)

  it('E · an ordinary paid registration with no refund is credited exactly as before', async () => {
    const w0 = await wallet()
    const r = await paid('f02-e@test.dev')
    const row = await ptx(r.id)
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'pending', sourceType: 'registration' })
    expect(row?.releaseHold).toBeUndefined()
    const w1 = await wallet()
    expect(w1.pending - w0.pending).toBe(row!.netSettlementPaise ?? row!.organizerNetPaise ?? 47_230)
    // and a pending credit with no refund is credited on replay
    const p = await paid('f02-e2@test.dev', { pendingCredit: true })
    const w2 = await wallet()
    expect(await replay(p.id)).toEqual({ created: true })
    expect(await ptx(p.id)).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect((await wallet()).pending - w2.pending).toBeGreaterThan(0)
  }, T)

  it('F · a PARTIAL refund before the replay ⇒ credited but HELD for refund review (the existing partial-refund model)', async () => {
    // control: the existing behaviour when the ledger row already exists — a partial refund holds it
    const c = await paid('f02-f-control@test.dev')
    expect((await refundWebhook({ refundId: `rfnd_f02_partialc_${P}`, payId: c.payId, orderId: c.orderId, amount: 10_000 })).status).toBe(200)
    expect(await ptx(c.id)).toMatchObject({ status: 'completed', releaseStatus: 'held', releaseHold: { reason: 'refund_review' } })
    // F-02: the same partial refund BEFORE the pending credit
    const r = await paid('f02-f@test.dev', { pendingCredit: true })
    expect((await refundWebhook({ refundId: `rfnd_f02_partial_${P}`, payId: r.payId, orderId: r.orderId, amount: 10_000 })).status).toBe(200)
    expect((await db.doc(`registrations/${r.id}`).get()).get('paymentStatus')).toBe('paid')
    const w0 = await wallet()
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    const row = await ptx(r.id)
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'held', releaseHold: { reason: 'refund_review', refundIds: [`rfnd_f02_partial_${P}`], creditHoldReason: 'partial_refund' } })
    expect((await wallet()).pending).toBeGreaterThan(w0.pending)   // credited into PENDING, never releasable while held
  }, T)

  it('F2 · a refund still in flight at the gateway before the replay ⇒ credited HELD, never releasable', async () => {
    const r = await paid('f02-g@test.dev', { pendingCredit: true })
    h.refundStatus = 'pending'
    const rf = await refund(r.id)
    expect(rf).toMatchObject({ status: 200, body: { pending: true } })
    expect((await db.doc(`registrations/${r.id}`).get()).get('paymentStatus')).toBe('refund_pending')
    expect(await replay(r.id)).toEqual({ created: true, held: true })
    expect(await ptx(r.id)).toMatchObject({ status: 'completed', releaseStatus: 'held', releaseHold: { reason: 'refund_review', creditHoldReason: 'refund_in_progress' } })
    const { releaseEligibleFunds } = await import('@/lib/settlements/releaseFunds')
    void releaseEligibleFunds   // not run (global): a held row is excluded by the release query (releaseStatus == 'pending')
  }, T)
})
