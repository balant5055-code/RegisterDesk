// R-F — against the REAL Firestore + Auth emulators and the REAL routes / transactions:
//   A · a settled paid registration's owner (registrations.uid) is the uid the INTENT recorded at create-order; the
//       session presenting the payment at verify-payment never replaces it, and links a guest checkout only by a
//       VERIFIED email equal to the buyer's. Body-supplied identity is ignored; organizer identity is unchanged.
//   B · the full-refund transition (finalizePendingRegistrationRefund) mirrors only what the authoritative intent
//       tally accepted: counted / already counted → the tally's sum; declined (manual conflict, partial) → nothing.
// Harness as PL-A2 (in-memory Razorpay, stubbed fees / email / inbox / Sentry). Private namespace only.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR && process.env.FIREBASE_AUTH_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = process.pid
const OWNER = `rf-owner-${P}`
const KEY_SECRET = 'rf_key_secret'
const PRICE_RUPEES = 500
const PRICE = PRICE_RUPEES * 100

const h = vi.hoisted(() => ({ seq: 0, payments: new Map<string, Array<Record<string, unknown>>>() }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_rf', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_rf_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => { for (const l of h.payments.values()) { const p = l.find(x => x.id === id); if (p) return p } throw new Error('payment not found') },
      refund: async () => { throw new Error('NO REFUNDS in this suite') },
    },
  },
}))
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
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))

const PASS = { id: 'p1', name: 'General', type: 'paid', price: PRICE_RUPEES, earlyBirdEnabled: false, unlimited: false, quantity: 500, visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } }
/** per-run unique (Auth emulator emails persist across runs); applied to BOTH the account and the checkout */
const em = (e: string) => e.replace('@', `.${P}@`)
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')

describeEmu('R-F · settlement ownership + full-refund mirror (real routes, real emulators)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let auth: import('firebase-admin/auth').Auth
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let refunds: typeof import('@/lib/refunds/registrationRefunds')
  let mirror: typeof import('@/lib/refunds/refundMirrorReconciliation')
  let n = 0
  const slug = `rf-${P}`

  async function user(tag: string, email: string | null, emailVerified = true): Promise<{ uid: string; token: string }> {
    const uid = `rf-${tag}-${P}`
    await auth.deleteUser(uid).catch(() => undefined)
    await auth.createUser({ uid, ...(email ? { email: em(email), emailVerified } : {}) })
    const custom = await auth.createCustomToken(uid)
    const host = process.env.FIREBASE_AUTH_EMULATOR_HOST
    const res = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: custom, returnSecureToken: true }) })
    const body = await res.json() as { idToken?: string }
    if (!body.idToken) throw new Error('no idToken')
    return { uid, token: body.idToken }
  }
  const hdr = (token?: string) => ({ 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) })
  async function buy(email: string, token?: string): Promise<string> {
    const key = `rfKey${++n}`.padEnd(17, 'A')
    const r = await createOrder(new NextRequest('http://x/api/registrations/create-order', { method: 'POST', headers: hdr(token), body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Buyer', email: em(email) }, formResponses: {}, idempotencyKey: key, termsAccepted: true }) }))
    const b = await r.json() as { orderId?: string }
    if (!b.orderId) throw new Error(`create-order ${r.status}: ${JSON.stringify(b)}`)
    return b.orderId
  }
  async function pay(orderId: string, token?: string, extraBody: Record<string, unknown> = {}) {
    const payId = `pay_rf_${P}_${++n}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR', fee: 1180, tax: 180, method: 'upi' }])
    const r = await verify(new NextRequest('http://x/api/registrations/verify-payment', { method: 'POST', headers: hdr(token), body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId), ...extraBody }) }))
    const b = await r.json() as { success?: boolean; registrationId?: string }
    expect(b.success, JSON.stringify(b)).toBe(true)
    return { registrationId: b.registrationId!, payId }
  }
  const regOf = async (id: string) => (await db.doc(`registrations/${id}`).get()).data()!
  const intentOf = async (id: string) => (await db.doc(`paymentIntents/${id}`).get()).data()!

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    ;({ adminDb: db, adminAuth: auth } = await import('@/lib/firebase/admin'))
    await import('@/lib/razorpay/client')
    const rzp = (await import('@/lib/payments/providers')).resolvePaymentProvider('razorpay')
    await rzp.verifyCheckoutSignature({ providerOrderId: 'warm', providerPaymentId: 'warm', signature: '00' })
    await rzp.fetchOrderPayments('warm')
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    refunds = await import('@/lib/refunds/registrationRefunds')
    mirror = await import('@/lib/refunds/refundMirrorReconciliation')
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: 'R-F' }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
  }, T)

  // ═══ A · ownership ════════════════════════════════════════════════════════════════════════════════════════════
  it('A1 · ANOTHER USER\'s session at verify never takes the registration: the intent\'s owner is kept', async () => {
    const a = await user('a1', 'a1@rf.test'), b = await user('b1', 'b1@rf.test')
    const orderId = await buy('a1@rf.test', a.token)
    expect((await intentOf(orderId)).uid).toBe(a.uid)
    const { registrationId } = await pay(orderId, b.token)
    const reg = await regOf(registrationId)
    expect(reg.uid).toBe(a.uid)                                       // pre-R-F: b.uid
    expect(reg.organizerUid).toBe(OWNER)                              // organizer identity from the event, unchanged
  }, T)

  it('A2 · the SAME signed-in buyer at both steps → unchanged; a guest with no session → still a guest', async () => {
    const a = await user('a2', 'a2@rf.test')
    const own = await pay(await buy('a2@rf.test', a.token), a.token)
    expect((await regOf(own.registrationId)).uid).toBe(a.uid)
    const guest = await pay(await buy('guest2@rf.test'))
    expect((await regOf(guest.registrationId)).uid).toBeUndefined()
  }, T)

  it('A3 · a GUEST checkout is linked only by a VERIFIED, matching email — never another account, never unverified', async () => {
    const same = await user('a3', 'buyer3@rf.test')
    const linked = await pay(await buy('Buyer3@rf.test'), same.token)
    expect((await regOf(linked.registrationId)).uid).toBe(same.uid)    // the buyer who signed in after create-order
    const other = await user('b3', 'other3@rf.test')
    const notOther = await pay(await buy('buyer3b@rf.test'), other.token)
    expect((await regOf(notOther.registrationId)).uid).toBeUndefined()
    const unverified = await user('c3', 'buyer3c@rf.test', false)
    const notUnverified = await pay(await buy('buyer3c@rf.test'), unverified.token)
    expect((await regOf(notUnverified.registrationId)).uid).toBeUndefined()
    const noEmail = await user('d3', null)
    const notPhoneOnly = await pay(await buy('buyer3d@rf.test'), noEmail.token)
    expect((await regOf(notPhoneOnly.registrationId)).uid).toBeUndefined()
  }, T)

  it('A4 · an ORGANIZER / staff session verifying a guest\'s payment does not become its owner', async () => {
    await auth.deleteUser(OWNER).catch(() => undefined)
    await auth.createUser({ uid: OWNER, email: `owner${P}@rf.test`, emailVerified: true })
    const host = process.env.FIREBASE_AUTH_EMULATOR_HOST
    const custom = await auth.createCustomToken(OWNER)
    const tok = ((await (await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: custom, returnSecureToken: true }) })).json()) as { idToken: string }).idToken
    const r = await pay(await buy('guest4@rf.test'), tok)
    const reg = await regOf(r.registrationId)
    expect(reg.uid).toBeUndefined()
    expect(reg.organizerUid).toBe(OWNER)
  }, T)

  it('A5 · BODY-supplied identity (uid, registrationId) is ignored: a fresh server registration, the victim untouched', async () => {
    const a = await user('a5', 'a5@rf.test')
    const victim = `rf-victim-${P}`
    await db.doc(`registrations/${victim}`).set({ eventSlug: slug, organizerUid: OWNER, uid: 'victim-uid', status: 'confirmed', paymentStatus: 'paid', amount: PRICE })
    const before = await regOf(victim)
    const orderId = await buy('a5@rf.test', a.token)
    const r = await pay(orderId, undefined, { uid: 'attacker-uid', registrationId: victim, uidOverride: 'attacker-uid' })
    expect(r.registrationId).not.toBe(victim)
    expect((await regOf(r.registrationId)).uid).toBe(a.uid)
    expect(await regOf(victim)).toEqual(before)
    expect((await intentOf(orderId)).registrationId).toBe(r.registrationId)
  }, T)

  it('A6 · an intent ALREADY settled to a registration: a later verify by another session changes neither the link nor the owner', async () => {
    const a = await user('a6', 'a6@rf.test'), b = await user('b6', 'b6@rf.test')
    const orderId = await buy('a6@rf.test', a.token)
    const first = await pay(orderId, a.token)
    const payId = (h.payments.get(orderId) ?? [])[0].id as string
    const again = await verify(new NextRequest('http://x/api/registrations/verify-payment', { method: 'POST', headers: hdr(b.token), body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) }) }))
    const body = await again.json() as { registrationId?: string }
    expect(body.registrationId).toBe(first.registrationId)
    expect((await intentOf(orderId)).registrationId).toBe(first.registrationId)
    expect((await regOf(first.registrationId)).uid).toBe(a.uid)
  }, T)

  // ═══ B · the full-refund transition's mirror ═════════════════════════════════════════════════════════════════
  type M = { regId: string; orderId: string; payId: string; refundId: string; opId: string }
  async function claimed(o: { claimPaise?: number; tally?: Record<string, number>; manual?: Record<string, number>; mirror?: number } = {}): Promise<M> {
    const k = ++n
    const regId = `rf-m-${P}-${k}`, orderId = `order_rfm_${P}_${k}`, payId = `pay_rfm_${P}_${k}`, refundId = `rfnd_rfm_${P}_${k}`, opId = `op_rfm_${P}_${k}`
    const claimPaise = o.claimPaise ?? 3000
    await db.doc(`registrations/${regId}`).set({
      organizerUid: OWNER, eventSlug: `${slug}-m`, status: 'confirmed', paymentStatus: 'refund_pending', amount: 3000, paymentId: payId, paymentOrderId: orderId,
      refundClaim: { paymentId: payId, amountPaise: claimPaise, by: OWNER, operationId: opId }, ...(o.mirror !== undefined ? { gatewayRefundedPaise: o.mirror } : {}),
    })
    await db.doc(`paymentIntents/${orderId}`).set({
      amount: 3000, currency: 'INR', provider: 'razorpay', registrationId: regId, paymentId: payId, organizerUid: OWNER, eventSlug: `${slug}-m`, status: 'paid',
      refundOperations: { [opId]: { operationId: opId, kind: 'final', amountPaise: claimPaise, status: 'initiated', refundId, by: OWNER, createdAtMs: Date.now(), leaseUntilMs: Date.now() } },
      refundOpsInFlight: true, ...(o.tally ? { gatewayRefundsPaise: o.tally } : {}), ...(o.manual ? { manualRefundsPaise: o.manual } : {}),
    })
    await refunds.ensureRegistrationRefundRecord({ razorpayRefundId: refundId, gatewayPaymentId: payId, gatewayOrderId: orderId, amountPaise: claimPaise, origin: 'organizer', initiatedBy: OWNER, reason: 'organizer_initiated', registrationId: regId, eventSlug: `${slug}-m`, organizerUid: OWNER, metadata: { refundOperationId: opId, refundKind: 'final', gatewayStatus: 'processed' } })
    return { regId, orderId, payId, refundId, opId }
  }
  const routeFinalize = (m: M, amount = 3000) => refunds.finalizePendingRegistrationRefund(m.regId, { refundId: m.refundId, amountPaise: amount, gatewayPaymentId: m.payId }, { orderId: m.orderId, operationId: m.opId })
  const webhookFinalize = (m: M, amount = 3000) => refunds.finalizePendingRegistrationRefund(m.regId, { refundId: m.refundId, amountPaise: amount, gatewayPaymentId: m.payId }, { claimRecord: true, orderId: m.orderId })
  const sum = (v: unknown) => Object.values((v ?? {}) as Record<string, number>).reduce((t, x) => t + x, 0)

  it('B1 · full refund COUNTED by the transition: the mirror equals the authoritative tally', async () => {
    const m = await claimed()
    expect(await routeFinalize(m)).toBe('won')
    const i = await intentOf(m.orderId), r = await regOf(m.regId)
    expect(i.gatewayRefundsPaise).toEqual({ [m.refundId]: 3000 })
    expect(r.gatewayRefundedPaise).toBe(sum(i.gatewayRefundsPaise))
    expect(r).toMatchObject({ paymentStatus: 'refunded', refundAmount: 3000 })
  }, T)

  it('B2 · DUPLICATE webhook: counted once by the counter; the transition recomputes, never increments', async () => {
    const m = await claimed()
    expect((await refunds.accumulatePaymentRefund(m.orderId, m.refundId, 3000, { noteOperationId: m.opId })).kind).toBe('full')
    expect((await refunds.accumulatePaymentRefund(m.orderId, m.refundId, 3000, { noteOperationId: m.opId })).kind).toBe('duplicate')
    expect(await webhookFinalize(m)).toBe('won')
    expect(await routeFinalize(m)).toBe('already_refunded')
    expect((await intentOf(m.orderId)).gatewayRefundsPaise).toEqual({ [m.refundId]: 3000 })
    expect((await regOf(m.regId)).gatewayRefundedPaise).toBe(3000)
  }, T)

  it('B3 · MANUAL refund conflict: the tally declines the count → the mirror is NOT inflated; manual accounting separate', async () => {
    const m = await claimed({ manual: { [`mr_${P}`]: 1000 } })
    expect(await routeFinalize(m)).toBe('won')
    const i = await intentOf(m.orderId), r = await regOf(m.regId)
    expect(i.gatewayRefundsPaise).toBeUndefined()                      // declined by the authority
    expect(i.manualRefundsPaise).toEqual({ [`mr_${P}`]: 1000 })
    expect(r.gatewayRefundedPaise).toBeUndefined()                     // pre-R-F: 3000
    expect(r.paymentStatus).toBe('refunded')                           // the transition itself unchanged
    expect((await mirror.reconcileRefundMirror(m.orderId)).outcome).toBe('consistent')
  }, T)

  it('B4 · a refund DECLINED by the counter (not the full amount) leaves the mirror exactly as it was', async () => {
    const m = await claimed({ claimPaise: 2000, tally: { [`rfnd_prev_${P}`]: 500 }, mirror: 500 })
    expect(await routeFinalize(m, 2000)).toBe('won')
    expect((await intentOf(m.orderId)).gatewayRefundsPaise).toEqual({ [`rfnd_prev_${P}`]: 500 })
    expect((await regOf(m.regId)).gatewayRefundedPaise).toBe(500)      // pre-R-F: 2500
  }, T)

  it('B5 · an existing HIGHER mirror is never lowered by the transition', async () => {
    const m = await claimed({ mirror: 3500 })
    expect(await routeFinalize(m)).toBe('won')
    expect((await intentOf(m.orderId)).gatewayRefundsPaise).toEqual({ [m.refundId]: 3000 })
    expect((await regOf(m.regId)).gatewayRefundedPaise).toBe(3500)
    expect(await mirror.reconcileRefundMirror(m.orderId)).toEqual({ outcome: 'review', reason: 'mirror_exceeds_tally' })
  }, T)

  it('B6 · CONCURRENT transition, webhook count and reconciliation: the mirror always ends equal to the tally', async () => {
    for (let i = 0; i < 4; i++) {
      const m = await claimed()
      await Promise.all([
        routeFinalize(m),
        refunds.accumulatePaymentRefund(m.orderId, m.refundId, 3000, { noteOperationId: m.opId }),
        mirror.reconcileRefundMirror(m.orderId),
      ])
      const t = await intentOf(m.orderId)
      expect(t.gatewayRefundsPaise).toEqual({ [m.refundId]: 3000 })
      expect((await regOf(m.regId)).gatewayRefundedPaise).toBe(3000)
    }
  }, T)
})
