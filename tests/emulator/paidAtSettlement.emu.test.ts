// PAID_AT-1 — every successful settlement path writes the SAME paidAt + paidAtSource to the registration and its intent,
// only in the creating transaction; replays and refunds never rewrite it. REAL routes / sweeps / Firestore + Auth
// emulators; Razorpay in memory (no network, no money). Razorpay documents no capture time, so every Razorpay path
// records 'settlement' (the commit time, = registeredAt); the gateway-evidence branch is exercised directly.
// Private namespace only (the capture sweep reads the whole window).

import crypto from 'crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `pa-owner-${P}`
const KEY_SECRET = 'pa_key_secret'
const WHSEC = 'pa_webhook_secret'
const PRICE_RUPEES = 500
const PRICE = PRICE_RUPEES * 100

const h = vi.hoisted(() => ({ seq: 0, payments: new Map<string, Array<Record<string, unknown>>>() }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pa', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_pa_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => { for (const l of h.payments.values()) { const p = l.find(x => x.id === id); if (p) return p } throw new Error('payment not found') },
      fetchMultipleRefund: async () => ({ items: [] }),
      refund: async () => { throw new Error('NO REFUNDS in this suite') },
    },
  },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) }))
vi.mock('@/lib/platform/pricing/resolver', async orig => ({ ...(await orig<typeof import('@/lib/platform/pricing/resolver')>()), resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }) }))
vi.mock('@/lib/billing/feeEngine', async orig => ({ ...(await orig<typeof import('@/lib/billing/feeEngine')>()), getFeePlanForOrganizer: async () => ({ planTier: 'starter', feeConfigId: 'plan:starter' }) }))
vi.mock('@/lib/fees/resolveFeeConfig', async orig => ({
  ...(await orig<typeof import('@/lib/fees/resolveFeeConfig')>()),
  resolveFeeConfig: async () => ({ platformFeePercentBps: 200, platformFeeFixedPaise: 500, platformFeeMinPaise: 500, platformFeeMaxPaise: 0, gatewayFeePercentBps: 200, gatewayFeeFixedPaise: 0, gstRatePercent: 18 }),
}))
vi.mock('@/lib/registrations/gate', async orig => ({ ...(await orig<typeof import('@/lib/registrations/gate')>()), checkRegistrationGate: async () => ({ allowed: true }) }))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined, sendConfirmationEmailOutcome: async () => ({ kind: 'sent' }), sendConfirmationWhatsApp: async () => undefined }))
vi.mock('@/lib/registrations/sendRefundEmail', () => ({ sendRefundEmail: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined }))
vi.mock('@/lib/notifications/attendeeOutbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/attendeeOutbox')>()), scheduleAttendeeDelivery: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))

const PASS = { id: 'p1', name: 'General', type: 'paid', price: PRICE_RUPEES, earlyBirdEnabled: false, unlimited: false, quantity: 500, visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } }
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
type Ts = { toMillis: () => number }

describeEmu('PAID_AT-1 · paidAt on every settlement path (real routes, real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let recon: typeof import('@/lib/payments/registrationReconciliation')
  let settle: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
  let getIntent: typeof import('@/lib/firebase/firestore/paymentIntents').getPaymentIntent
  let refunds: typeof import('@/lib/refunds/registrationRefunds')
  let n = 0
  const slug = `pa-${P}`

  async function buy(): Promise<string> {
    const r = await createOrder(new NextRequest('http://x/api/registrations/create-order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Buyer', email: `b${++n}.${P}@pa.test` }, formResponses: {}, idempotencyKey: `paKey${n}`.padEnd(17, 'A'), termsAccepted: true }) }))
    const b = await r.json() as { orderId?: string }
    if (!b.orderId) throw new Error(`create-order ${r.status}: ${JSON.stringify(b)}`)
    return b.orderId
  }
  /** the attendee pays: Razorpay now holds a captured payment on the order */
  function capture(orderId: string): string {
    const id = `pay_pa_${P}_${++n}`
    h.payments.set(orderId, [{ id, entity: 'payment', order_id: orderId, status: 'captured', captured: true, amount: PRICE, currency: 'INR', fee: 1180, tax: 180, method: 'upi', created_at: Math.floor(Date.now() / 1000) - 3600 }])
    return id
  }
  const verifyReq = (orderId: string, payId: string) => new NextRequest('http://x/api/registrations/verify-payment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) }) })
  function hook(orderId: string, payId: string) {
    const entity = (h.payments.get(orderId) ?? []).find(p => p.id === payId)!
    const body = JSON.stringify({ entity: 'event', event: 'payment.captured', contains: ['payment'], payload: { payment: { entity } }, created_at: Math.floor(Date.now() / 1000) })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': `evt_pa_${payId}_${++n}` }, body }))
  }
  const intentOf = async (orderId: string) => (await db.doc(`paymentIntents/${orderId}`).get()).data()!
  const regOf = async (id: string) => (await db.doc(`registrations/${id}`).get()).data()!

  /** the settled pair: SAME paidAt + source on registration and intent; returns the paid time */
  async function expectPaidAt(orderId: string, source: 'settlement' | 'gateway_capture'): Promise<{ ms: number; regId: string }> {
    const intent = await intentOf(orderId)
    expect(intent.status).toBe('paid')
    const reg = await regOf(intent.registrationId as string)
    expect(intent.paidAtSource).toBe(source)
    expect(reg.paidAtSource).toBe(source)
    const ms = (reg.paidAt as Ts).toMillis()
    expect((intent.paidAt as Ts).toMillis()).toBe(ms)                                 // identical on both documents
    if (source === 'settlement') expect((reg.registeredAt as Ts).toMillis()).toBe(ms)  // the same commit as registeredAt
    return { ms, regId: intent.registrationId as string }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (the sweep reads the whole window)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    await import('@/lib/razorpay/client')
    const rzp = (await import('@/lib/payments/providers')).resolvePaymentProvider('razorpay')
    await rzp.verifyCheckoutSignature({ providerOrderId: 'warm', providerPaymentId: 'warm', signature: '00' })
    await rzp.fetchOrderPayments('warm')
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    recon = await import('@/lib/payments/registrationReconciliation')
    settle = (await import('@/lib/payments/settleCapturedRegistration')).settleCapturedRegistration
    getIntent = (await import('@/lib/firebase/firestore/paymentIntents')).getPaymentIntent
    refunds = await import('@/lib/refunds/registrationRefunds')
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: 'PAID_AT' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
  }, T)

  it('VERIFY-PAYMENT: registration and intent get the same paidAt (settlement source); a repeated verify never rewrites it', async () => {
    const orderId = await buy()
    const payId = capture(orderId)
    const before = Date.now()
    expect((await verify(verifyReq(orderId, payId))).status).toBe(200)
    const { ms, regId } = await expectPaidAt(orderId, 'settlement')
    expect(ms).toBeGreaterThanOrEqual(before - 5_000)
    // NOT the payment's created_at (an hour earlier): Razorpay's creation time is never recorded as the payment time
    expect(Math.abs(ms - ((h.payments.get(orderId)![0].created_at as number) * 1000))).toBeGreaterThan(30 * 60_000)
    await new Promise(r => setTimeout(r, 50))
    expect((await verify(verifyReq(orderId, payId))).status).toBe(200)                  // replay
    expect(((await regOf(regId)).paidAt as Ts).toMillis()).toBe(ms)
    expect(((await intentOf(orderId)).paidAt as Ts).toMillis()).toBe(ms)
  }, T)

  it('SIGNED WEBHOOK (payment.captured) — recovery after capture but before any settlement; a redelivery never rewrites it', async () => {
    const orderId = await buy()
    const payId = capture(orderId)                                                       // the browser never verified
    expect((await hook(orderId, payId)).status).toBeLessThan(300)
    const { ms, regId } = await expectPaidAt(orderId, 'settlement')
    await new Promise(r => setTimeout(r, 50))
    expect((await hook(orderId, payId)).status).toBeLessThan(300)                         // redelivery
    expect((await verify(verifyReq(orderId, payId))).status).toBe(200)                  // and a late browser verify
    expect(((await regOf(regId)).paidAt as Ts).toMillis()).toBe(ms)
    expect(((await intentOf(orderId)).paidAt as Ts).toMillis()).toBe(ms)
  }, T)

  it('R-B CAPTURE SWEEP settles a captured, never-settled intent with the same paidAt on both documents', async () => {
    const orderId = await buy()
    capture(orderId)
    // the sweep leaves intents younger than its 10-minute grace to the browser / webhook: age this one past it
    await db.doc(`paymentIntents/${orderId}`).update({ createdAt: Timestamp.fromMillis(Date.now() - 30 * 60_000) })
    const res = await recon.recoverCapturedPaymentIntents(200)
    expect(res.recovered).toBeGreaterThanOrEqual(1)
    const { ms } = await expectPaidAt(orderId, 'settlement')
    await recon.recoverCapturedPaymentIntents(200)                                       // a later sweep
    expect(((await intentOf(orderId)).paidAt as Ts).toMillis()).toBe(ms)
  }, T)

  it('STRANDED-CAPTURE recovery (beyond the sweep window) settles it with the same paidAt on both documents', async () => {
    const orderId = await buy()
    capture(orderId)
    await db.doc(`paymentIntents/${orderId}`).update({ createdAt: Timestamp.fromMillis(Date.now() - 30 * 3_600_000) })
    await db.doc(`paymentReconciliationCases/${orderId}`).set({ orderId, status: 'actionable', paymentState: 'captured', reason: 'test_stranded' })
    const res = await recon.recoverStrandedCaptures(25, Date.now() + 60_000)
    expect(res.recovered).toBe(1)
    await expectPaidAt(orderId, 'settlement')
  }, T)

  it('a REFUND after settlement never rewrites paidAt (registration or intent)', async () => {
    const orderId = await buy()
    const payId = capture(orderId)
    expect((await verify(verifyReq(orderId, payId))).status).toBe(200)
    const { ms, regId } = await expectPaidAt(orderId, 'settlement')
    await refunds.accumulatePaymentRefund(orderId, `rfnd_pa_${P}_${n}`, 1000)          // a partial refund counted
    expect((await intentOf(orderId)).gatewayRefundsPaise).toEqual({ [`rfnd_pa_${P}_${n}`]: 1000 })
    expect(((await regOf(regId)).paidAt as Ts).toMillis()).toBe(ms)
    expect(((await intentOf(orderId)).paidAt as Ts).toMillis()).toBe(ms)
    expect((await regOf(regId)).paidAtSource).toBe('settlement')
  }, T)

  it('documented GATEWAY CAPTURE evidence (provider-agnostic branch) is recorded as gateway_capture on both; invalid evidence falls back', async () => {
    const good = await buy()
    const goodPay = capture(good)
    const capturedAt = Date.now() - 90_000
    const o1 = await settle({ orderId: good, paymentId: goodPay, intent: (await getIntent(good))!, source: 'webhook', paidAtEvidence: { provider: 'test', capturedAt } })
    expect(o1.kind).toBe('settled')
    expect((await expectPaidAt(good, 'gateway_capture')).ms).toBe(capturedAt)
    const bad = await buy()
    const badPay = capture(bad)
    const o2 = await settle({ orderId: bad, paymentId: badPay, intent: (await getIntent(bad))!, source: 'webhook', paidAtEvidence: { provider: 'test', capturedAt: Date.now() + 24 * 3_600_000 } })
    expect(o2.kind).toBe('settled')
    await expectPaidAt(bad, 'settlement')                                                 // a future time is never trusted
  }, T)

  it('RD-E360-P5 · registrations restricted after the attendee paid: no registration, the payment is HELD for review, never refunded', async () => {
    const orderId = await buy()
    const payId = capture(orderId)
    const ctl = db.doc(`eventAdminControls/${slug}`)
    await ctl.set({ serviceRestrictions: { registrations: { restricted: true } } })
    try {
      const out = await settle({ orderId, paymentId: payId, intent: (await getIntent(orderId))!, source: 'webhook' })
      expect(out).toMatchObject({ kind: 'held', reason: 'REGISTRATIONS_RESTRICTED' })
      const intent = await intentOf(orderId)
      expect(intent.status).not.toBe('paid')
      expect(intent.registrationId ?? null).toBeNull()
    } finally { await ctl.delete() }
  }, T)
})
