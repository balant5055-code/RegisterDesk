// RD-E360-P5 · "New registrations" restricted — the whole payment lifecycle, through the REAL routes on REAL Firestore
// (private emulator namespace; the capture sweep reads the whole window). The registration gate is NOT stubbed: the
// restriction is read from eventAdminControls exactly as in production. Razorpay is in memory: no network, no money.
//
// A payment that reaches a restricted event is parked for Super Admin review — never refunded, never registered, never
// released by allowing registrations again — and everything already settled is untouched.

import crypto from 'crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `rp-owner-${P}`, SUPER = `rp-super-${P}`
const KEY_SECRET = 'rp_key_secret', WHSEC = 'rp_webhook_secret'
const PRICE = 50_000

const h = vi.hoisted(() => ({ refundStatus: 'processed', seq: 0, who: '', orders: 0, refunds: [] as string[], payments: new Map<string, Array<Record<string, unknown>>>() }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_rp', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { h.orders++; return { id: `order_rp_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' } },
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => { for (const l of h.payments.values()) { const p = l.find(x => x.id === id); if (p) return p } throw new Error('payment not found') },
      fetchMultipleRefund: async (id: string) => ({ items: h.refunds.filter(r => r === id).map(r => ({ id: `rfnd_${r}`, amount: PRICE, status: 'processed' })) }),
      refund: async (id: string, o: { amount: number }) => { h.refunds.push(id); return { id: `rfnd_${id}`, amount: o.amount, status: h.refundStatus } },
    },
  },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.who === SUPER ? SUPER : null), resolveSuperAdminUid: async () => (h.who === SUPER ? SUPER : null), legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: OWNER, callerUid: OWNER, isOwner: true }),
}))
vi.mock('@/lib/platform/pricing/resolver', async orig => ({ ...(await orig<typeof import('@/lib/platform/pricing/resolver')>()), resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }) }))
vi.mock('@/lib/billing/feeEngine', async orig => ({ ...(await orig<typeof import('@/lib/billing/feeEngine')>()), getFeePlanForOrganizer: async () => ({ planTier: 'starter', feeConfigId: 'plan:starter' }) }))
vi.mock('@/lib/fees/resolveFeeConfig', async orig => ({
  ...(await orig<typeof import('@/lib/fees/resolveFeeConfig')>()),
  resolveFeeConfig: async () => ({ platformFeePercentBps: 200, platformFeeFixedPaise: 500, platformFeeMinPaise: 500, platformFeeMaxPaise: 0, gatewayFeePercentBps: 200, gatewayFeeFixedPaise: 0, gstRatePercent: 18 }),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined, sendConfirmationEmailOutcome: async () => ({ kind: 'sent' }), sendConfirmationWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined }))
vi.mock('@/lib/notifications/attendeeOutbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/attendeeOutbox')>()), scheduleAttendeeDelivery: () => undefined, deliverAttendeeNow: async () => 'sent' }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))

const PASS = { id: 'p1', name: 'General', type: 'paid', price: PRICE / 100, earlyBirdEnabled: false, unlimited: false, quantity: 500, visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } }
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Paid = { orderId: string; payId: string }

describeEmu('RD-E360-P5 · registrations restricted: the payment lifecycle', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  const routes: Record<string, (r: NextRequest, c?: unknown) => Promise<Response>> = {}
  let recon: typeof import('@/lib/payments/registrationReconciliation')
  let n = 0

  const call = async (name: string, method: string, body?: unknown, params?: Json) => {
    const r = await routes[name](new NextRequest('http://x/api/t', { method, headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), params ? { params: Promise.resolve(params) } : undefined)
    return { status: r.status, body: await r.json() as Json }
  }
  async function event() {
    const slug = `rp-${P}-${++n}`
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: 'Restricted Run' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    return slug
  }
  const restrict = async (slug: string, restricted = true) => {
    h.who = SUPER
    const r = await call('restrict', 'POST', { service: 'registrations', restricted, reason: 'Duplicate event under review' }, { slug })
    expect(r).toMatchObject({ status: 200, body: { changed: true } })
  }
  const order = (slug: string, email = `b${++n}.${P}@rp.test`) => call('createOrder', 'POST', { slug, passId: 'p1', attendee: { name: 'Buyer', email }, formResponses: {}, idempotencyKey: `rpKey${++n}x`.padEnd(20, 'A'), termsAccepted: true })
  async function buy(slug: string, email?: string): Promise<Paid> {
    const o = await order(slug, email)
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    return { orderId: o.body.orderId, payId: `pay_rp_${P}_${++n}` }
  }
  /** The attendee pays at the gateway. */
  const capture = (o: Paid) => { h.payments.set(o.orderId, [{ id: o.payId, entity: 'payment', order_id: o.orderId, status: 'captured', captured: true, amount: PRICE, currency: 'INR', fee: 1180, tax: 180, method: 'upi', created_at: Math.floor(Date.now() / 1000) - 60 }]); return o }
  const verify = (o: Paid) => call('verify', 'POST', { razorpay_order_id: o.orderId, razorpay_payment_id: o.payId, razorpay_signature: sign(o.orderId, o.payId) })
  const hook = async (o: Paid, event = 'payment.captured', extra: Json = {}) => {
    const entity = { ...(h.payments.get(o.orderId)?.find(p => p.id === o.payId) ?? { id: o.payId, entity: 'payment', order_id: o.orderId, amount: PRICE, currency: 'INR' }), ...extra }
    const body = JSON.stringify({ entity: 'event', event, contains: ['payment'], payload: { payment: { entity } }, created_at: Math.floor(Date.now() / 1000) })
    const r = await routes.webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': crypto.createHmac('sha256', WHSEC).update(body).digest('hex'), 'x-razorpay-event-id': `evt_rp_${++n}` }, body }))
    return r.status
  }
  const sweep = async (o: Paid) => { await db.doc(`paymentIntents/${o.orderId}`).update({ createdAt: Timestamp.fromMillis(Date.now() - 30 * 60_000) }); return recon.recoverCapturedPaymentIntents(200) }
  const intentOf = async (o: Paid) => (await db.doc(`paymentIntents/${o.orderId}`).get()).data()!
  const regsOf = async (slug: string) => (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs
  const ledgerOf = async (slug: string) => (await db.collection('platformTransactions').where('organizerUid', '==', OWNER).get()).docs.filter(d => d.get('entityId') === slug)
  const holdsOf = async (o: Paid) => (await db.collection('failedRefunds').where('orderId', '==', o.orderId).get()).docs
  const counterOf = async (slug: string) => (await db.doc(`registrationCounters/${slug}`).get()).data()!
  const walletOf = async () => (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data()
  /** Held, exactly once: no registration, no ledger row, no refund, and a review record a Super Admin can act on. */
  async function expectHeld(o: Paid, slug: string, regs = 0) {
    const holds = await holdsOf(o)
    expect(holds.map(d => d.id)).toEqual([`settlement_hold_${o.orderId}`])
    expect(holds[0].data()).toMatchObject({ status: 'review', kind: 'settlement_hold', reason: 'gate_blocked:REGISTRATIONS_RESTRICTED', paymentId: o.payId, amountPaise: PRICE, eventSlug: slug, organizerUid: OWNER, registrationId: null })
    const intent = await intentOf(o)
    expect(intent).toMatchObject({ status: 'registration_failed', failureReason: 'REGISTRATIONS_RESTRICTED', amount: PRICE, capturedHold: { holdId: `settlement_hold_${o.orderId}`, paymentId: o.payId } })
    expect([intent.registrationId ?? null, intent.refundId ?? null, intent.refundStatus ?? null]).toEqual([null, null, null])
    expect(await regsOf(slug)).toHaveLength(regs)
    expect(await ledgerOf(slug)).toHaveLength(regs)
    expect(h.refunds).toEqual([])
    return holds[0]
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (the sweep reads the whole window)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    const rzp = (await import('@/lib/payments/providers')).resolvePaymentProvider('razorpay')
    await rzp.verifyCheckoutSignature({ providerOrderId: 'warm', providerPaymentId: 'warm', signature: '00' })
    await rzp.fetchOrderPayments('warm')
    routes.createOrder = (await import('@/app/api/registrations/create-order/route')).POST as never
    routes.submit = (await import('@/app/api/registrations/submit/route')).POST as never
    routes.verify = (await import('@/app/api/registrations/verify-payment/route')).POST as never
    routes.status = (await import('@/app/api/registrations/payment-status/route')).POST as never
    routes.webhook = (await import('@/app/api/webhooks/razorpay/route')).POST as never
    routes.restrict = (await import('@/app/api/admin/events/[slug]/service-restrictions/route')).POST as never
    routes.holds = (await import('@/app/api/admin/failed-refunds/route')).GET as never
    routes.review = (await import('@/app/api/admin/failed-refunds/[id]/review/route')).POST as never
    routes.refund = (await import('@/app/api/admin/failed-refunds/[id]/retry/route')).POST as never
    routes.recover = (await import('@/app/api/organizer/payment-issues/[orderId]/recover/route')).POST as never
    recon = await import('@/lib/payments/registrationReconciliation')
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { h.refundStatus = 'processed'; h.refunds = []; h.orders = 0; h.who = '' })
  afterAll(async () => {
    for (const c of ['registrations', 'paymentIntents', 'failedRefunds', 'platformTransactions', 'paymentReconciliationCases']) {
      for (const d of (await db.collection(c).where('organizerUid', '==', OWNER).get()).docs) await db.recursiveDelete(d.ref)
    }
    for (const d of (await db.collection('events').where('uid', '==', OWNER).get()).docs) {
      await Promise.all([db.recursiveDelete(d.ref), db.recursiveDelete(db.doc(`registrationCounters/${d.id}`)), db.doc(`eventAdminControls/${d.id}`).delete()])
    }
    await db.doc(`users/${OWNER}`).delete()
  }, T)

  it('1 · started AFTER the restriction: refused before any gateway order — nothing is taken', async () => {
    const slug = await event()
    await restrict(slug)
    const o = await order(slug)
    expect(o).toMatchObject({ status: 403, body: { reason: 'REGISTRATIONS_RESTRICTED' } })
    expect(h.orders).toBe(0)
    expect((await db.collection('paymentIntents').where('eventSlug', '==', slug).get()).size).toBe(0)
    const free = await call('submit', 'POST', { slug, passId: 'p1', attendee: { name: 'X', email: `x.${P}@rp.test` }, formResponses: {}, idempotencyKey: `rpSub${++n}`.padEnd(20, 'B'), termsAccepted: true })
    expect(free.status).toBeGreaterThanOrEqual(400)
    expect(await regsOf(slug)).toHaveLength(0)
  }, T)

  it('2 · ordered BEFORE, paid after: verify-payment holds it once, with an honest answer; repeated verify, webhook, redelivery and sweep change nothing', async () => {
    const slug = await event()
    const o = await buy(slug)
    await restrict(slug)
    capture(o)
    const v = await verify(o)
    expect(v).toMatchObject({ status: 409, body: { success: false, reason: 'REGISTRATIONS_RESTRICTED' } })
    expect(v.body.error).toMatch(/payment has been received and is under review/i)
    expect(v.body.error).toMatch(/do not pay again/i)
    expect(v.body.error).not.toMatch(/refund/i)
    const hold = await expectHeld(o, slug)
    const created = hold.createTime.toMillis(), updated = hold.updateTime.toMillis()
    expect((await verify(o)).body.reason).toBe('PAYMENT_REFUNDED')                        // the existing "under review" answer
    expect([await hook(o), await hook(o)]).toEqual([200, 200])
    await sweep(o); await sweep(o)
    const again = await expectHeld(o, slug)
    expect([again.createTime.toMillis(), again.updateTime.toMillis()]).toEqual([created, updated])
    expect(await counterOf(slug)).toMatchObject({ totalCount: 0, revenuePaise: 0 })
  }, T)

  it('3 · captured before the restriction but not yet settled: the webhook (and, alone, the sweep) holds it', async () => {
    const slug = await event()
    const a = capture(await buy(slug)), b = capture(await buy(slug))
    await restrict(slug)
    expect(await hook(a)).toBe(200)
    await expectHeld(a, slug)
    await sweep(b)
    await expectHeld(b, slug)
  }, T)

  it('4 · verify, webhook and a duplicate webhook at the same moment: one hold', async () => {
    const slug = await event()
    const o = capture(await buy(slug))
    await restrict(slug)
    await Promise.all([verify(o), hook(o), hook(o), verify(o)])
    await expectHeld(o, slug)
  }, T)

  it('5 · settled BEFORE the restriction: the registration, seat, revenue and ledger stay; replays still answer "registered"', async () => {
    const slug = await event()
    const o = capture(await buy(slug))
    const first = await verify(o)
    expect(first.status).toBe(200)
    const regId = first.body.registrationId
    await hook(o)                                                                        // its normal webhook records the gateway's own fee
    const snap = async () => JSON.stringify([(await db.doc(`registrations/${regId}`).get()).data(), await counterOf(slug), (await ledgerOf(slug)).map(d => d.data()), await intentOf(o)])
    const before = await snap()
    await restrict(slug)
    expect(await verify(o)).toMatchObject({ status: 200, body: { success: true, registrationId: regId } })
    expect([await hook(o), await hook(o)]).toEqual([200, 200])
    expect((await call('status', 'POST', { orderId: o.orderId })).body).toMatchObject({ state: 'confirmed', registrationId: regId })
    expect(JSON.parse(await snap())).toEqual(JSON.parse(before))
    expect(await holdsOf(o)).toEqual([])
    expect(h.refunds).toEqual([])
  }, T)

  it('6 · registrations allowed again: the held payment stays held through every retry; the attendee can buy again and only the new payment registers', async () => {
    const slug = await event(), email = `again.${P}@rp.test`
    const o = await buy(slug, email)
    await restrict(slug)
    capture(o)
    await verify(o)
    await restrict(slug, false)
    expect((await verify(o)).status).toBe(409)
    expect((await call('status', 'POST', { orderId: o.orderId })).body).toMatchObject({ state: 'on_hold', hold: 'awaiting_review', canRetry: false })
    expect(await hook(o)).toBe(200)
    await sweep(o)
    await recon.recoverStrandedCaptures(25, Date.now() + 31 * 3_600_000)
    expect((await call('recover', 'POST', {}, { orderId: o.orderId })).body.ok).toBe(false)   // the organizer's Recover button
    await expectHeld(o, slug)
    const second = capture(await buy(slug, email))
    expect((await verify(second)).status).toBe(200)
    await expectHeld(o, slug, 1)
    expect(await counterOf(slug)).toMatchObject({ totalCount: 1 })
  }, T)

  it('7 · fees, GST and the organizer credit are identical with and without a restriction in between', async () => {
    const slug = await event()
    const a = capture(await buy(slug)); await verify(a)
    await restrict(slug); await restrict(slug, false)
    const b = capture(await buy(slug)); await verify(b)
    const [ia, ib] = [await intentOf(a), await intentOf(b)]
    const fees = (i: Json) => { const { capturedAt, ...rest } = i.feeInputs; expect(capturedAt).toBeTruthy(); return [i.amount, rest, i.financials] }   // all but the time they were read
    expect(fees(ib)).toEqual(fees(ia))
    const money = (await ledgerOf(slug)).map(d => Object.fromEntries(Object.entries(d.data()).filter(([k, v]) => typeof v === 'number' && /paise|bps|percent|gst|fee|net|gross/i.test(k))))
    expect(money).toHaveLength(2)
    expect(Object.keys(money[0]).length).toBeGreaterThan(2)
    expect(money[1]).toEqual(money[0])
    expect(await counterOf(slug)).toMatchObject({ totalCount: 2, revenuePaise: PRICE * 2 })
  }, T)

  it('8 · Super Admin: the hold is on the review list; it cannot be refunded without approval; one approved refund, then nothing more', async () => {
    const slug = await event()
    const o = await buy(slug)
    await restrict(slug)
    capture(o)
    await verify(o)
    const id = `settlement_hold_${o.orderId}`, wallet = JSON.stringify(await walletOf())
    h.who = OWNER
    for (const [r, b] of [['holds', undefined], ['review', { action: 'approve_refund', reason: 'because' }], ['refund', { reason: 'because' }]] as const) {
      expect((await call(r, b ? 'POST' : 'GET', b, { id })).status).toBe(403)
    }
    h.who = SUPER
    const list = await call('holds', 'GET')
    expect(list.body.settlementHoldsAwaitingReview.find((x: Json) => x.id === id)).toMatchObject({ reason: 'gate_blocked:REGISTRATIONS_RESTRICTED', eventSlug: slug, amountPaise: PRICE, status: 'review' })
    expect((await call('refund', 'POST', { reason: 'Event was restricted' }, { id })).status).toBe(409)                 // not approved yet
    expect((await call('review', 'POST', { action: 'approve_refund', reason: '' }, { id })).status).toBe(400)
    expect((await call('review', 'POST', { action: 'resolve', reason: 'Nothing to prove it' }, { id })).body.code).toBe('HOLD_OUTCOME_UNVERIFIED')
    expect(h.refunds).toEqual([])
    expect((await call('review', 'POST', { action: 'approve_refund', reason: 'Event was restricted' }, { id })).status).toBe(200)
    expect(h.refunds).toEqual([])                                                                                        // approval moves no money
    expect((await call('status', 'POST', { orderId: o.orderId })).body).toMatchObject({ state: 'on_hold', hold: 'refund_in_progress', canRetry: false })
    const done = await call('refund', 'POST', { reason: 'Event was restricted' }, { id })
    expect(done, JSON.stringify(done.body)).toMatchObject({ status: 200, body: { status: 'retried' } })
    expect((await call('refund', 'POST', { reason: 'Event was restricted' }, { id })).status).toBe(409)
    expect(h.refunds).toEqual([o.payId])
    expect((await call('status', 'POST', { orderId: o.orderId })).body).toEqual({ state: 'refunded', canRetry: true })
    await restrict(slug, false)
    await hook(o); await sweep(o)
    expect([await regsOf(slug), await ledgerOf(slug)]).toEqual([[], []])
    expect(JSON.stringify(await walletOf())).toBe(wallet)
  }, T)

  it('9 · payment.failed, then paid on the same order while restricted: nothing written or refunded; a later retry once allowed settles it once', async () => {
    const slug = await event()
    const o = await buy(slug)
    expect(await hook(o, 'payment.failed', { id: `pay_rp_declined_${P}`, status: 'failed', error_code: 'BAD_REQUEST_ERROR', error_description: 'declined' })).toBe(200)
    expect((await intentOf(o)).status).toBe('registration_failed')
    await restrict(slug)
    capture(o)
    expect(await hook(o)).toBe(200)
    expect((await verify(o)).status).toBe(409)
    expect(await holdsOf(o)).toEqual([])                                                  // existing rule for a recovery: reviewed, not parked
    expect(await regsOf(slug)).toHaveLength(0)
    await sweep(o)
    expect((await db.doc(`paymentReconciliationCases/${o.orderId}`).get()).data()).toMatchObject({ paymentState: 'captured', paymentId: o.payId, eventSlug: slug })
    await restrict(slug, false)
    await Promise.all([hook(o), hook(o)])
    expect(await regsOf(slug)).toHaveLength(1)
    expect(await ledgerOf(slug)).toHaveLength(1)
    expect(h.refunds).toEqual([])
  }, T)

  it('10 · the attendee status check: waiting while unsettled; once held, "on hold" — never failed, never retryable', async () => {
    const slug = await event()
    const o = await buy(slug)
    await restrict(slug)
    capture(o)
    expect((await call('status', 'POST', { orderId: o.orderId })).body).toMatchObject({ state: 'captured_unsettled', canRetry: false })
    await verify(o)
    expect((await call('status', 'POST', { orderId: o.orderId })).body).toEqual({ state: 'on_hold', canRetry: false, hold: 'awaiting_review', reason: 'REGISTRATIONS_RESTRICTED' })
    // A hold recorded before the intent carried its pointer is still found.
    const { FieldValue } = await import('firebase-admin/firestore')
    await db.doc(`paymentIntents/${o.orderId}`).update({ capturedHold: FieldValue.delete() })
    expect((await call('status', 'POST', { orderId: o.orderId })).body).toMatchObject({ state: 'on_hold', canRetry: false })
  }, T)

  it('11 · a refund the gateway reports as pending: still on hold until its webhook confirms it, then free to register again', async () => {
    const slug = await event(), email = `refunded.${P}@rp.test`
    const o = await buy(slug, email)
    await restrict(slug); capture(o); await verify(o); await restrict(slug, false)
    const id = `settlement_hold_${o.orderId}`
    h.who = SUPER; h.refundStatus = 'pending'
    expect((await call('review', 'POST', { action: 'approve_refund', reason: 'Event was restricted' }, { id })).status).toBe(200)
    expect((await call('refund', 'POST', { reason: 'Event was restricted' }, { id })).status).toBe(200)
    const status = async () => (await call('status', 'POST', { orderId: o.orderId })).body
    expect(await status()).toMatchObject({ state: 'on_hold', hold: 'refund_in_progress', canRetry: false })
    const body = JSON.stringify({ entity: 'event', event: 'refund.processed', contains: ['refund', 'payment'], created_at: Math.floor(Date.now() / 1000), payload: {
      refund: { entity: { id: `rfnd_${o.payId}`, entity: 'refund', payment_id: o.payId, amount: PRICE, currency: 'INR', status: 'processed' } },
      payment: { entity: { ...h.payments.get(o.orderId)![0], status: 'refunded', amount_refunded: PRICE } } } })
    const r = await routes.webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': crypto.createHmac('sha256', WHSEC).update(body).digest('hex'), 'x-razorpay-event-id': `evt_rp_${++n}` }, body }))
    expect(r.status).toBe(200)
    expect(await status()).toEqual({ state: 'refunded', canRetry: true })
    const again = capture(await buy(slug, email))
    expect((await verify(again)).status).toBe(200)
    expect(await regsOf(slug)).toHaveLength(1)
  }, T)

  it('12 · ordinary payments answer exactly as before: declined, not paid yet, settled', async () => {
    const slug = await event()
    const declined = await buy(slug)
    await hook(declined, 'payment.failed', { id: `pay_rp_no_${P}`, status: 'failed', error_code: 'BAD_REQUEST_ERROR', error_description: 'declined' })
    const d = (await call('status', 'POST', { orderId: declined.orderId })).body
    expect(d).toMatchObject({ state: 'failed', canRetry: true }); expect(d.hold).toBeUndefined()
    const open = await buy(slug)
    expect((await call('status', 'POST', { orderId: open.orderId })).body).toEqual({ state: 'awaiting_payment', canRetry: true })
    const paid = capture(await buy(slug)); await verify(paid)
    expect((await call('status', 'POST', { orderId: paid.orderId })).body).toMatchObject({ state: 'confirmed', canRetry: false })
  }, T)
})
