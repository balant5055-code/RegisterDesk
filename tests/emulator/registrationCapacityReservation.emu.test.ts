// RD-B11 · Phase 2 — D1 (no approving / restoring a refunded payment), D4 (no cancelling a paid
// pending registration before its refund completes) and R1 (paid registrations awaiting approval
// RESERVE their seat) — real settlement and registration transactions on the Firestore emulator.
// Stubbed exactly as registrationOutcomes.emu (gate, rate limiters, fee plan, payment PROVIDER,
// confirmation email): no gateway, email or WhatsApp message leaves the machine. A refund is
// represented by the paymentStatus the refund finalizer writes ('refund_pending' → 'refunded').

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `rsv${process.pid}`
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

describeEmu('RD-B11 · refunded-payment guards and paid-pending seat reservation', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  let settle: typeof import('@/lib/payments/settleCapturedRegistration')['settleCapturedRegistration']
  let regsLib: typeof import('@/lib/firebase/firestore/registrations')
  const slugs: string[] = []
  let keySeq = 0

  async function seedEvent(key: string, o: { paid?: boolean; manual?: boolean; capacity?: number; passQty?: number } = {}) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    const paid = o.paid !== false
    await adminDb.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: o.capacity ?? 500,
      eventType: 'conference', eventSubtype: null,
      pricing: { eventType: paid ? 'paid' : 'free', passes: [{ id: 'p1', name: 'Entry', type: paid ? 'paid' : 'free', price: paid ? 500 : 0,
        earlyBirdEnabled: false, unlimited: false, quantity: o.passQty ?? 500, visibility: 'public', status: 'active' }] },
      eventDetails: { info: { name: `Reserve ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], registrationRules: {} },
      accessControl: { type: 'open', confirmationMode: o.manual === false ? 'auto' : 'manual' },
    })
    return slug
  }
  const body = (slug: string, n: number) => JSON.stringify({
    slug, passId: 'p1', attendee: { name: 'Attendee', email: `r${n}@rd.test`, phone: `+9171000${String(n).padStart(5, '0')}` },
    formResponses: {}, idempotencyKey: `${P}key${String(n).padStart(12, '0')}`, termsAccepted: true,
  })
  const call = async (route: (r: NextRequest) => Promise<Response>, p: string, raw: string) => {
    const res = await route(new NextRequest(`http://x/api/registrations/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const reg = async (id: unknown) => (await adminDb.doc(`registrations/${String(id)}`).get()).data() as Json
  const regs = async (slug: string) => (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs
  const counter = async (slug: string) => ((await adminDb.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json
  const seats = async (slug: string) => {
    const c = await counter(slug)
    return {
      total: Number(c.totalCount ?? 0), reserved: Number(c.reservedCount ?? 0), pending: Number(c.pendingCount ?? 0),
      passTotal: Number((c.passCounts as Json | undefined)?.p1 ?? 0), passReserved: Number((c.reservedPassCounts as Json | undefined)?.p1 ?? 0),
    }
  }

  /** create-order → the captured payment settled (webhook path). Returns the settle outcome. */
  async function pay(slug: string) {
    const n = ++keySeq
    const r = await call(createOrder, 'create-order', body(slug, n))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const orderId = String(r.body.orderId)
    const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data() as Json
    return settle({ orderId, paymentId: `pay_${P}_${n}`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' }) as Promise<{ kind: string; registrationId?: string; reason?: string }>
  }
  async function paidPending(slug: string) {
    const res = await pay(slug)
    expect(res.kind).toBe('settled')
    return String(res.registrationId)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    regsLib = await import('@/lib/firebase/firestore/registrations')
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

  // ─── R1 · reservation at settlement, bounded by capacity ─────────────────────

  it('R1a · a paid pending registration reserves its seat; once capacity is reserved the next payment is HELD, not registered', async () => {
    const slug = await seedEvent('r1a', { capacity: 2 })
    const a = await paidPending(slug), b = await paidPending(slug)
    for (const id of [a, b]) expect(await reg(id)).toMatchObject({ status: 'pending', paymentStatus: 'paid', capacityReserved: true })
    expect(await seats(slug)).toMatchObject({ total: 0, reserved: 2, pending: 2, passReserved: 2 })
    expect(await pay(slug)).toMatchObject({ kind: 'held', reason: 'EVENT_CAPACITY_FULL' })   // the existing review hold
    expect((await regs(slug)).length).toBe(2)
  }, T)

  it('R1b · pass quantity counts reservations too', async () => {
    const slug = await seedEvent('r1b', { capacity: 100, passQty: 1 })
    await paidPending(slug)
    expect(await pay(slug)).toMatchObject({ kind: 'held', reason: 'PASS_CAPACITY_FULL' })
  }, T)

  it('R1c · approval converts the reservation into ONE confirmed seat (no double count)', async () => {
    const slug = await seedEvent('r1c', { capacity: 1 })
    const id = await paidPending(slug)
    await regsLib.approveRegistration(id, OWNER)          // capacity 1 is "full" with the reservation — approval still succeeds
    expect(await reg(id)).toMatchObject({ status: 'confirmed', capacityReserved: false })
    expect(await seats(slug)).toMatchObject({ total: 1, reserved: 0, pending: 0, passTotal: 1, passReserved: 0 })
    expect(await pay(slug)).toMatchObject({ kind: 'held', reason: 'EVENT_CAPACITY_FULL' })   // the confirmed seat still bounds
  }, T)

  it('R1d · a free registration cannot take a seat reserved for a paid registration awaiting approval', async () => {
    const slug = await seedEvent('r1d', { capacity: 1 })
    await paidPending(slug)
    await adminDb.doc(`events/${slug}`).update({
      'pricing.passes': [
        { id: 'p1', name: 'Entry', type: 'paid', price: 500, earlyBirdEnabled: false, unlimited: false, quantity: 500, visibility: 'public', status: 'active' },
        { id: 'p2', name: 'Free', type: 'free', price: 0, earlyBirdEnabled: false, unlimited: false, quantity: 500, visibility: 'public', status: 'active' },
      ],
      'accessControl.confirmationMode': 'auto',
    })
    const n = ++keySeq
    const r = await call(submit, 'submit', JSON.stringify({ ...JSON.parse(body(slug, n)), passId: 'p2' }))
    expect(r.status, JSON.stringify(r.body)).not.toBe(200)
    expect((await seats(slug)).total).toBe(0)
  }, T)

  it('R1e · rejection / cancellation after a COMPLETED refund releases the seat exactly once', async () => {
    const slug = await seedEvent('r1e', { capacity: 5 })
    const a = await paidPending(slug), b = await paidPending(slug)
    expect((await seats(slug)).reserved).toBe(2)
    for (const id of [a, b]) await adminDb.doc(`registrations/${id}`).update({ paymentStatus: 'refunded' })
    await regsLib.rejectRegistration(a, OWNER)
    expect(await reg(a)).toMatchObject({ status: 'rejected', capacityReserved: false })
    expect(await seats(slug)).toMatchObject({ reserved: 1, passReserved: 1, pending: 1 })
    await expect(regsLib.rejectRegistration(a, OWNER)).rejects.toMatchObject({ name: 'AlreadyRejectedError' })
    await regsLib.cancelRegistration(b, OWNER)
    expect(await reg(b)).toMatchObject({ status: 'cancelled', capacityReserved: false })
    expect(await seats(slug)).toMatchObject({ reserved: 0, passReserved: 0, pending: 0, total: 0 })
    await expect(regsLib.cancelRegistration(b, OWNER)).rejects.toMatchObject({ name: 'AlreadyCancelledError' })
    expect((await seats(slug)).reserved).toBe(0)                        // never negative, never twice
  }, T)

  it('R1f · concurrent settlements never reserve beyond capacity', async () => {
    const slug = await seedEvent('r1f', { capacity: 3 })
    const n0 = keySeq
    keySeq += 6
    const orders = await Promise.all([1, 2, 3, 4, 5, 6].map(async i => {
      const r = await call(createOrder, 'create-order', body(slug, n0 + i))
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      return { orderId: String(r.body.orderId), i }
    }))
    const results = await Promise.all(orders.map(async ({ orderId, i }) => {
      const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data() as Json
      return settle({ orderId, paymentId: `pay_${P}_c${i}`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' }) as Promise<{ kind: string }>
    }))
    expect(results.filter(r => r.kind === 'settled')).toHaveLength(3)
    expect(results.filter(r => r.kind === 'held')).toHaveLength(3)
    expect(await seats(slug)).toMatchObject({ reserved: 3, pending: 3, total: 0 })
  }, T)

  it('R1g · legacy: a paid pending registration WITHOUT a reservation (settled before R1) approves with the capacity check', async () => {
    const slug = await seedEvent('r1g', { capacity: 1 })
    const id = await paidPending(slug)
    const { FieldValue } = await import('firebase-admin/firestore')
    await adminDb.doc(`registrations/${id}`).update({ capacityReserved: FieldValue.delete() })
    await adminDb.doc(`registrationCounters/${slug}`).update({ reservedCount: 0, 'reservedPassCounts.p1': 0 })
    await regsLib.approveRegistration(id, OWNER)
    expect(await seats(slug)).toMatchObject({ total: 1, reserved: 0 })
  }, T)

  // ─── D1 · refunded payments are never confirmed ────────────────────────────────

  it('D1a · approving a refunded / refunding paid registration is refused and changes NO counter', async () => {
    const slug = await seedEvent('d1a', { capacity: 10 })
    for (const ps of ['refund_pending', 'refunded'] as const) {
      const id = await paidPending(slug)
      await adminDb.doc(`registrations/${id}`).update({ paymentStatus: ps })
      const before = await counter(slug)
      await expect(regsLib.approveRegistration(id, OWNER)).rejects.toMatchObject({
        name: 'PaymentNotApprovableError', reason: ps === 'refunded' ? 'REFUNDED' : 'REFUND_IN_PROGRESS',
      })
      expect(await reg(id)).toMatchObject({ status: 'pending' })
      const after = await counter(slug)
      for (const k of ['totalCount', 'revenuePaise', 'pendingCount', 'reservedCount']) expect(after[k], k).toEqual(before[k])
    }
  }, T)

  it('D1b · the approve and bulk-approve routes map the refusal (409 / per-item reason)', async () => {
    const { readFileSync } = await import('node:fs')
    const single = readFileSync('app/api/organizer/registrations/[registrationId]/approve/route.ts', 'utf8').replace(/\r\n/g, '\n')
    expect(single).toContain('if (err instanceof PaymentNotApprovableError) {')
    expect(single).toContain('PAID_APPROVAL_MESSAGE[err.reason], code: err.reason }, { status: 409 })')
    const bulk = readFileSync('app/api/organizer/registrations/bulk-approve/route.ts', 'utf8').replace(/\r\n/g, '\n')
    expect(bulk).toContain("err instanceof PaymentNotApprovableError)     reason = err.reason === 'REFUND_IN_PROGRESS' ? 'Refund in progress' : 'Refunded'")
  }, T)

  it('D1c · restoring a cancelled registration whose payment was refunded is refused (no back door to D1)', async () => {
    const slug = await seedEvent('d1c', { capacity: 10, manual: false })
    const res = await pay(slug)
    expect(res.kind).toBe('settled')
    const id = String(res.registrationId)
    await adminDb.doc(`registrations/${id}`).update({ paymentStatus: 'refunded' })
    await regsLib.cancelRegistration(id, OWNER)                            // a confirmed registration may be cancelled
    const before = await counter(slug)
    await expect(regsLib.restoreRegistration(id, OWNER)).rejects.toMatchObject({ name: 'PaymentNotApprovableError', reason: 'REFUNDED' })
    expect((await reg(id)).status).toBe('cancelled')
    expect((await counter(slug)).totalCount).toEqual(before.totalCount)
  }, T)

  // ─── D4 · cancel follows the refund-before-rejection rule ───────────────────────

  it('D4 · a paid PENDING registration cannot be cancelled until its refund has completed; free pending is unchanged', async () => {
    const slug = await seedEvent('d4', { capacity: 10 })
    const id = await paidPending(slug)
    await expect(regsLib.cancelRegistration(id, OWNER)).rejects.toMatchObject({ name: 'PaymentNotRefundedError', reason: 'REFUND_REQUIRED' })
    await adminDb.doc(`registrations/${id}`).update({ paymentStatus: 'refund_pending' })
    await expect(regsLib.cancelRegistration(id, OWNER)).rejects.toMatchObject({ name: 'PaymentNotRefundedError', reason: 'REFUND_IN_PROGRESS' })
    expect(await reg(id)).toMatchObject({ status: 'pending', capacityReserved: true })
    expect((await seats(slug)).reserved).toBe(1)
    await adminDb.doc(`registrations/${id}`).update({ paymentStatus: 'refunded' })
    await regsLib.cancelRegistration(id, OWNER)
    expect((await reg(id)).status).toBe('cancelled')
    expect((await seats(slug)).reserved).toBe(0)

    const free = await seedEvent('d4free', { paid: false })
    const n = ++keySeq
    const r = await call(submit, 'submit', body(free, n))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect((await reg(r.body.registrationId)).status).toBe('pending')
    await regsLib.cancelRegistration(String(r.body.registrationId), OWNER)
    expect((await reg(r.body.registrationId)).status).toBe('cancelled')
  }, T)

  // ─── R1 · a COMPLETED refund releases the reservation (verification pass) ──────────────

  /** Put a paid pending registration into refund_pending, as the Super Admin refund route does. */
  async function refundPending(id: string) {
    const r = await reg(id)
    await adminDb.doc(`registrations/${id}`).update({ paymentStatus: 'refund_pending' })
    return { refundId: `rfnd_${id}`, amountPaise: Number(r.amount), gatewayPaymentId: String(r.paymentId) }
  }

  it('R1h · the refund FINALIZER releases the seat atomically, exactly once; refund_pending alone keeps it; the later reject releases nothing', async () => {
    const { finalizePendingRegistrationRefund } = await import('@/lib/refunds/registrationRefunds')
    const slug = await seedEvent('r1h', { capacity: 1 })
    const id = await paidPending(slug)
    const refund = await refundPending(id)
    expect((await seats(slug)).reserved).toBe(1)                                   // merely pending: still held
    expect(await pay(slug)).toMatchObject({ kind: 'held', reason: 'EVENT_CAPACITY_FULL' })
    expect(await finalizePendingRegistrationRefund(id, refund)).toBe('won')
    expect(await reg(id)).toMatchObject({ status: 'pending', paymentStatus: 'refunded', capacityReserved: false })
    expect(await seats(slug)).toMatchObject({ reserved: 0, passReserved: 0, pending: 2 - 1 })   // the held 3rd payment never registered
    expect(await finalizePendingRegistrationRefund(id, refund)).toBe('already_refunded')         // replay
    const { releaseRefundedReservation } = await import('@/lib/firebase/firestore/registrationCounters')
    expect(await releaseRefundedReservation(id)).toBe(false)                                     // the retry-route path: already released
    expect((await seats(slug)).reserved).toBe(0)
    await expect(regsLib.approveRegistration(id, OWNER)).rejects.toMatchObject({ name: 'PaymentNotApprovableError' })
    await regsLib.rejectRegistration(id, OWNER)
    expect(await seats(slug)).toMatchObject({ reserved: 0, passReserved: 0, pending: 0 })        // never −1
    // The freed seat is available again.
    expect((await pay(slug)).kind).toBe('settled')
  }, T)

  it('R1i · the webhook claim path and the retry-route path release too — once each, never twice', async () => {
    const { claimRefundSideEffects } = await import('@/lib/refunds/registrationRefunds')
    const { releaseRefundedReservation } = await import('@/lib/firebase/firestore/registrationCounters')
    const slug = await seedEvent('r1i', { capacity: 5 })
    const a = await paidPending(slug), b = await paidPending(slug)
    // a · refund.processed webhook on a still-'paid' registration: claim + mark + release in one transaction.
    await adminDb.doc(`registrationRefunds/rfnd_${a}`).set({ registrationId: a, status: 'pending', amountPaise: 50_000 })
    const first = await claimRefundSideEffects(`rfnd_${a}`, { markRegistration: { registrationId: a, refundAmountPaise: 50_000 } })
    expect(first.claimed).toBe(true)
    const again = await claimRefundSideEffects(`rfnd_${a}`, { markRegistration: { registrationId: a, refundAmountPaise: 50_000 } })
    expect(again.claimed).toBe(false)                                                             // redelivery
    expect(await reg(a)).toMatchObject({ paymentStatus: 'refunded', capacityReserved: false })
    expect((await seats(slug)).reserved).toBe(1)
    // b · a path that marks 'refunded' outside a transaction, then calls the standalone release.
    await adminDb.doc(`registrations/${b}`).update({ paymentStatus: 'refunded' })
    expect(await Promise.all([releaseRefundedReservation(b), releaseRefundedReservation(b)])).toEqual(expect.arrayContaining([true, false]))
    expect(await seats(slug)).toMatchObject({ reserved: 0, passReserved: 0 })
    await adminDb.doc(`registrationRefunds/rfnd_${a}`).delete()
  }, T)

  it('R1j · a FREE pending registration is untouched by the refund release (it never reserved)', async () => {
    const { releaseRefundedReservation } = await import('@/lib/firebase/firestore/registrationCounters')
    const slug = await seedEvent('r1j', { paid: false })
    const n = ++keySeq
    const r = await call(submit, 'submit', body(slug, n))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const id = String(r.body.registrationId)
    expect(await reg(id)).not.toHaveProperty('capacityReserved')
    await adminDb.doc(`registrations/${id}`).update({ paymentStatus: 'refunded' })
    expect(await releaseRefundedReservation(id)).toBe(false)
    expect(await seats(slug)).toMatchObject({ reserved: 0, pending: 1 })
  }, T)

  // ─── R1 · reconciliation of reserved seats ─────────────────────────────────────────────

  it('R1k · reconciliation: confirmed and reserved are counted separately; drift is reported (dry run) and repaired from the registrations; a second run finds nothing; released and legacy counters are clean', async () => {
    const { reconcileOneEvent } = await import('@/lib/reconciliation/events')
    const slug = await seedEvent('r1k', { capacity: 10 })
    const conf = await paidPending(slug), held1 = await paidPending(slug), held2 = await paidPending(slug)
    await regsLib.approveRegistration(conf, OWNER)                                               // 1 confirmed, 2 reserved
    const reservedOnly = (m: Array<{ field: string }>) => m.filter(x => x.field === 'reservedCount')
    expect(reservedOnly(await reconcileOneEvent(slug, { events: true, passes: true }, false))).toEqual([])   // consistent

    // Corrupt the reservation counters (e.g. a lost write): the dry run reports, writes nothing.
    await adminDb.doc(`registrationCounters/${slug}`).update({ reservedCount: 7, 'reservedPassCounts.p1': 9 })
    const dry = reservedOnly(await reconcileOneEvent(slug, { events: true, passes: true }, false))
    expect(dry).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: 'event', expected: 2, actual: 7, repaired: false }),
      expect.objectContaining({ entityType: 'pass', expected: 2, actual: 9, repaired: false }),
    ]))
    expect(await seats(slug)).toMatchObject({ reserved: 7, passReserved: 9, total: 1 })
    // Repair: rebuilt from the registrations; the confirmed seat is untouched.
    await reconcileOneEvent(slug, { events: true, passes: true }, true)
    expect(await seats(slug)).toMatchObject({ reserved: 2, passReserved: 2, total: 1, passTotal: 1 })
    expect(reservedOnly(await reconcileOneEvent(slug, { events: true, passes: true }, true))).toEqual([])   // duplicate run: nothing

    // Released by a completed refund + rejection: expected 0, and the counter agrees.
    const { finalizePendingRegistrationRefund } = await import('@/lib/refunds/registrationRefunds')
    expect(await finalizePendingRegistrationRefund(held1, await refundPending(held1))).toBe('won')
    await regsLib.rejectRegistration(held1, OWNER)
    expect(reservedOnly(await reconcileOneEvent(slug, { events: true, passes: true }, false))).toEqual([])
    expect((await seats(slug)).reserved).toBe(1)
    expect(held2).toBeTruthy()

    // Legacy: a counter that never had reservation fields and no reserving registration ⇒ no finding.
    const legacy = await seedEvent('r1k-legacy', { paid: false })
    const n = ++keySeq
    expect((await call(submit, 'submit', body(legacy, n))).status).toBe(200)
    expect(reservedOnly(await reconcileOneEvent(legacy, { events: true, passes: true }, false))).toEqual([])
  }, T)
})
