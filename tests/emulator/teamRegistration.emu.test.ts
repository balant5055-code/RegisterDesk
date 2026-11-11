// RD-B3 · Task 5 — team registration and Warn Only, end to end on the Firestore emulator.
// Real route handlers (POST /api/registrations/submit, /create-order, /check-duplicate), the real
// createRegistration transaction and the real paid settlement. Stubbed exactly as sportsWaiver.emu:
// the registration gate, rate limiters, fee plan, confirmation email and the payment PROVIDER — no
// gateway is ever called and nothing here can create a real order, email or message.
//
//   I  Individual (and legacy forms with no mode): individual entries only; a crafted team is refused
//   T  Team Only: a valid team is required; it is stored on ONE registration (one seat, one ticket)
//   B  Both: each kind accepted, each validated on its own terms
//   P  paid: refused before any order exists; a team travels intent → settlement
//   D  duplicates: Warn Only records and allows; a limit still refuses; legacy 'block' is unchanged
//   E  other event types (conference, workshop, corporate) behave the same

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `team${process.pid}`
const OWNER = `${P}-owner`

const h = vi.hoisted(() => ({ seq: 0, orders: [] as string[] }))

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

type Json = Record<string, unknown>
const TEAM_RULES = { minTeamSize: 2, maxTeamSize: 4, captainRequired: true, teamNameRequired: true }
const aTeam = (over: Json = {}) => ({ name: 'Rockets', members: [{ name: 'Asha', email: 'asha@rd.test' }, { name: 'Ravi' }], captainIndex: 0, ...over })

describeEmu('team registration + Warn Only — real handlers on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  let checkDuplicate: (r: NextRequest) => Promise<Response>
  let settleCapturedRegistration: typeof import('@/lib/payments/settleCapturedRegistration')['settleCapturedRegistration']
  const slugs: string[] = []
  let keySeq = 0

  async function seedEvent(key: string, o: { paid?: boolean; rules?: Json | null; eventType?: string } = {}) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    const paid = o.paid === true
    const pass = { id: 'p1', name: 'Entry', type: paid ? 'paid' : 'free', price: paid ? 500 : 0, earlyBirdEnabled: false,
      unlimited: false, quantity: 500, visibility: 'public', status: 'active' }
    await adminDb.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      eventType: o.eventType ?? 'conference', eventSubtype: null,
      pricing: { eventType: paid ? 'paid' : 'free', passes: [pass] },
      eventDetails: { info: { name: `Team ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], ...(o.rules === null ? {} : { registrationRules: o.rules ?? {} }) },
      accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    return slug
  }

  const call = async (route: (r: NextRequest) => Promise<Response>, p: string, slug: string, extra: Json = {}, email?: string) => {
    const n = ++keySeq
    const res = await route(new NextRequest(`http://x/api/registrations/${p}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug, passId: 'p1', attendee: { name: 'Lead', email: email ?? `lead${n}@rd.test`, phone: `+9180000${String(n).padStart(5, '0')}` },
        formResponses: {}, idempotencyKey: `${P}key${String(n).padStart(12, '0')}`, termsAccepted: true, ...extra,
      }),
    }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const regs = async (slug: string) =>
    (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs.map(d => ({ ...d.data(), id: d.id } as Json))
  const reg = async (id: unknown) => ({ ...(await adminDb.doc(`registrations/${String(id)}`).get()).data() } as Json)
  const counter = async (slug: string) => ((await adminDb.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
    ;({ POST: checkDuplicate } = await import('@/app/api/registrations/check-duplicate/route') as never)
    ;({ settleCapturedRegistration } = await import('@/lib/payments/settleCapturedRegistration'))
  }, T)

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs) await adminDb.recursiveDelete(d.ref).catch(() => null)
      for (const c of (await adminDb.collection('registrationClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      for (const c of (await adminDb.collection('paymentAttemptClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`events/${slug}`)).catch(() => null)
      await adminDb.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) await adminDb.doc(`paymentIntents/${o}`).delete().catch(() => null)
  }, T)

  // ─── I · Individual ──────────────────────────────────────────────────────────

  it('I1 · Individual: an individual entry registers with NO new fields; a crafted team is refused, nothing written', async () => {
    const slug = await seedEvent('i1', { rules: { registrationMode: 'individual' } })
    const ok = await call(submit, 'submit', slug)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const doc = await reg(ok.body.registrationId)
    expect(doc).not.toHaveProperty('registrationType')
    expect(doc).not.toHaveProperty('team')
    expect(doc).not.toHaveProperty('duplicateWarning')
    for (const extra of [{ registrationType: 'team', team: aTeam() }, { team: aTeam() }]) {
      const r = await call(submit, 'submit', slug, extra)
      expect(r.status).toBe(400)
      expect(r.body.reason).toBe('TEAM_NOT_ALLOWED')
    }
    expect(await regs(slug)).toHaveLength(1)
  }, T)

  it('I2 · legacy forms (no rules / no mode) are Individual and unchanged', async () => {
    for (const [key, rules] of [['i2a', null], ['i2b', { limitPerEmail: false }]] as const) {
      const slug = await seedEvent(key, { rules })
      expect((await call(submit, 'submit', slug)).status).toBe(200)
      expect((await call(submit, 'submit', slug, { team: aTeam() })).body.reason).toBe('TEAM_NOT_ALLOWED')
    }
  }, T)

  // ─── T · Team Only ───────────────────────────────────────────────────────────

  it('T1 · Team Only refuses an individual entry and an invalid team, writing nothing', async () => {
    const slug = await seedEvent('t1', { rules: { registrationMode: 'team', teamSettings: TEAM_RULES } })
    const cases: [Json, string][] = [
      [{}, 'TEAM_REQUIRED'],
      [{ registrationType: 'individual' }, 'TEAM_REQUIRED'],
      [{ registrationType: 'team', team: aTeam({ name: '' }) }, 'TEAM_NAME_REQUIRED'],
      [{ registrationType: 'team', team: aTeam({ members: [] }) }, 'TEAM_SIZE'],
      [{ registrationType: 'team', team: aTeam({ members: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] }) }, 'TEAM_SIZE'],
      [{ registrationType: 'team', team: aTeam({ captainIndex: undefined }) }, 'TEAM_CAPTAIN_REQUIRED'],
      [{ registrationType: 'team', team: aTeam({ members: [{ name: 'A', email: 'nope' }] }) }, 'TEAM_MEMBER_INVALID'],
    ]
    for (const [extra, reason] of cases) {
      const r = await call(submit, 'submit', slug, extra)
      expect(r.status, JSON.stringify(extra)).toBe(400)
      expect(r.body.reason, JSON.stringify(extra)).toBe(reason)
    }
    expect(await regs(slug)).toHaveLength(0)
  }, T)

  it('T2 · a valid team is ONE registration (one seat, one ticket) carrying the team', async () => {
    const slug = await seedEvent('t2', { rules: { registrationMode: 'team', teamSettings: TEAM_RULES } })
    const r = await call(submit, 'submit', slug, { registrationType: 'team', team: aTeam({ captainIndex: 2 }) })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const doc = await reg(r.body.registrationId)
    expect(doc.registrationType).toBe('team')
    expect(doc.team).toEqual({ name: 'Rockets', size: 3, captainIndex: 2, members: [{ name: 'Asha', email: 'asha@rd.test' }, { name: 'Ravi' }] })
    expect(typeof doc.ticketCode).toBe('string')
    expect(await regs(slug)).toHaveLength(1)
    expect((await counter(slug)).totalCount).toBe(1)
  }, T)

  // ─── B · Both ────────────────────────────────────────────────────────────────

  it('B1 · Both: an individual and a team both register; a malformed kind is refused', async () => {
    const slug = await seedEvent('b1', { rules: { registrationMode: 'both', teamSettings: { ...TEAM_RULES, captainRequired: false } } })
    const ind = await call(submit, 'submit', slug, { registrationType: 'individual' })
    const tm  = await call(submit, 'submit', slug, { registrationType: 'team', team: aTeam({ captainIndex: undefined }) })
    expect([ind.status, tm.status]).toEqual([200, 200])
    expect(await reg(ind.body.registrationId)).not.toHaveProperty('team')
    expect((await reg(tm.body.registrationId)).registrationType).toBe('team')
    expect((await call(submit, 'submit', slug, { registrationType: 'squad' })).body.reason).toBe('TEAM_INVALID')
    expect((await call(submit, 'submit', slug, { registrationType: 'individual', team: aTeam() })).body.reason).toBe('TEAM_INVALID')
  }, T)

  // ─── P · paid ────────────────────────────────────────────────────────────────

  it('P1 · paid Team Only: refused BEFORE any order or intent exists', async () => {
    const slug = await seedEvent('p1', { paid: true, rules: { registrationMode: 'team', teamSettings: TEAM_RULES } })
    const before = h.orders.length
    const r = await call(createOrder, 'create-order', slug)
    expect(r.status).toBe(400)
    expect(r.body.reason).toBe('TEAM_REQUIRED')
    expect(h.orders.length).toBe(before)
    expect((await adminDb.collection('paymentIntents').where('eventSlug', '==', slug).get()).size).toBe(0)
  }, T)

  it('P2 · paid team: the validated team travels on the intent and is stamped at settlement', async () => {
    const slug = await seedEvent('p2', { paid: true, rules: { registrationMode: 'team', teamSettings: TEAM_RULES } })
    const r = await call(createOrder, 'create-order', slug, { registrationType: 'team', team: aTeam() })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const orderId = String(r.body.orderId)
    const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data() as Json
    expect(intent).toMatchObject({ registrationType: 'team', team: { name: 'Rockets', size: 3, captainIndex: 0 }, amount: 50_000 })
    const res = await settleCapturedRegistration({ orderId, paymentId: `pay_${P}_1`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' })
    const regId = (res as { registrationId?: string }).registrationId ?? (await regs(slug))[0]?.id
    expect(await reg(regId)).toMatchObject({ registrationType: 'team', team: { name: 'Rockets', size: 3 }, paymentStatus: 'paid', amount: 50_000 })
  }, T)

  // ─── D · duplicates ──────────────────────────────────────────────────────────

  it('D1 · Warn Only: the repeat is ALLOWED and recorded; the pre-check warns instead of blocking', async () => {
    const slug = await seedEvent('d1', { rules: { duplicatePolicy: 'warn', limitPerEmail: false } })
    const first = await call(submit, 'submit', slug, {}, 'same@rd.test')
    // RD-B11 R2 — the warning is given only to a caller who has PROVEN the email is theirs (a verified
    // ID token); a guest asking about the same address learns nothing.
    const preCheck = (headers: Record<string, string>) => checkDuplicate(new NextRequest('http://x/api/registrations/check-duplicate', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ slug, email: 'SAME@rd.test' }),
    }))
    expect(await (await preCheck({})).json()).toEqual({ duplicate: false })
    const { adminAuth } = await import('@/lib/firebase/admin')
    const uid = `teamreg-d1-${process.pid}`
    await adminAuth.deleteUser(uid).catch(() => null)
    await adminAuth.createUser({ uid, email: 'same@rd.test', emailVerified: true, password: 'TeamReg-Passw0rd!' }).catch(async () => {
      await adminAuth.updateUser(uid, { email: 'same@rd.test', emailVerified: true })
    })
    try {
      const custom = await adminAuth.createCustomToken(uid)
      const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099'
      const signIn = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-api-key`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: custom, returnSecureToken: true }),
      })
      const { idToken } = await signIn.json() as { idToken: string }
      expect(await (await preCheck({ Authorization: `Bearer ${idToken}` })).json()).toEqual({ duplicate: false, warning: { field: 'email' } })
    } finally {
      await adminAuth.deleteUser(uid).catch(() => null)
    }
    const second = await call(submit, 'submit', slug, {}, 'same@rd.test')
    expect([first.status, second.status]).toEqual([200, 200])
    expect(await reg(first.body.registrationId)).not.toHaveProperty('duplicateWarning')
    expect((await reg(second.body.registrationId)).duplicateWarning).toEqual({ field: 'email' })
  }, T)

  it('D2 · a LIMIT still refuses, whatever the policy (limitPerEmail + Warn Only)', async () => {
    const slug = await seedEvent('d2', { rules: { duplicatePolicy: 'warn', limitPerEmail: true } })
    expect((await call(submit, 'submit', slug, {}, 'dup@rd.test')).status).toBe(200)
    const again = await call(submit, 'submit', slug, {}, 'dup@rd.test')
    expect(again.status).toBe(409)
    expect(again.body.reason).toBe('DUPLICATE_EMAIL')
  }, T)

  it('D3 · legacy "block" without a limit is unchanged: the repeat registers, with no warning stamped', async () => {
    const slug = await seedEvent('d3', { rules: { duplicatePolicy: 'block', limitPerEmail: false } })
    expect((await call(submit, 'submit', slug, {}, 'old@rd.test')).status).toBe(200)
    const again = await call(submit, 'submit', slug, {}, 'old@rd.test')
    expect(again.status).toBe(200)
    expect(await reg(again.body.registrationId)).not.toHaveProperty('duplicateWarning')
  }, T)

  it('D4 · paid Warn Only: the warning travels intent → settlement; nothing is refused', async () => {
    const slug = await seedEvent('d4', { paid: true, rules: { duplicatePolicy: 'warn', limitPerEmail: false } })
    await adminDb.collection('registrations').doc(`${slug}-existing`).set({ eventSlug: slug, status: 'confirmed', attendee: { name: 'X', email: 'pay@rd.test' } })
    const r = await call(createOrder, 'create-order', slug, {}, 'pay@rd.test')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const orderId = String(r.body.orderId)
    const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data() as Json
    expect(intent.duplicateWarning).toEqual({ field: 'email' })
    const res = await settleCapturedRegistration({ orderId, paymentId: `pay_${P}_2`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' })
    const regId = (res as { registrationId?: string }).registrationId
    expect((await reg(regId)).duplicateWarning).toEqual({ field: 'email' })
  }, T)

  // ─── E · other event types ───────────────────────────────────────────────────

  it('E1 · conference / workshop / corporate: Individual unchanged, Team Only enforced identically', async () => {
    for (const eventType of ['conference', 'workshop', 'corporate']) {
      const ind = await seedEvent(`e-${eventType}-i`, { eventType })
      expect((await call(submit, 'submit', ind)).status, eventType).toBe(200)
      const tm = await seedEvent(`e-${eventType}-t`, { eventType, rules: { registrationMode: 'team', teamSettings: TEAM_RULES } })
      expect((await call(submit, 'submit', tm)).body.reason, eventType).toBe('TEAM_REQUIRED')
      expect((await call(submit, 'submit', tm, { registrationType: 'team', team: aTeam() })).status, eventType).toBe(200)
    }
  }, T)
})
