// PRODUCT RULE (2026-11-16) — supersedes Attendee Auth Batch E G1/D1: a require-sign-in setting on an event is NOT
// enforced. Guests register on the real submit / create-order routes with no session and no token; a Firebase
// organizer/staff token neither helps nor creates a profile; an attendee session still works. EMULATOR (Firestore + Auth).
// Harness as tests/emulator/approvedContactAccess.emu: the attendee session is supplied through the mocked guard,
// the registration gate always allows (it is covered by its own suites), and the payment provider is a stub.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `rlE${process.pid}`
const OWNER = `${P}-owner`

const h = vi.hoisted(() => ({ session: null as null | { sessionId: string; email: string; normalizedEmail: string }, seq: 0, orders: [] as string[] }))

vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  verifyAttendeeSession: async () => h.session,
  requireAttendee: async () => h.session,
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
vi.mock('@/lib/registrations/gate', async orig => ({
  ...(await orig<typeof import('@/lib/registrations/gate')>()),
  checkRegistrationGate: async () => ({ allowed: true }),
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

describeEmu('Attendee Auth Batch E · G1 require-sign-in events (emulator)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  const slugs: string[] = []
  const authUids: string[] = []
  let keySeq = 0

  async function idToken(uid: string): Promise<string> {
    const custom = await adminAuth.createCustomToken(uid)
    const key  = process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? 'fake-api-key'
    const host = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099'
    const res  = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${key}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: custom, returnSecureToken: true }) })
    const body = await res.json() as { idToken?: string }
    if (!body.idToken) throw new Error(`no idToken: ${JSON.stringify(body)}`)
    return body.idToken
  }

  async function seedEvent(key: string, requireLogin: boolean, paid: boolean) {
    const slug = `${P}-${key}`.toLowerCase()
    slugs.push(slug)
    const pass = { id: 'p1', name: 'Entry', type: paid ? 'paid' : 'free', price: paid ? 500 : 0, earlyBirdEnabled: false,
      unlimited: false, quantity: 500, visibility: 'public', status: 'active' }
    await adminDb.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: paid ? 'paid' : 'free', feeModel: 'organizer_absorbs', passes: [pass] },
      eventDetails: { info: { name: `RLE ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], registrationRules: { requireLogin, limitPerEmail: false, limitPerMobile: false } },
      accessControl: { type: 'public', confirmationMode: 'auto' },
    })
    return slug
  }
  const body = (slug: string, email: string) => JSON.stringify({
    slug, passId: 'p1', attendee: { name: 'Attendee', email, phone: '+919000000077' }, formResponses: {},
    idempotencyKey: `${P}key${String(++keySeq).padStart(12, '0')}`, termsAccepted: true,
  })
  const call = async (route: (r: NextRequest) => Promise<Response>, path: string, slug: string, email: string, token?: string) => {
    const res = await route(new NextRequest(`http://x/api/registrations/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body(slug, email),
    }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> }
  }
  const registrationsFor = async (slug: string) => (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).size
  const sessionFor = (email: string) => { h.session = { sessionId: 'y'.repeat(64), email, normalizedEmail: email.toLowerCase() } }
  async function firebaseUser(tag: string): Promise<{ uid: string; token: string }> {
    const uid = `${P}-${tag}`
    await adminAuth.createUser({ uid, email: `${uid}@rd.test`.toLowerCase(), emailVerified: true })
    authUids.push(uid)
    return { uid, token: await idToken(uid) }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb, adminAuth } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
  }, T)

  beforeEach(() => { h.session = null })

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs) await adminDb.recursiveDelete(d.ref).catch(() => null)
      for (const c of (await adminDb.collection('paymentAttemptClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`events/${slug}`)).catch(() => null)
      await adminDb.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) await adminDb.doc(`paymentIntents/${o}`).delete().catch(() => null)
    for (const u of authUids) { await adminAuth.deleteUser(u).catch(() => null); await adminDb.doc(`users/${u}`).delete().catch(() => null) }
  }, T)

  // PRODUCT RULE (2026-11-16) — the former "require sign-in" setting is NOT enforced: every event allows guest
  // registration. These cases supersede the Batch E G1 refusals (401 LOGIN_REQUIRED).

  it('1, 2, 3 · submit on a former require-sign-in event: no session, no token → registered; nothing else created', async () => {
    const slug = await seedEvent('sb-req', true, false)
    const r = await call(submit, 'submit', slug, 'guest@rd.test')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.success).toBe(true)
    expect(r.body.reason).not.toBe('LOGIN_REQUIRED')
    expect(await registrationsFor(slug)).toBe(1)
    expect(await adminAuth.getUserByEmail('guest@rd.test').catch(() => null)).toBeNull()   // 17 · no account auto-created
  }, T)

  it('15, 16 · submit with an organizer FIREBASE token is neither required nor harmful: registered, no organizer profile', async () => {
    const slug = await seedEvent('sb-tok', true, false)
    const org = await firebaseUser('org-token')
    const r = await call(submit, 'submit', slug, 'org.person@rd.test', org.token)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await registrationsFor(slug)).toBe(1)
    expect((await adminDb.doc(`users/${org.uid}`).get()).exists).toBe(false)     // no organizer profile created
    expect((await adminDb.doc(`attendees/${org.uid}`).get()).exists).toBe(false) // no attendee account created
  }, T)

  it('13 · an existing ATTENDEE session still registers on the same event (optional sign-in keeps working)', async () => {
    const slug = await seedEvent('sb-ok', true, false)
    sessionFor('attendee.one@rd.test')
    const r = await call(submit, 'submit', slug, 'attendee.one@rd.test')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await registrationsFor(slug)).toBe(1)
  }, T)

  it('1, 4 · create-order (paid) on a former require-sign-in event: a guest gets an order; a token or a session changes nothing', async () => {
    const slug = await seedEvent('co-req', true, true)
    const before = h.orders.length
    const guest = await call(createOrder, 'create-order', slug, 'paying.guest@rd.test')
    expect(guest.status, JSON.stringify(guest.body)).toBe(200)
    expect(h.orders.length).toBe(before + 1)
    const org = await firebaseUser('org-token-2')
    expect((await call(createOrder, 'create-order', slug, 'org.two@rd.test', org.token)).status).toBe(200)
    sessionFor('attendee.two@rd.test')
    expect((await call(createOrder, 'create-order', slug, 'attendee.two@rd.test')).status).toBe(200)
    expect(h.orders.length).toBe(before + 3)
    expect((await adminDb.doc(`users/${org.uid}`).get()).exists).toBe(false)
  }, T)

  it('an event WITHOUT the setting is unchanged: no session, no token → registered', async () => {
    const slug = await seedEvent('sb-guest', false, false)
    const r = await call(submit, 'submit', slug, 'pure.guest@rd.test')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await registrationsFor(slug)).toBe(1)
  }, T)
})
