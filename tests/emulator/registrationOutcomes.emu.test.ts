// RD-B4 · Task 6 — manual approval on the paid path, rejecting a paid registration, the zero-value
// coupon checkout, and an email failure after commit — real handlers on the Firestore emulator.
// Stubbed exactly as sportsWaiver.emu (gate, rate limiters, fee plan, payment PROVIDER) plus the
// confirmation email, which records calls and can be told to throw. No gateway, email or WhatsApp
// message can leave the machine.
//
//   B  paid + manual approval ⇒ pending (pendingCount, no email, check-in refused); approval confirms
//      it; paid + auto unchanged; an intent without the snapshot falls back to the live event
//   R  a paid pending registration cannot be rejected until its refund has COMPLETED
//   C  a coupon making a paid pass free: no order, completed via /submit, idempotent, used once
//   D  an email failure after commit is still a success; a retry returns the same registration

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `outc${process.pid}`
const OWNER = `${P}-owner`

const h = vi.hoisted(() => ({ seq: 0, orders: [] as string[], emails: [] as string[], emailThrows: false }))

vi.mock('@/lib/platform/pricing/resolver', async orig => ({
  ...(await orig<typeof import('@/lib/platform/pricing/resolver')>()),
  resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }),
}))
vi.mock('@/lib/billing/feeEngine', async orig => ({
  ...(await orig<typeof import('@/lib/billing/feeEngine')>()),
  getFeePlanForOrganizer: async () => ({ planTier: 'starter', feeConfigId: 'plan:starter' }),
}))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit')>()),
  checkRateLimit: () => ({ allowed: true, limited: false, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/registrations/gate', async orig => ({
  ...(await orig<typeof import('@/lib/registrations/gate')>()),
  checkRegistrationGate: async () => ({ allowed: true }),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({
  sendConfirmationEmail: async (a: { registrationId: string }) => {
    h.emails.push(a.registrationId)
    if (h.emailThrows) throw new Error('email provider exploded (stub)')
  },
  // PL-A8B — a paid confirmation is delivered through the durable outbox, which calls these (same counter)
  sendConfirmationEmailOutcome: async (a: { registrationId: string }) => {
    h.emails.push(a.registrationId)
    if (h.emailThrows) throw new Error('email provider exploded (stub)')
    return { kind: 'sent' }
  },
  sendConfirmationWhatsApp: async () => undefined,
}))
vi.mock('@/lib/payments/providers', async orig => {
  const real = await orig<typeof import('@/lib/payments/providers')>()
  const adapter = {
    createOrder: async () => {
      const id = `order_${P}_${++h.seq}`
      h.orders.push(id)
      return { providerOrderId: id, checkout: { provider: 'razorpay', keyId: 'rzp_test_stub' } }
    },
    getCheckoutHandoff: async () => ({ provider: 'razorpay', keyId: 'rzp_test_stub' }),
    fetchOrderPayments: async () => [],
  }
  return { ...real, resolveActivePaymentProviderForNewOrder: async () => ({ ok: true, provider: 'razorpay' }), resolvePaymentProvider: () => adapter }
})
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_stub', RAZORPAY_KEY_SECRET: 'stub',
  razorpay: { orders: { fetchPayments: async () => ({ items: [] }) }, payments: { refund: async () => { throw new Error('no refunds in this suite') } } },
}))
vi.mock('@/lib/firebase/firestore/platformTransactions', () => ({
  recordPlatformTransactionAndCredit: async () => {}, reversePlatformTransactionAndDebit: async () => {},
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined,
}))

type Json = Record<string, unknown>

describeEmu('registration outcomes — real handlers on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  let settle: typeof import('@/lib/payments/settleCapturedRegistration')['settleCapturedRegistration']
  let regsLib: typeof import('@/lib/firebase/firestore/registrations')
  let checkInBlockReason: typeof import('@/lib/registrations/checkinEligibility')['checkInBlockReason']
  const slugs: string[] = []
  let keySeq = 0

  async function seedEvent(key: string, o: { paid?: boolean; manual?: boolean; coupon?: { code: string; maxUses: number } } = {}) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    const paid = o.paid === true
    await adminDb.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      eventType: 'conference', eventSubtype: null,
      pricing: { eventType: paid ? 'paid' : 'free', passes: [{ id: 'p1', name: 'Entry', type: paid ? 'paid' : 'free', price: paid ? 500 : 0,
        earlyBirdEnabled: false, unlimited: false, quantity: 500, visibility: 'public', status: 'active' }] },
      eventDetails: { info: { name: `Outcome ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], registrationRules: {} },
      accessControl: { type: 'open', confirmationMode: o.manual ? 'manual' : 'auto' },
    })
    if (o.coupon) {
      await adminDb.doc(`events/${slug}/coupons/c1`).set({
        id: 'c1', code: o.coupon.code, description: 'All free', type: 'free', value: 100, active: true,
        maxUses: o.coupon.maxUses, currentUses: 0, applicablePassIds: [], createdAt: new Date(), updatedAt: new Date(),
      })
    }
    return slug
  }

  const body = (slug: string, n: number, extra: Json = {}) => JSON.stringify({
    slug, passId: 'p1', attendee: { name: 'Attendee', email: `a${n}@rd.test`, phone: `+9170000${String(n).padStart(5, '0')}` },
    formResponses: {}, idempotencyKey: `${P}key${String(n).padStart(12, '0')}`, termsAccepted: true, ...extra,
  })
  const call = async (route: (r: NextRequest) => Promise<Response>, p: string, raw: string) => {
    const res = await route(new NextRequest(`http://x/api/registrations/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const reg = async (id: unknown) => (await adminDb.doc(`registrations/${String(id)}`).get()).data() as Json
  const regs = async (slug: string) => (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs
  const counter = async (slug: string) => ((await adminDb.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json

  async function paidFlow(slug: string, mutateIntent?: (i: Json) => Json) {
    const n = ++keySeq
    const r = await call(createOrder, 'create-order', body(slug, n))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const orderId = String(r.body.orderId)
    let intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data() as Json
    if (mutateIntent) intent = mutateIntent(intent)
    const res = await settle({ orderId, paymentId: `pay_${P}_${n}`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' })
    expect((res as { kind: string }).kind).toBe('settled')
    return { orderId, intent, registrationId: (res as { registrationId: string }).registrationId }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    regsLib = await import('@/lib/firebase/firestore/registrations')
    ;({ checkInBlockReason } = await import('@/lib/registrations/checkinEligibility'))
  }, T)
  beforeEach(() => { h.emails = []; h.emailThrows = false })

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of await regs(slug)) await adminDb.recursiveDelete(d.ref).catch(() => null)
      for (const c of (await adminDb.collection('registrationClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      for (const c of (await adminDb.collection('paymentAttemptClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`events/${slug}`)).catch(() => null)
      await adminDb.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) await adminDb.doc(`paymentIntents/${o}`).delete().catch(() => null)
  }, T)

  // ─── B · manual approval on the paid path ────────────────────────────────────

  it('B1 · paid + manual approval: payment recorded, registration PENDING, not counted, no email, check-in refused', async () => {
    const slug = await seedEvent('b1', { paid: true, manual: true })
    const { intent, registrationId } = await paidFlow(slug)
    expect(intent.approvalMode).toBe('manual')
    const doc = await reg(registrationId)
    expect(doc).toMatchObject({ status: 'pending', paymentStatus: 'paid', amount: 50_000 })
    expect(checkInBlockReason(doc as never)).toBe('PENDING')
    expect(await counter(slug)).toMatchObject({ pendingCount: 1 })
    expect((await counter(slug)).totalCount ?? 0).toBe(0)
    expect(h.emails).toEqual([])

    // The organizer approves: confirmed, counted with its revenue.
    await regsLib.approveRegistration(registrationId, OWNER)
    expect((await reg(registrationId)).status).toBe('confirmed')
    expect(await counter(slug)).toMatchObject({ totalCount: 1, pendingCount: 0 })
  }, T)

  it('B2 · paid + auto approval is unchanged: confirmed, counted, confirmation email sent once', async () => {
    const slug = await seedEvent('b2', { paid: true })
    const { intent, registrationId } = await paidFlow(slug)
    expect(intent.approvalMode).toBe('auto')
    expect(await reg(registrationId)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
    expect((await counter(slug)).totalCount).toBe(1)
    expect(h.emails).toEqual([registrationId])
  }, T)

  it('B3 · an intent written before the snapshot existed follows the live event (manual ⇒ pending)', async () => {
    const slug = await seedEvent('b3', { paid: true, manual: true })
    const { registrationId } = await paidFlow(slug, i => { const { approvalMode: _drop, ...rest } = i; void _drop; return rest })
    expect((await reg(registrationId)).status).toBe('pending')
  }, T)

  it('B4 · settlement stays idempotent: settling the same order again returns the same registration', async () => {
    const slug = await seedEvent('b4', { paid: true, manual: true })
    const { orderId, intent, registrationId } = await paidFlow(slug)
    const again = await settle({ orderId, paymentId: `pay_${P}_b4`, intent: { ...intent, provider: 'razorpay' } as never, source: 'verify' })
    expect(again).toMatchObject({ kind: 'already_settled', registrationId })
    expect(await regs(slug)).toHaveLength(1)
  }, T)

  // ─── R · rejecting a paid registration ───────────────────────────────────────

  it('R1 · a paid pending registration cannot be rejected until its refund has COMPLETED', async () => {
    const slug = await seedEvent('r1', { paid: true, manual: true })
    const { registrationId } = await paidFlow(slug)
    await expect(regsLib.rejectRegistration(registrationId, OWNER)).rejects.toMatchObject({ name: 'PaymentNotRefundedError', reason: 'REFUND_REQUIRED' })
    await adminDb.doc(`registrations/${registrationId}`).update({ paymentStatus: 'refund_pending' })
    await expect(regsLib.rejectRegistration(registrationId, OWNER)).rejects.toMatchObject({ reason: 'REFUND_IN_PROGRESS' })
    // A failed refund returns the registration to 'paid' — still refused.
    await adminDb.doc(`registrations/${registrationId}`).update({ paymentStatus: 'paid' })
    await expect(regsLib.rejectRegistration(registrationId, OWNER)).rejects.toMatchObject({ reason: 'REFUND_REQUIRED' })
    expect((await reg(registrationId)).status).toBe('pending')
    // Refund completed (what the evidence-checked finalizer writes) ⇒ rejection allowed, counters balanced.
    await adminDb.doc(`registrations/${registrationId}`).update({ paymentStatus: 'refunded' })
    await regsLib.rejectRegistration(registrationId, OWNER)
    expect((await reg(registrationId)).status).toBe('rejected')
    expect(await counter(slug)).toMatchObject({ pendingCount: 0, rejectedCount: 1 })
  }, T)

  it('R2 · a FREE pending registration is rejected exactly as before', async () => {
    const slug = await seedEvent('r2', { manual: true })
    const r = await call(submit, 'submit', body(slug, ++keySeq))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect((await reg(r.body.registrationId)).status).toBe('pending')
    await regsLib.rejectRegistration(String(r.body.registrationId), OWNER)
    expect((await reg(r.body.registrationId)).status).toBe('rejected')
  }, T)

  // ─── C · zero-value coupon ───────────────────────────────────────────────────

  it('C1 · a coupon making a paid pass free: no order or intent; /submit completes it; retries are idempotent; coupon used once', async () => {
    const slug = await seedEvent('c1', { paid: true, coupon: { code: 'ALLFREE', maxUses: 1 } })
    const n = ++keySeq
    const before = h.orders.length
    const o = await call(createOrder, 'create-order', body(slug, n, { couponCode: 'allfree' }))
    expect(o.status).toBe(200)
    expect(o.body).toMatchObject({ isCouponFree: true, amount: 0, orderId: '' })
    expect(h.orders.length).toBe(before)
    expect((await adminDb.collection('paymentIntents').where('eventSlug', '==', slug).get()).size).toBe(0)

    const first  = await call(submit, 'submit', body(slug, n, { couponCode: 'allfree' }))
    const repeat = await call(submit, 'submit', body(slug, n, { couponCode: 'allfree' }))   // double click / retry, same key
    expect([first.status, repeat.status], JSON.stringify(repeat.body)).toEqual([200, 200])
    expect(repeat.body.registrationId).toBe(first.body.registrationId)
    expect(await reg(first.body.registrationId)).toMatchObject({ status: 'confirmed', couponCode: 'ALLFREE', amount: 0 })
    expect(await regs(slug)).toHaveLength(1)
    expect((await adminDb.doc(`events/${slug}/coupons/c1`).get()).get('currentUses')).toBe(1)

    // A different attempt cannot use the exhausted coupon.
    const other = await call(submit, 'submit', body(slug, ++keySeq, { couponCode: 'allfree' }))
    expect(other.status).toBeGreaterThanOrEqual(400)
    expect(await regs(slug)).toHaveLength(1)
  }, T)

  // ─── D · email failure after commit ──────────────────────────────────────────

  it('D1 · an email failure after commit is still a success; a retry returns the SAME registration', async () => {
    const slug = await seedEvent('d1')
    h.emailThrows = true
    const n = ++keySeq
    const r = await call(submit, 'submit', body(slug, n))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ success: true })
    expect(h.emails).toEqual([r.body.registrationId])           // the send was attempted
    expect(await reg(r.body.registrationId)).toMatchObject({ status: 'confirmed', emailStatus: 'pending' })
    const retry = await call(submit, 'submit', body(slug, n))
    expect(retry.status).toBe(200)
    expect(retry.body.registrationId).toBe(r.body.registrationId)
    expect(await regs(slug)).toHaveLength(1)
  }, T)

  it('D2 · free manual approval still sends nothing at registration', async () => {
    const slug = await seedEvent('d2', { manual: true })
    const r = await call(submit, 'submit', body(slug, ++keySeq))
    expect(r.status).toBe(200)
    expect(h.emails).toEqual([])
  }, T)
})
