// F-01 final remediation — REAL Firestore (demo emulator):
//   P1-1  a refund in flight (Super Admin gateway refund, manual refund, a queued ledger reversal) blocks event
//         deletion, whatever the registration's status; a processed refund for a MISSING registration is escalated
//         for review instead of silently skipping its ledger reversal;
//   P2-4  a deferred credit refused because its registration was deleted with its event gets a terminal state —
//         resolved on conclusive refund evidence, else Super Admin review — and never blocks a later deletion;
//   P2-7  restore aborts a deletion gate under which nothing was destroyed, and stays refused once destruction began
//         (also against a concurrent destruction mark).
// Real: create-order, verify-payment + settlement, the Super Admin refund route, manual refunds, the refund webhook,
// the DELETE and restore routes, the credit drain, every gate transaction. Stubbed: the Razorpay SDK (refunds are a
// pausable stub — no gateway is ever called), fee config, rate limits, email, notifications delivery, Sentry,
// workspace identity, the Super Admin check, storage.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const OWNER = `f01r-owner-${P}`
const SA1 = `f01r-sa1-${P}`
const SA2 = `f01r-sa2-${P}`
const KEY_SECRET = 'f01r_key_secret'
const WHSEC = 'f01r_webhook_secret'
const PRICE = 50_000
const OLD = () => new Date(Date.now() - 4 * 86_400_000)

const h = vi.hoisted(() => ({
  seq: 0,
  payments: new Map<string, Array<Record<string, unknown>>>(),
  /** While set, the gateway refund call waits on it: a refund "in flight". */
  refundGate: null as null | Promise<void>,
  refundCalls: [] as string[],
  failCreditOnce: false,
  /** The credit drain reads EVERY pending record: on the shared emulator it is scoped to this suite's registrations. */
  reconScope: new Set<string>(),
  sa: `f01r-sa1-${process.pid}`,
}))

vi.mock('@/lib/firebase/admin', async orig => {
  const real = await orig<typeof import('@/lib/firebase/admin')>()
  const db = real.adminDb
  const scoped = (q: FirebaseFirestore.Query): FirebaseFirestore.Query => new Proxy(q, {
    get(x, k) {
      if (k === 'limit' || k === 'orderBy' || k === 'startAfter' || k === 'where') return (...a: unknown[]) => scoped((x[k] as (...b: unknown[]) => FirebaseFirestore.Query)(...a))
      if (k === 'get') return async () => { const s = await x.get(); const docs = s.docs.filter(d => h.reconScope.has(d.id)); return { docs, size: docs.length, empty: docs.length === 0 } }
      const v = Reflect.get(x, k, x) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v
    },
  })
  const adminDb = new Proxy(db, {
    get(t, k) {
      if (k === 'collection') {
        return (name: string) => {
          const c = t.collection(name)
          if (name !== 'registrationFinancialReconciliation') return c
          return new Proxy(c, { get(x, kk) {
            if (kk === 'where') return (...a: unknown[]) => scoped((x.where as (...b: unknown[]) => FirebaseFirestore.Query)(...a))
            const v = Reflect.get(x, kk, x) as unknown
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v
          } })
        }
      }
      const v = Reflect.get(t, k, t) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
    },
  })
  return { ...real, adminDb }
})
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'f01r_webhook_secret' }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f01r', RAZORPAY_KEY_SECRET: 'f01r_key_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_f01r_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async (paymentId: string, o: { amount: number }) => {
        h.refundCalls.push(paymentId)
        if (h.refundGate) await h.refundGate
        return { id: `rfnd_f01r_${process.pid}_${++h.seq}`, status: 'processed', amount: o.amount, payment_id: paymentId }
      },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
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
vi.mock('@/lib/registrations/gate', async orig => ({ ...(await orig<typeof import('@/lib/registrations/gate')>()), checkRegistrationGate: async () => ({ allowed: true }) }))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
vi.mock('@/lib/registrations/sendRefundEmail', () => ({ sendRefundEmail: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined,
}))
vi.mock('@/lib/notifications/outbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/outbox')>()), scheduleOutboxDelivery: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined }))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: `f01r-owner-${process.pid}`, callerUid: `f01r-owner-${process.pid}`, isOwner: true }),
}))
vi.mock('@/lib/admin/auth', async orig => ({ ...(await orig<typeof import('@/lib/admin/auth')>()), resolveSuperAdminUid: async () => h.sa, resolveAdminUid: async () => h.sa }))
vi.mock('@/lib/admin/financialGuard', async orig => ({ ...(await orig<typeof import('@/lib/admin/financialGuard')>()), requireSuperAdmin: async () => ({ uid: h.sa }) }))
vi.mock('@/lib/settlements/resolveSettlementConfig', async orig => {
  const real = await orig<typeof import('@/lib/settlements/resolveSettlementConfig')>()
  return { ...real, getSettlementConfig: async () => ({ ...(await real.getSettlementConfig()), enabled: true, frozen: false, autoRelease: true }) }
})
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: { listEvent: async () => ({ objects: [], nextCursor: null }), delete: async () => undefined },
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
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(cond: () => Promise<boolean>, ms = 20_000) {
  const end = Date.now() + ms
  while (!(await cond())) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(50) }
}

describeEmu('F-01 final remediation · refunds in flight, refused credits and restore vs the deletion gate', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let deleteRoute: (r: NextRequest, c: never) => Promise<Response>
  let restoreRoute: (r: NextRequest, c: never) => Promise<Response>
  let refundRoute: (r: NextRequest, c: never) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let drain: typeof import('@/lib/payments/registrationReconciliation').retryPendingRegistrationFinancials
  let manual: typeof import('@/lib/refunds/manualRefunds')
  let G: typeof import('@/lib/events/eventDeletionGate')
  const slugs: string[] = []
  const regIds: string[] = []
  let n = 0

  async function seedEvent(reuse?: string) {
    const slug = reuse ?? `f01r-${P}-${++n}`
    if (!reuse) slugs.push(slug)
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 200,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: `F-01r ${n}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`users/${OWNER}/eventDrafts/${slug}-draft`).set({ lifecycleStatus: 'archived', archivedAt: new Date(), eventDetails: { seo: { urlSlug: slug } } })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    return slug
  }
  const target = (slug: string) => ({ eventSlug: slug, eventId: `${slug}-draft`, organizerUid: OWNER })
  async function paid(slug: string, opts: { deferCredit?: boolean } = {}) {
    const k = ++n
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email: `f01r-${P}-${k}@test.dev` }, formResponses: {}, idempotencyKey: `f01rk${P}x${k}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_f01r_${P}_${k}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    h.failCreditOnce = !!opts.deferCredit
    const v = await json(await verify(new NextRequest('http://x/api/registrations/verify-payment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) }),
    })))
    h.failCreditOnce = false
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    const id = v.body.registrationId as string
    regIds.push(id)
    h.reconScope.add(id)
    return { orderId, payId, id }
  }
  const ptx = async (id: string) => (await db.doc(`platformTransactions/ptx_${id}`).get()).data() as Record<string, unknown> | undefined
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data()
  const releaseRow = async (id: string) => {
    await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: OLD() })
    await release({ limit: 500 })
    expect(await ptx(id)).toMatchObject({ releaseStatus: 'released' })
  }
  const del = (slug: string) => deleteRoute(new NextRequest(`http://x/api/organizer/events/${slug}-draft`, { method: 'DELETE' }),
    { params: Promise.resolve({ eventId: `${slug}-draft` }) } as never).then(json)
  const restore = (slug: string) => restoreRoute(new NextRequest(`http://x/api/organizer/events/${slug}-draft/restore`, { method: 'POST' }),
    { params: Promise.resolve({ eventId: `${slug}-draft` }) } as never).then(json)
  const codes = (b: Record<string, unknown>) => ((b.blockers ?? []) as Array<{ code: string }>).map(x => x.code)
  const exists = async (p: string) => (await db.doc(p).get()).exists
  const gate = async (slug: string) => (await db.doc(`eventDeletionGates/${slug}`).get()).data()
  function refundEvent(eventId: string, d: { payId: string; orderId: string }, r: { id: string; amount: number }) {
    const body = JSON.stringify({ id: eventId, event: 'refund.processed', payload: {
      refund:  { entity: { id: r.id, payment_id: d.payId, amount: r.amount, currency: 'INR', status: 'processed', notes: {} } },
      payment: { entity: { id: d.payId, order_id: d.orderId, amount: PRICE, currency: 'INR', status: 'refunded', notes: {} } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig }, body })).then(json)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ DELETE: deleteRoute } = await import('@/app/api/organizer/events/[eventId]/route') as never)
    ;({ POST: restoreRoute } = await import('@/app/api/organizer/events/[eventId]/restore/route') as never)
    ;({ POST: refundRoute } = await import('@/app/api/organizer/registrations/[registrationId]/refund/route') as never)
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    ;({ releaseEligibleFunds: release } = await import('@/lib/settlements/releaseFunds'))
    ;({ retryPendingRegistrationFinancials: drain } = await import('@/lib/payments/registrationReconciliation'))
    manual = await import('@/lib/refunds/manualRefunds')
    G = await import('@/lib/events/eventDeletionGate')
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { h.refundGate = null; h.refundCalls = []; h.failCreditOnce = false; h.sa = SA1 })
  afterAll(async () => {
    h.refundGate = null
    for (const slug of slugs) {
      for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
        ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['organizerDailyStats', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['paymentReconciliationCases', 'eventSlug']] as const) {
        const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
        for (const d of qs?.docs ?? []) await d.ref.delete()
      }
      await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.recursiveDelete(db.doc(`users/${OWNER}/eventDrafts/${slug}-draft`)).catch(() => null)
      await db.doc(`eventDeletionGates/${slug}`).delete().catch(() => null)
    }
    for (const id of regIds) {
      for (const p of [`registrationFinancialReconciliation/${id}`, `refundLedgerReconciliation/${id}`, `refundHoldClosureReconciliation/${id}`, `registrations/${id}`]) await db.doc(p).delete().catch(() => null)
      const r = await db.collection('registrationRefunds').where('registrationId', '==', id).get().catch(() => null)
      for (const d of r?.docs ?? []) await d.ref.delete()
      const m = await db.collection('manualRefunds').where('registrationId', '==', id).get().catch(() => null)
      for (const d of m?.docs ?? []) await d.ref.delete()
      const o = await db.collection('notificationOutbox').where('metadata.registrationId', '==', id).get().catch(() => null)
      for (const d of o?.docs ?? []) await d.ref.delete()
    }
    for (const col of ['platformTransactions', 'settlementReleases', 'settlementReleaseAttempts', 'adminAuditLogs', 'organizerDailyStats', 'walletClawbacks', 'walletTransactions']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    await db.recursiveDelete(db.doc(`users/${OWNER}`)).catch(() => null)
    await db.doc(`organizerRevenueWallets/${OWNER}`).delete().catch(() => null)
  }, T)

  // ═══ P1-1 · a refund in flight blocks deletion ════════════════════════════════════════════════════
  it('R1 · Super Admin gateway refund in flight on a CONFIRMED registration with a RELEASED settlement: deletion refused until the refund completes', async () => {
    const slug = await seedEvent()
    const r = await paid(slug)
    await releaseRow(r.id)
    let free!: () => void
    h.refundGate = new Promise<void>(res => { free = res })
    const refunding = refundRoute(new NextRequest(`http://x/api/organizer/registrations/${r.id}/refund`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'F-01r Super Admin refund' }),
    }), { params: Promise.resolve({ registrationId: r.id }) } as never).then(json)
    await until(async () => (await reg(r.id))?.paymentStatus === 'refund_pending')
    // RBC release prep (2026-11-10) — since P1-B the route claims a refund operation and checks the gateway
    // (fetchMultipleRefund, adopt-by-key) AFTER the refund_pending claim and BEFORE payments.refund, so the
    // call is not yet made the instant the status flips. Wait for it rather than racing it.
    await until(async () => h.refundCalls.length > 0)
    expect(h.refundCalls).toEqual([r.payId])                                   // the gateway call is in flight
    // the route's pre-check refuses before any gate is opened
    const d1 = await del(slug)
    expect(d1.status, JSON.stringify(d1.body)).toBe(409)
    expect(codes(d1.body)).toEqual(['REFUND_IN_PROGRESS'])
    expect(await gate(slug)).toBeUndefined()
    // and the verified page refuses it too (the race: the refund began after the pre-check)
    expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })
    expect(await G.markDeletionDestructionStarted(target(slug))).toBe(true)
    expect(await G.deleteVerifiedRegistrationPage(target(slug))).toEqual({ done: false, blocked: [{ code: 'REFUND_IN_PROGRESS', count: 1 }] })
    expect(await exists(`registrations/${r.id}`)).toBe(true)
    // the refund completes — registration refunded, ledger reversed — and the deletion then finishes
    free()
    const done = await refunding
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(await reg(r.id)).toMatchObject({ paymentStatus: 'refunded' })
    expect((await ptx(r.id))?.status).not.toBe('completed')
    const d2 = await del(slug)
    expect(d2.status, JSON.stringify(d2.body)).toBe(200)
    expect(await exists(`registrations/${r.id}`)).toBe(false)
    expect(await gate(slug)).toMatchObject({ state: 'completed' })
  }, T)

  it('R2 · manual refund (maker → checker): deletion refused between the request and its completion', async () => {
    const slug = await seedEvent()
    const r = await paid(slug)
    await releaseRow(r.id)
    const req = await manual.requestManualRefund({
      registrationId: r.id, requestKey: `f01rmr${P}x${n}`, amountPaise: PRICE, method: 'upi', recipientName: 'Attendee', recipientDetail: 'attendee@upi',
      reason: 'F-01r manual refund', adminUid: SA1,
    })
    expect(req.ok, JSON.stringify(req)).toBe(true)
    expect(await reg(r.id)).toMatchObject({ paymentStatus: 'refund_pending' })
    expect((await reg(r.id))?.refundClaim).toMatchObject({ kind: 'manual' })
    const d1 = await del(slug)
    expect(d1.status).toBe(409)
    expect(codes(d1.body)).toEqual(['REFUND_IN_PROGRESS'])
    expect(await exists(`registrations/${r.id}`)).toBe(true)
    const id = (req as { id?: string; record?: { id?: string } }).id ?? (req as { record?: { id?: string } }).record?.id
    expect(id, JSON.stringify(req)).toBeTruthy()
    h.sa = SA2
    const done = await manual.completeManualRefund({ id: id as string, adminUid: SA2, reference: `UTR${P}${n}`, transferredOn: '2026-11-02', note: 'F-01r transferred' })
    expect(done.ok, JSON.stringify(done)).toBe(true)
    expect(await reg(r.id)).toMatchObject({ paymentStatus: 'refunded' })
    const d2 = await del(slug)
    expect(d2.status, JSON.stringify(d2.body)).toBe(200)
  }, T)

  it('R3 · a processed refund whose registration is MISSING: the ledger reversal is escalated for review (never silently skipped, never run automatically)', async () => {
    const slug = await seedEvent()
    const r = await paid(slug)
    await releaseRow(r.id)
    const before = await ptx(r.id)
    const wallet0 = (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data()
    await db.doc(`registrations/${r.id}`).delete()                              // removed outside any gate (a legacy deletion)
    const refundId = `rfnd_f01r_missing_${P}`
    const w1 = await refundEvent(`evt_f01r_${P}_a`, r, { id: refundId, amount: PRICE })
    expect(w1.status, JSON.stringify(w1.body)).toBe(200)
    const rec = (await db.doc(`refundLedgerReconciliation/${r.id}`).get()).data()
    expect(rec).toMatchObject({ status: 'needs_review', escalationReason: 'registration_missing', lastRefundId: refundId, orderId: r.orderId, ptxId: `ptx_${r.id}`,
      missingRegistrationRefundIds: [refundId], missingRegistrationRefundedPaise: PRICE, ledgerExists: true, organizerUid: OWNER, eventSlug: slug })
    expect(rec?.missingRegistrationRefunds?.[refundId]).toMatchObject({ amountPaise: PRICE, kind: 'full' })
    // nothing was reversed or debited automatically
    expect(await ptx(r.id)).toMatchObject({ status: before?.status, releaseStatus: before?.releaseStatus })
    expect((await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data()).toEqual(wallet0)
    // a redelivery (another event id, same refund) changes nothing; the drain never retries a needs_review record
    const at0 = rec?.escalatedAt
    expect((await refundEvent(`evt_f01r_${P}_b`, r, { id: refundId, amount: PRICE })).status).toBe(200)
    const again = (await db.doc(`refundLedgerReconciliation/${r.id}`).get()).data()
    expect(again?.status).toBe('needs_review')
    expect(again?.escalatedAt.isEqual(at0)).toBe(true)
    expect(again?.missingRegistrationRefundIds).toEqual([refundId])
    expect(again?.missingRegistrationRefundedPaise).toBe(PRICE)
  }, T)

  it('R3c · several refunds for a MISSING registration: every refund id and amount is kept; duplicates change nothing; the total is preserved', async () => {
    const slug = await seedEvent()
    const r = await paid(slug)
    await releaseRow(r.id)
    const before = await ptx(r.id)
    const wallet0 = (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data()
    await db.doc(`registrations/${r.id}`).delete()
    const recOf = async () => (await db.doc(`refundLedgerReconciliation/${r.id}`).get()).data()
    const A = `rfnd_f01r_pa_${P}`, B = `rfnd_f01r_pb_${P}`, C = `rfnd_f01r_pc_${P}`
    // 1. two DIFFERENT partial refunds
    expect((await refundEvent(`evt_f01r_${P}_pa`, r, { id: A, amount: 20_000 })).status).toBe(200)
    expect((await refundEvent(`evt_f01r_${P}_pb`, r, { id: B, amount: 10_000 })).status).toBe(200)
    let rec = await recOf()
    expect(rec).toMatchObject({ status: 'needs_review', escalationReason: 'registration_missing', missingRegistrationRefundedPaise: 30_000 })
    expect([...(rec?.missingRegistrationRefundIds ?? [])].sort()).toEqual([A, B].sort())
    expect(rec?.missingRegistrationRefunds?.[A]).toMatchObject({ amountPaise: 20_000, kind: 'partial' })
    expect(rec?.missingRegistrationRefunds?.[B]).toMatchObject({ amountPaise: 10_000, kind: 'partial' })
    const escalatedAt = rec?.escalatedAt
    // 2. a DUPLICATE delivery of the first refund (another event id): nothing changes
    expect((await refundEvent(`evt_f01r_${P}_pa2`, r, { id: A, amount: 20_000 })).status).toBe(200)
    rec = await recOf()
    expect(rec?.missingRegistrationRefundedPaise).toBe(30_000)
    expect(rec?.missingRegistrationRefundIds).toHaveLength(2)
    // 3. the refund that completes the charge: appended, never overwriting the earlier ones
    expect((await refundEvent(`evt_f01r_${P}_pc`, r, { id: C, amount: 20_000 })).status).toBe(200)
    rec = await recOf()
    expect(rec?.missingRegistrationRefundedPaise).toBe(PRICE)                // the complete outstanding total
    expect([...(rec?.missingRegistrationRefundIds ?? [])].sort()).toEqual([A, B, C].sort())
    expect(rec?.missingRegistrationRefunds?.[A]).toMatchObject({ amountPaise: 20_000 })
    expect(rec?.missingRegistrationRefunds?.[B]).toMatchObject({ amountPaise: 10_000 })
    expect(rec?.missingRegistrationRefunds?.[C]).toMatchObject({ amountPaise: 20_000 })
    expect(rec).toMatchObject({ status: 'needs_review', lastRefundId: C })
    expect(rec?.escalatedAt.isEqual(escalatedAt)).toBe(true)                 // first escalation time kept
    // 4. redelivering the final one changes nothing; nothing was reversed or debited automatically
    expect((await refundEvent(`evt_f01r_${P}_pc2`, r, { id: C, amount: 20_000 })).status).toBe(200)
    expect((await recOf())?.missingRegistrationRefundedPaise).toBe(PRICE)
    expect(await ptx(r.id)).toMatchObject({ status: before?.status, releaseStatus: before?.releaseStatus })
    expect((await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data()).toEqual(wallet0)
  }, T)

  it('R4 · a processed refund whose ledger reversal is still QUEUED or ESCALATED blocks deletion BEFORE destruction starts; once reversed, it finishes', async () => {
    const slug = await seedEvent()
    const r = await paid(slug)
    await releaseRow(r.id)
    await db.doc(`registrations/${r.id}`).update({ paymentStatus: 'refunded', refundId: `rfnd_q_${P}`, refundAmount: PRICE })
    for (const status of ['pending', 'needs_review']) {
      await db.doc(`refundLedgerReconciliation/${r.id}`).set({ registrationId: r.id, ptxId: `ptx_${r.id}`, organizerUid: OWNER, status, attempts: 1 })
      const d1 = await del(slug)
      expect(d1.status, JSON.stringify(d1.body)).toBe(409)
      expect(codes(d1.body), status).toEqual(['REFUND_IN_PROGRESS'])
      expect(await exists(`registrations/${r.id}`)).toBe(true)
      expect(await gate(slug), `${status}: refused by the pre-check — no destruction started`).toBeUndefined()
    }
    // and the verified page agrees, in its transaction (the race: queued after the pre-check)
    expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })
    expect(await G.markDeletionDestructionStarted(target(slug))).toBe(true)
    expect(await G.deleteVerifiedRegistrationPage(target(slug))).toEqual({ done: false, blocked: [{ code: 'REFUND_IN_PROGRESS', count: 1 }] })
    await db.doc(`refundLedgerReconciliation/${r.id}`).update({ status: 'resolved' })
    const d2 = await del(slug)
    expect(d2.status, JSON.stringify(d2.body)).toBe(200)
    expect(await exists(`registrations/${r.id}`)).toBe(false)
  }, T)

  it('R3b · a redelivered refund for a missing registration whose ledger was never credited: nothing owed, nothing escalated', async () => {
    const slug = await seedEvent()
    const r = await paid(slug, { deferCredit: true })                          // no ptx_ row was ever written
    await db.doc(`registrationFinancialReconciliation/${r.id}`).delete()
    expect(await ptx(r.id)).toBeUndefined()
    await db.doc(`registrations/${r.id}`).delete()
    const w = await refundEvent(`evt_f01r_${P}_c`, r, { id: `rfnd_f01r_none_${P}`, amount: PRICE })
    expect(w.status, JSON.stringify(w.body)).toBe(200)
    expect(await exists(`refundLedgerReconciliation/${r.id}`)).toBe(false)
  }, T)

  /** The drain is round-robin over the WHOLE pending queue (shared emulator): run it until this record is decided. */
  async function drainUntilDecided(id: string) {
    for (let i = 0; i < 60; i++) {
      await drain(100)
      if ((await db.doc(`registrationFinancialReconciliation/${id}`).get()).get('status') !== 'pending') return
    }
    throw new Error('the drain never reached the record')
  }

  // ═══ P2-4 · a refused credit gets a terminal state ════════════════════════════════════════════════
  /** A deferred credit whose registration its event's deletion then removed (the gate is completed). */
  async function refusedCredit(withFullRefund: boolean) {
    const slug = await seedEvent()
    const r = await paid(slug, { deferCredit: true })
    expect((await db.doc(`registrationFinancialReconciliation/${r.id}`).get()).get('status')).toBe('pending')
    if (withFullRefund) {
      const rid = `rfnd_f01r_full_${P}_${n}`
      await db.doc(`paymentIntents/${r.orderId}`).update({ gatewayRefundsPaise: { [rid]: PRICE }, gatewayRefundFullBy: rid })
      await db.doc(`registrationRefunds/${rid}`).set({ id: rid, razorpayRefundId: rid, gatewayPaymentId: r.payId, gatewayOrderId: r.orderId, registrationId: r.id, eventSlug: slug, organizerUid: OWNER, amountPaise: PRICE, status: 'processed' })
    }
    await db.doc(`registrations/${r.id}`).delete()
    await db.doc(`eventDeletionGates/${slug}`).set({ ...target(slug), state: 'completed', attempts: 1 })
    return { slug, r }
  }

  it('R5 · conclusively refunded in full → the refused credit is RESOLVED (refunded_registration_deleted); nothing is credited', async () => {
    const { r } = await refusedCredit(true)
    await drainUntilDecided(r.id)
    const rec = (await db.doc(`registrationFinancialReconciliation/${r.id}`).get()).data()
    expect(rec).toMatchObject({ status: 'resolved', resolution: 'refunded_registration_deleted' })
    expect(rec?.refusalEvidence).toMatchObject({ chargedPaise: PRICE, paymentMatches: true, manualRefunds: false, complete: true })
    expect(rec?.refusalEvidence?.refunds).toEqual([expect.objectContaining({ countedPaise: PRICE, record: expect.objectContaining({ status: 'processed', paymentMatches: true, registrationMatches: true, amountPaise: PRICE }) })])
    expect(rec?.ledger).toBeDefined()                                            // the evidence payload is kept
    expect(await ptx(r.id)).toBeUndefined()
  }, T)

  it('R6 · not conclusively refunded → Super Admin REVIEW; never retried, never credited, and a later deletion (slug reused) is not blocked', async () => {
    const { slug, r } = await refusedCredit(false)
    await drainUntilDecided(r.id)
    const rec = (await db.doc(`registrationFinancialReconciliation/${r.id}`).get()).data()
    expect(rec).toMatchObject({ status: 'needs_review', reviewReason: 'credit_refused_registration_deleted' })
    expect(rec?.ledger).toBeDefined()
    expect(await ptx(r.id)).toBeUndefined()
    // the drain no longer touches it
    const upd = rec?.updatedAt
    for (let i = 0; i < 3; i++) await drain(100)
    expect((await db.doc(`registrationFinancialReconciliation/${r.id}`).get()).get('updatedAt').isEqual(upd)).toBe(true)
    // a new event on the same slug can be deleted: a review-only record does not block (guard 3 counts pending only)
    await seedEvent(slug)
    const d = await del(slug)
    expect(d.status, JSON.stringify(d.body)).toBe(200)
  }, T)

  it('R10 · two OVERLAPPING credit drains over the same deferred credits: one ledger row and one wallet credit per registration', async () => {
    const slug = await seedEvent()
    const deferredRegs = [await paid(slug, { deferCredit: true }), await paid(slug, { deferCredit: true }), await paid(slug, { deferCredit: true })]
    for (const r of deferredRegs) expect((await db.doc(`registrationFinancialReconciliation/${r.id}`).get()).get('status')).toBe('pending')
    const pending0 = ((await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data()?.pendingPaise as number | undefined) ?? 0
    // overlapping pairs until every record is decided (the cursor is shared with the rest of the emulator's queue)
    for (let i = 0; i < 60 && (await Promise.all(deferredRegs.map(async r => (await db.doc(`registrationFinancialReconciliation/${r.id}`).get()).get('status')))).some(st => st === 'pending'); i++) {
      await Promise.all([drain(100), drain(100)])
    }
    let net = 0
    for (const r of deferredRegs) {
      expect((await db.doc(`registrationFinancialReconciliation/${r.id}`).get()).get('status')).toBe('resolved')
      const rows = await db.collection('platformTransactions').where('sourceId', '==', r.id).get()
      expect(rows.size, r.id).toBe(1)                                       // exactly one ledger row
      net += rows.docs[0].get('netSettlementPaise') as number
    }
    const pending1 = ((await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data()?.pendingPaise as number | undefined) ?? 0
    expect(pending1 - pending0).toBe(net)                                   // the wallet credited exactly once each
  }, T)

  // ═══ P2-7 · restore vs the deletion gate ══════════════════════════════════════════════════════════
  it('R7 · interrupted between opening the gate and marking destruction: restore aborts the gate and succeeds; a later destruction mark refuses', async () => {
    const slug = await seedEvent()
    expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })   // the route died here
    const res = await restore(slug)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(await gate(slug)).toMatchObject({ state: 'aborted', abortedBy: 'restore' })
    expect(await G.markDeletionDestructionStarted(target(slug))).toBe(false)     // nothing can be destroyed under it now
  }, T)

  it('R8 · destruction started: restore stays refused and the gate is untouched', async () => {
    const slug = await seedEvent()
    expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })
    expect(await G.markDeletionDestructionStarted(target(slug))).toBe(true)
    const res = await restore(slug)
    expect(res.status).toBe(409)
    expect(res.body.success).toBe(false)
    expect(String(res.body.error)).toMatch(/being permanently deleted/)
    expect(await gate(slug)).toMatchObject({ state: 'in_progress' })
    expect((await gate(slug))?.destructionStartedAt).toBeDefined()
  }, T)

  it('R9 · restore racing the destruction mark: exactly one wins', async () => {
    for (let i = 0; i < 3; i++) {
      const slug = await seedEvent()
      expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })
      const [res, marked] = await Promise.all([restore(slug), G.markDeletionDestructionStarted(target(slug))])
      const g = await gate(slug)
      if (marked) {
        expect(res.status, 'restore after the destruction mark').toBe(409)
        expect(g).toMatchObject({ state: 'in_progress' })
        expect(g?.destructionStartedAt).toBeDefined()
      } else {
        expect(res.status, JSON.stringify(res.body)).toBe(200)
        expect(g).toMatchObject({ state: 'aborted' })
        expect(g?.destructionStartedAt).toBeUndefined()
      }
      process.stderr.write(`[R9.${i}] ${marked ? 'destruction mark won' : 'restore won'}\n`)
    }
  }, T)
})
