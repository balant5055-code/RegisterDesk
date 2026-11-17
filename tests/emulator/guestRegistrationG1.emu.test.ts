// PRODUCT RULE (2026-11-16) — "Remove Mandatory Attendee Login (G1)". Every event allows guest registration: no
// attendee session, Firebase user, email code or account is a condition of registering, under ANY access
// configuration (open / public / approved contacts / former require-sign-in / invite code with its code).
// Everything else still refuses exactly as before — this suite runs the REAL registration gate (event status,
// windows, passes, capacity), the real submit / create-order validation and the server-authoritative amount.
// EMULATOR (Firestore + Auth). Stubbed: rate limiters, fee plan, payment provider (no gateway call), confirmation
// email; the attendee-session readers are spies that must never be needed.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `gG1${process.pid}`.toLowerCase()
const OWNER = `${P}-owner`

const h = vi.hoisted(() => ({ seq: 0, orders: [] as string[], sessionReads: 0 }))

vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  verifyAttendeeSession: async () => { h.sessionReads++; return null },
  requireAttendee:       async () => { h.sessionReads++; return null },
}))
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
  checkRateLimit: () => ({ allowed: true, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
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

type Json = Record<string, unknown>
const LEGACY_LOGIN_RULES = {                       // every former "Login & Identity" toggle at its strictest
  requireLogin: true, allowGuestRegistration: false, requireEmailVerification: true, requireMobileVerification: true,
  limitPerEmail: false, limitPerMobile: false,
}
const INVITE = { type: 'invite_code', inviteCode: { code: 'GUEST-CODE-7', caseSensitive: false } }

/** Every access configuration an event can carry. `extra` = what a guest must send (only the invite code). */
const CONFIGS: Array<{ name: string; accessControl: Json | null; rules?: Json; extra?: Json }> = [
  { name: 'no access control',                    accessControl: null },
  { name: 'open',                                 accessControl: { type: 'open', confirmationMode: 'auto' } },
  { name: 'public',                               accessControl: { type: 'public', confirmationMode: 'auto' } },
  { name: 'approved contacts (guest unlisted)',   accessControl: { type: 'approved_contacts', approvedContacts: [{ id: 'c1', name: 'Listed', mobileNumber: '', email: 'listed@rd.test', memberId: '', addedAt: '' }] } },
  { name: 'approved contacts (empty list)',       accessControl: { type: 'approved_contacts', approvedContacts: [] } },
  { name: 'former require sign-in',               accessControl: { type: 'open' }, rules: LEGACY_LOGIN_RULES },
  { name: 'approved contacts + require sign-in',  accessControl: { type: 'approved_contacts', approvedContacts: [] }, rules: LEGACY_LOGIN_RULES },
  { name: 'invite code (with its code)',          accessControl: INVITE, rules: LEGACY_LOGIN_RULES, extra: { inviteCode: 'guest-code-7' } },
]

describeEmu('G1 product correction — guest registration on every event (real gate, emulator)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  const slugs: string[] = []
  const guests: string[] = []
  let keySeq = 0
  let evSeq = 0

  async function seedEvent(opts: {
    accessControl?: Json | null; rules?: Json; paid?: boolean; event?: Json; pass?: Json; pricing?: Json; totalCapacity?: number
  } = {}) {
    const slug = `${P}-e${++evSeq}`
    slugs.push(slug)
    const paid = !!opts.paid
    const pass = { id: 'p1', name: 'Entry', type: paid ? 'paid' : 'free', price: paid ? 500 : 0, earlyBirdEnabled: false,
      unlimited: false, quantity: 500, visibility: 'public', status: 'active', ...opts.pass }
    await adminDb.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published',
      totalCapacity: opts.totalCapacity ?? 500,
      pricing: { eventType: paid ? 'paid' : 'free', feeModel: 'organizer_absorbs', passes: [pass], ...opts.pricing },
      eventDetails: { info: { name: `G1 ${slug}` }, schedule: { startDate: '2099-12-30', endDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], registrationRules: { limitPerEmail: false, limitPerMobile: false, ...opts.rules } },
      accessControl: opts.accessControl === undefined ? { type: 'open', confirmationMode: 'auto' } : opts.accessControl,
      ...opts.event,
    })
    return slug
  }

  const guest = (tag: string) => { const e = `${P}.${tag}@rd.test`; guests.push(e); return e }
  const call = async (route: (r: NextRequest) => Promise<Response>, path: string, slug: string, attendee: Json, extra: Json = {}) => {
    const res = await route(new NextRequest(`http://x/api/registrations/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },        // NO cookie, NO Authorization header
      body: JSON.stringify({ slug, passId: 'p1', attendee, formResponses: {}, termsAccepted: true,
        idempotencyKey: `${P}key${String(++keySeq).padStart(12, '0')}`, ...extra }),
    }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const person = (email: string) => ({ name: 'Guest Person', email, phone: '+919000000055' })
  const registrations = async (slug: string) => (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs.map(d => d.data())

  /** 16 · 17 — registering never creates an identity: no Firebase user, no attendee account, no organizer profile. */
  async function expectNoIdentityCreated(email: string) {
    expect(await adminAuth.getUserByEmail(email).catch(() => null), email).toBeNull()
    for (const field of ['email', 'normalizedEmail']) {
      expect((await adminDb.collection('attendees').where(field, '==', email).limit(1).get()).size, `attendees.${field}`).toBe(0)
      expect((await adminDb.collection('users').where(field, '==', email).limit(1).get()).size, `users.${field}`).toBe(0)
    }
    expect((await adminDb.doc(`attendeeAccountClaims/${email}`).get()).exists).toBe(false)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb, adminAuth } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
  }, T)

  beforeEach(() => { h.sessionReads = 0 })

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs) await adminDb.recursiveDelete(d.ref).catch(() => null)
      for (const c of (await adminDb.collection('paymentAttemptClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`events/${slug}`)).catch(() => null)
      await adminDb.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) await adminDb.doc(`paymentIntents/${o}`).delete().catch(() => null)
  }, T)

  // ─── 1 · 2 · 3 · 5 · 17 — free / complimentary, every access configuration ─────────────────────────────
  for (const [i, cfg] of CONFIGS.entries()) {
    it(`1, 2, 3, 5 · submit (free): a guest registers — ${cfg.name}`, async () => {
      const slug = await seedEvent({ accessControl: cfg.accessControl, rules: cfg.rules })
      const email = guest(`free${i}`)
      const r = await call(submit, 'submit', slug, person(email), cfg.extra)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body.success).toBe(true)
      const regs = await registrations(slug)
      expect(regs).toHaveLength(1)
      expect(String(regs[0].attendeeEmail ?? (regs[0].attendee as Json | undefined)?.email ?? '')).toBe(email)
      expect(h.sessionReads, 'no attendee session consulted').toBe(0)
      await expectNoIdentityCreated(email)
    }, T)
  }

  // ─── 1 · 4 · 11 — paid, every access configuration: an order at the SERVER amount ──────────────────────
  for (const [i, cfg] of CONFIGS.entries()) {
    it(`1, 4, 11 · create-order (paid): a guest gets an order at the server price — ${cfg.name}`, async () => {
      const slug = await seedEvent({ accessControl: cfg.accessControl, rules: cfg.rules, paid: true })
      const email = guest(`paid${i}`)
      const before = h.orders.length
      const r = await call(createOrder, 'create-order', slug, person(email), { ...cfg.extra, amount: 1, price: 1 })   // client amount is ignored
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body.amount).toBe(50000)                                     // ₹500 in paise — server-authoritative
      expect(r.body.currency).toBe('INR')
      expect(h.orders.length).toBe(before + 1)
      expect(h.sessionReads).toBe(0)
      await expectNoIdentityCreated(email)
    }, T)
  }

  it('11 · a paid pass can never be taken through the free path, guest or not', async () => {
    const slug = await seedEvent({ paid: true, rules: LEGACY_LOGIN_RULES })
    const r = await call(submit, 'submit', slug, person(guest('freeride')))
    expect(r.status).toBe(400)
    expect(String(r.body.error)).toMatch(/payment flow/i)
    expect(await registrations(slug)).toHaveLength(0)
  }, T)

  it('invite code: still required (it is a code, not a sign-in) — a wrong or missing code is refused on both paths', async () => {
    const free = await seedEvent({ accessControl: INVITE })
    const paid = await seedEvent({ accessControl: INVITE, paid: true })
    for (const extra of [{}, { inviteCode: 'wrong' }]) {
      expect((await call(submit, 'submit', free, person(guest('ic1')), extra)).body.reason).toBe('INVITE_CODE_INVALID')
      expect((await call(createOrder, 'create-order', paid, person(guest('ic2')), extra)).body.reason).toBe('INVITE_CODE_INVALID')
    }
    expect(await registrations(free)).toHaveLength(0)
  }, T)

  // ─── 6 · capacity ──────────────────────────────────────────────────────────────────────────────────────
  it('6 · capacity is still enforced: event capacity and pass capacity each stop the next guest', async () => {
    const ev = await seedEvent({ totalCapacity: 1, rules: LEGACY_LOGIN_RULES })
    expect((await call(submit, 'submit', ev, person(guest('cap1')))).status).toBe(200)
    const full = await call(submit, 'submit', ev, person(guest('cap2')))
    expect(full.status).toBe(403); expect(full.body.reason).toBe('EVENT_CAPACITY_FULL')

    const ps = await seedEvent({ pass: { quantity: 1 }, accessControl: { type: 'approved_contacts', approvedContacts: [] } })
    expect((await call(submit, 'submit', ps, person(guest('cap3')))).status).toBe(200)
    const passFull = await call(submit, 'submit', ps, person(guest('cap4')))
    expect(passFull.status).toBe(403); expect(passFull.body.reason).toBe('PASS_CAPACITY_FULL')

    const paidFull = await seedEvent({ paid: true, totalCapacity: 0 })
    const r = await call(createOrder, 'create-order', paidFull, person(guest('cap5')))
    expect(r.status).toBe(403); expect(r.body.reason).toBe('EVENT_CAPACITY_FULL')
    expect(await registrations(ev)).toHaveLength(1)
    expect(await registrations(ps)).toHaveLength(1)
  }, T)

  // ─── 7 · windows ───────────────────────────────────────────────────────────────────────────────────────
  it('7 · registration and pass sales windows are still enforced on both paths', async () => {
    const cases: Array<[Json, string]> = [
      [{ pricing: { registrationOpenDate: '2099-01-01' } }, 'REGISTRATION_NOT_OPEN'],
      [{ pricing: { registrationEndDate: '2000-01-01' } },  'REGISTRATION_CLOSED'],
      [{ pass: { salesStartDate: '2099-01-01' } },          'PASS_SALES_NOT_OPEN'],
      [{ pass: { salesEndDate: '2000-01-01' } },            'PASS_SALES_ENDED'],
      [{ event: { eventDetails: { info: { name: 'past' }, schedule: { startDate: '2000-01-01', endDate: '2000-01-02', timezone: 'Asia/Kolkata' } } } }, 'REGISTRATION_CLOSED'],
    ]
    for (const [over, reason] of cases) {
      const free = await seedEvent({ ...over, rules: LEGACY_LOGIN_RULES })
      const paid = await seedEvent({ ...over, paid: true, accessControl: { type: 'approved_contacts', approvedContacts: [] } })
      const a = await call(submit, 'submit', free, person(guest('win')))
      const b = await call(createOrder, 'create-order', paid, person(guest('win')))
      expect([a.status, a.body.reason], JSON.stringify(over)).toEqual([403, reason])
      expect([b.status, b.body.reason], JSON.stringify(over)).toEqual([403, reason])
      expect(await registrations(free)).toHaveLength(0)
    }
  }, T)

  // ─── 8 · passes ────────────────────────────────────────────────────────────────────────────────────────
  it('8 · an inactive pass, or an unknown pass, is still refused', async () => {
    const free = await seedEvent({ pass: { status: 'inactive' } })
    const paid = await seedEvent({ pass: { status: 'inactive' }, paid: true })
    expect((await call(submit, 'submit', free, person(guest('inact')))).body.reason).toBe('PASS_INACTIVE')
    expect((await call(createOrder, 'create-order', paid, person(guest('inact')))).body.reason).toBe('PASS_INACTIVE')
    const unknown = await call(submit, 'submit', await seedEvent(), person(guest('nopass')), { passId: 'missing' })
    expect([unknown.status, unknown.body.reason]).toEqual([403, 'PASS_NOT_FOUND'])
  }, T)

  // ─── 9 · event status ──────────────────────────────────────────────────────────────────────────────────
  it('9 · cancelled, closed, completed and not-yet-published events are still refused on both paths', async () => {
    const cases: Array<[string, string]> = [
      ['cancelled', 'EVENT_CANCELLED'], ['registration_closed', 'REGISTRATION_CLOSED'], ['completed', 'REGISTRATION_CLOSED'],
      ['pending_review', 'EVENT_NOT_PUBLISHED'], ['draft', 'EVENT_NOT_PUBLISHED'],
    ]
    for (const [lifecycleStatus, reason] of cases) {
      const free = await seedEvent({ event: { lifecycleStatus }, rules: LEGACY_LOGIN_RULES })
      const paid = await seedEvent({ event: { lifecycleStatus }, paid: true })
      expect((await call(submit, 'submit', free, person(guest('st')))).body.reason, lifecycleStatus).toBe(reason)
      expect((await call(createOrder, 'create-order', paid, person(guest('st')))).body.reason, lifecycleStatus).toBe(reason)
      expect(await registrations(free)).toHaveLength(0)
    }
    const missing = await call(submit, 'submit', `${P}-does-not-exist`, person(guest('nf')))
    expect([missing.status, missing.body.reason]).toEqual([403, 'EVENT_NOT_FOUND'])
  }, T)

  // ─── 10 · invalid data ─────────────────────────────────────────────────────────────────────────────────
  it('10 · invalid data is still refused (missing name, bad email, unaccepted terms) and nothing is written', async () => {
    const free = await seedEvent({ rules: LEGACY_LOGIN_RULES })
    const paid = await seedEvent({ paid: true })
    for (const [route, path, slug] of [[submit, 'submit', free], [createOrder, 'create-order', paid]] as const) {
      expect((await call(route, path, slug, { name: '', email: guest('bad1'), phone: '+919000000055' })).status, path).toBe(400)
      expect((await call(route, path, slug, person('not-an-email'))).status, path).toBe(400)
    }
    for (const [route, path, slug] of [[submit, 'submit', free], [createOrder, 'create-order', paid]] as const) {
      const terms = await call(route, path, slug, person(guest('terms')), { termsAccepted: false })
      expect([terms.status, terms.body.reason], path).toEqual([422, 'TERMS_NOT_ACCEPTED'])
    }
    expect(await registrations(free)).toHaveLength(0)
  }, T)

  it('duplicate protection still applies to guests (a per-email limit refuses the second registration)', async () => {
    const slug = await seedEvent({ rules: { ...LEGACY_LOGIN_RULES, limitPerEmail: true } })
    const email = guest('dup')
    expect((await call(submit, 'submit', slug, person(email))).status).toBe(200)
    const again = await call(submit, 'submit', slug, person(email))
    expect(again.status).toBe(409)
    expect(await registrations(slug)).toHaveLength(1)
  }, T)
})
