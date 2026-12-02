// RD-PASS-ACCESS S-1 / S-2 — Private and Invite Only passes through the REAL registration routes, on real
// Firestore (emulator): POST /api/registrations/submit (free), POST /api/registrations/create-order (paid),
// POST /api/registrations/validate-invite-code (pass mode) and payment settlement (settleCapturedRegistration).
//
// Stubbed exactly as tests/emulator/sportsWaiver does: the registration gate (event-level checks are covered by
// its own suites), rate limiters, fee plan, the payment provider (no gateway call), the confirmation email and
// monitoring. Nothing leaves the machine.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `pia${process.pid}`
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
const CODE = 'VIPGUEST26'

describeEmu('S-1 / S-2 · Private and Invite Only passes through the real routes', () => {
  let db: import('firebase-admin/firestore').Firestore
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  let validate: (r: NextRequest) => Promise<Response>
  let settle: typeof import('@/lib/payments/settleCapturedRegistration')['settleCapturedRegistration']
  const slugs: string[] = []
  let k = 0

  async function seed(key: string, paid: boolean, accessControl: Json = { type: 'open', confirmationMode: 'auto' }) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    const base = { type: paid ? 'paid' : 'free', price: paid ? 500 : 0, earlyBirdEnabled: false, unlimited: false, quantity: 100, status: 'active' }
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-d`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: paid ? 'paid' : 'free', feeModel: 'organizer_absorbs', passes: [
        { ...base, id: 'pub',  name: 'General',  visibility: 'public' },
        { ...base, id: 'priv', name: 'Partner',  visibility: 'private' },
        { ...base, id: 'inv',  name: 'VIP',      visibility: 'invite_only', inviteCode: CODE },
        { ...base, id: 'inv0', name: 'VIP (no code yet)', visibility: 'invite_only' },
      ] },
      eventDetails: { info: { name: `Access ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl,
    })
    return slug
  }
  const call = async (route: (r: NextRequest) => Promise<Response>, path: string, slug: string, passId: string, extra: Json = {}) => {
    const n = ++k
    const res = await route(new NextRequest(`http://x/api/registrations/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug, passId, attendee: { name: 'Guest', email: `guest${n}.${P}@example.test`, phone: `+9190000${String(n).padStart(5, '0')}` },
        formResponses: {}, idempotencyKey: `${P}key${String(n).padStart(12, '0')}`, termsAccepted: true, ...extra,
      }),
    }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const pre = async (body: Json) => {
    const res = await validate(new NextRequest('http://x/api/registrations/validate-invite-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
    return await res.json() as Json
  }
  const regs = async (slug: string, passId: string) => (await db.collection('registrations').where('eventSlug', '==', slug).where('passId', '==', passId).get()).size

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
    ;({ POST: validate } = await import('@/app/api/registrations/validate-invite-code/route') as never)
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
  }, T)

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs) await db.recursiveDelete(d.ref).catch(() => null)
      for (const c of (await db.collection('registrationClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      for (const c of (await db.collection('paymentAttemptClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) {
      await db.doc(`paymentIntents/${o}`).delete().catch(() => null)
      for (const kind of ['settlement_hold', 'duplicate_hold']) await db.doc(`failedRefunds/${kind}_${o}`).delete().catch(() => null)
    }
  }, T)

  // ─── Private (S-1): access by link, no extra authorization ────────────────────
  it('a Private pass registers by its direct link (free), with no code — normal rules apply', async () => {
    const slug = await seed('priv-free', false)
    const r = await call(submit, 'submit', slug, 'priv')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await regs(slug, 'priv')).toBe(1)
  }, T)

  it('a Private pass checks out by its direct link (paid)', async () => {
    const slug = await seed('priv-paid', true)
    const r = await call(createOrder, 'create-order', slug, 'priv')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
  }, T)

  // ─── Invite Only (S-2): the pass id alone never grants access ─────────────────
  it('free: no code → 403 PASS_INVITE_REQUIRED; wrong → 403 PASS_INVITE_INVALID; nothing written', async () => {
    const slug = await seed('inv-free', false)
    expect(await call(submit, 'submit', slug, 'inv')).toMatchObject({ status: 403, body: { reason: 'PASS_INVITE_REQUIRED' } })
    expect(await call(submit, 'submit', slug, 'inv', { passInviteCode: 'GUESSED123' })).toMatchObject({ status: 403, body: { reason: 'PASS_INVITE_INVALID' } })
    // an EVENT-wide invite code field is not a pass code
    expect(await call(submit, 'submit', slug, 'inv', { inviteCode: CODE })).toMatchObject({ status: 403, body: { reason: 'PASS_INVITE_REQUIRED' } })
    expect(await regs(slug, 'inv')).toBe(0)
  }, T)

  it('free: the right code (any case) registers', async () => {
    const slug = await seed('inv-free-ok', false)
    const r = await call(submit, 'submit', slug, 'inv', { passInviteCode: 'vipguest26' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await regs(slug, 'inv')).toBe(1)
  }, T)

  it('an Invite Only pass with no code configured refuses everyone (fail closed)', async () => {
    const slug = await seed('inv0', false)
    for (const extra of [{}, { passInviteCode: 'ANYTHING1' }, { passInviteCode: '' }]) {
      expect(await call(submit, 'submit', slug, 'inv0', extra)).toMatchObject({ status: 403, body: { reason: 'PASS_INVITE_NOT_CONFIGURED' } })
    }
    expect(await regs(slug, 'inv0')).toBe(0)
  }, T)

  it('paid: refused before any payment order exists; the right code creates the order and is stored on the intent', async () => {
    const slug = await seed('inv-paid', true)
    const before = h.orders.length
    expect(await call(createOrder, 'create-order', slug, 'inv')).toMatchObject({ status: 403, body: { reason: 'PASS_INVITE_REQUIRED' } })
    expect(await call(createOrder, 'create-order', slug, 'inv', { passInviteCode: 'NOPE12345' })).toMatchObject({ status: 403, body: { reason: 'PASS_INVITE_INVALID' } })
    expect(h.orders.length).toBe(before)                       // no provider order was ever created
    const ok = await call(createOrder, 'create-order', slug, 'inv', { passInviteCode: CODE })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const intent = (await db.doc(`paymentIntents/${ok.body.orderId}`).get()).data() as Json
    expect(intent.passInviteCode).toBe(CODE)
  }, T)

  it('settlement re-checks the LIVE pass: a code revoked while paying holds the payment (no registration)', async () => {
    const slug = await seed('inv-settle', true)
    const ok = await call(createOrder, 'create-order', slug, 'inv', { passInviteCode: CODE })
    expect(ok.status).toBe(200)
    const orderId = String(ok.body.orderId)
    // organizer changes the pass code before the payment is settled
    const ev = (await db.doc(`events/${slug}`).get()).data() as Json
    const passes = ((ev.pricing as Json).passes as Json[]).map(p => p.id === 'inv' ? { ...p, inviteCode: 'NEWCODE999' } : p)
    await db.doc(`events/${slug}`).update({ 'pricing.passes': passes })
    const intent = (await db.doc(`paymentIntents/${orderId}`).get()).data() as Json
    const res = await settle({ orderId, paymentId: `pay_${P}_1`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' })
    expect(res).toMatchObject({ kind: 'held', reason: 'INVITE_CODE_INVALID' })
    expect(await regs(slug, 'inv')).toBe(0)
  }, T)

  it('settlement with the code still valid registers normally', async () => {
    const slug = await seed('inv-settle-ok', true)
    const ok = await call(createOrder, 'create-order', slug, 'inv', { passInviteCode: CODE })
    const orderId = String(ok.body.orderId)
    const intent = (await db.doc(`paymentIntents/${orderId}`).get()).data() as Json
    const res = await settle({ orderId, paymentId: `pay_${P}_2`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' })
    expect(res).toMatchObject({ kind: 'settled' })
    expect(await regs(slug, 'inv')).toBe(1)
  }, T)

  it('event-wide invite code still applies on top: an Invite Only pass on an invite-code event needs BOTH', async () => {
    const slug = await seed('both', false, { type: 'invite_code', confirmationMode: 'auto', inviteCode: { code: 'EVENTWIDE', caseSensitive: false } })
    expect(await call(submit, 'submit', slug, 'inv', { passInviteCode: CODE })).toMatchObject({ status: 403, body: { reason: 'INVITE_CODE_INVALID' } })
    expect(await call(submit, 'submit', slug, 'inv', { inviteCode: 'EVENTWIDE' })).toMatchObject({ status: 403, body: { reason: 'PASS_INVITE_REQUIRED' } })
    const r = await call(submit, 'submit', slug, 'inv', { inviteCode: 'EVENTWIDE', passInviteCode: CODE })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    // a public pass on that event still needs only the event code (unchanged)
    expect((await call(submit, 'submit', slug, 'pub', { inviteCode: 'EVENTWIDE' })).status).toBe(200)
  }, T)

  it('pre-check (pass mode) answers uniformly: unknown / non-invite pass ids look exactly like a wrong code', async () => {
    const slug = await seed('pre', false)
    expect(await pre({ slug, passId: 'inv', passInviteCode: CODE })).toEqual({ valid: true })
    const wrong = await pre({ slug, passId: 'inv', passInviteCode: 'WRONGCODE1' })
    expect(wrong.valid).toBe(false)
    expect(await pre({ slug, passId: 'priv', passInviteCode: 'WRONGCODE1' })).toEqual(wrong)
    expect(await pre({ slug, passId: 'does-not-exist', passInviteCode: 'WRONGCODE1' })).toEqual(wrong)
    expect(JSON.stringify(await pre({ slug, passId: 'inv', passInviteCode: 'X' }))).not.toContain(CODE)
    // event mode unchanged
    expect(await pre({ slug, inviteCode: 'anything' })).toEqual({ valid: true })
  }, T)
})
