// G1 final verification — the complete "Person A" attendee journey through the REAL routes and services:
//
//   Visit 1  guest registration for Event 1 (no login, no code, no account, no session)
//   Visit 2  OPTIONAL email-code sign-in with the same email → the history shows Event 1 with its ticket; another
//            person's registration is never visible; a typed email alone (no verified code) exposes nothing
//   Visit 3  sign out → guest registration for Event 2 (PAID: create-order → gateway capture → verify-payment)
//            without any sign-in; still no account
//
// REAL: registration gate, submit, create-order, verify-payment (HMAC + gateway capture check + settlement),
// request-otp, verify-otp, attendee session (HMAC cookie, epoch), registrations list/detail, tickets, logout.
// Stubbed: the Razorpay SDK (in-memory gateway — no network, no real payment), email sending (captured), rate
// limiters, fee plan/config, Sentry, `after()` (run by hand), and the cookie jar (in memory, like a browser).
// EMULATOR (Firestore + Auth).

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `jg1${process.pid}`
const OWNER = `${P}-owner`
const KEY_SECRET = 'journey_key_secret'
const PRICE_RUPEES = 750
const PRICE = PRICE_RUPEES * 100

const h = vi.hoisted(() => ({
  after: [] as Array<() => unknown>,
  sent:  [] as Array<{ to: string; code: string }>,
  jar:   new Map<string, string>(),
  seq: 0,
  payments: new Map<string, Array<Record<string, unknown>>>(),
  orders: [] as string[],
}))

vi.mock('next/server', async orig => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => unknown) => { h.after.push(fn) },
}))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (h.jar.has(name) ? { name, value: h.jar.get(name)! } : undefined),
    set: (name: string, value: string, opts?: { maxAge?: number }) => {
      if (opts?.maxAge === 0 || value === '') h.jar.delete(name)
      else h.jar.set(name, value)
    },
    delete: (name: string) => { h.jar.delete(name) },
  }),
  headers: async () => new Headers(),
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_journey', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => {
        const id = `order_${P}_${++h.seq}`
        h.orders.push(id)
        return { id, amount: o.amount, currency: o.currency, status: 'created' }
      },
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async () => { throw new Error('NO REFUNDS in this suite') },
    },
  },
}))
vi.mock('@/lib/rateLimit/shared', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit/shared')>()),
  consumeSharedLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit')>()),
  checkRateLimit: () => ({ allowed: true, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      isAvailable: () => true,
      send: async (_type: unknown, payload: { to: string; code: string }) => {
        h.sent.push({ to: payload.to, code: payload.code })
        return { success: true, messageId: `msg-${payload.to}` }
      },
    },
  }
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
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({
  sendConfirmationEmail: async () => undefined,
  sendConfirmationEmailOutcome: async () => ({ kind: 'sent' }),
  sendConfirmationWhatsApp: async () => undefined,
}))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({
  ...(await orig<typeof import('@/lib/monitoring/sentry')>()),
  captureFinancialError: () => undefined,
}))

type Json = Record<string, unknown>
const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Json })
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')

describeEmu('G1 · Person A — guest → optional email-code history → sign out → guest again (real routes, emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  let verifyPayment: (r: NextRequest) => Promise<Response>
  let requestOtp: (r: NextRequest) => Promise<Response>
  let verifyOtp: (r: NextRequest) => Promise<Response>
  let logout: () => Promise<Response>
  let me: () => Promise<Response>
  let listRegs: (r: NextRequest) => Promise<Response>
  let listTickets: (r: NextRequest) => Promise<Response>
  let regDetail: (r: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
  const slugs: string[] = []
  let keySeq = 0

  // Person A types a mixed-case address with spaces; everything must key on the normalised form.
  const A_TYPED = `  Person.A.${P}@Example.TEST `
  const A = `person.a.${P}@example.test`
  const B = `person.b.${P}@example.test`
  const authUsersBefore = { n: 0 }

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new NextRequest(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.20.30.40', 'user-agent': 'journey-test', ...headers },
    body: JSON.stringify(body),
  })
  const get = (path: string) => new NextRequest(`http://localhost${path}`, { headers: { 'x-forwarded-for': '10.20.30.40' } })
  async function runAfter() { const fns = h.after.splice(0); for (const f of fns) await f() }

  async function seedEvent(key: string, paid: boolean, accessControl: Json) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 100,
      pricing: { eventType: paid ? 'paid' : 'free', feeModel: 'organizer_absorbs', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] },
        passes: [{ id: 'p1', name: paid ? 'Paid Entry' : 'Free Entry', type: paid ? 'paid' : 'free', price: paid ? PRICE_RUPEES : 0, earlyBirdEnabled: false,
          unlimited: false, quantity: 100, visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } }] },
      eventDetails: { info: { name: `Journey ${key}` }, schedule: { startDate: '2099-12-30', endDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      // every former "Login & Identity" toggle at its strictest — none of it may matter any more
      registrationForm: { sections: [], registrationRules: { requireLogin: true, allowGuestRegistration: false, requireEmailVerification: true,
        requireMobileVerification: true, limitPerEmail: true, limitPerMobile: false } },
      accessControl,
    })
    return slug
  }
  const regBody = (slug: string, email: string, extra: Json = {}) => ({
    slug, passId: 'p1', attendee: { name: 'Person A', email, phone: '+919811122233' }, formResponses: {}, termsAccepted: true,
    idempotencyKey: `${P}key${String(++keySeq).padStart(12, '0')}`, ...extra,
  })
  const regsOf = async (slug: string) => (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs.map(d => ({ id: d.id, ...d.data() } as Json))

  /** Step 4 / 14 — no attendee identity of any kind exists for Person A. */
  async function expectNoIdentity(label: string) {
    expect(await adminAuth.getUserByEmail(A).catch(() => null), `${label}: firebase user`).toBeNull()
    expect((await db.collection('attendees').where('email', '==', A).get()).size, `${label}: attendees`).toBe(0)
    expect((await db.collection('attendees').where('normalizedEmail', '==', A).get()).size, `${label}: attendees(norm)`).toBe(0)
    expect((await db.collection('users').where('email', '==', A).get()).size, `${label}: users`).toBe(0)
    expect((await db.doc(`attendeeAccountClaims/${A}`).get()).exists, `${label}: account claim`).toBe(false)
    expect((await adminAuth.listUsers(1000)).users.length, `${label}: auth user count`).toBe(authUsersBefore.n)
  }
  const sessionsOf = async (email: string) => (await db.collection('attendeeSessions').where('attendeeEmailNormalized', '==', email).get()).docs

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db, adminAuth } = await import('@/lib/firebase/admin'))
    await import('@/lib/razorpay/client')                         // load the mocked SDK before any lazy import (harness)
    const rzp = (await import('@/lib/payments/providers')).resolvePaymentProvider('razorpay')
    await rzp.verifyCheckoutSignature({ providerOrderId: 'warm', providerPaymentId: 'warm', signature: '00' })
    await rzp.fetchOrderPayments('warm')
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
    ;({ POST: verifyPayment } = await import('@/app/api/registrations/verify-payment/route') as never)
    ;({ POST: requestOtp } = await import('@/app/api/attendee/auth/request-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/attendee/auth/verify-otp/route') as never)
    ;({ POST: logout } = await import('@/app/api/attendee/logout/route') as never)
    ;({ GET: me } = await import('@/app/api/attendee/me/route') as never)
    ;({ GET: listRegs } = await import('@/app/api/attendee/registrations/route') as never)
    ;({ GET: listTickets } = await import('@/app/api/attendee/tickets/route') as never)
    ;({ GET: regDetail } = await import('@/app/api/attendee/registrations/[id]/route') as never)
    authUsersBefore.n = (await adminAuth.listUsers(1000)).users.length
  }, T)

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs) await db.recursiveDelete(d.ref).catch(() => null)
      for (const c of ['paymentAttemptClaims', 'paymentIntents', 'platformTransactions']) {
        for (const d of (await db.collection(c).where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await d.ref.delete().catch(() => null)
      }
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const e of [A, B]) {
      for (const d of await sessionsOf(e)) await d.ref.delete().catch(() => null)
      for (const c of ['attendeeOtpRequests', 'attendeeOtpRateLimits', 'attendeeOtpFailures', 'attendeeSessionEpochs']) await db.doc(`${c}/${e}`).delete().catch(() => null)
    }
  }, T)

  it('the whole journey', async () => {
    // ── Visit 1 · steps 1–4: Event 1, guest registration, nothing else created ─────────────────────────────────
    const event1 = await seedEvent('event1', false, { type: 'approved_contacts', approvedContacts: [] })    // formerly the strictest gate
    expect(h.jar.size).toBe(0)
    const r1 = await json(await submit(post('/api/registrations/submit', regBody(event1, A_TYPED))))
    expect(r1.status, JSON.stringify(r1.body)).toBe(200)
    h.after.length = 0
    const regs1 = await regsOf(event1)
    expect(regs1).toHaveLength(1)
    const reg1 = regs1[0]
    expect(reg1.id).toBe(r1.body.registrationId)
    expect((reg1.attendee as Json).email).toBe(A)                                   // saved accurately (normalised)
    expect((reg1.attendee as Json).name).toBe('Person A')
    expect(reg1.status).toBe('confirmed')
    expect(String(reg1.ticketCode)).toMatch(/^RD-[A-Z0-9]{8}$/)                      // ticket issued
    expect(h.jar.size, 'no attendee cookie').toBe(0)
    expect(await sessionsOf(A), 'no attendee session').toHaveLength(0)
    await expectNoIdentity('after guest registration')

    // Person B — someone else's registration on the same event, for the isolation checks
    expect((await submit(post('/api/registrations/submit', regBody(event1, B)))).status).toBe(200)
    h.after.length = 0

    // ── A typed email alone exposes nothing: no session → 401 on every history endpoint ──────────────────────
    expect((await listRegs(get('/api/attendee/registrations'))).status).toBe(401)
    expect((await listTickets(get('/api/attendee/tickets'))).status).toBe(401)
    expect((await regDetail(get(`/api/attendee/registrations/${reg1.id}`), { params: Promise.resolve({ id: String(reg1.id) }) })).status).toBe(401)
    expect(await json(await me())).toEqual({ status: 200, body: { authenticated: false } })

    // ── Visit 2 · steps 5–6: optional sign-in by email code with the SAME email (typed differently) ──────────
    h.sent.length = 0
    const ask = await json(await requestOtp(post('/api/attendee/auth/request-otp', { email: A_TYPED })))
    expect(ask).toEqual({ status: 200, body: { success: true } })
    await runAfter()
    const mail = h.sent.find(s => s.to === A)
    expect(mail, 'a sign-in code is sent because Event 1 is on record for this email').toBeTruthy()
    // a wrong code first: generic refusal, no session
    const wrong = await json(await verifyOtp(post('/api/attendee/auth/verify-otp', { email: A, otp: mail!.code === '000000' ? '111111' : '000000' })))
    expect(wrong.status).toBe(400)
    expect(h.jar.size).toBe(0)
    const ok = await json(await verifyOtp(post('/api/attendee/auth/verify-otp', { email: A_TYPED, otp: mail!.code })))
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body).toMatchObject({ authenticated: true, email: A })
    expect(h.jar.size, 'session cookie set').toBe(1)
    expect(await sessionsOf(A)).toHaveLength(1)
    await expectNoIdentity('after optional sign-in')                                // a session is NOT an account
    // the code is single-use
    expect((await verifyOtp(post('/api/attendee/auth/verify-otp', { email: A, otp: mail!.code }))).status).toBe(400)

    // ── steps 7–8: history shows Event 1 exactly once with the correct ticket ────────────────────────────────
    const list = await json(await listRegs(get('/api/attendee/registrations')))
    expect(list.status).toBe(200)
    const items = list.body.items as Json[]
    expect(items.filter(i => i.eventSlug === event1)).toHaveLength(1)
    expect(items.map(i => i.registrationId)).toEqual([reg1.id])                     // ONLY Person A's own
    expect(items[0]).toMatchObject({ eventSlug: event1, eventName: 'Journey event1', status: 'confirmed', ticketCode: reg1.ticketCode,
      ticketPageUrl: `/tickets/${reg1.id}` })
    const tickets = await json(await listTickets(get('/api/attendee/tickets')))
    expect(tickets.status).toBe(200)
    expect(JSON.stringify(tickets.body)).toContain(String(reg1.ticketCode))
    const detail = await json(await regDetail(get(`/api/attendee/registrations/${reg1.id}`), { params: Promise.resolve({ id: String(reg1.id) }) }))
    expect(detail.status).toBe(200)
    expect(JSON.stringify(detail.body)).toContain(String(reg1.ticketCode))

    // ── step 9: another person's registration is never reachable ─────────────────────────────────────────────
    const regB = (await regsOf(event1)).find(r => (r.attendee as Json).email === B)!
    const bDetail = await regDetail(get(`/api/attendee/registrations/${regB.id}`), { params: Promise.resolve({ id: String(regB.id) }) })
    expect(bDetail.status).toBe(404)
    expect(JSON.stringify(list.body) + JSON.stringify(tickets.body)).not.toContain(B)
    expect(JSON.stringify(list.body) + JSON.stringify(tickets.body)).not.toContain(String(regB.ticketCode))

    // ── step 10: sign out ────────────────────────────────────────────────────────────────────────────────────
    expect((await logout()).status).toBe(200)
    expect(h.jar.size, 'cookie cleared').toBe(0)
    expect(await sessionsOf(A), 'session record removed').toHaveLength(0)
    expect((await listRegs(get('/api/attendee/registrations'))).status).toBe(401)
    expect(await json(await me())).toEqual({ status: 200, body: { authenticated: false } })

    // ── Visit 3 · steps 11–13: Event 2 (PAID), guest checkout, no sign-in ────────────────────────────────────
    const event2 = await seedEvent('event2', true, { type: 'open', confirmationMode: 'auto' })
    // a paid pass can never ride the free path
    expect((await submit(post('/api/registrations/submit', regBody(event2, A)))).status).toBe(400)
    h.after.length = 0
    const order = await json(await createOrder(post('/api/registrations/create-order', regBody(event2, A_TYPED, { amount: 1, price: 1 }))))
    expect(order.status, JSON.stringify(order.body)).toBe(200)
    expect(order.body.amount).toBe(PRICE)                                             // server price; client amount ignored
    const orderId = String(order.body.orderId)
    const payId = `pay_${P}_1`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR', fee: 1180, tax: 180, method: 'upi' }])
    // a forged signature settles nothing
    const forged = await verifyPayment(post('/api/registrations/verify-payment', { razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: 'f'.repeat(64) }))
    expect(forged.status).toBeGreaterThanOrEqual(400)
    expect(await regsOf(event2)).toHaveLength(0)
    const paid = await json(await verifyPayment(post('/api/registrations/verify-payment', { razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) })))
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    h.after.length = 0
    const regs2 = await regsOf(event2)
    expect(regs2).toHaveLength(1)
    const reg2 = regs2[0]
    expect(reg2.id).toBe(paid.body.registrationId)
    expect((reg2.attendee as Json).email).toBe(A)
    expect(reg2.status).toBe('confirmed')
    expect(reg2.paymentStatus).toBe('paid')
    expect(reg2.amount).toBe(PRICE)
    expect(String(reg2.ticketCode)).toMatch(/^RD-[A-Z0-9]{8}$/)
    expect(reg2.ticketCode).not.toBe(reg1.ticketCode)

    // ── step 14: still no account, no session, no cookie ─────────────────────────────────────────────────────
    expect(h.jar.size).toBe(0)
    expect(await sessionsOf(A), 'sign-out removed the session; guest checkout made none').toHaveLength(0)
    await expectNoIdentity('after the second guest registration')

    // and the next optional sign-in shows BOTH registrations, once each. (The per-email resend cooldown is real and
    // intended; a later visit is simulated by letting it elapse — the same fixture step the Batch E suite uses.)
    await db.doc(`attendeeOtpRateLimits/${A}`).delete()
    h.sent.length = 0
    await requestOtp(post('/api/attendee/auth/request-otp', { email: A }))
    await runAfter()
    const code2 = h.sent.find(s => s.to === A)!.code
    expect((await verifyOtp(post('/api/attendee/auth/verify-otp', { email: A, otp: code2 }))).status).toBe(200)
    const list2 = (await json(await listRegs(get('/api/attendee/registrations')))).body.items as Json[]
    expect(list2.map(i => i.registrationId).sort()).toEqual([reg1.id, reg2.id].sort())
    expect(list2.find(i => i.registrationId === reg2.id)).toMatchObject({ ticketCode: reg2.ticketCode, paymentStatus: 'paid', amountPaid: PRICE })
    await logout()
    await expectNoIdentity('end')
  }, T)

  it('an email with NO history gets no code (a typed address cannot open a session), and nothing is created', async () => {
    const stranger = `nobody.${P}@example.test`
    h.sent.length = 0
    const r = await json(await requestOtp(post('/api/attendee/auth/request-otp', { email: stranger })))
    expect(r).toEqual({ status: 200, body: { success: true } })                       // identical generic answer
    await runAfter()
    expect(h.sent.find(s => s.to === stranger)).toBeUndefined()
    expect((await verifyOtp(post('/api/attendee/auth/verify-otp', { email: stranger, otp: '123456' }))).status).toBe(400)
    expect(h.jar.size).toBe(0)
    expect(await adminAuth.getUserByEmail(stranger).catch(() => null)).toBeNull()
  }, T)
})
