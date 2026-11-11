// F-07 · M1 / M2 / M3 — the evidence rules of cancellation-liability resolution, on REAL Firestore (emulator) through the
// REAL routes: a Super Admin no-refund decision is refused while ANY refund of the payment is unresolved (created at the
// gateway, recorded but neither processed nor failed, a pending manual refund); a refund that becomes authoritative
// AFTER a resolution is recorded as post-resolution evidence (never reopening it, never changing the decision); and the
// read-only historical exposure report classifies pre-F-07 cancelled paid registrations without writing anything.
// Same harness as the F-07 suite (stubbed Razorpay SDK — no money moves). PRIVATE emulator namespace only.

/* eslint-disable @typescript-eslint/no-unused-vars -- the shared F-07 harness: not every helper is used by this suite */
import crypto from 'crypto'
import { appendFileSync } from 'fs'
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

describeEmu('F-07 · M1/M2/M3 · resolution evidence and the historical exposure report', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let refundRoute: (r: NextRequest, c: never) => Promise<Response>
  let realCredit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  const slug = `f07c-${P}`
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

  const OUT = process.env.F07C_OUT ?? ''
  const rec = (tag: string, v: unknown) => { if (OUT) appendFileSync(OUT, `${tag} ${JSON.stringify(v)}
`) }
  // ═══ F-07 M1 / M2 / M3 helpers ═════════════════════════════════════════════════════════════════════════════════
  const gatewayEvent = (event: 'refund.created' | 'refund.failed', o: { orderId: string; payId: string }, refundId: string, amount = PRICE) => {
    const status = event === 'refund.created' ? 'pending' : 'failed'
    const body = JSON.stringify({ event, payload: {
      refund: { entity: { id: refundId, entity: 'refund', amount, currency: 'INR', payment_id: o.payId, notes: {}, status } },
      payment: { entity: { id: o.payId, entity: 'payment', amount: PRICE, currency: 'INR', status: 'captured', order_id: o.orderId } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })).then(r => r.status)
  }
  const auditsOf = async (regId: string, action: string) => (await db.collection('adminAuditLogs').where('entityId', '==', regId).get()).docs.map(d => d.data()).filter(a => a.action === action)
  const cancelledLiability = async (email: string) => { const r = await settled(email); expect((await cancel(r.regId)).status).toBe(200); return r }
  const pick = (l: Liab | undefined) => ({ status: l?.status, resolution: l?.resolution, refunds: l?.refunds, refundedPaise: l?.refundedPaise, outstandingRefundPaise: l?.outstandingRefundPaise })

  // ═══ M1 · no-refund refused while any refund is unresolved ═════════════════════════════════════════════════════
  it('M1-1 · refund.created PENDING at the gateway ⇒ no-refund refused (REFUND_UNRESOLVED, names the refund); nothing changes', async () => {
    const r = await cancelledLiability('f07c-1@test.dev')
    const rid = `rfnd_f07c_1_${P}`
    expect(await gatewayEvent('refund.created', r, rid)).toBe(200)
    const before = await liabilityOf(r.regId)
    const res = await noRefund(r.regId)
    expect(res).toMatchObject({ status: 409, body: { code: 'REFUND_UNRESOLVED', unresolved: [expect.objectContaining({ ref: rid, source: 'gateway_refund_created' })] } })
    expect(await liabilityOf(r.regId)).toEqual(before)
    expect(await row(r.regId)).toMatchObject({ releaseStatus: 'held', cancellationHold: { liabilityId: r.regId }, releaseHold: { refundIds: [rid] } })
    expect(await auditsOf(r.regId, 'registration.cancellation_liability_resolved')).toHaveLength(0)
  }, T)

  it('M1-2 · refund.created then an AUTHORITATIVE refund.failed ⇒ no-refund allowed; the S-02c hold is kept (row stays held for its own lift)', async () => {
    const r = await cancelledLiability('f07c-2@test.dev')
    const rid = `rfnd_f07c_2_${P}`
    await gatewayEvent('refund.created', r, rid)
    expect(await gatewayEvent('refund.failed', r, rid)).toBe(200)
    const res = await noRefund(r.regId)
    expect(res.body).toMatchObject({ ok: true, status: 'resolved_no_refund', releaseStatusAfter: 'held' })
    const p = (await row(r.regId))!
    expect(p.cancellationHold).toBeUndefined()
    expect(p).toMatchObject({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', refundIds: [rid] } })
    // a NEW refund attempt after that failure is unresolved again — on another liability, the same rule
    const q = await cancelledLiability('f07c-2b@test.dev')
    await gatewayEvent('refund.created', q, `rfnd_f07c_2b1_${P}`)
    await gatewayEvent('refund.failed', q, `rfnd_f07c_2b1_${P}`)
    await gatewayEvent('refund.created', q, `rfnd_f07c_2b2_${P}`)
    expect((await noRefund(q.regId)).body).toMatchObject({ code: 'REFUND_UNRESOLVED', unresolved: [expect.objectContaining({ ref: `rfnd_f07c_2b2_${P}` })] })
  }, T)

  it('M1-3 · a PENDING manual refund ⇒ no-refund refused; once it is cancelled the decision is allowed', async () => {
    const r = await cancelledLiability('f07c-3@test.dev')
    const mref = db.collection('manualRegistrationRefunds').doc(`mrr_${r.regId}_f07c`)
    await mref.set({ id: mref.id, registrationId: r.regId, organizerUid: OWNER, eventSlug: slug, orderId: r.orderId, paymentId: r.payId, amountPaise: 5_000, chargedPaise: PRICE, currency: 'INR', status: 'pending' })
    expect((await noRefund(r.regId)).body).toMatchObject({ code: 'REFUND_UNRESOLVED', unresolved: [expect.objectContaining({ ref: mref.id, source: 'manual_refund', state: 'pending' })] })
    await mref.update({ status: 'cancelled' })
    expect((await noRefund(r.regId)).body).toMatchObject({ ok: true, status: 'resolved_no_refund' })
  }, T)

  it('M1-4 · a PARTIAL refund in flight (created, or a record neither processed nor failed) ⇒ refused; a processed partial is accounted and the rest may be waived', async () => {
    const r = await cancelledLiability('f07c-4@test.dev')
    const part = `rfnd_f07c_4_${P}`
    await gatewayEvent('refund.created', r, part, 10_000)
    expect((await noRefund(r.regId)).body).toMatchObject({ code: 'REFUND_UNRESOLVED' })
    // a refund record recorded but neither processed nor failed (an in-app refund not yet confirmed)
    const q = await cancelledLiability('f07c-4b@test.dev')
    await db.doc(`registrationRefunds/rfnd_f07c_4b_${P}`).set({ id: `rfnd_f07c_4b_${P}`, gatewayPaymentId: q.payId, registrationId: q.regId, amountPaise: 10_000, status: 'recorded', eventSlug: slug, organizerUid: OWNER })
    expect((await noRefund(q.regId)).body).toMatchObject({ code: 'REFUND_UNRESOLVED', unresolved: [expect.objectContaining({ source: 'registration_refund_record', state: 'recorded' })] })
    // the partial then processes: accounted (₹100), the remaining ₹400 may be waived
    expect((await refundWebhook({ refundId: part, payId: r.payId, orderId: r.orderId, amount: 10_000 })).status).toBe(200)
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'partially_refunded', refundedPaise: 10_000 })
    expect((await noRefund(r.regId)).body).toMatchObject({ ok: true })
    expect(await liabilityOf(r.regId)).toMatchObject({ status: 'resolved_no_refund', refundedPaise: 10_000, resolution: { waivedOutstandingPaise: PRICE - 10_000 } })
  }, T)

  // ═══ M2 · refunds after a resolution ═══════════════════════════════════════════════════════════════════════════
  it('M2-5/7/9/10 · FULL refund after resolved_no_refund ⇒ postResolutionRefunds (₹500), decision + audit unchanged, duplicate delivery adds nothing, ONE reversal', async () => {
    const r = await cancelledLiability('f07c-5@test.dev')
    expect((await noRefund(r.regId)).body).toMatchObject({ ok: true })
    const decided = pick(await liabilityOf(r.regId))
    const resolvedAudits = await auditsOf(r.regId, 'registration.cancellation_liability_resolved')
    const w0 = await wallet3()
    const rid = `rfnd_f07c_5_${P}`
    expect((await refundWebhook({ refundId: rid, payId: r.payId, orderId: r.orderId, amount: PRICE })).status).toBe(200)
    const l = (await liabilityOf(r.regId))!
    expect(pick(l)).toEqual(decided)                                                // status, decision, refunds, waived: untouched
    expect(l.postResolutionRefunds).toEqual({ [rid]: expect.objectContaining({ amountPaise: PRICE, currency: 'INR', paymentId: r.payId, evidenceSource: 'gateway', liabilityStatusAtRecord: 'resolved_no_refund' }) })
    expect(l.postResolutionRefundedPaise).toBe(PRICE)
    expect(await auditsOf(r.regId, 'registration.cancellation_liability_resolved')).toEqual(resolvedAudits)
    const rec = await auditsOf(r.regId, 'registration.cancellation_liability_reconciled')
    expect(rec).toEqual([expect.objectContaining({ actorRole: 'system', metadata: expect.objectContaining({ postResolution: true, resolutionDecision: 'no_refund', waivedOutstandingPaise: PRICE }) })])
    // the money: reversed exactly once (from pending), no clawback
    expect(await row(r.regId)).toMatchObject({ status: 'refunded' })
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET })
    // duplicate delivery + an explicit reconcile: nothing more
    const historyLen = (l.history as unknown[]).length
    expect((await refundWebhook({ refundId: rid, payId: r.payId, orderId: r.orderId, amount: PRICE })).status).toBe(200)
    expect((await adminApi('POST', 'Bearer super', '', { registrationId: r.regId, decision: 'reconcile_refunds' })).body).toMatchObject({ ok: true, changed: false })
    const l2 = (await liabilityOf(r.regId))!
    expect(Object.keys(l2.postResolutionRefunds)).toEqual([rid])
    expect(l2.postResolutionRefundedPaise).toBe(PRICE)
    expect((l2.history as unknown[]).length).toBe(historyLen)
    expect(await auditsOf(r.regId, 'registration.cancellation_liability_reconciled')).toHaveLength(1)
    expect(await wallet3()).toEqual({ ...w0, pending: w0.pending - NET })
    expect((await db.collection('registrationRefunds').where('gatewayPaymentId', '==', r.payId).get()).size).toBe(1)
    expect(await clawbacksOf(r.regId)).toEqual([])
  }, T)

  it('M2-6 · PARTIAL refunds after the resolution are recorded accurately (₹100, then ₹150 more)', async () => {
    const r = await cancelledLiability('f07c-6@test.dev')
    expect((await noRefund(r.regId)).body).toMatchObject({ ok: true })
    const a = `rfnd_f07c_6a_${P}`, b = `rfnd_f07c_6b_${P}`
    await refundWebhook({ refundId: a, payId: r.payId, orderId: r.orderId, amount: 10_000 })
    await refundWebhook({ refundId: b, payId: r.payId, orderId: r.orderId, amount: 15_000 })
    const l = (await liabilityOf(r.regId))!
    expect(l.status).toBe('resolved_no_refund')
    expect(l.resolution).toMatchObject({ waivedOutstandingPaise: PRICE })
    expect(l.postResolutionRefunds).toEqual({ [a]: expect.objectContaining({ amountPaise: 10_000 }), [b]: expect.objectContaining({ amountPaise: 15_000 }) })
    expect(l.postResolutionRefundedPaise).toBe(25_000)
  }, T)

  // ═══ M1 + M2 · concurrency ═════════════════════════════════════════════════════════════════════════════════════
  it('C-8 · no-refund racing refund.processed / refund.created, and refund.processed racing reconcile ⇒ consistent evidence, never contradictory or duplicated', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await cancelledLiability(`f07c-8-${i}@test.dev`)
      const rid = `rfnd_f07c_8_${i}_${P}`
      const [nr] = await Promise.all([noRefund(r.regId), refundWebhook({ refundId: rid, payId: r.payId, orderId: r.orderId, amount: PRICE })])
      await adminApi('POST', 'Bearer super', '', { registrationId: r.regId, decision: 'reconcile_refunds' })
      const l = (await liabilityOf(r.regId))!
      rec(`C8.race${i}`, { noRefund: [nr.status, nr.body.code ?? null], status: l.status, refundedPaise: l.refundedPaise, post: l.postResolutionRefundedPaise ?? 0 })
      // the refund is counted exactly once, in exactly one place
      expect((l.refundedPaise ?? 0) + (l.postResolutionRefundedPaise ?? 0)).toBe(PRICE)
      if (l.status === 'resolved_refunded') expect(l.postResolutionRefunds).toBeUndefined()
      else expect(l).toMatchObject({ status: 'resolved_no_refund', postResolutionRefunds: { [rid]: expect.objectContaining({ amountPaise: PRICE }) } })
      expect(await row(r.regId)).toMatchObject({ status: 'refunded' })
    }
    // no-refund racing refund.created: either refused (REFUND_UNRESOLVED) or committed first — and then the S-02c hold still guards the row
    const c = await cancelledLiability('f07c-8c@test.dev')
    const crid = `rfnd_f07c_8c_${P}`
    const [nr2, cr] = await Promise.all([noRefund(c.regId), gatewayEvent('refund.created', c, crid)])
    expect(cr).toBe(200)
    rec('C8.raceCreated', { noRefund: [nr2.status, nr2.body.code ?? null] })
    expect([200, 409]).toContain(nr2.status)
    if (nr2.status === 409) expect(nr2.body.code).toBe('REFUND_UNRESOLVED')
    expect(await row(c.regId)).toMatchObject({ releaseStatus: 'held', releaseHold: { refundIds: [crid] } })
    // refund.processed racing an explicit reconcile on an OPEN liability: one resolution, one audit row of it
    const d = await cancelledLiability('f07c-8d@test.dev')
    const drid = `rfnd_f07c_8d_${P}`
    await Promise.all([refundWebhook({ refundId: drid, payId: d.payId, orderId: d.orderId, amount: PRICE }), adminApi('POST', 'Bearer super', '', { registrationId: d.regId, decision: 'reconcile_refunds' })])
    await adminApi('POST', 'Bearer super', '', { registrationId: d.regId, decision: 'reconcile_refunds' })
    expect(await liabilityOf(d.regId)).toMatchObject({ status: 'resolved_refunded', refundedPaise: PRICE })
    expect((await auditsOf(d.regId, 'registration.cancellation_liability_reconciled')).filter(a => (a.after as { status?: string })?.status === 'resolved_refunded')).toHaveLength(1)
  }, T)

  // ═══ audit gap · a system partial reconciliation is audited ═══════════════════════════════════════════════════
  it('AUD · a system PARTIAL reconciliation now writes its financial audit row (actor system, amounts)', async () => {
    const r = await cancelledLiability('f07c-a@test.dev')
    await refundWebhook({ refundId: `rfnd_f07c_a_${P}`, payId: r.payId, orderId: r.orderId, amount: 10_000 })
    expect(await auditsOf(r.regId, 'registration.cancellation_liability_reconciled')).toEqual([expect.objectContaining({
      actorRole: 'system', adminUid: 'system:razorpay_webhook', before: { status: 'open', refundedPaise: 0 }, after: { status: 'partially_refunded', refundedPaise: 10_000 } })])
  }, T)

  // ═══ M3 · the read-only historical report ══════════════════════════════════════════════════════════════════════
  it('M3-12 · the historical exposure report classifies every fixture state and writes NOTHING', async () => {
    const { FieldValue, Timestamp } = await import('firebase-admin/firestore')
    const pre = `${slug}-hist`
    await makeEvent(pre)
    const legacy = async (email: string) => { const x = await settled(email, pre); await db.doc(`registrations/${x.regId}`).update({ status: 'cancelled' }); return x }   // cancelled BEFORE F-07
    const rel = await legacy('f07c-h-rel@test.dev')
    const wd = await legacy('f07c-h-wd@test.dev')
    const open = await legacy('f07c-h-open@test.dev')
    const other = await legacy('f07c-h-other@test.dev')
    const rev = await legacy('f07c-h-rev@test.dev')
    await releaseNow(wd.regId)
    await db.collection('settlementRequests').doc(`f07c_payout_${P}`).set({ organizerUid: OWNER, status: 'paid', amountPaise: NET, paidAt: Timestamp.fromMillis(Date.now() + 1_000) })
    await new Promise(res => setTimeout(res, 1_200))
    await releaseNow(rel.regId)                                                     // released AFTER the payout: not withdrawn
    await db.doc(`platformTransactions/ptx_${other.regId}`).update({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', refundIds: ['x'] } })
    await db.doc(`platformTransactions/ptx_${rev.regId}`).update({ status: 'refunded' })
    const p = await paid('f07c-h-noledger@test.dev', { pendingCredit: true })
    await db.doc(`registrations/${p.id}`).update({ status: 'cancelled', eventSlug: pre })
    const covered = await settled('f07c-h-covered@test.dev', pre); await cancel(covered.regId)                // F-07 liability
    const free = await settled('f07c-h-refunded@test.dev', pre); await db.doc(`registrations/${free.regId}`).update({ status: 'cancelled', paymentStatus: 'refunded' })
    const evSlug = `${slug}-histev`
    await makeEvent(evSlug)
    const ev1 = await settled('f07c-h-ev@test.dev', evSlug)
    await releaseNow(ev1.regId)
    await db.doc(`events/${evSlug}`).update({ lifecycleStatus: 'cancelled', cancelledAt: FieldValue.serverTimestamp() })
    // snapshot every document the report could touch
    const snapshot = async () => {
      const cols = ['registrations', 'platformTransactions', 'registrationCancellationLiabilities', 'organizerRevenueWallets', 'events', 'settlementRequests', 'eventCancellationProtection']
      const out: Record<string, string> = {}
      for (const c of cols) for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = JSON.stringify(d.data())
      return out
    }
    const before = await snapshot()
    const { buildCancellationExposureReport } = await import('@/lib/settlements/cancellationExposureReport')
    const report = await buildCancellationExposureReport({ organizerUid: OWNER, eventSlugPrefix: `${slug}-hist` })
    expect(await snapshot()).toEqual(before)                                        // READ-ONLY: nothing written
    rec('M3.report', { totals: report.totals, findings: report.findings.map(f => [f.registrationId, f.source, f.category, f.ledger?.releaseStatus ?? null, f.holds, f.payoutsAfterRelease]) })
    const cat = Object.fromEntries(report.findings.map(f => [f.registrationId, `${f.source}:${f.category}`]))
    expect(cat[open.regId]).toBe('registration_cancelled:unreleased_releasable')
    expect(cat[other.regId]).toBe('registration_cancelled:unreleased_held_other')
    expect(cat[rel.regId]).toBe('registration_cancelled:released')
    expect(cat[wd.regId]).toBe('registration_cancelled:possibly_withdrawn')
    expect(cat[rev.regId]).toBe('registration_cancelled:ledger_reversed')
    expect(cat[p.id]).toBe('registration_cancelled:no_ledger_row')
    expect(cat[ev1.regId]).toBe('event_cancelled:released')
    expect(cat[covered.regId]).toBeUndefined()
    expect(cat[free.regId]).toBeUndefined()
    const f = report.findings.find(x => x.registrationId === wd.regId)!
    expect(f).toMatchObject({ eventSlug: pre, organizerUid: OWNER, paymentId: wd.payId, orderId: wd.orderId, chargedPaise: PRICE, paymentStatus: 'paid',
      ledger: { txId: `ptx_${wd.regId}`, status: 'completed', releaseStatus: 'released', netSettlementPaise: NET }, payoutsAfterRelease: [`f07c_payout_${P}`] })
    expect(report.totals.unreleased_releasable).toEqual({ count: 1, chargedPaise: PRICE, netSettlementPaise: NET })
  }, T)
})
