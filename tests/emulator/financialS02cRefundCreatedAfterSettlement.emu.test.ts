// S-02c — a gateway refund CREATED (refund.created) after a registration was settled, before the organizer's net was
// released, must hold that net until the refund's outcome is known. Proved on REAL Firestore (emulator) through the REAL
// routes and jobs: create-order, verify-payment, the Razorpay webhook (refund.created / refund.failed / refund.processed),
// the ledger + revenue wallet, the release job, the Super Admin refund-hold lift, the organizer withdrawal and the Super
// Admin payout routes, and the clawback. The hold is the existing refund-review hold (releaseStatus 'held' + releaseHold);
// refund.processed reverses and closes it (unchanged); refund.failed leaves it for the Super Admin lift. A refund created
// after the release is NOT protected (the existing reversal / clawback applies). Nothing is refunded automatically.
// Stubbed: the Razorpay SDK (in memory — no money moves), fee config, rate limit, email, notifications, Sentry, admin
// and workspace identity. Isolated pid-suffixed ids. Runs the global release job: a PRIVATE emulator namespace only.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `s02c-owner-${P}`
const KEY_SECRET = 's02c_key_secret'
const WHSEC = 's02c_webhook_secret'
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
  RAZORPAY_KEY_ID: 'rzp_test_s02c', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_s02c_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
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
        const r = { id: `rfnd_s02cx_${process.pid}_${h.refundCalls}`, amount: opts.amount, status: h.refundStatus, payment_id: paymentId }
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
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async (hd: string | null) => (hd === 'Bearer super' ? `s02c-super-${process.pid}` : hd === 'Bearer super2' ? `s02c-super2-${process.pid}` : null),
  resolveSuperAdminUid: async (hd: string | null) => (hd === 'Bearer super' ? `s02c-super-${process.pid}` : hd === 'Bearer super2' ? `s02c-super2-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = { callerUid: `s02c-owner-${process.pid}`, workspaceUid: `s02c-owner-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx, authorizeWorkspace: async () => ({ ...ctx, ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `s02c-owner-${process.pid}`, email: null }) }))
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

describeEmu('S-02c · a gateway refund created after settlement holds the organizer net until its outcome is known', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  const slug = `s02c-${P}`
  let n = 0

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
      eventDetails: { info: { name: 'S-02c' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
  }, T)
  beforeEach(() => { h.refundStatus = 'processed'; h.failCreditOnce = false; h.gate = null })
  afterAll(async () => {
    for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
      ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['registrationFinancialReconciliation', 'eventSlug'],
      ['refundLedgerReconciliation', 'eventSlug'], ['organizerDailyStats', 'eventSlug'], ['paymentReconciliationCases', 'eventSlug']] as const) {
      const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    for (const col of ['platformTransactions', 'registrationFinancialReconciliation', 'refundLedgerReconciliation', 'registrationRefunds', 'walletClawbacks', 'adminAuditLogs', 'organizerDailyStats', 'settlementRequests', 'settlementReleases']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
    for (const p of [`events/${slug}`, `organizerRevenueWallets/${OWNER}`, `users/${OWNER}`, `organizerPayoutProfiles/${OWNER}`]) await db.doc(p).delete().catch(() => null)
  }, T)

  // ═══ S-02c helpers ═════════════════════════════════════════════════════════════════════════════════════════════
  const NET = 47_230                                                    // the organizer's net for a ₹500.00 charge
  async function order(email: string) {
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: `s2ck${P}x${++n}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_s02c_${P}_${n}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    return { orderId, payId }
  }
  /** A settled registration: order → verify → confirmed, credited (pending). */
  async function settled(email: string) {
    const o = await order(email)
    const v = await json(await verify(new NextRequest('http://x/api/registrations/verify-payment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: o.orderId, razorpay_payment_id: o.payId, razorpay_signature: sign(o.orderId, o.payId) }),
    })))
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    const regId = String(v.body.registrationId)
    expect(await row(regId)).toMatchObject({ status: 'completed', releaseStatus: 'pending', netSettlementPaise: NET })
    return { ...o, regId }
  }
  function refundEvent(event: 'refund.created' | 'refund.processed' | 'refund.failed', o: {
    refundId: string; payId: string; orderId: string; amount?: number; currency?: string | null; entityPaymentId?: string
  }) {
    const amount = o.amount ?? PRICE
    const status = event === 'refund.created' ? 'pending' : event === 'refund.processed' ? 'processed' : 'failed'
    const body = JSON.stringify({ event, payload: {
      // currency: null ⇒ the key is ABSENT from the refund entity (JSON drops undefined)
      refund: { entity: { id: o.refundId, entity: 'refund', amount, currency: o.currency === null ? undefined : (o.currency ?? 'INR'), payment_id: o.payId, notes: {}, status } },
      payment: { entity: { id: o.entityPaymentId ?? o.payId, entity: 'payment', amount: PRICE, currency: 'INR', status: 'captured', order_id: o.orderId, amount_refunded: event === 'refund.failed' ? 0 : amount, refund_status: event === 'refund.failed' ? null : (amount >= PRICE ? 'full' : 'partial') } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })).then(r => r.status)
  }
  const created = (o: { orderId: string; payId: string }, refundId: string, amount = PRICE) => refundEvent('refund.created', { ...o, refundId, amount })
  const failed = (o: { orderId: string; payId: string }, refundId: string, amount = PRICE) => refundEvent('refund.failed', { ...o, refundId, amount })
  const processed = (o: { orderId: string; payId: string }, refundId: string, amount = PRICE) => refundEvent('refund.processed', { ...o, refundId, amount })
  const row = async (regId: string) => (await db.doc(`platformTransactions/ptx_${regId}`).get()).data() as Record<string, unknown> & { releaseHold?: Record<string, unknown> }
  const regOf = async (regId: string) => (await db.doc(`registrations/${regId}`).get()).data() ?? {}
  const recordsOf = async (payId: string) => Object.fromEntries((await db.collection('registrationRefunds').where('gatewayPaymentId', '==', payId).get()).docs.map(d => [d.id, d.data()]))
  const wallet3 = async () => { const d = (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data() ?? {}; return { pending: (d.pendingPaise as number) ?? 0, available: (d.availablePaise as number) ?? 0, inTransit: (d.inTransitPaise as number) ?? 0 } }
  const clawbacksOf = async (regId: string) => (await db.collection('walletClawbacks').where('transactionId', '==', `ptx_${regId}`).get()).docs.map(d => d.data())
  const gatewayList = (payId: string, items: Array<{ id: string; status: string; amount?: number }>) =>
    h.refunds.set(payId, items.map(i => ({ amount: PRICE, payment_id: payId, currency: 'INR', ...i })))
  const backdate = (regId: string) => db.doc(`platformTransactions/ptx_${regId}`).update({ paidAt: new Date(Date.now() - 3 * 86_400_000) })   // past the 48 h hold
  const runRelease = async () => { const { releaseEligibleFunds } = await import('@/lib/settlements/releaseFunds'); return releaseEligibleFunds({ limit: 50 }) }
  const releaseNow = async (regId: string) => { await backdate(regId); return runRelease() }
  let liftSeq = 0
  const lift = async (regId: string, expectedRefundIds: string[]) => {
    const { resolveRefundHold } = await import('@/lib/settlements/refundHoldReview')
    return resolveRefundHold({ ptxId: `ptx_${regId}`, outcome: 'lift_hold_no_refund', reason: 'S-02c test: every refund on the hold failed at the gateway.',
      adminUid: `s02c-super-${P}`, expectedRefundIds, requestId: `s02clift${P}x${++liftSeq}` })
  }
  /** The S-02c hold, asserted: held, reason refund_review, this refund on it with its evidence. */
  function expectGatewayHold(r: Record<string, unknown> & { releaseHold?: Record<string, unknown> }, refundIds: string[], o: { payId: string; orderId: string }, amounts: Record<string, number>) {
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'held' })
    expect(r.releaseHold).toMatchObject({ reason: 'refund_review' })
    expect([...(r.releaseHold!.refundIds as string[])].sort()).toEqual([...refundIds].sort())
    for (const [id, amountPaise] of Object.entries(amounts)) {
      expect((r.releaseHold!.gatewayRefundsCreated as Record<string, unknown>)[id]).toMatchObject({ source: 'gateway_refund_created', amountPaise, currency: 'INR', currencyVerified: true, chargeCurrency: 'INR', chargedPaise: PRICE, paymentId: o.payId, orderId: o.orderId })
    }
  }
  const guard = () => { if (!(process.env.GCLOUD_PROJECT ?? '').includes('private')) throw new Error('runs the global release job: private namespace only') }
  beforeAll(() => { guard() })

  // ═══ 1 · created after settlement, before release ════════════════════════════════════════════════════════════
  it('1 · refund.created after settlement, before release ⇒ the row is HELD; the release job does not release it', async () => {
    const o = await settled('s02c-1@test.dev')
    const w0 = await wallet3()
    const rid = `rfnd_s02c_1_${P}`
    expect(await created(o, rid)).toBe(200)
    const r = await row(o.regId)
    expectGatewayHold(r, [rid], o, { [rid]: PRICE })
    expect(r.releaseHold).toMatchObject({ source: 'gateway_refund_created' })
    expect(await regOf(o.regId)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
    expect(await recordsOf(o.payId)).toEqual({})                                 // created writes no refund record
    expect(await wallet3()).toEqual(w0)
    const rel = await releaseNow(o.regId)
    expect(rel.releasedAmountPaise).toBe(0)
    expectGatewayHold(await row(o.regId), [rid], o, { [rid]: PRICE })
    expect(await wallet3()).toEqual(w0)                                           // still pending, never available
    expect(await clawbacksOf(o.regId)).toEqual([])
  }, T)

  // ═══ 2 · created → failed: the hold stays for the Super Admin lift ═══════════════════════════════════════════════
  it('2 · created → failed ⇒ the hold STAYS (no automatic lift); the Super Admin lift then succeeds and the row releases normally', async () => {
    const o = await settled('s02c-2@test.dev')
    const rid = `rfnd_s02c_2_${P}`
    await created(o, rid)
    expect(await failed(o, rid)).toBe(200)
    expectGatewayHold(await row(o.regId), [rid], o, { [rid]: PRICE })
    expect((await recordsOf(o.payId))[rid]).toMatchObject({ status: 'failed', registrationId: o.regId })
    const w0 = await wallet3()
    expect((await releaseNow(o.regId)).releasedAmountPaise).toBe(0)
    expect(await wallet3()).toEqual(w0)
    gatewayList(o.payId, [{ id: rid, status: 'failed' }])
    const res = await lift(o.regId, [rid])
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true })
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(r.releaseHold).toBeUndefined()
    expect(Object.values(r.releaseHoldHistory as Record<string, { outcome?: string }>).map(x => x.outcome)).toContain('lift_hold_no_refund')
    expect((await runRelease()).releasedAmountPaise).toBeGreaterThanOrEqual(NET)
    expect(await row(o.regId)).toMatchObject({ releaseStatus: 'released' })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET, available: w0.available + NET })
    expect(await regOf(o.regId)).toMatchObject({ paymentStatus: 'paid' })
  }, T)

  // ═══ 3 · created → processed (full) ═══════════════════════════════════════════════════════════════════════════
  it('3 · created → processed in FULL ⇒ the existing reversal (from pending) and hold closure; nothing released; no clawback', async () => {
    const o = await settled('s02c-3@test.dev')
    const rid = `rfnd_s02c_3_${P}`
    await created(o, rid)
    const w0 = await wallet3()
    expect(await processed(o, rid)).toBe(200)
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'refunded' })
    expect(r.releaseHold).toBeUndefined()                                          // closed by the full-refund closure
    expect(Object.keys(r.releaseHoldHistory as object)).toContain(`full_refund_${rid}`)
    expect(await regOf(o.regId)).toMatchObject({ paymentStatus: 'refunded', refundId: rid })
    expect((await recordsOf(o.payId))[rid]).toMatchObject({ status: 'processed', registrationId: o.regId })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET })
    expect((await releaseNow(o.regId)).releasedAmountPaise).toBe(0)
    expect(await row(o.regId)).toMatchObject({ status: 'refunded' })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET })
    expect(await clawbacksOf(o.regId)).toEqual([])
    // a redelivery: no second reversal
    expect(await processed(o, rid)).toBe(200)
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET })
  }, T)

  // ═══ 4 · created → processed (partial) ═════════════════════════════════════════════════════════════════════════
  it('4 · created → processed PARTIAL ⇒ the existing refund_review hold stays (both refund ids kept); never released', async () => {
    const o = await settled('s02c-4@test.dev')
    const rid = `rfnd_s02c_4_${P}`
    await created(o, rid, 10_000)
    const w0 = await wallet3()
    expect(await processed(o, rid, 10_000)).toBe(200)
    const r = await row(o.regId)
    expectGatewayHold(r, [rid], o, { [rid]: 10_000 })
    expect((await recordsOf(o.payId))[rid]).toMatchObject({ status: 'linked', reviewRequired: 'partial_refund' })
    expect((await db.doc(`paymentIntents/${o.orderId}`).get()).get('gatewayRefundsPaise')).toEqual({ [rid]: 10_000 })
    expect(await regOf(o.regId)).toMatchObject({ paymentStatus: 'paid' })
    expect((await releaseNow(o.regId)).releasedAmountPaise).toBe(0)
    expect(await row(o.regId)).toMatchObject({ releaseStatus: 'held' })
    expect(await wallet3()).toEqual(w0)
  }, T)

  // ═══ 5 · two refunds, one fails ═══════════════════════════════════════════════════════════════════════════════
  it('5 · two refunds created, only one fails ⇒ both ids on the hold; the lift is refused; never released', async () => {
    const o = await settled('s02c-5@test.dev')
    const r1 = `rfnd_s02c_5a_${P}`, r2 = `rfnd_s02c_5b_${P}`
    await created(o, r1, 10_000)
    await created(o, r2, 20_000)
    expectGatewayHold(await row(o.regId), [r1, r2], o, { [r1]: 10_000, [r2]: 20_000 })
    expect(await failed(o, r1, 10_000)).toBe(200)
    expectGatewayHold(await row(o.regId), [r1, r2], o, { [r1]: 10_000, [r2]: 20_000 })
    gatewayList(o.payId, [{ id: r1, status: 'failed', amount: 10_000 }, { id: r2, status: 'pending', amount: 20_000 }])
    const res = await lift(o.regId, [r1, r2])
    expect(res).toMatchObject({ ok: false, code: 'REFUND_FOUND_AT_GATEWAY' })
    const w0 = await wallet3()
    expect((await releaseNow(o.regId)).releasedAmountPaise).toBe(0)
    expect(await row(o.regId)).toMatchObject({ releaseStatus: 'held' })
    expect(await wallet3()).toEqual(w0)
  }, T)

  // ═══ 6 · duplicate and concurrent created ═══════════════════════════════════════════════════════════════════════
  it('6 · duplicate and concurrent refund.created ⇒ one entry per refund id; an existing hold keeps its reason, source and ids', async () => {
    const o = await settled('s02c-6@test.dev')
    const rid = `rfnd_s02c_6_${P}`, rid2 = `rfnd_s02c_6b_${P}`
    expect(await Promise.all([created(o, rid), created(o, rid), created(o, rid2, 10_000)])).toEqual([200, 200, 200])
    expect(await created(o, rid)).toBe(200)
    const r = await row(o.regId)
    expectGatewayHold(r, [rid, rid2], o, { [rid]: PRICE, [rid2]: 10_000 })
    expect(Object.keys(r.releaseHold!.gatewayRefundsCreated as object).sort()).toEqual([rid, rid2].sort())
    // an EXISTING hold of another reason / source (a partial refund's review) keeps them; the new refund is added
    const p = await settled('s02c-6c@test.dev')
    const part = `rfnd_s02c_6p_${P}`, more = `rfnd_s02c_6q_${P}`
    await processed(p, part, 5_000)                                                   // accumulate: partial ⇒ refund_review hold
    const before = (await row(p.regId)).releaseHold!
    expect(before.source).toBeUndefined()
    await created(p, more, 7_000)
    const after = (await row(p.regId)).releaseHold!
    expect(after.reason).toBe('refund_review')
    expect(after.source).toBeUndefined()                                               // not relabelled
    expect([...(after.refundIds as string[])].sort()).toEqual([part, more].sort())
    expect((after.gatewayRefundsCreated as Record<string, unknown>)[more]).toMatchObject({ amountPaise: 7_000 })
  }, T)

  // ═══ 7 · failed before created (out of order) ═══════════════════════════════════════════════════════════════════
  it('7 · refund.failed delivered BEFORE refund.created ⇒ no hold; the row releases normally', async () => {
    const o = await settled('s02c-7@test.dev')
    const rid = `rfnd_s02c_7_${P}`
    expect(await failed(o, rid)).toBe(200)
    expect(await created(o, rid)).toBe(200)
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(r.releaseHold).toBeUndefined()
    expect((await recordsOf(o.payId))[rid]).toMatchObject({ status: 'failed' })
    const w0 = await wallet3()
    await releaseNow(o.regId)
    expect(await row(o.regId)).toMatchObject({ releaseStatus: 'released' })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET, available: w0.available + NET })
  }, T)

  // ═══ 8 · created racing the release transaction ═════════════════════════════════════════════════════════════════
  it('8 · race with the release: hold committed first ⇒ release refused; release paused mid-transaction ⇒ held XOR released, never both', async () => {
    // (a) the hold commits first
    const a = await settled('s02c-8a@test.dev')
    const ra = `rfnd_s02c_8a_${P}`
    await backdate(a.regId)
    await created(a, ra)
    const w0 = await wallet3()
    expect((await runRelease()).releasedAmountPaise).toBe(0)
    expectGatewayHold(await row(a.regId), [ra], a, { [ra]: PRICE })
    expect(await wallet3()).toEqual(w0)
    // (b) the release transaction has read the row and is paused; refund.created runs meanwhile
    const b = await settled('s02c-8b@test.dev')
    const rb = `rfnd_s02c_8b_${P}`
    await backdate(b.regId)
    const { Transaction } = await import('firebase-admin/firestore')
    const orig = Transaction.prototype.get
    let reached!: () => void; const reachedP = new Promise<void>(r => { reached = r })
    let release!: () => void; const releaseP = new Promise<void>(r => { release = r })
    let armed = true
    Transaction.prototype.get = async function (this: InstanceType<typeof Transaction>, ...args: unknown[]) {
      const res = await (orig as (...x: unknown[]) => Promise<unknown>).apply(this, args)
      if (armed && (args[0] as { path?: unknown })?.path === `platformTransactions/ptx_${b.regId}`) { armed = false; reached(); await releaseP }
      return res
    } as typeof Transaction.prototype.get
    try {
      const releasing = runRelease()
      await reachedP
      const holding = created(b, rb)
      await Promise.race([holding, new Promise(r => setTimeout(r, 4_000))])
      release()
      const [rel, status] = await Promise.all([releasing, holding])
      expect(status).toBe(200)
      void rel
    } finally { Transaction.prototype.get = orig }
    const r = await row(b.regId)
    const held = r.releaseStatus === 'held' && !!r.releaseHold
    const released = r.releaseStatus === 'released'
    expect(held !== released).toBe(true)                                           // exactly one won
    if (released) expect(r.releaseHold).toBeUndefined()                             // release won: no hold placed (the residual race)
    else expectGatewayHold(r, [rb], b, { [rb]: PRICE })
  }, T)

  // ═══ 9 · created after release ═════════════════════════════════════════════════════════════════════════════════
  it('9 · refund.created AFTER release ⇒ no hold (not claimed protected); processed then reverses from available (unchanged)', async () => {
    const o = await settled('s02c-9@test.dev')
    const rid = `rfnd_s02c_9_${P}`
    await releaseNow(o.regId)
    expect(await row(o.regId)).toMatchObject({ releaseStatus: 'released' })
    const w0 = await wallet3()
    expect(await created(o, rid)).toBe(200)
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'released' })
    expect(r.releaseHold).toBeUndefined()
    expect(await wallet3()).toEqual(w0)
    expect(await processed(o, rid)).toBe(200)
    expect(await row(o.regId)).toMatchObject({ status: 'refunded', releaseStatus: 'released' })
    expect(await wallet3()).toEqual({ ...w0, available: w0.available - NET })
    expect(await clawbacksOf(o.regId)).toEqual([])
    expect(await regOf(o.regId)).toMatchObject({ paymentStatus: 'refunded' })
  }, T)

  // ═══ 10 · unverified refunds are never held ═══════════════════════════════════════════════════════════════════
  it('10 · another payment of the order, a payment mismatch, a currency mismatch, an amount over the charge ⇒ no hold', async () => {
    const o = await settled('s02c-10@test.dev')
    const other = `${o.payId}_other`
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_10a_${P}`, payId: other, orderId: o.orderId })).toBe(200)          // a refund of ANOTHER payment of the order
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_10b_${P}`, payId: o.payId, orderId: o.orderId, entityPaymentId: other })).toBe(200)   // payload names another payment
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_10c_${P}`, payId: o.payId, orderId: o.orderId, currency: 'USD' })).toBe(200)
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_10d_${P}`, payId: o.payId, orderId: o.orderId, amount: PRICE + 1 })).toBe(200)
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(r.releaseHold).toBeUndefined()
    expect(await regOf(o.regId)).toMatchObject({ paymentStatus: 'paid' })
  }, T)

  // ═══ 11 · Super Admin lift while the gateway still shows the refund ═════════════════════════════════════════════
  it('11 · Super Admin lift while the gateway still shows the refund PENDING (or before refund.failed) ⇒ refused; the hold stays', async () => {
    const o = await settled('s02c-11@test.dev')
    const rid = `rfnd_s02c_11_${P}`
    await created(o, rid)
    gatewayList(o.payId, [{ id: rid, status: 'pending' }])
    expect(await lift(o.regId, [rid])).toMatchObject({ ok: false, code: 'REFUND_FOUND_AT_GATEWAY' })
    // the gateway shows the refund failed, but RegisterDesk has no failed record yet (refund.failed not delivered)
    gatewayList(o.payId, [{ id: rid, status: 'failed' }])
    expect(await lift(o.regId, [rid])).toMatchObject({ ok: false, code: 'HOLD_NOT_LIFTABLE', why: 'refund_record_missing' })
    // refund.failed recorded, but the gateway still reports it pending (contradiction) ⇒ refused
    await failed(o, rid)
    gatewayList(o.payId, [{ id: rid, status: 'pending' }])
    expect(await lift(o.regId, [rid])).toMatchObject({ ok: false, code: 'REFUND_FOUND_AT_GATEWAY' })
    expectGatewayHold(await row(o.regId), [rid], o, { [rid]: PRICE })
  }, T)

  // ═══ 12 · coexisting holds ═════════════════════════════════════════════════════════════════════════════════════
  it('12 · approval, integrity and manual-refund holds coexist ⇒ never removed; the row stays held after the refund-hold lift', async () => {
    const { releaseStateOnApproval } = await import('@/lib/settlements/approvalHold')
    for (const kind of ['approvalHold', 'integrityHold'] as const) {
      const o = await settled(`s02c-12-${kind}@test.dev`)
      const rid = `rfnd_s02c_12_${kind}_${P}`
      const other = kind === 'approvalHold' ? { registrationId: o.regId, heldAt: new Date() } : { reason: 'registration_missing', detectedAt: new Date(), detectedBy: 'release' }
      await db.doc(`platformTransactions/ptx_${o.regId}`).update({ releaseStatus: 'held', [kind]: other })
      await created(o, rid)
      let r = await row(o.regId)
      expectGatewayHold(r, [rid], o, { [rid]: PRICE })
      expect(r[kind]).toBeTruthy()
      if (kind === 'approvalHold') expect(releaseStateOnApproval(r)).toEqual({ removeApprovalHold: true, releaseStatus: null })   // approval cannot release it
      await failed(o, rid)
      gatewayList(o.payId, [{ id: rid, status: 'failed' }])
      expect(await lift(o.regId, [rid])).toMatchObject({ ok: true, releaseStatus: 'held' })
      r = await row(o.regId)
      expect(r.releaseHold).toBeUndefined()
      expect(r[kind]).toBeTruthy()                                                  // untouched
      expect(r.releaseStatus).toBe('held')
      await backdate(o.regId)
      const w0 = await wallet3()
      await runRelease()
      expect((await row(o.regId)).releaseStatus).not.toBe('released')
      expect(await wallet3()).toEqual(w0)
    }
    // a manual-refund hold: the refund-hold lift refuses outright
    const m = await settled('s02c-12-manual@test.dev')
    const rm = `rfnd_s02c_12_manual_${P}`
    await db.doc(`platformTransactions/ptx_${m.regId}`).update({ releaseStatus: 'held', manualRefundHold: { refundId: `mr_${P}`, heldAt: new Date() } })
    await created(m, rm)
    expectGatewayHold(await row(m.regId), [rm], m, { [rm]: PRICE })
    await failed(m, rm)
    gatewayList(m.payId, [{ id: rm, status: 'failed' }])
    expect(await lift(m.regId, [rm])).toMatchObject({ ok: false, why: 'manual_refund_hold' })
    expect(await row(m.regId)).toMatchObject({ releaseStatus: 'held', manualRefundHold: { refundId: `mr_${P}` } })
  }, T)

  // ═══ 13 · ordinary payment ═════════════════════════════════════════════════════════════════════════════════════
  it('13 · an ordinary payment (no refund) ⇒ released normally after the hold period (unchanged)', async () => {
    const o = await settled('s02c-13@test.dev')
    const w0 = await wallet3()
    await releaseNow(o.regId)
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'released' })
    expect(r.releaseHold).toBeUndefined()
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET, available: w0.available + NET })
    expect(await regOf(o.regId)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
  }, T)

  // ═══ 15 · clawback recovery (unchanged) ════════════════════════════════════════════════════════════════════════
  it('15 · released, withdrawn and paid, THEN refund.created + processed ⇒ no hold; clawback opened; the next release recovers it (unchanged)', async () => {
    const { Timestamp } = await import('firebase-admin/firestore')
    const ms = Date.parse('2026-09-01T10:00:00.000Z')
    await db.doc(`organizerPayoutProfiles/${OWNER}`).set({
      uid: OWNER, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
      upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: Timestamp.fromMillis(ms + 1000), verifiedBy: `s02c-super-${P}`,
      verifiedVersion: ms, rejectionNote: null, createdAt: Timestamp.fromMillis(ms), updatedAt: Timestamp.fromMillis(ms + 1000),
    })
    const o = await settled('s02c-15@test.dev')
    await releaseNow(o.regId)
    const avail = (await wallet3()).available
    const { POST } = await import('@/app/api/organizer/settlements/route')
    const w = await json(await POST(new NextRequest('http://x/api/organizer/settlements', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer test' }, body: JSON.stringify({ amountPaise: avail }) })))
    expect(w.status, JSON.stringify(w.body)).toBe(201)
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    const patch = (body: Record<string, unknown>, who: string) => PATCH(new NextRequest(`http://x/api/admin/settlements/${w.body.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', authorization: `Bearer ${who}` }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(w.body.id) }) } as never)
    expect((await patch({ action: 'approve', reason: 'checked for test' }, 'super')).status).toBe(200)
    expect((await patch({ action: 'paid', reason: 'bank transfer sent', utrNumber: `UTRS02C${P}`, confirmTransferCompleted: true }, 'super2')).status).toBe(200)
    expect((await wallet3()).available).toBe(0)
    const rid = `rfnd_s02c_15_${P}`
    expect(await created(o, rid)).toBe(200)
    expect((await row(o.regId)).releaseHold).toBeUndefined()                         // released: nothing to hold
    expect(await processed(o, rid)).toBe(200)
    expect(await row(o.regId)).toMatchObject({ status: 'refunded', releaseStatus: 'released' })
    const claws = await clawbacksOf(o.regId)
    expect(claws).toHaveLength(1)
    expect(claws[0]).toMatchObject({ status: 'open', outstandingAmountPaise: NET })
    // the organizer's next settlement repays it first
    const next = await settled('s02c-15b@test.dev')
    const w0 = await wallet3()
    await releaseNow(next.regId)
    expect((await clawbacksOf(o.regId))[0]).toMatchObject({ status: 'recovered', outstandingAmountPaise: 0 })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET, available: w0.available })   // nothing credited: it paid the debt
  }, T)
  // ═══ 16 · a refund.created WITHOUT a currency ══════════════════════════════════════════════════════════════════
  it('16 · refund.created with NO currency ⇒ fail closed: held (currencyVerified false, never inferred); never released; lift safeguards unchanged', async () => {
    const o = await settled('s02c-16@test.dev')
    const w0 = await wallet3()
    const rid = `rfnd_s02c_16_${P}`
    expect(await refundEvent('refund.created', { refundId: rid, payId: o.payId, orderId: o.orderId, currency: null })).toBe(200)
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'held' })
    expect(r.releaseHold).toMatchObject({ reason: 'refund_review', source: 'gateway_refund_created', refundIds: [rid] })
    expect((r.releaseHold!.gatewayRefundsCreated as Record<string, unknown>)[rid]).toMatchObject({
      source: 'gateway_refund_created', amountPaise: PRICE, currency: null, currencyVerified: false, chargeCurrency: 'INR',
      chargedPaise: PRICE, paymentId: o.payId, orderId: o.orderId,
    })
    expect(await regOf(o.regId)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
    expect(await recordsOf(o.payId)).toEqual({})
    expect((await releaseNow(o.regId)).releasedAmountPaise).toBe(0)
    expect(await row(o.regId)).toMatchObject({ releaseStatus: 'held' })
    expect(await wallet3()).toEqual(w0)
    // a redelivery changes nothing
    expect(await refundEvent('refund.created', { refundId: rid, payId: o.payId, orderId: o.orderId, currency: null })).toBe(200)
    expect((await row(o.regId)).releaseHold!.refundIds).toEqual([rid])
    // the Super Admin lift is unchanged: refused while the gateway shows the refund, allowed once it failed
    gatewayList(o.payId, [{ id: rid, status: 'pending' }])
    expect(await lift(o.regId, [rid])).toMatchObject({ ok: false, code: 'REFUND_FOUND_AT_GATEWAY' })
    expect(await failed(o, rid)).toBe(200)
    gatewayList(o.payId, [{ id: rid, status: 'failed' }])
    expect(await lift(o.regId, [rid])).toMatchObject({ ok: true, releaseStatus: 'pending' })
    expect((await row(o.regId)).releaseHold).toBeUndefined()
  }, T)

  it('16b · NO currency does not relax identity: another payment of the order, a payload naming another payment, an amount over the charge ⇒ no hold', async () => {
    const o = await settled('s02c-16b@test.dev')
    const other = `${o.payId}_other`
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_16ba_${P}`, payId: other, orderId: o.orderId, currency: null })).toBe(200)
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_16bb_${P}`, payId: o.payId, orderId: o.orderId, entityPaymentId: other, currency: null })).toBe(200)
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_16bc_${P}`, payId: o.payId, orderId: o.orderId, amount: PRICE + 1, currency: null })).toBe(200)
    const r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(r.releaseHold).toBeUndefined()
  }, T)

  it('16c · a VALID currency ⇒ held with currencyVerified true; a MISMATCHED currency ⇒ never held (this payment or another)', async () => {
    const o = await settled('s02c-16c@test.dev')
    const other = `${o.payId}_other`
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_16cx_${P}`, payId: o.payId, orderId: o.orderId, currency: 'USD' })).toBe(200)
    expect(await refundEvent('refund.created', { refundId: `rfnd_s02c_16cy_${P}`, payId: other, orderId: o.orderId, currency: 'USD' })).toBe(200)
    let r = await row(o.regId)
    expect(r).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(r.releaseHold).toBeUndefined()
    const rid = `rfnd_s02c_16c_${P}`
    expect(await refundEvent('refund.created', { refundId: rid, payId: o.payId, orderId: o.orderId, currency: 'INR' })).toBe(200)
    r = await row(o.regId)
    expectGatewayHold(r, [rid], o, { [rid]: PRICE })                               // currency 'INR', currencyVerified true
    expect([...(r.releaseHold!.refundIds as string[])]).toEqual([rid])              // the mismatched ones were never added
  }, T)
  it('16d · the hold transaction itself (second layer, behind the webhook gate): a DIFFERENT currency ⇒ unverified, nothing written; NO currency ⇒ held, unverified currency', async () => {
    const { holdSettlementForGatewayRefundCreated } = await import('@/lib/refunds/registrationRefunds')
    const o = await settled('s02c-16d@test.dev')
    const base = { registrationId: o.regId, orderId: o.orderId, paymentId: o.payId, amountPaise: PRICE }
    expect(await holdSettlementForGatewayRefundCreated({ ...base, refundId: `rfnd_s02c_16dx_${P}`, currency: 'USD' })).toBe('unverified')
    let r = await row(o.regId)
    expect(r).toMatchObject({ releaseStatus: 'pending' })
    expect(r.releaseHold).toBeUndefined()
    // another payment's identity with no currency: still unverified
    expect(await holdSettlementForGatewayRefundCreated({ ...base, refundId: `rfnd_s02c_16dy_${P}`, paymentId: `${o.payId}_other`, currency: null })).toBe('unverified')
    expect((await row(o.regId)).releaseHold).toBeUndefined()
    const rid = `rfnd_s02c_16d_${P}`
    expect(await holdSettlementForGatewayRefundCreated({ ...base, refundId: rid, currency: null })).toBe('held')
    r = await row(o.regId)
    expect(r).toMatchObject({ releaseStatus: 'held' })
    expect((r.releaseHold!.gatewayRefundsCreated as Record<string, unknown>)[rid]).toMatchObject({ currency: null, currencyVerified: false, chargeCurrency: 'INR' })
    expect(await holdSettlementForGatewayRefundCreated({ ...base, refundId: rid, currency: null })).toBe('already_held')
  }, T)
})
