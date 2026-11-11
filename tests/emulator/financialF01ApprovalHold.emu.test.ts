// F-01 — a paid registration awaiting organizer approval is credited to PENDING but never released to the
// organizer's withdrawable balance before it is approved, on REAL Firestore (demo emulator). Real: create-order,
// verify-payment (the one settlement), the Super Admin refund route, the Razorpay webhook, approveRegistration,
// rejectRegistration, the release job, the refund-hold lift, the ledger + revenue wallet. Stubbed: the Razorpay
// SDK (in memory — no money moves), fee config, rate limits, email, notifications, Sentry, admin identity.
// The deferred credit is the documented transient post-commit failure (simulated once); its replay is exactly
// what the drain does per record.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `f01-owner-${P}`
const KEY_SECRET = 'f01_key_secret'
const WHSEC = 'f01_webhook_secret'
const PRICE = 50_000
const OLD = () => new Date(Date.now() - 4 * 86_400_000)   // past the default 48 h hold

const h = vi.hoisted(() => ({
  seq: 0,
  payments: new Map<string, Array<Record<string, unknown>>>(),
  refunds: new Map<string, Array<Record<string, unknown>>>(),
  refundCalls: 0,
  failCreditOnce: false,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f01', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_f01_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async (paymentId: string, opts: { amount: number }) => {
        h.refundCalls++
        const r = { id: `rfnd_f01_${process.pid}_${h.refundCalls}`, amount: opts.amount, status: 'processed', payment_id: paymentId }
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
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async (hd: string | null) => (hd === 'Bearer super' ? `f01-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hd: string | null) => (hd === 'Bearer super' ? `f01-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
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
  id: 'p1', name: 'General', type: 'paid', price: PRICE / 100, earlyBirdEnabled: false, unlimited: false, quantity: 200,
  visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] },
}
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
const errName = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.name)

type EventShape = { mode?: 'auto' | 'manual' | null; legacyRuleManual?: boolean; eventType?: string }

describeEmu('F-01 · a paid registration awaiting approval is never released before approval', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let refundRoute: (r: NextRequest, c: never) => Promise<Response>
  let realCredit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let approve: typeof import('@/lib/firebase/firestore/registrations').approveRegistration
  let reject: typeof import('@/lib/firebase/firestore/registrations').rejectRegistration
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let resolveHold: typeof import('@/lib/settlements/refundHoldReview').resolveRefundHold
  let readBucketLedger: typeof import('@/lib/reconciliation/walletBuckets').readBucketLedger
  const slugs: string[] = []
  let n = 0

  async function seedEvent(shape: EventShape = {}) {
    const slug = `f01-${P}-${++n}`
    slugs.push(slug)
    const mode = shape.mode === undefined ? 'manual' : shape.mode
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 200,
      ...(shape.eventType ? { eventType: shape.eventType } : {}),
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: `F-01 ${n}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], ...(shape.legacyRuleManual ? { registrationRules: { approvalMode: 'manual' } } : {}) },
      accessControl: { type: 'open', ...(mode ? { confirmationMode: mode } : {}) },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    return slug
  }
  async function paid(slug: string, opts: { deferCredit?: boolean } = {}) {
    const k = ++n
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email: `f01-${k}@test.dev` }, formResponses: {}, idempotencyKey: `f01k${P}x${k}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_f01_${P}_${k}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    h.failCreditOnce = !!opts.deferCredit
    const v = await json(await verify(new NextRequest('http://x/api/registrations/verify-payment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) }),
    })))
    h.failCreditOnce = false
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    return { orderId, payId, id: v.body.registrationId as string }
  }
  const refund = (registrationId: string) => refundRoute(new NextRequest('http://x', { method: 'POST',
    headers: { authorization: 'Bearer super', 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'F-01 regression refund' }) }),
    { params: Promise.resolve({ registrationId }) } as never).then(json)
  function refundWebhook(o: { refundId: string; payId: string; orderId: string; amount: number }) {
    const body = JSON.stringify({ event: 'refund.processed', payload: {
      refund: { entity: { id: o.refundId, entity: 'refund', amount: o.amount, currency: 'INR', payment_id: o.payId, notes: {}, status: 'processed' } },
      payment: { entity: { id: o.payId, entity: 'payment', amount: PRICE, currency: 'INR', status: 'captured', order_id: o.orderId, amount_refunded: o.amount, refund_status: o.amount >= PRICE ? 'full' : 'partial' } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
  }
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
  const ptx = async (id: string) => (await db.doc(`platformTransactions/ptx_${id}`).get()).data() as Record<string, unknown> | undefined
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Record<string, unknown>
  const releasesOf = async (id: string) => (await db.collection('settlementReleases').where('transactionId', '==', `ptx_${id}`).get()).size
  const backdate = (id: string) => db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: OLD() })
  /** The row as a pre-F-01 credit wrote it: 'pending', no approval marker. */
  const makeLegacy = async (id: string) => {
    const { FieldValue } = await import('firebase-admin/firestore')
    await db.doc(`platformTransactions/ptx_${id}`).update({ releaseStatus: 'pending', approvalHold: FieldValue.delete(), paidAt: OLD() })
  }
  const run = () => release({ limit: 500 })
  const net = async (id: string) => (await ptx(id))!.netSettlementPaise as number

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    ;({ POST: refundRoute } = await import('@/app/api/organizer/registrations/[registrationId]/refund/route') as never)
    realCredit = (await vi.importActual<typeof import('@/lib/firebase/firestore/platformTransactions')>('@/lib/firebase/firestore/platformTransactions')).recordPlatformTransactionAndCredit
    ;({ approveRegistration: approve, rejectRegistration: reject } = await import('@/lib/firebase/firestore/registrations'))
    ;({ releaseEligibleFunds: release } = await import('@/lib/settlements/releaseFunds'))
    ;({ resolveRefundHold: resolveHold } = await import('@/lib/settlements/refundHoldReview'))
    ;({ readBucketLedger } = await import('@/lib/reconciliation/walletBuckets'))
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { h.failCreditOnce = false })
  afterAll(async () => {
    for (const slug of slugs) {
      for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
        ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['registrationFinancialReconciliation', 'eventSlug'],
        ['refundLedgerReconciliation', 'eventSlug'], ['organizerDailyStats', 'eventSlug']] as const) {
        const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
        for (const d of qs?.docs ?? []) await d.ref.delete()
      }
      await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
      await db.doc(`events/${slug}`).delete().catch(() => null)
    }
    for (const col of ['platformTransactions', 'registrationFinancialReconciliation', 'refundLedgerReconciliation', 'registrationRefunds', 'walletClawbacks',
      'settlementReleases', 'releaseAttempts', 'adminAuditLogs', 'organizerDailyStats']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    for (const p of [`organizerRevenueWallets/${OWNER}`, `users/${OWNER}`]) await db.doc(p).delete().catch(() => null)
  }, T)

  // ═══ unchanged behaviour ═══════════════════════════════════════════════════════════════════════
  it('A · auto-confirmation is unchanged: confirmed, row pending (no approval hold), released after the hold', async () => {
    const slug = await seedEvent({ mode: 'auto' })
    const w0 = await wallet()
    const r = await paid(slug)
    expect((await reg(r.id)).status).toBe('confirmed')
    const row = await ptx(r.id)
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(row!.approvalHold).toBeUndefined()
    const amt = row!.netSettlementPaise as number
    expect(await wallet()).toEqual({ pending: w0.pending + amt, available: w0.available })
    await backdate(r.id)
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })
    expect(await wallet()).toEqual({ pending: w0.pending, available: w0.available + amt })
    expect(await releasesOf(r.id)).toBe(1)
  }, T)

  // ═══ the fix ═══════════════════════════════════════════════════════════════════════════════════
  it('B · manual approval: credited to PENDING but held for approval; the release job never moves it', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const w0 = await wallet()
    const r = await paid(slug)
    expect(await reg(r.id)).toMatchObject({ status: 'pending', paymentStatus: 'paid', capacityReserved: true })
    const row = await ptx(r.id)
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'held', approvalHold: { registrationId: r.id } })
    expect(row!.releaseHold).toBeUndefined()
    const amt = row!.netSettlementPaise as number
    expect(await wallet()).toEqual({ pending: w0.pending + amt, available: w0.available })
    await backdate(r.id)
    for (let i = 0; i < 2; i++) await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: r.id } })
    expect(await wallet()).toEqual({ pending: w0.pending + amt, available: w0.available })   // nothing withdrawable
    expect(await releasesOf(r.id)).toBe(0)
  }, T)

  it('C · approval removes the approval restriction only: pending on the ORIGINAL paidAt, then released exactly once', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug)
    await backdate(r.id)
    const paidAt = ((await ptx(r.id))!.paidAt as { toMillis(): number }).toMillis()
    const amt = await net(r.id)
    const w0 = await wallet()
    await approve(r.id, OWNER)
    expect((await reg(r.id)).status).toBe('confirmed')
    const row = await ptx(r.id)
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(row!.approvalHold).toBeUndefined()
    expect(row!.approvalHoldRemovedAt).toBeDefined()
    expect((row!.paidAt as { toMillis(): number }).toMillis()).toBe(paidAt)   // the settlement clock is not restarted
    expect(await wallet()).toEqual(w0)                                         // approval moves no money
    await run(); await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })
    expect(await wallet()).toEqual({ pending: w0.pending - amt, available: w0.available + amt })
    expect(await releasesOf(r.id)).toBe(1)
  }, T)

  it('C2 · approval of a RECENT payment: pending, but not released before paidAt + holdHours', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug)
    await approve(r.id, OWNER)
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'pending' })
    expect(await releasesOf(r.id)).toBe(0)
  }, T)

  it('D · refund before approval: reversed from the PENDING bucket; approval refused; rejection then allowed', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const w0 = await wallet()
    const r = await paid(slug)
    const amt = await net(r.id)
    expect(await wallet()).toEqual({ pending: w0.pending + amt, available: w0.available })
    expect(await errName(reject(r.id, OWNER))).toBe('PaymentNotRefundedError')
    expect((await refund(r.id)).status).toBe(200)
    expect((await reg(r.id)).paymentStatus).toBe('refunded')
    expect(await ptx(r.id)).toMatchObject({ status: 'refunded' })
    expect(await wallet()).toEqual(w0)                                         // net zero; available never touched
    expect(await errName(approve(r.id, OWNER))).toBe('PaymentNotApprovableError')
    expect(await errName(reject(r.id, OWNER))).toBe('ok')
    // the reversed row keeps its approval marker as history; it is never releasable (not 'completed')
    expect(await ptx(r.id)).toMatchObject({ status: 'refunded', releaseStatus: 'held', approvalHold: { registrationId: r.id } })
    await backdate(r.id); await run()
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
    expect((await db.collection('walletClawbacks').where('organizerUid', '==', OWNER).get()).size).toBe(0)
  }, T)

  it('E · duplicate approval (concurrent): one confirmation, one hold removal, one release', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug)
    await backdate(r.id)
    const amt = await net(r.id)
    const w0 = await wallet()
    const outs = await Promise.all([errName(approve(r.id, OWNER)), errName(approve(r.id, OWNER)), errName(approve(r.id, OWNER))])
    expect(outs.filter(o => o === 'ok')).toHaveLength(1)
    expect(outs.filter(o => o === 'NotPendingError')).toHaveLength(2)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'pending' })
    expect((await db.doc(`registrationCounters/${slug}`).get()).get('totalCount')).toBe(1)
    await Promise.all([run(), run()])
    expect(await releasesOf(r.id)).toBe(1)
    expect(await wallet()).toEqual({ pending: w0.pending - amt, available: w0.available + amt })
  }, T)

  // ═══ concurrency ═══════════════════════════════════════════════════════════════════════════════
  it('F · approval racing the release job (legacy-shaped rows the query DOES pick): never released while pending', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const ids: string[] = []
    for (let i = 0; i < 4; i++) ids.push((await paid(slug)).id)
    for (const id of ids) await makeLegacy(id)
    const w0 = await wallet()
    const nets = new Map<string, number>()
    for (const id of ids) nets.set(id, await net(id))
    await Promise.all([run(), ...ids.map(id => approve(id, OWNER))])
    let releasedNet = 0
    for (const id of ids) {
      expect((await reg(id)).status).toBe('confirmed')
      const row = (await ptx(id))!
      // either the approval committed first (released on the approved registration) or the release converted
      // the row first and the approval then returned it to pending — never released while still pending
      expect(['released', 'pending']).toContain(row.releaseStatus)
      expect(row.approvalHold).toBeUndefined()
      if (row.releaseStatus === 'released') releasedNet += nets.get(id)!
      expect(await releasesOf(id)).toBe(row.releaseStatus === 'released' ? 1 : 0)
    }
    expect(await wallet()).toEqual({ pending: w0.pending - releasedNet, available: w0.available + releasedNet })
    await run()
    for (const id of ids) { expect(await ptx(id)).toMatchObject({ releaseStatus: 'released' }); expect(await releasesOf(id)).toBe(1) }
  }, T)

  it('G1 · deferred credit, APPROVAL FIRST, then the replay ⇒ a normal pending row (no approval hold)', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const w0 = await wallet()
    const r = await paid(slug, { deferCredit: true })
    expect(await ptx(r.id)).toBeUndefined()
    await approve(r.id, OWNER)
    expect(await ptx(r.id)).toBeUndefined()                                    // approval creates no ledger row
    expect(await replay(r.id)).toEqual({ created: true })
    const row = await ptx(r.id)
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(row!.approvalHold).toBeUndefined()
    expect(await replay(r.id)).toEqual({ created: false })                     // no double credit
    expect(await wallet()).toEqual({ pending: w0.pending + (row!.netSettlementPaise as number), available: w0.available })
  }, T)

  it('G2 · deferred credit, REPLAY FIRST, then approval ⇒ held, then pending', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug, { deferCredit: true })
    expect(await replay(r.id)).toEqual({ created: true, approvalHeld: true })
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: r.id } })
    await approve(r.id, OWNER)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'pending' })
  }, T)

  it('G3 · deferred credit replayed CONCURRENTLY with the approval (and with itself) ⇒ one credit, ends pending', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    for (let trial = 0; trial < 3; trial++) {
      const w0 = await wallet()
      const r = await paid(slug, { deferCredit: true })
      const [, a, b] = await Promise.all([approve(r.id, OWNER), replay(r.id), replay(r.id)])
      expect([a.created, b.created].filter(Boolean)).toHaveLength(1)
      const row = (await ptx(r.id))!
      expect(row).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
      expect(row.approvalHold).toBeUndefined()
      expect(await wallet()).toEqual({ pending: w0.pending + (row.netSettlementPaise as number), available: w0.available })
    }
  }, T)

  it('G4 · approval racing a refund ⇒ either order: wallet net zero, nothing released, no clawback', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug)
    await backdate(r.id)
    const w0 = await wallet()
    const amt = await net(r.id)
    const [a, rf] = await Promise.all([errName(approve(r.id, OWNER)), refund(r.id)])
    expect(rf.status, JSON.stringify(rf.body)).toBe(200)
    expect(['ok', 'PaymentNotApprovableError']).toContain(a)
    expect(await ptx(r.id)).toMatchObject({ status: 'refunded' })
    await run()
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual({ pending: w0.pending - amt, available: w0.available })
    expect((await db.collection('walletClawbacks').where('organizerUid', '==', OWNER).get()).size).toBe(0)
  }, T)

  // ═══ coexistence with refund holds ═════════════════════════════════════════════════════════════
  it('H · a partial refund does not erase the approval hold; approval then leaves the refund hold in force', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug)
    await backdate(r.id)
    const w0 = await wallet()
    expect((await refundWebhook({ refundId: `rfnd_f01_h_${P}`, payId: r.payId, orderId: r.orderId, amount: 10_000 })).status).toBe(200)
    const held = (await ptx(r.id))!
    expect(held).toMatchObject({ status: 'completed', releaseStatus: 'held', approvalHold: { registrationId: r.id }, releaseHold: { reason: 'refund_review' } })
    expect((await reg(r.id)).paymentStatus).toBe('paid')
    await approve(r.id, OWNER)
    const after = (await ptx(r.id))!
    expect(after.approvalHold).toBeUndefined()
    expect(after).toMatchObject({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } })
    await run()
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
  }, T)

  it('I · the refund-hold lift never releases an approval-held row (control: an auto row returns to pending)', async () => {
    const seedLiftable = async (id: string, payId: string, slug: string) => {
      const rid = `rfnd_f01_lift_${id}`
      await db.doc(`registrationRefunds/${rid}`).set({ id: rid, registrationId: id, eventSlug: slug, organizerUid: OWNER, gatewayPaymentId: payId, amountPaise: 10_000, status: 'failed' })
      // the refund-review hold exactly as accumulatePaymentRefund writes it (alongside any approval hold)
      await db.doc(`platformTransactions/ptx_${id}`).update({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', refundIds: [rid], heldAt: new Date() } })
      return rid
    }
    const lift = (id: string, rid: string) => resolveHold({ ptxId: `ptx_${id}`, outcome: 'lift_hold_no_refund', reason: 'F-01 regression lift — failed refund only',
      adminUid: `f01-super-${P}`, expectedRefundIds: [rid], requestId: `f01lift${P}${id.slice(-6)}` })

    const manual = await seedEvent({ mode: 'manual' })
    const m = await paid(manual)
    await backdate(m.id)
    const mrid = await seedLiftable(m.id, m.payId, manual)
    const out = await lift(m.id, mrid)
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true, releaseStatus: 'held' })
    const row = (await ptx(m.id))!
    expect(row.releaseHold).toBeUndefined()
    expect(row).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: m.id } })
    await run()
    expect(await releasesOf(m.id)).toBe(0)
    await approve(m.id, OWNER)
    expect(await ptx(m.id)).toMatchObject({ releaseStatus: 'pending' })
    await run()
    expect(await ptx(m.id)).toMatchObject({ releaseStatus: 'released' })

    const auto = await seedEvent({ mode: 'auto' })
    const a = await paid(auto)
    const arid = await seedLiftable(a.id, a.payId, auto)
    expect(await lift(a.id, arid)).toMatchObject({ ok: true, releaseStatus: 'pending' })
    expect(await ptx(a.id)).toMatchObject({ releaseStatus: 'pending' })
  }, T)

  // ═══ rows credited before F-01 ═════════════════════════════════════════════════════════════════
  it('J · a legacy UNRELEASED row whose registration is still pending is converted, never released; approval then frees it', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug)
    await makeLegacy(r.id)
    const amt = await net(r.id)
    const w0 = await wallet()
    const out = await run()
    expect(out.approvalHeld ?? 0).toBeGreaterThanOrEqual(1)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: r.id, convertedByRelease: true } })
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
    await run()                                                                // no longer in the 'pending' query
    expect(await releasesOf(r.id)).toBe(0)
    await approve(r.id, OWNER)
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })
    expect(await wallet()).toEqual({ pending: w0.pending - amt, available: w0.available + amt })
  }, T)

  it('K · a legacy ALREADY-RELEASED row is never reversed or clawed back (left for the separate report)', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const r = await paid(slug)
    await makeLegacy(r.id)
    // released by the pre-F-01 job: simulate that state exactly (the money moved pending → available)
    const amt = await net(r.id)
    const { FieldValue } = await import('firebase-admin/firestore')
    await db.runTransaction(async tx => {
      tx.update(db.doc(`platformTransactions/ptx_${r.id}`), { releaseStatus: 'released', releasedAt: new Date() })
      tx.update(db.doc(`organizerRevenueWallets/${OWNER}`), { pendingPaise: FieldValue.increment(-amt), availablePaise: FieldValue.increment(amt) })
    })
    const w0 = await wallet()
    await run()
    expect(await ptx(r.id)).toMatchObject({ status: 'completed', releaseStatus: 'released' })
    expect((await ptx(r.id))!.approvalHold).toBeUndefined()
    await approve(r.id, OWNER)
    expect(await ptx(r.id)).toMatchObject({ status: 'completed', releaseStatus: 'released' })
    expect(await wallet()).toEqual(w0)
    expect((await db.collection('walletClawbacks').where('organizerUid', '==', OWNER).get()).size).toBe(0)
  }, T)

  // ═══ free registrations, event types, confirmation modes ═══════════════════════════════════════
  it('L · a FREE pending registration: approval works and writes no ledger row', async () => {
    const slug = await seedEvent({ mode: 'manual' })
    const id = `f01-free-${P}`
    await db.doc(`registrations/${id}`).set({ id, eventSlug: slug, organizerUid: OWNER, passId: 'p1', status: 'pending', paymentStatus: 'not_required', amount: 0,
      attendee: { name: 'Free', email: `f01-free-${P}@test.dev` } })
    await approve(id, OWNER)
    expect((await reg(id)).status).toBe('confirmed')
    expect(await ptx(id)).toBeUndefined()
  }, T)

  it('M · event types × confirmation modes: approval-held iff the event resolves to manual approval', async () => {
    const cases: Array<EventShape & { held: boolean }> = [
      { eventType: 'sports', mode: 'manual', held: true },
      { eventType: 'sports', mode: 'auto', held: false },
      { eventType: 'custom', mode: 'manual', held: true },
      { eventType: 'custom', mode: 'auto', held: false },
      { eventType: 'conference', mode: 'manual', held: true },
      { eventType: 'conference', mode: 'auto', held: false },
      // legacy rule fallback (no confirmationMode): registrationForm.registrationRules.approvalMode
      { eventType: 'custom', mode: null, legacyRuleManual: true, held: true },
      { eventType: 'custom', mode: null, held: false },
      // the canonical mode wins over a stale legacy rule
      { eventType: 'custom', mode: 'auto', legacyRuleManual: true, held: false },
    ]
    for (const c of cases) {
      const r = await paid(await seedEvent(c))
      const row = (await ptx(r.id))!
      const label = JSON.stringify(c)
      expect((await reg(r.id)).status, label).toBe(c.held ? 'pending' : 'confirmed')
      expect(row.releaseStatus, label).toBe(c.held ? 'held' : 'pending')
      expect(!!row.approvalHold, label).toBe(c.held)
    }
  }, T)

  // ═══ wallet accounting ═════════════════════════════════════════════════════════════════════════
  it('N · wallet reconciliation: pending = Σ unreleased (incl. approval-held) nets; available = Σ released nets', async () => {
    const ledger = await readBucketLedger(db, OWNER)
    const w = await wallet()
    expect(ledger.why).toBeUndefined()
    expect(ledger.expectedPending).toBe(w.pending)
    const released = await db.collection('platformTransactions').where('organizerUid', '==', OWNER).where('status', '==', 'completed').where('releaseStatus', '==', 'released').get()
    expect(released.docs.reduce((s, d) => s + (d.get('netSettlementPaise') as number), 0)).toBe(w.available)
    // every COMPLETED approval-held row is unreleased and its registration is still pending (a reversed row may
    // keep its marker as history — it is never releasable: the job only takes 'completed')
    const held = await db.collection('platformTransactions').where('organizerUid', '==', OWNER).where('releaseStatus', '==', 'held').get()
    let checked = 0
    for (const d of held.docs) {
      if (!d.get('approvalHold') || d.get('status') !== 'completed') continue
      expect((await reg(d.get('sourceId') as string)).status, d.id).toBe('pending')
      checked++
    }
    expect(checked).toBeGreaterThan(0)
  }, T)
})
