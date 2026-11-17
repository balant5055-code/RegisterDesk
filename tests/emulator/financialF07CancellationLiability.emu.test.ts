// F-07 — cancelling a PAID registration (one, in bulk, through the legacy route, or by cancelling its EVENT) records a
// durable financial liability and holds the organizer's unreleased settlement until a Super Admin resolves it (owner
// policy, Option 2). Proved on REAL Firestore (emulator) through the REAL routes and jobs: create-order, verify-payment,
// the organizer cancel / bulk / legacy / restore / event-cancel routes, the Razorpay webhook (refund.processed), the
// Super Admin refund route and cancellation-liability route, the deferred-credit replay, the release job, the organizer
// withdrawal + Super Admin payout routes and the clawback. Nothing is refunded automatically.
// Stubbed: the Razorpay SDK (in memory — no money moves), fee config, rate limit, email, notifications, Sentry, admin
// and workspace identity. Isolated pid-suffixed ids. Runs the global release job: a PRIVATE emulator namespace only.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `f07-owner-${P}`
const KEY_SECRET = 'f07_key_secret'
const WHSEC = 'f07_webhook_secret'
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
  RAZORPAY_KEY_ID: 'rzp_test_f07', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_f07_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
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
        const r = { id: `rfnd_f07x_${process.pid}_${h.refundCalls}`, amount: opts.amount, status: h.refundStatus, payment_id: paymentId }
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
  resolveAdminUid:      async (hd: string | null) => (hd === 'Bearer super' ? `f07-super-${process.pid}` : hd === 'Bearer super2' ? `f07-super2-${process.pid}` : hd === 'Bearer admin' ? `f07-admin-${process.pid}` : null),
  resolveSuperAdminUid: async (hd: string | null) => (hd === 'Bearer super' ? `f07-super-${process.pid}` : hd === 'Bearer super2' ? `f07-super2-${process.pid}` : null),
  legacyAdminClaimOnly: async (hd: string | null) => hd === 'Bearer admin',
}))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = { callerUid: `f07-owner-${process.pid}`, workspaceUid: `f07-owner-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx, authorizeWorkspace: async () => ({ ...ctx, ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `f07-owner-${process.pid}`, email: null }) }))
vi.mock('@/lib/registrations/sendCancellationEmail', () => ({ sendCancellationEmail: async () => undefined }))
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

describeEmu('F-07 · a paid cancellation records a liability and holds the organizer net until a Super Admin resolves it', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let refundRoute: (r: NextRequest, c: never) => Promise<Response>
  let realCredit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  const slug = `f07i-${P}`
  let n = 0

  async function paid(email: string, opts: { pendingCredit?: boolean } = {}) {
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: `f7pk${P}x${++n}AAAAAAAAAA`, termsAccepted: true }),
    })))
    const orderId = o.body.orderId as string
    const payId = `pay_f07p_${P}_${n}`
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
    headers: { authorization: 'Bearer super', 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'F-07 regression refund' }) }),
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
      eventDetails: { info: { name: 'F-07' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
  }, T)
  beforeEach(() => { h.refundStatus = 'processed'; h.failCreditOnce = false; h.gate = null })
  afterAll(async () => {
    for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
      ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['registrationFinancialReconciliation', 'eventSlug'],
      ['refundLedgerReconciliation', 'eventSlug'], ['organizerDailyStats', 'eventSlug'], ['registrationCancellationLiabilities', 'eventSlug']] as const) {
      const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    for (const col of ['platformTransactions', 'registrationFinancialReconciliation', 'refundLedgerReconciliation', 'registrationRefunds', 'walletClawbacks', 'adminAuditLogs', 'organizerDailyStats']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
    for (const p of [`events/${slug}`, `organizerRevenueWallets/${OWNER}`, `users/${OWNER}`]) await db.doc(p).delete().catch(() => null)
    // Batch 7.1.1 — the per-test events (`${slug}-d`, `-o`, `-p`, `-q`, `-r-*`, …) and what cancelling them STAGED. Left
    // behind, their pending cancellation emails were delivered by the next suite's emulator-wide outbox drain.
    const lo = `${slug}-`, hi = `${slug}-`
    const { FieldPath } = await import('firebase-admin/firestore')
    for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
      ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['registrationFinancialReconciliation', 'eventSlug'],
      ['refundLedgerReconciliation', 'eventSlug'], ['organizerDailyStats', 'eventSlug'], ['registrationCancellationLiabilities', 'eventSlug'],
      ['notificationOutbox', 'audience.eventSlug']] as const) {
      const qs = await db.collection(col).where(f, '>=', lo).where(f, '<', hi).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    const own = await db.collection('notificationOutbox').where('audience.eventSlug', '==', slug).get().catch(() => null)
    for (const d of own?.docs ?? []) await d.ref.delete()
    for (const col of ['events', 'eventCancellationProtection', 'registrationCounters']) {
      const qs = await db.collection(col).where(FieldPath.documentId(), '>=', lo).where(FieldPath.documentId(), '<', hi).get().catch(() => null)
      for (const d of qs?.docs ?? []) await db.recursiveDelete(d.ref).catch(() => null)
    }
    await db.doc(`eventCancellationProtection/${slug}`).delete().catch(() => null)
    await db.recursiveDelete(db.doc(`users/${OWNER}`)).catch(() => null)                 // its eventDrafts subcollection
  }, T)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only: deep document reads asserted with toMatchObject
  type Liab = Record<string, any>
  // ═══ F-07 helpers ══════════════════════════════════════════════════════════════════════════════════════════════
  const NET = 47_230                                                  // organizer net for a ₹500.00 charge
  const DRAFT = `${slug}-draft`
  const guard = () => { if (!(process.env.GCLOUD_PROJECT ?? '').includes('private')) throw new Error('runs the global release job: private namespace only') }
  beforeAll(async () => {
    guard()
    await db.doc(`users/${OWNER}/eventDrafts/${DRAFT}`).set({ lifecycleStatus: 'published', status: 'published', eventDetails: { seo: { urlSlug: slug } } })
  }, T)
  async function makeEvent(s: string, o: { capacity?: number; manual?: boolean; free?: boolean; kind?: string } = {}) {
    const pass = o.free ? { ...PASS, type: 'free', price: 0 } : { ...PASS, ...(o.capacity ? { quantity: o.capacity } : {}) }
    await db.doc(`events/${s}`).set({
      uid: OWNER, draftId: `${s}-draft`, slug: s, status: 'published', lifecycleStatus: 'published', totalCapacity: o.capacity ?? 50,
      pricing: { eventType: o.free ? 'free' : 'paid', feeModel: 'organizer_absorbs', passes: [pass], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: `F-07 ${o.kind ?? 'general'} ${s}`, eventType: o.kind ?? 'general' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: s } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: o.manual ? 'manual' : 'auto' },
    })
    await db.doc(`users/${OWNER}/eventDrafts/${s}-draft`).set({ lifecycleStatus: 'published', status: 'published', eventDetails: { seo: { urlSlug: s } } })
    await db.doc(`registrationCounters/${s}`).set({ eventSlug: s, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
  }
  async function order(email: string, s = slug) {
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: s, passId: 'p1', attendee: { name: 'Attendee', email }, formResponses: {}, idempotencyKey: `f7ik${P}x${++n}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_f07i_${P}_${n}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    return { orderId, payId }
  }
  async function settled(email: string, s = slug) {
    const o = await order(email, s)
    const v = await json(await verify(new NextRequest('http://x/api/registrations/verify-payment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: o.orderId, razorpay_payment_id: o.payId, razorpay_signature: sign(o.orderId, o.payId) }),
    })))
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    return { ...o, regId: String(v.body.registrationId), slug: s }
  }
  const cancel = async (regId: string, reason: string | null = 'Attendee asked to cancel (F-07 test)') => {
    const { POST } = await import('@/app/api/organizer/registrations/[registrationId]/cancel/route')
    return json(await POST(new NextRequest(`http://x/api/organizer/registrations/${regId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer test' }, body: JSON.stringify(reason ? { reason } : {}) }), { params: Promise.resolve({ registrationId: regId }) }))
  }
  const cancelLegacy = async (regId: string, reason?: string) => {
    const { POST } = await import('@/app/api/organizer/registrations/cancel/route')
    return json(await POST(new NextRequest('http://x/api/organizer/registrations/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer test' }, body: JSON.stringify({ registrationId: regId, ...(reason ? { reason } : {}) }) })))
  }
  const bulkCancel = async (draftId: string, ids: string[], reason?: string) => {
    const { POST } = await import('@/app/api/organizer/events/[eventId]/registrations/bulk/route')
    return json(await POST(new NextRequest(`http://x/api/organizer/events/${draftId}/registrations/bulk`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer test' }, body: JSON.stringify({ action: 'cancel', registrationIds: ids, ...(reason ? { reason } : {}) }) }), { params: Promise.resolve({ eventId: draftId }) }))
  }
  const cancelEvent = async (draftId: string, reason = 'Venue unavailable — event cancelled (F-07 test)') => {
    const { POST } = await import('@/app/api/organizer/events/[eventId]/cancel/route')
    return json(await POST(new NextRequest(`http://x/api/organizer/events/${draftId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer test' }, body: JSON.stringify({ cancelReason: reason }) }), { params: Promise.resolve({ eventId: draftId }) }))
  }
  const liabilities = async (regId: string) => (await db.collection('registrationCancellationLiabilities').where('registrationId', '==', regId).get()).docs.map(d => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string }))
  const liabilityOf = async (regId: string) => (await db.doc(`registrationCancellationLiabilities/${regId}`).get()).data() as Liab | undefined
  const row = async (regId: string) => (await db.doc(`platformTransactions/ptx_${regId}`).get()).data() as Liab | undefined
  const regOf = async (regId: string) => (await db.doc(`registrations/${regId}`).get()).data() as Liab
  const wallet3 = async () => { const d = (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data() ?? {}; return { pending: (d.pendingPaise as number) ?? 0, available: (d.availablePaise as number) ?? 0, inTransit: (d.inTransitPaise as number) ?? 0 } }
  const clawbacksOf = async (regId: string) => (await db.collection('walletClawbacks').where('transactionId', '==', `ptx_${regId}`).get()).docs.map(d => d.data())
  const counterOf = async (s = slug) => { const c = (await db.doc(`registrationCounters/${s}`).get()).data() ?? {}; return { total: (c.totalCount as number) ?? 0, revenue: (c.revenuePaise as number) ?? 0, cancelled: (c.cancelledCount as number) ?? 0 } }
  const backdate = (regId: string) => db.doc(`platformTransactions/ptx_${regId}`).update({ paidAt: new Date(Date.now() - 3 * 86_400_000) })
  const runRelease = async () => { const { releaseEligibleFunds } = await import('@/lib/settlements/releaseFunds'); return releaseEligibleFunds({ limit: 200 }) }
  const releaseNow = async (regId: string) => { await backdate(regId); return runRelease() }
  const adminApi = async (method: 'GET' | 'POST', who: string, q: string, body?: Record<string, unknown>) => {
    const route = await import('@/app/api/admin/finance/cancellation-liabilities/route')
    const req = new NextRequest(`http://x/api/admin/finance/cancellation-liabilities${q}`, { method, headers: { 'Content-Type': 'application/json', authorization: who }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return json(method === 'GET' ? await route.GET(req) : await route.POST(req))
  }
  let reqSeq = 0
  const noRefund = (regId: string, reason = 'Organizer cancelled under the published no-refund terms; documented with the organizer.', who = 'Bearer super') =>
    adminApi('POST', who, '', { registrationId: regId, decision: 'no_refund', reason, confirm: true, requestId: `f07nr${P}x${++reqSeq}` })
  async function seedPayoutProfile() {
    const { Timestamp } = await import('firebase-admin/firestore')
    const ms = Date.parse('2026-09-01T10:00:00.000Z')
    await db.doc(`organizerPayoutProfiles/${OWNER}`).set({
      uid: OWNER, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
      upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: Timestamp.fromMillis(ms + 1000), verifiedBy: `f07-super-${P}`,
      verifiedVersion: ms, rejectionNote: null, createdAt: Timestamp.fromMillis(ms), updatedAt: Timestamp.fromMillis(ms + 1000),
    })
  }
  async function withdrawAll() {
    const amt = (await wallet3()).available
    const { POST } = await import('@/app/api/organizer/settlements/route')
    const w = await json(await POST(new NextRequest('http://x/api/organizer/settlements', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer test' }, body: JSON.stringify({ amountPaise: amt }) })))
    expect(w.status, JSON.stringify(w.body)).toBe(201)
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    const patch = (body: Record<string, unknown>, who: string) => PATCH(new NextRequest(`http://x/api/admin/settlements/${w.body.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', authorization: `Bearer ${who}` }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(w.body.id) }) } as never)
    expect((await patch({ action: 'approve', reason: 'checked for test' }, 'super')).status).toBe(200)
    expect((await patch({ action: 'paid', reason: 'bank transfer sent', utrNumber: `UTRF07I${P}${++reqSeq}`, confirmTransferCompleted: true }, 'super2')).status).toBe(200)
    return amt
  }
  /** The open liability with its settlement held, asserted. */
  async function expectHeldLiability(r: { regId: string; payId: string; orderId: string }, extra: Record<string, unknown> = {}) {
    const l = (await liabilityOf(r.regId))!
    expect(l).toMatchObject({ status: 'open', registrationId: r.regId, organizerUid: OWNER, settlementAtCancellation: 'held',
      payment: { paymentId: r.payId, orderId: r.orderId, currency: 'INR', chargedPaise: PRICE },
      amounts: { chargedPaise: PRICE, refundedAtCancellationPaise: 0, outstandingRefundPaise: PRICE, organizerNetPaise: NET, platformExposurePaise: 0 },
      outstandingRefundPaise: PRICE, refundedPaise: 0, ledger: { txId: `ptx_${r.regId}`, exists: true, netSettlementPaise: NET }, ...extra })
    const p = (await row(r.regId))!
    expect(p).toMatchObject({ status: 'completed', releaseStatus: 'held', cancellationHold: { liabilityId: r.regId } })
    return l
  }

  // ═══ A · before release ════════════════════════════════════════════════════════════════════════════════════════
  it('A · paid cancellation BEFORE release ⇒ one liability (charge ₹500, net ₹472.30) + settlement held; the release job does not release it', async () => {
    const r = await settled('f07-a@test.dev')
    const w0 = await wallet3()
    const c0 = await counterOf()
    expect((await cancel(r.regId)).status).toBe(200)
    const l = await expectHeldLiability(r, { cancellation: { source: 'organizer', actorUid: OWNER, actorRole: 'organizer', reason: 'Attendee asked to cancel (F-07 test)', registrationStatusBefore: 'confirmed', paymentStatusAtCancellation: 'paid' } })
    expect(l.fundsAtCancellation).toMatchObject({ netBucket: 'pending' })
    expect(await regOf(r.regId)).toMatchObject({ status: 'cancelled', paymentStatus: 'paid', cancellationLiabilityId: r.regId, cancellation: { reason: 'Attendee asked to cancel (F-07 test)', source: 'organizer', actorUid: OWNER } })
    expect(await counterOf()).toEqual({ total: c0.total - 1, revenue: c0.revenue - PRICE, cancelled: c0.cancelled + 1 })   // seat released (unchanged)
    expect(await wallet3()).toEqual(w0)
    expect((await releaseNow(r.regId)).releasedAmountPaise).toBe(0)
    expect(await row(r.regId)).toMatchObject({ releaseStatus: 'held' })
    expect(await wallet3()).toEqual(w0)                                             // still pending: never available
    const audit = (await db.collection(`registrations/${r.regId}/auditLog`).get()).docs.map(d => d.get('action'))
    expect(audit).toContain('cancelled')
  }, T)

  // ═══ B · after release ═════════════════════════════════════════════════════════════════════════════════════════
  it('B · paid cancellation AFTER release ⇒ liability with already_released evidence and ₹472.30 exposure; the released row is not rewritten; visible to a Super Admin', async () => {
    const r = await settled('f07-b@test.dev')
    await releaseNow(r.regId)
    const before = (await row(r.regId))!
    const w0 = await wallet3()
    expect((await cancel(r.regId)).status).toBe(200)
    const l = (await liabilityOf(r.regId))!
    expect(l).toMatchObject({ status: 'open', settlementAtCancellation: 'already_released', amounts: { platformExposurePaise: NET, organizerNetPaise: NET, outstandingRefundPaise: PRICE }, fundsAtCancellation: { netBucket: 'available' } })
    const after = (await row(r.regId))!
    expect(after).toMatchObject({ status: 'completed', releaseStatus: 'released' })
    expect(after.cancellationHold).toBeUndefined()
    expect(after.releasedAt).toEqual(before.releasedAt)
    expect(await wallet3()).toEqual(w0)                                             // no debit, no negative balance
    const list = await adminApi('GET', 'Bearer super', '?status=open&limit=200')
    expect(list.status).toBe(200)
    expect((list.body.items as Array<{ id: string }>).map(i => i.id)).toContain(r.regId)
    const one = await adminApi('GET', 'Bearer super', `?registrationId=${r.regId}`)
    expect(one.body).toMatchObject({ liability: { id: r.regId, settlementAtCancellation: 'already_released' }, registration: { status: 'cancelled', paymentStatus: 'paid' }, settlement: { releaseStatus: 'released' } })
  }, T)

  // ═══ C · after withdrawal ══════════════════════════════════════════════════════════════════════════════════════
  it('C · cancellation AFTER the organizer withdrew ⇒ the liability stays open and visible; a later Super Admin refund resolves it, the clawback recovers as before', async () => {
    await seedPayoutProfile()
    // F-09 — an OPEN already_released liability now reserves its net against payouts (lib/settlements/payoutExposure.ts).
    // The suite shares one organizer, so B's liability would hold back part of this test's "withdraw everything": earlier
    // tests' open liabilities are resolved (Super Admin, no-refund) first, so this one starts from a withdrawable balance.
    {
      const { resolveCancellationLiabilityNoRefund } = await import('@/lib/settlements/cancellationLiabilityReview')
      const open = await db.collection('registrationCancellationLiabilities').where('organizerUid', '==', OWNER).where('status', 'in', ['open', 'partially_refunded']).get()
      for (const d of open.docs.filter(x => x.get('settlementAtCancellation') === 'already_released')) {
        expect(await resolveCancellationLiabilityNoRefund({ registrationId: d.id, adminUid: `f07-super-${P}`, reason: 'F-09 test isolation: earlier test liability', requestId: `f09iso_${d.id}`.slice(0, 64) })).toMatchObject({ ok: true })
      }
    }
    const r = await settled('f07-c@test.dev')
    await releaseNow(r.regId)
    await withdrawAll()
    expect((await wallet3()).available).toBe(0)
    expect((await cancel(r.regId)).status).toBe(200)
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'open', settlementAtCancellation: 'already_released', amounts: { platformExposurePaise: NET } })
    expect((await wallet3()).available).toBe(0)                                     // never negative
    expect((await refund(r.regId)).status).toBe(200)                               // the EXISTING Super Admin refund
    // the webhook echo is the refund evidence
    const rid = (await regOf(r.regId)).refundId as string
    expect((await refundWebhook({ refundId: rid, payId: r.payId, orderId: r.orderId, amount: PRICE })).status).toBe(200)
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'resolved_refunded', refundedPaise: PRICE, outstandingRefundPaise: 0, resolution: { decision: 'refunded' } })
    expect(await clawbacksOf(r.regId)).toEqual([expect.objectContaining({ status: 'open', outstandingAmountPaise: NET })])
  }, T)

  // ═══ D · resale ═════════════════════════════════════════════════════════════════════════════════════════════════
  it('D · cancel then RESALE (capacity 1) ⇒ B settles normally; A’s ₹472.30 stays held; only one net is withdrawable for the one seat', async () => {
    const s = `${slug}-d`
    await makeEvent(s, { capacity: 1 })
    const a = await settled('f07-d1@test.dev', s)
    expect((await cancel(a.regId)).status).toBe(200)
    const b = await settled('f07-d2@test.dev', s)
    expect(await counterOf(s)).toMatchObject({ total: 1 })
    await backdate(a.regId); await backdate(b.regId)
    const owed = async () => (await db.collection('walletClawbacks').where('organizerUid', '==', OWNER).get()).docs.reduce((t, d) => t + ((d.get('outstandingAmountPaise') as number | undefined) ?? 0), 0)
    const w0 = await wallet3()
    const owed0 = await owed()
    await runRelease()
    expect(await row(a.regId)).toMatchObject({ releaseStatus: 'held', cancellationHold: { liabilityId: a.regId } })
    expect(await row(b.regId)).toMatchObject({ releaseStatus: 'released' })
    // B only: its net leaves pending, and goes to available or (existing clawback recovery) repays open debt — one net, never two
    const w1 = await wallet3()
    expect(w1.pending).toBe(w0.pending - NET)
    expect((w1.available - w0.available) + (owed0 - await owed())).toBe(NET)
    expect(await liabilityOf(a.regId)).toMatchObject({ status: 'open' })
    expect(await liabilityOf(b.regId)).toBeUndefined()
  }, T)

  // ═══ E · duplicates ═════════════════════════════════════════════════════════════════════════════════════════════
  it('E · duplicate cancellations (concurrent, sequential, every route) ⇒ exactly one liability and one hold', async () => {
    const r = await settled('f07-e@test.dev')
    const res = await Promise.all([cancel(r.regId), cancel(r.regId), cancelLegacy(r.regId), bulkCancel(DRAFT, [r.regId, r.regId])])
    expect(res.slice(0, 3).filter(x => x.status === 200)).toHaveLength(res[3].body.succeeded === 1 ? 0 : 1)
    expect((await cancel(r.regId)).status).toBe(409)
    expect(await liabilities(r.regId)).toHaveLength(1)
    const l = (await liabilityOf(r.regId))!
    expect((l.history as unknown[]).length).toBe(1)
    await expectHeldLiability(r)
  }, T)

  // ═══ F · race with the release ══════════════════════════════════════════════════════════════════════════════════
  it('F · cancellation racing the release ⇒ held (release refused) XOR released (liability records already_released) — never released with a hold claimed', async () => {
    const r = await settled('f07-f@test.dev')
    await backdate(r.regId)
    const [c] = await Promise.all([cancel(r.regId), runRelease()])
    expect(c.status).toBe(200)
    const p = (await row(r.regId))!
    const l = (await liabilityOf(r.regId))!
    if (p.releaseStatus === 'released') {
      expect(p.cancellationHold).toBeUndefined()
      expect(l.settlementAtCancellation).toBe('already_released')
    } else {
      expect(p).toMatchObject({ releaseStatus: 'held', cancellationHold: { liabilityId: r.regId } })
      expect(l.settlementAtCancellation).toBe('held')
    }
  }, T)

  // ═══ G · deferred credit ════════════════════════════════════════════════════════════════════════════════════════
  it('G · a deferred credit replayed AFTER cancellation ⇒ credited HELD (never withdrawable); the liability records the ledger row', async () => {
    const p = await paid('f07-g@test.dev', { pendingCredit: true })
    expect(await row(p.id)).toBeUndefined()
    expect((await cancel(p.id)).status).toBe(200)
    expect(await liabilityOf(p.id)).toMatchObject({ status: 'open', settlementAtCancellation: 'no_ledger_row', ledger: { exists: false } })
    const w0 = await wallet3()
    expect(await replay(p.id)).toMatchObject({ created: true, cancellationHeld: true })
    expect(await row(p.id)).toMatchObject({ status: 'completed', releaseStatus: 'held', cancellationHold: { liabilityId: p.id, why: 'open_liability' } })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending + NET })           // accounted in pending, not available
    expect(await liabilityOf(p.id)).toMatchObject({ ledger: { exists: true, releaseStatus: 'held', netSettlementPaise: NET }, amounts: { organizerNetPaise: NET } })
    expect((await releaseNow(p.id)).releasedAmountPaise).toBe(0)
    expect(await row(p.id)).toMatchObject({ releaseStatus: 'held' })
  }, T)

  // ═══ H · pending approval ═══════════════════════════════════════════════════════════════════════════════════════
  it('H · pending-approval PAID registration ⇒ REFUND_REQUIRED (unchanged); no liability', async () => {
    const s = `${slug}-h`
    await makeEvent(s, { manual: true })
    const r = await settled('f07-h@test.dev', s)
    const c = await cancel(r.regId)
    expect(c).toMatchObject({ status: 409, body: { code: 'REFUND_REQUIRED' } })
    expect(await regOf(r.regId)).toMatchObject({ status: 'pending', paymentStatus: 'paid' })
    expect(await liabilityOf(r.regId)).toBeUndefined()
    expect(await row(r.regId)).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: r.regId } })
  }, T)

  // ═══ I · free ═══════════════════════════════════════════════════════════════════════════════════════════════════
  it('I · FREE registration cancellation ⇒ unchanged: no liability, no ledger row', async () => {
    const s = `${slug}-i`
    await makeEvent(s, { free: true })
    const { POST: submit } = await import('@/app/api/registrations/submit/route')
    const sres = await json(await submit(new NextRequest('http://x/api/registrations/submit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.9.${P % 250}.1` },
      body: JSON.stringify({ slug: s, passId: 'p1', attendee: { name: 'Free Attendee', email: 'f07-i@test.dev' }, formResponses: {}, idempotencyKey: `f07i${P}AAAAAAAAAAAA`, termsAccepted: true }) })))
    expect(sres.status, JSON.stringify(sres.body)).toBe(200)
    const regId = String(sres.body.registrationId)
    expect((await cancel(regId)).status).toBe(200)
    expect(await regOf(regId)).toMatchObject({ status: 'cancelled', paymentStatus: 'not_required' })
    expect(await liabilityOf(regId)).toBeUndefined()
    expect(await row(regId)).toBeUndefined()
    expect(await counterOf(s)).toMatchObject({ total: 0, cancelled: 1 })
  }, T)

  // ═══ J · partial refund ═════════════════════════════════════════════════════════════════════════════════════════
  it('J · a PARTIAL refund ⇒ partially_refunded, outstanding ₹400 of ₹500; duplicate / repeated evidence never over-resolves', async () => {
    const r = await settled('f07-j@test.dev')
    expect((await cancel(r.regId)).status).toBe(200)
    const rid = `rfnd_f07_j_${P}`
    expect((await refundWebhook({ refundId: rid, payId: r.payId, orderId: r.orderId, amount: 10_000 })).status).toBe(200)
    expect((await refundWebhook({ refundId: rid, payId: r.payId, orderId: r.orderId, amount: 10_000 })).status).toBe(200)   // redelivery
    const l = (await liabilityOf(r.regId))!
    expect(l).toMatchObject({ status: 'partially_refunded', refundedPaise: 10_000, outstandingRefundPaise: PRICE - 10_000, refunds: { [rid]: { amountPaise: 10_000, source: 'gateway' } } })
    expect(l.resolution).toBeUndefined()
    const p = (await row(r.regId))!
    expect(p).toMatchObject({ releaseStatus: 'held', cancellationHold: { liabilityId: r.regId }, releaseHold: { reason: 'refund_review' } })   // both holds kept
    // a Super Admin reconcile changes nothing more
    expect((await adminApi('POST', 'Bearer super', '', { registrationId: r.regId, decision: 'reconcile_refunds' })).body).toMatchObject({ ok: true, status: 'partially_refunded', refundedPaise: 10_000, changed: false })
  }, T)

  // ═══ K · full refund ════════════════════════════════════════════════════════════════════════════════════════════
  it('K · a FULL refund ⇒ resolved_refunded only on the processed refund evidence (not on the request); the reversal moves the money', async () => {
    const r = await settled('f07-k@test.dev')
    expect((await cancel(r.regId)).status).toBe(200)
    // a refund REQUESTED but not processed (gateway pending) is not evidence
    h.refundStatus = 'pending'
    const req = await refund(r.regId)
    expect(req.status).toBeLessThan(500)
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'open', refundedPaise: 0 })
    expect((await adminApi('POST', 'Bearer super', '', { registrationId: r.regId, decision: 'reconcile_refunds' })).body).toMatchObject({ status: 'open', refundedPaise: 0 })
    const w0 = await wallet3()
    const rid = (await regOf(r.regId)).refundClaim?.refundId ?? (await regOf(r.regId)).refundId ?? `rfnd_f07_k_${P}`
    expect((await refundWebhook({ refundId: String(rid), payId: r.payId, orderId: r.orderId, amount: PRICE })).status).toBe(200)
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'resolved_refunded', refundedPaise: PRICE, outstandingRefundPaise: 0, resolution: { decision: 'refunded' } })
    const p = (await row(r.regId))!
    expect(p.status).toBe('refunded')
    expect(p.cancellationHold).toBeUndefined()
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET })
    expect(await regOf(r.regId)).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded' })
  }, T)

  // ═══ L / M · no-refund decision ═════════════════════════════════════════════════════════════════════════════════
  it('L/M · no-refund: Super Admin only, reason required, audited; organizer / legacy admin refused; the hold is lifted only then', async () => {
    const r = await settled('f07-l@test.dev')
    expect((await cancel(r.regId)).status).toBe(200)
    expect((await noRefund(r.regId, 'ok', 'Bearer test')).status).toBe(403)          // organizer token
    expect((await noRefund(r.regId, 'This is a long enough reason', 'Bearer admin')).status).toBe(403)
    expect((await adminApi('GET', 'Bearer test', '?status=open')).status).toBe(403)
    expect((await noRefund(r.regId, 'no')).status).toBe(400)                         // reason too short
    expect((await adminApi('POST', 'Bearer super', '', { registrationId: r.regId, decision: 'no_refund', reason: 'A documented reason here', requestId: `f07nr${P}x0000` })).status).toBe(400)   // no confirm
    await expectHeldLiability(r)
    const res = await noRefund(r.regId)
    expect(res.body).toMatchObject({ ok: true, duplicate: false, status: 'resolved_no_refund', releaseStatusAfter: 'pending' })
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'resolved_no_refund', resolution: { decision: 'no_refund', by: `f07-super-${P}`, role: 'super_admin', reason: expect.stringContaining('no-refund terms'), waivedOutstandingPaise: PRICE } })
    const p = (await row(r.regId))!
    expect(p.releaseStatus).toBe('pending')
    expect(p.cancellationHold).toBeUndefined()
    expect(p.cancellationHoldHistory).toEqual([expect.objectContaining({ outcome: 'resolved_no_refund' })])
    const audit = (await db.collection('adminAuditLogs').where('entityId', '==', r.regId).get()).docs.map(d => d.data())
    expect(audit).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'registration.cancellation_liability_resolved', actorRole: 'super_admin', reason: expect.stringContaining('no-refund terms') })]))
    expect((await noRefund(r.regId)).body).toMatchObject({ code: 'ALREADY_RESOLVED' })
    const w0 = await wallet3()
    await releaseNow(r.regId)                                                       // the decided net now releases normally
    expect(await row(r.regId)).toMatchObject({ releaseStatus: 'released' })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET, available: w0.available + NET })
  }, T)

  it('L2 · no-refund keeps every OTHER hold: a row also under approval / refund review stays held', async () => {
    const r = await settled('f07-l2@test.dev')
    expect((await cancel(r.regId)).status).toBe(200)
    await db.doc(`platformTransactions/ptx_${r.regId}`).update({ integrityHold: { reason: 'registration_missing', detectedAt: new Date(), detectedBy: 'release' } })
    expect((await noRefund(r.regId)).body).toMatchObject({ ok: true, releaseStatusAfter: 'held' })
    const p = (await row(r.regId))!
    expect(p).toMatchObject({ releaseStatus: 'held', integrityHold: { reason: 'registration_missing' } })
    expect(p.cancellationHold).toBeUndefined()
  }, T)

  // ═══ O / P / Q · event cancellation ═════════════════════════════════════════════════════════════════════════════
  it('O · EVENT cancellation with several paid registrations ⇒ one liability each (held / already released recorded), free untouched, no refunds initiated', async () => {
    const s = `${slug}-o`
    await makeEvent(s, { kind: 'conference' })
    const a = await settled('f07-o1@test.dev', s)
    const b = await settled('f07-o2@test.dev', s)
    const c = await settled('f07-o3@test.dev', s)
    await releaseNow(c.regId)                                                       // c was already released
    const refundsBefore = h.refundCalls
    const res = await cancelEvent(`${s}-draft`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect((await db.doc(`events/${s}`).get()).get('lifecycleStatus')).toBe('cancelled')
    expect(await db.doc(`eventCancellationProtection/${s}`).get().then(d => d.data())).toMatchObject({ status: 'completed', organizerUid: OWNER })
    for (const x of [a, b]) {
      expect(await liabilityOf(x.regId)).toMatchObject({ status: 'open', settlementAtCancellation: 'held', cancellation: { source: 'event_cancellation', reason: expect.stringContaining('Venue unavailable') } })
      expect(await row(x.regId)).toMatchObject({ releaseStatus: 'held', cancellationHold: { liabilityId: x.regId, source: 'event_cancellation' } })
      expect(await regOf(x.regId)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })   // the registration itself is not rewritten
    }
    expect(await liabilityOf(c.regId)).toMatchObject({ status: 'open', settlementAtCancellation: 'already_released', amounts: { platformExposurePaise: NET } })
    expect(h.refundCalls).toBe(refundsBefore)                                       // never a mass refund
    await backdate(a.regId)
    expect((await runRelease()).releasedAmountPaise).toBe(0)
  }, T)

  it('P · event protection is RETRYABLE and idempotent: an interrupted pass resumes from its cursor (cron) without a second liability', async () => {
    const s = `${slug}-p`
    await makeEvent(s)
    const regs = [await settled('f07-p1@test.dev', s), await settled('f07-p2@test.dev', s), await settled('f07-p3@test.dev', s)]
    // the event becomes cancelled WITHOUT the route's pass (e.g. a review closure): only the cron will protect it
    const { FieldValue } = await import('firebase-admin/firestore')
    await db.doc(`events/${s}`).update({ lifecycleStatus: 'cancelled', cancelledAt: FieldValue.serverTimestamp(), cancelReason: 'closed during review (F-07 test)', cancelledBy: OWNER })
    await backdate(regs[0].regId)
    expect((await runRelease()).releasedAmountPaise).toBe(0)                        // refused: protection not completed
    expect(await row(regs[0].regId)).toMatchObject({ releaseStatus: 'pending' })
    const mod = await import('@/lib/registrations/eventCancellationProtection')
    expect(await mod.ensureEventCancellationProtection(s)).toBe('running')
    await db.doc(`eventCancellationProtection/${s}`).update({ cursor: regs.map(r => r.regId).sort()[0] })   // as if interrupted after the first
    // the first one was already protected before the interruption
    await mod.protectRegistrationForEventCancellation(regs.map(r => r.regId).sort()[0], { eventSlug: s, organizerUid: OWNER, actorUid: OWNER, reason: 'x' })
    const drained = await mod.drainEventCancellationProtections({ budgetMs: 20_000 })
    expect(drained.completed).toBeGreaterThanOrEqual(1)
    expect(await mod.drainEventCancellationProtections({ budgetMs: 20_000 })).toMatchObject({ discovered: 0 })   // nothing left to start
    for (const r of regs) {
      expect(await liabilities(r.regId)).toHaveLength(1)
      expect(await row(r.regId)).toMatchObject({ releaseStatus: 'held', cancellationHold: { liabilityId: r.regId } })
    }
    expect(await mod.protectCancelledEvent(s)).toMatchObject({ status: 'completed' })   // a re-run changes nothing
    for (const r of regs) expect(((await liabilityOf(r.regId))!.history as unknown[]).length).toBeLessThanOrEqual(2)
  }, T)

  it('Q · event cancellation racing the release ⇒ each row held XOR recorded already_released; never released after the event cancelled', async () => {
    const s = `${slug}-q`
    await makeEvent(s)
    const r = await settled('f07-q@test.dev', s)
    await backdate(r.regId)
    const [ev, rel] = await Promise.all([cancelEvent(`${s}-draft`), runRelease()])
    expect(ev.status).toBe(200)
    void rel
    const p = (await row(r.regId))!
    const l = (await liabilityOf(r.regId))!
    if (p.releaseStatus === 'released') expect(l.settlementAtCancellation).toBe('already_released')
    else expect(p).toMatchObject({ releaseStatus: 'held', cancellationHold: { liabilityId: r.regId } })
  }, T)

  // ═══ R · resources and event types ═════════════════════════════════════════════════════════════════════════════
  it('R · sessions released, team entry = one liability, service allowances untouched, across event types; bulk + legacy routes protected and audited with the reason', async () => {
    const kinds = ['conference', 'workshop', 'sports', 'general'] as const
    for (const kind of kinds) {
      const s = `${slug}-r-${kind}`
      await makeEvent(s, { kind })
      const r = await settled(`f07-r-${kind}@test.dev`, s)
      if (kind === 'conference') {
        await db.doc(`eventSessions/${s}-s1`).set({ eventSlug: s, title: 'Keynote', capacity: 10, registeredCount: 1, status: 'published' })
        await db.doc(`registrations/${r.regId}`).update({ selectedSessions: [`${s}-s1`] })
      }
      if (kind === 'sports') await db.doc(`registrations/${r.regId}`).update({ registrationType: 'team', team: { name: 'Team F07', members: [{ name: 'A' }, { name: 'B' }], size: 2 } })
      if (kind === 'workshop') await db.doc(`eventServiceAllowances/${s}`).set({ eventSlug: s, whatsapp: { purchased: 100, consumed: 3 } })
      const viaBulk = kind === 'workshop', viaLegacy = kind === 'general'
      const res = viaBulk ? await bulkCancel(`${s}-draft`, [r.regId], 'Bulk: workshop rescheduled') : viaLegacy ? await cancelLegacy(r.regId, 'Legacy route reason') : await cancel(r.regId)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      if (viaBulk) expect(res.body.succeeded).toBe(1)
      const l = await expectHeldLiability({ ...r })
      expect(l.cancellation.source).toBe(viaBulk ? 'organizer_bulk' : viaLegacy ? 'organizer_legacy' : 'organizer')
      if (viaBulk) expect((await regOf(r.regId)).cancellation.reason).toBe('Bulk: workshop rescheduled')
      if (viaLegacy) {
        expect((await regOf(r.regId)).cancellation.reason).toBe('Legacy route reason')
        await new Promise(res2 => setTimeout(res2, 300))                            // the route's audit write is not awaited
        expect((await db.collection(`registrations/${r.regId}/auditLog`).get()).docs.map(d => d.get('action'))).toContain('cancelled')
      }
      if (kind === 'conference') {
        expect((await db.doc(`eventSessions/${s}-s1`).get()).get('registeredCount')).toBe(0)
        expect(await regOf(r.regId)).toMatchObject({ selectedSessions: [], releasedSessions: [`${s}-s1`] })
      }
      if (kind === 'sports') expect(await liabilities(r.regId)).toHaveLength(1)
      if (kind === 'workshop') expect((await db.doc(`eventServiceAllowances/${s}`).get()).data()).toMatchObject({ whatsapp: { purchased: 100, consumed: 3 } })
      expect(await counterOf(s)).toMatchObject({ total: 0, cancelled: 1 })
    }
  }, T)

  it('R2 · restore of a cancelled paid registration (unchanged) keeps its liability open until a Super Admin decides', async () => {
    const r = await settled('f07-r2@test.dev')
    expect((await cancel(r.regId)).status).toBe(200)
    const { POST } = await import('@/app/api/organizer/registrations/[registrationId]/restore/route')
    const res = await json(await POST(new NextRequest(`http://x/api/organizer/registrations/${r.regId}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer test' }, body: '{}' }), { params: Promise.resolve({ registrationId: r.regId }) }))
    expect(res.status).toBe(200)
    expect(await regOf(r.regId)).toMatchObject({ status: 'confirmed' })
    await expectHeldLiability(r)
    // cancelled AGAIN after a resolution reopens the SAME liability (never a second one)
    expect((await noRefund(r.regId, 'Registration restored by the organizer; nothing is owed.')).body).toMatchObject({ ok: true })
    expect((await cancel(r.regId)).status).toBe(200)
    expect(await liabilities(r.regId)).toHaveLength(1)
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'open', resolutionHistory: [expect.objectContaining({ decision: 'no_refund', closedStatus: 'resolved_no_refund' })] })
  }, T)
})
