// RD-PRIVREG-01 — event-wide invite code restrictions and Private / Invite Only registration, through the REAL
// routes on real Firestore (emulator): /submit, /create-order, /validate-invite-code, /gate, the register page, the
// event templates, payment settlement, cancellation and the organizer's link email.
//
// The registration gate is REAL here (unlike passInviteAccess). Stubbed: rate limiters, fee plan, the payment
// provider (no gateway call), monitoring, the confirmation email and Next's request-scoped modules. The boundary
// tests fake `Date` only — timers, the Firestore client and the emulator run normally.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `prh${process.pid}`
const OWNER = `${P}-owner`

const h = vi.hoisted(() => ({ seq: 0, orders: [] as string[] }))

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND') }, redirect: vi.fn(), usePathname: () => '/',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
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
  checkRateLimit: () => ({ allowed: true, limited: false, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
vi.mock('@/lib/payments/providers', async orig => {
  const real = await orig<typeof import('@/lib/payments/providers')>()
  const adapter = {
    createOrder: async () => {
      const id = `order_prh_${process.pid}_${++h.seq}`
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
type Route = (r: NextRequest) => Promise<Response>
const CODE = 'SummitPass7'
const INVITE = { code: CODE, confirmCode: CODE, description: '', expiresAt: '', maxUses: '', caseSensitive: true, oneUsePerEmail: false, expireAfterStart: false }
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')

describeEmu('RD-PRIVREG-01 · private registration hardening', () => {
  let db: import('firebase-admin/firestore').Firestore
  let submit: Route, createOrder: Route, validate: Route, gateApi: Route
  let settle: typeof import('@/lib/payments/settleCapturedRegistration')['settleCapturedRegistration']
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  let RegisterPage: (a: { params: Promise<{ slug: string }>; searchParams: Promise<{ passId?: string }> }) => Promise<React.ReactElement>
  const slugs: string[] = []
  let k = 0, s = 0

  interface Seed { paid?: boolean; invite?: Json | null; schedule?: Json; passes?: Json[]; pricing?: Json; publicPage?: Json; eventType?: string; totalCapacity?: number }
  const passOf = (id: string, over: Json = {}): Json => ({
    id, name: `Pass-${id}`, type: 'free', price: 0, earlyBirdEnabled: false, unlimited: false, quantity: 100, status: 'active', visibility: 'public', ...over,
  })
  /** A published event. `invite` null ⇒ open; an object ⇒ event-wide invite code with those settings. */
  async function seed(o: Seed = {}) {
    const slug = `${P}-${++s}`
    slugs.push(slug)
    const money = o.paid ? { type: 'paid', price: 500 } : {}
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-d`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: o.totalCapacity ?? 500,
      eventType: o.eventType ?? 'conference', capacityPlan: 'pack_500',
      pricing: {
        eventType: o.paid ? 'paid' : 'free', feeModel: 'organizer_absorbs',
        passes: o.passes ?? [passOf('priv', { ...money, visibility: 'private', name: 'Secret Delegate' })], ...o.pricing,
      },
      eventDetails: {
        info: { name: `Summit ${s}` }, schedule: { startDate: '2099-12-30', startTime: '09:00', endDate: '2099-12-31', endTime: '18:00', timezone: 'Asia/Kolkata', ...o.schedule },
        publicPage: o.publicPage ?? {}, seo: { urlSlug: slug },
      },
      registrationForm: { sections: [] },
      accessControl: o.invite === null || o.invite === undefined
        ? { type: 'open', confirmationMode: 'auto' }
        : { type: 'invite_code', confirmationMode: 'auto', inviteCode: { ...INVITE, ...o.invite } },
    })
    return slug
  }
  const mail = (name: string) => `${name}.${P}@example.test`
  async function post(route: Route, path: string, body: Json) {
    const res = await route(new NextRequest(`http://x/api/registrations/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    return { status: res.status, body: await res.json() as Json }
  }
  function bodyFor(slug: string, extra: Json = {}, email?: string) {
    const n = ++k
    return {
      slug, passId: 'priv', attendee: { name: 'Guest', email: email ?? mail(`g${n}`), phone: `+9190000${String(n).padStart(5, '0')}` },
      formResponses: {}, idempotencyKey: `${P}key${String(n).padStart(12, '0')}`, termsAccepted: true, inviteCode: CODE, ...extra,
    }
  }
  const register = (slug: string, extra: Json = {}, email?: string) => post(submit, 'submit', bodyFor(slug, extra, email))
  const order    = (slug: string, extra: Json = {}, email?: string) => post(createOrder, 'create-order', bodyFor(slug, extra, email))
  const precheck = (slug: string, inviteCode: string) => post(validate, 'validate-invite-code', { slug, inviteCode })
  const count = async (slug: string) => (await db.collection('registrations').where('eventSlug', '==', slug).get()).size
  const uses = async (slug: string) => (await db.collection('registrationClaims').where('eventSlug', '==', slug).get()).docs
    .filter(d => d.id.includes('_invite_uses_')).reduce((n, d) => n + (d.get('uses') as number), 0)
  const setInvite = (slug: string, over: Json) => db.doc(`events/${slug}`).update(Object.fromEntries(Object.entries(over).map(([f, v]) => [`accessControl.inviteCode.${f}`, v])))
  const tally = (rs: { status: number; body: Json }[]) => rs.reduce<Record<string, number>>((m, r) => { const key = r.status === 200 ? 'ok' : String(r.body.reason); m[key] = (m[key] ?? 0) + 1; return m }, {})
  const settleOrder = async (orderId: string, n: string) => {
    const intent = (await db.doc(`paymentIntents/${orderId}`).get()).data() as Json
    return settle({ orderId, paymentId: `pay_${P}_${n}`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' })
  }
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)) }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: submit }      = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
    ;({ POST: validate }    = await import('@/app/api/registrations/validate-invite-code/route') as never)
    ;({ GET: gateApi }      = await import('@/app/api/registrations/gate/route') as never)
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    regs = await import('@/lib/firebase/firestore/registrations')
    ;({ default: RegisterPage } = await import('@/app/events/[slug]/register/page') as never)
  }, T)

  afterEach(() => { vi.useRealTimers() })

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs) await db.recursiveDelete(d.ref).catch(() => null)
      for (const col of ['registrationClaims', 'paymentAttemptClaims', 'freeRegIdempotencyKeys', 'ticketCodeClaims'])
        for (const c of (await db.collection(col).where('eventSlug', '==', slug).get()).docs) await c.ref.delete().catch(() => null)
      for (const l of (await db.collection('privatePassLinkNotices').where('slug', '==', slug).get()).docs) {
        await db.doc(`notificationOutbox/${l.get('outboxId')}`).delete().catch(() => null)
        await l.ref.delete().catch(() => null)
      }
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) {
      await db.doc(`paymentIntents/${o}`).delete().catch(() => null)
      for (const kind of ['settlement_hold', 'duplicate_hold']) await db.doc(`failedRefunds/${kind}_${o}`).delete().catch(() => null)
    }
  }, T)

  // ═══ 1 · the code itself ════════════════════════════════════════════════════
  describe('the invite code', () => {
    it('missing, incorrect and incorrect-case codes are refused by a direct API call; nothing is written', async () => {
      const slug = await seed({ invite: {} })
      for (const extra of [{ inviteCode: undefined }, { inviteCode: '' }, { inviteCode: 'WRONG' }, { inviteCode: CODE.toLowerCase() }, { inviteCode: CODE.toUpperCase() }]) {
        expect(await register(slug, extra), JSON.stringify(extra)).toMatchObject({ status: 403, body: { reason: 'INVITE_CODE_INVALID' } })
      }
      expect((await precheck(slug, CODE.toLowerCase())).body).toMatchObject({ valid: false })
      expect(await count(slug)).toBe(0)
      expect(await uses(slug)).toBe(0)
    }, T)

    it('the correct code registers, and the pre-check alone uses nothing', async () => {
      const slug = await seed({ invite: {} })
      expect((await precheck(slug, CODE)).body).toEqual({ valid: true })
      expect(await uses(slug)).toBe(0)
      expect((await register(slug)).status).toBe(200)
      expect([await count(slug), await uses(slug)]).toEqual([1, 1])
    }, T)

    it('"case sensitive" off accepts any case', async () => {
      const slug = await seed({ invite: { caseSensitive: false } })
      expect((await register(slug, { inviteCode: CODE.toLowerCase() })).status).toBe(200)
    }, T)

    it('a refused registration (pass full) uses nothing', async () => {
      const slug = await seed({ invite: { maxUses: '5' }, passes: [passOf('priv', { visibility: 'private', quantity: 1 })] })
      expect((await register(slug)).status).toBe(200)
      expect([403, 409]).toContain((await register(slug)).status)
      expect(await uses(slug)).toBe(1)
    }, T)
  })

  // ═══ 2 · one use per email ══════════════════════════════════════════════════
  describe('one use per email', () => {
    it('refuses the same email again — whatever its case or spacing — and accepts another', async () => {
      const slug = await seed({ invite: { oneUsePerEmail: true } })
      expect((await register(slug, {}, mail('asha'))).status).toBe(200)
      for (const again of [mail('asha'), mail('ASHA').toUpperCase(), `  ${mail('Asha')} `]) {
        expect(await register(slug, {}, again), again).toMatchObject({ status: 409, body: { reason: 'INVITE_CODE_ALREADY_USED' } })
      }
      expect((await register(slug, {}, mail('ben'))).status).toBe(200)
      expect([await count(slug), await uses(slug)]).toEqual([2, 2])
    }, T)

    it('off ⇒ the same email may register again and each registration is a use', async () => {
      const slug = await seed({ invite: {} })
      for (let i = 0; i < 2; i++) expect((await register(slug, {}, mail('multi'))).status).toBe(200)
      expect([await count(slug), await uses(slug)]).toEqual([2, 2])
      // switched on later: the earlier use is known
      await setInvite(slug, { oneUsePerEmail: true })
      expect((await register(slug, {}, mail('multi'))).body.reason).toBe('INVITE_CODE_ALREADY_USED')
    }, T)

    it('concurrent submissions from one email (different keys) create exactly one registration', async () => {
      const slug = await seed({ invite: { oneUsePerEmail: true } })
      const rs = await Promise.all(Array.from({ length: 6 }, () => register(slug, {}, mail('race'))))
      expect(tally(rs)).toEqual({ ok: 1, INVITE_CODE_ALREADY_USED: 5 })
      expect([await count(slug), await uses(slug)]).toEqual([1, 1])
    }, T)

    it('an organizer cancellation lets that email register again, without giving the use back', async () => {
      const slug = await seed({ invite: { oneUsePerEmail: true, maxUses: '2' } })
      const first = await register(slug, {}, mail('cara'))
      await regs.cancelRegistration(String(first.body.registrationId), OWNER)
      expect((await register(slug, {}, mail('cara'))).status).toBe(200)
      expect(await uses(slug)).toBe(2)
      expect((await register(slug)).body.reason).toBe('INVITE_CODE_EXHAUSTED')
    }, T)
  })

  // ═══ 2b · cancellation policy: a use is NEVER restored (docs/RD-PRIVREG-01.md) ═
  describe('cancellation does not restore an invite-code use', () => {
    const cancel = (r: { body: Json }) => regs.cancelRegistration(String(r.body.registrationId), OWNER)

    it('free: after the only use is cancelled the code stays used up, for that email and for anyone else', async () => {
      const slug = await seed({ invite: { oneUsePerEmail: true, maxUses: '1' } })
      await cancel(await register(slug, {}, mail('dana')))
      expect(await uses(slug)).toBe(1)
      expect((await register(slug, {}, mail('dana'))).body.reason).toBe('INVITE_CODE_EXHAUSTED')
      expect((await register(slug)).body.reason).toBe('INVITE_CODE_EXHAUSTED')
      expect(await precheck(slug, CODE)).toMatchObject({ body: { valid: false } })
      expect([await count(slug), await uses(slug)]).toEqual([1, 1])
    }, T)

    it('paid: after a paid registration is cancelled no new payment order is opened on the used-up code', async () => {
      const slug = await seed({ paid: true, invite: { maxUses: '1' } })
      await settleOrder(String((await order(slug)).body.orderId), 'cx1')
      const reg = (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs[0]!
      await regs.cancelRegistration(reg.id, OWNER)
      const orders = h.orders.length
      expect((await order(slug)).body.reason).toBe('INVITE_CODE_EXHAUSTED')
      expect([h.orders.length, await uses(slug)]).toEqual([orders, 1])
    }, T)

    it('every registration ever made counts: cancel and re-register twice ⇒ three uses, not one', async () => {
      const slug = await seed({ invite: { oneUsePerEmail: true, maxUses: '3' } })
      for (const n of [1, 2, 3]) {
        const r = await register(slug, {}, mail('evan'))
        expect(r.status).toBe(200)
        expect(await uses(slug)).toBe(n)
        await cancel(r)
        expect(await uses(slug)).toBe(n)
      }
      expect((await register(slug, {}, mail('evan'))).body.reason).toBe('INVITE_CODE_EXHAUSTED')
    }, T)

    it('restoring a cancelled registration is not a second use', async () => {
      const slug = await seed({ invite: { maxUses: '2' } })
      const r = await register(slug)
      await cancel(r)
      await regs.restoreRegistration(String(r.body.registrationId), OWNER)
      expect(await uses(slug)).toBe(1)
    }, T)

    it('the organizer gives more uses on purpose: raising Max Uses opens the code again', async () => {
      const slug = await seed({ invite: { maxUses: '1' } })
      await cancel(await register(slug))
      await setInvite(slug, { maxUses: '2' })
      expect((await register(slug)).status).toBe(200)
      expect((await register(slug)).body.reason).toBe('INVITE_CODE_EXHAUSTED')
    }, T)
  })

  // ═══ 3 · maximum uses ═══════════════════════════════════════════════════════
  describe('maximum uses', () => {
    it('refuses once reached (API and pre-check); raising it, or a new code, opens again', async () => {
      const slug = await seed({ invite: { maxUses: '2' } })
      for (let i = 0; i < 2; i++) expect((await register(slug)).status).toBe(200)
      expect(await register(slug)).toMatchObject({ status: 409, body: { reason: 'INVITE_CODE_EXHAUSTED' } })
      expect((await precheck(slug, CODE)).body).toMatchObject({ valid: false, error: expect.stringMatching(/maximum number of uses/) })
      expect((await precheck(slug, 'WRONG')).body.error).not.toMatch(/maximum/)   // said only to holders of the code
      await setInvite(slug, { maxUses: '3' })
      expect((await register(slug)).status).toBe(200)
      await setInvite(slug, { code: 'Another9' })
      expect((await register(slug, { inviteCode: 'Another9' })).status).toBe(200)
    }, T)

    it('concurrent attempts at the final permitted use: exactly one wins', async () => {
      const slug = await seed({ invite: { maxUses: '3' } })
      for (let i = 0; i < 2; i++) expect((await register(slug)).status).toBe(200)
      const rs = await Promise.all(Array.from({ length: 8 }, () => register(slug)))
      expect(tally(rs)).toEqual({ ok: 1, INVITE_CODE_EXHAUSTED: 7 })
      expect([await count(slug), await uses(slug)]).toEqual([3, 3])
    }, T)

    it('a double submission (one idempotency key) is one registration and one use, even at the limit', async () => {
      const slug = await seed({ invite: { maxUses: '1', oneUsePerEmail: true } })
      const body = bodyFor(slug)
      const rs = await Promise.all(Array.from({ length: 5 }, () => post(submit, 'submit', body)))
      const late = await post(submit, 'submit', body)
      expect([...rs, late].map(r => r.status)).toEqual([200, 200, 200, 200, 200, 200])
      expect(new Set([...rs, late].map(r => r.body.registrationId)).size).toBe(1)
      expect([await count(slug), await uses(slug)]).toEqual([1, 1])
    }, T)

    it('an organizer walk-in needs no code and uses none', async () => {
      const slug = await seed({ invite: { maxUses: '1' } })
      await regs.createRegistration({
        eventSlug: slug, passId: 'priv', passName: 'P', passCapacity: 100, eventName: 'E', organizerUid: OWNER,
        attendee: { name: 'W', email: mail('walkin') }, registrationSource: 'walkin', paymentMethod: 'cash',
      })
      expect(await uses(slug)).toBe(0)
      expect((await register(slug)).status).toBe(200)
    }, T)
  })

  // ═══ 4 · expiry, in the event's timezone ════════════════════════════════════
  describe('expiry', () => {
    const open = { startDate: '2031-06-01', endDate: '2031-06-02' }
    it.each([
      ['IST: the day before',                       'Asia/Kolkata',     '2030-05-10', '2030-05-09T12:00:00Z', 200],
      ['IST: the morning of the last day (was refused from 05:30)', 'Asia/Kolkata', '2030-05-10', '2030-05-10T02:00:00Z', 200],
      ['IST: the last minute of the last day',      'Asia/Kolkata',     '2030-05-10', '2030-05-10T18:29:30Z', 200],
      ['IST: the next midnight',                    'Asia/Kolkata',     '2030-05-10', '2030-05-10T18:30:00Z', 403],
      ['New York, clocks go forward that day: last minute', 'America/New_York', '2030-03-10', '2030-03-11T03:59:00Z', 200],
      ['New York, clocks go forward that day: next midnight', 'America/New_York', '2030-03-10', '2030-03-11T04:00:00Z', 403],
      ['New York, clocks go back that day: last minute', 'America/New_York', '2030-11-03', '2030-11-04T04:59:00Z', 200],
      ['New York, clocks go back that day: next midnight', 'America/New_York', '2030-11-03', '2030-11-04T05:00:00Z', 403],
      ['no expiry date never expires',              'Asia/Kolkata',     '',           '2030-12-31T00:00:00Z', 200],
    ])('%s', async (_n, timezone, expiresAt, now, status) => {
      const slug = await seed({ invite: { expiresAt }, schedule: { ...open, timezone } })
      at(now)
      const r = await register(slug)
      expect(r.status, JSON.stringify(r.body)).toBe(status)
      expect((await precheck(slug, CODE)).body.valid).toBe(status === 200)
      if (status === 403) expect(r.body).toMatchObject({ reason: 'INVITE_CODE_INVALID', error: 'This invite code has expired.' })
    }, T)

    it.each([
      ['a minute before the start', true,  '2031-06-01T03:29:00Z', 200],
      ['at the start (09:00 IST)',  true,  '2031-06-01T03:30:00Z', 403],
      ['during the event',          true,  '2031-06-01T09:00:00Z', 403],
      ['during the event, setting off', false, '2031-06-01T09:00:00Z', 200],
    ])('expire after event start — %s', async (_n, expireAfterStart, now, status) => {
      const slug = await seed({ invite: { expireAfterStart }, schedule: open })
      at(now)
      expect((await register(slug)).status).toBe(status)
    }, T)
  })

  // ═══ 5 · paid registrations ═════════════════════════════════════════════════
  describe('paid passes', () => {
    it('limits are enforced before any payment order exists', async () => {
      const slug = await seed({ paid: true, invite: { maxUses: '1', oneUsePerEmail: true } })
      const body = bodyFor(slug, {}, mail('payer'))
      const first = await post(createOrder, 'create-order', body)
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      expect(await uses(slug)).toBe(0)                                          // an unpaid order uses nothing
      expect(await settleOrder(String(first.body.orderId), 'a1')).toMatchObject({ kind: 'settled' })
      expect(await uses(slug)).toBe(1)
      const before = h.orders.length
      expect(await order(slug, {}, mail('PAYER'))).toMatchObject({ status: 409, body: { reason: 'INVITE_CODE_ALREADY_USED' } })
      expect(await order(slug)).toMatchObject({ status: 409, body: { reason: 'INVITE_CODE_EXHAUSTED' } })
      expect(await order(slug, { inviteCode: '' })).toMatchObject({ status: 403, body: { reason: 'INVITE_CODE_INVALID' } })
      expect(h.orders.length).toBe(before)
      // the payer's own retry still finds their registration, and a replayed webhook uses nothing more
      expect((await post(createOrder, 'create-order', body)).body).toMatchObject({ alreadyRegistered: true })
      expect(await settleOrder(String(first.body.orderId), 'a1')).toMatchObject({ kind: 'already_settled' })
      expect([await count(slug), await uses(slug)]).toEqual([1, 1])
    }, T)

    it('two payments racing for the last use: one registers, the other is held for review (never refunded here)', async () => {
      const slug = await seed({ paid: true, invite: { maxUses: '1' } })
      const bodies = [bodyFor(slug), bodyFor(slug)]
      const ids = [] as string[]
      for (const b of bodies) ids.push(String((await post(createOrder, 'create-order', b)).body.orderId))
      const out = await Promise.all(ids.map((id, i) => settleOrder(id, `b${i}`)))
      expect(out.map(o => o.kind).sort()).toEqual(['held', 'settled'])
      expect(out.find(o => o.kind === 'held')).toMatchObject({ reason: 'INVITE_CODE_INVALID' })
      expect([await count(slug), await uses(slug)]).toEqual([1, 1])
    }, T)

    it('an open, unpaid order is not handed back once the code is used up', async () => {
      const slug = await seed({ paid: true, invite: { maxUses: '1' } })
      const waiting = bodyFor(slug)
      expect((await post(createOrder, 'create-order', waiting)).status).toBe(200)
      const other = await order(slug)
      await settleOrder(String(other.body.orderId), 'c1')
      expect(await post(createOrder, 'create-order', waiting)).toMatchObject({ status: 409, body: { reason: 'INVITE_CODE_EXHAUSTED' } })
    }, T)
  })

  // ═══ 6 · the generic registration page ══════════════════════════════════════
  describe('/events/{slug}/register', () => {
    const page = async (slug: string, passId?: string) =>
      renderToStaticMarkup(await RegisterPage({ params: Promise.resolve({ slug }), searchParams: Promise.resolve(passId ? { passId } : {}) }))
    const vip = passOf('vip', { visibility: 'invite_only', name: 'Hidden VIP', inviteCode: 'VIPGUEST26' })

    it('Private-only: says a direct link is required; names no pass, id or code', async () => {
      const html = await page(await seed({ invite: {} }))
      expect(text(html)).toContain('Registration is by direct link')
      expect(text(html)).toMatch(/Use the registration link you received from the organizer/)
      for (const secret of ['Secret Delegate', 'passId=priv', CODE, 'could not be found']) expect(html).not.toContain(secret)
    }, T)

    it('Invite Only: says an invitation is required; names no pass or code', async () => {
      const html = await page(await seed({ passes: [vip] }))
      expect(text(html)).toContain('Registration is by invitation')
      for (const secret of ['Hidden VIP', 'VIPGUEST26', 'passId=vip']) expect(html).not.toContain(secret)
    }, T)

    it('an unknown pass id and an inactive pass keep their own messages', async () => {
      const slug = await seed({ passes: [passOf('priv', { visibility: 'private' }), passOf('off', { visibility: 'private', status: 'inactive' })] })
      expect(text(await page(slug, 'nope'))).toContain('This ticket type could not be found.')
      expect(text(await page(slug, 'off'))).toContain('This ticket type is no longer available.')
    }, T)

    it('Public passes are listed as before, and an event with no active pass keeps its message', async () => {
      const html = await page(await seed({ passes: [passOf('pub', { name: 'General Entry' }), passOf('priv', { visibility: 'private', name: 'Secret Delegate' })] }))
      expect(text(html)).toContain('General Entry')
      expect(html).not.toContain('Secret Delegate')
      expect(text(html)).not.toContain('by direct link')
      expect(text(await page(await seed({ passes: [passOf('off', { status: 'inactive' })] })))).toContain('This ticket type could not be found.')
    }, T)
  })

  // ═══ 7 · the public event page ══════════════════════════════════════════════
  describe('/events/{slug}', () => {
    const TYPES = ['conference', 'community', 'meetup', 'other', 'custom', 'workshop', 'exhibition', 'cultural', 'awards']
    async function eventPage(slug: string) {
      const { getEventBySlug } = await import('@/lib/firebase/firestore/events')
      const { buildEventPageProps, loadEventPageData } = await import('@/lib/events/eventPageProps')
      const { TemplateRouter } = await import('@/components/event-templates/TemplateRouter')
      const event = (await getEventBySlug(slug))!
      return renderToStaticMarkup(createElement(TemplateRouter, buildEventPageProps(slug, event, await loadEventPageData(slug, event)).props))
    }
    const SOON = /passes coming soon|registration coming soon|tickets coming soon|opening soon|available (soon|shortly)/i

    it.each(TYPES)('%s: hidden passes never read as "coming soon", and none of their details appear', async eventType => {
      for (const [pass, title] of [
        [passOf('pass_hidden1', { visibility: 'private', name: 'Secret Delegate' }), 'Registration is by direct link'],
        [passOf('pass_hidden1', { visibility: 'invite_only', name: 'Secret Delegate', inviteCode: 'VIPGUEST26' }), 'Registration is by invitation'],
      ] as const) {
        const html = await eventPage(await seed({ eventType, passes: [pass], invite: {} }))
        expect(text(html)).not.toMatch(SOON)
        expect(text(html)).toContain(title)
        expect(text(html)).not.toMatch(/(enrollment|registration|tickets|sales) closed/i)
        for (const secret of ['Secret Delegate', 'pass_hidden1', 'VIPGUEST26', CODE]) expect(html).not.toContain(secret)
      }
    }, T)

    it.each(['conference', 'community', 'meetup', 'other'])('%s: unchanged with a public pass, and with no pass at all', async eventType => {
      const listed = text(await eventPage(await seed({ eventType, passes: [passOf('pub', { name: 'General Entry' }), passOf('priv', { visibility: 'private' })] })))
      expect(listed).toContain('General Entry')
      expect(listed).not.toContain('by direct link')
      expect(text(await eventPage(await seed({ eventType, passes: [] })))).toMatch(SOON)
    }, T)

    it.each([['workshop', 'id="enroll"'], ['awards', 'id="tickets"']])('%s: the notice appears only when hidden passes are on sale and registration is open', async (eventType, section) => {
      const hidden = passOf('priv', { visibility: 'private', name: 'Secret Delegate' })
      const mixed = await eventPage(await seed({ eventType, passes: [passOf('pub', { name: 'General Entry' }), hidden] }))
      expect(text(mixed)).toContain('General Entry')
      expect(mixed).toContain(section)
      expect(mixed).not.toContain('Secret Delegate')
      const ended = { startDate: '2020-01-01', endDate: '2020-01-02' }
      for (const o of [{ passes: [] }, { passes: [{ ...hidden, status: 'inactive' }] }, { passes: [hidden], schedule: ended }]) {
        const html = await eventPage(await seed({ eventType, ...o }))
        expect(html).not.toContain(section)
        expect(text(html)).not.toMatch(/by direct link|by invitation/)
      }
      expect(text(mixed)).not.toMatch(/by direct link|by invitation/)
    }, T)
  })

  // ═══ 8 · the organizer's link email ═════════════════════════════════════════
  it('the Private-pass email says both the link and the invite code are needed, without the code', async () => {
    const { syncPrivatePassLinkNotices } = await import('@/lib/notifications/privatePassLink')
    const coded = await seed({ invite: {} }), open = await seed()
    const read = async (slug: string) => {
      const { queued } = await syncPrivatePassLinkNotices(slug)
      expect(queued).toHaveLength(1)
      return (await db.doc(`notificationOutbox/${queued[0]}`).get()).data() as Json
    }
    const withCode = JSON.stringify(await read(coded)), without = JSON.stringify(await read(open))
    expect(withCode).toMatch(/BOTH the direct link below and your event's invite code/)
    expect(withCode).toMatch(/code is not included in this email/)
    expect(withCode).not.toContain(CODE)
    expect(withCode).toContain(`/events/${coded}/register?passId=priv`)
    expect(without).toContain('Anyone who has the link below can register for it')
    expect(without).not.toMatch(/invite code/i)
  }, T)

  // ═══ 9 · the public availability API ════════════════════════════════════════
  describe('GET /api/registrations/gate', () => {
    const gate = async (slug: string, passId: string) =>
      await (await gateApi(new NextRequest(`http://x/api/registrations/gate?slug=${slug}&passId=${passId}`))).json() as { allowed: boolean; reason?: string; availability?: Json }
    const busy = async (o: Seed, passId = 'pub') => {
      const slug = await seed(o)
      await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 41, passCounts: { [passId]: 17 } })
      return slug
    }
    const shown = [passOf('pub', { quantity: 20, showRemainingSeats: true })]

    it('hidden (the default): allowed, but no count, seats left or capacity', async () => {
      const r = await gate(await busy({ passes: [passOf('pub', { quantity: 20 })], totalCapacity: 333 }), 'pub')
      expect(r).toMatchObject({ allowed: true, availability: { passCount: 0, eventTotalCount: 0, remaining: null, passCapacity: null, eventCapacity: null, status: 'available' } })
      expect(JSON.stringify(r)).not.toMatch(/\b(41|17|20|333|3)\b/)
    }, T)

    it('seats shown but counts hidden: seats left only — never the capacity that would reveal the count', async () => {
      const r = await gate(await busy({ passes: shown }), 'pub')
      expect(r.availability).toMatchObject({ remaining: 3, passCount: 0, eventTotalCount: 0, passCapacity: null, eventCapacity: null })
      const off = await gate(await busy({ passes: shown, pricing: { showRemainingSeats: false } }), 'pub')
      expect(off.availability?.remaining).toBeNull()
    }, T)

    it('counts and seats both shown: the full numbers', async () => {
      const r = await gate(await busy({ passes: shown, publicPage: { showAttendeeCount: true } }), 'pub')
      expect(r.availability).toMatchObject({ passCount: 17, eventTotalCount: 41, remaining: 3, passCapacity: 20, eventCapacity: 500 })
    }, T)

    it('a Private pass never gives its numbers, whatever the settings', async () => {
      const r = await gate(await busy({ passes: [passOf('priv', { visibility: 'private', quantity: 20, showRemainingSeats: true })], publicPage: { showAttendeeCount: true } }, 'priv'), 'priv')
      expect(r).toMatchObject({ allowed: true, availability: { passCount: 0, eventTotalCount: 0, remaining: null, passCapacity: null } })
    }, T)

    it('a full pass still reads as full, and registration is refused', async () => {
      const slug = await busy({ passes: [passOf('pub', { quantity: 17 })] })
      expect(await gate(slug, 'pub')).toMatchObject({ allowed: false, reason: 'PASS_CAPACITY_FULL' })
      expect((await register(slug, { passId: 'pub' })).body.reason).toBe('PASS_CAPACITY_FULL')
    }, T)
  })

  // ═══ 10 · isolation and the ordinary path ═══════════════════════════════════
  it("another event's pass id opens nothing: gate, free, paid and page all answer pass-not-found", async () => {
    const a = await seed({ passes: [passOf('pass_a')] })
    await seed({ passes: [passOf('pass_b', { visibility: 'private' })] })
    const g = await (await gateApi(new NextRequest(`http://x/api/registrations/gate?slug=${a}&passId=pass_b`))).json() as Json
    expect(g).toMatchObject({ allowed: false, reason: 'PASS_NOT_FOUND' })
    expect(await register(a, { passId: 'pass_b' })).toMatchObject({ status: 403, body: { reason: 'PASS_NOT_FOUND' } })
    expect(await order(a, { passId: 'pass_b' })).toMatchObject({ status: 403, body: { reason: 'PASS_NOT_FOUND' } })
    expect(await count(a)).toBe(0)
  }, T)

  it('a Public pass on an open event registers as before and leaves no invite records', async () => {
    const slug = await seed({ passes: [passOf('pub')] })
    for (let i = 0; i < 2; i++) expect((await register(slug, { passId: 'pub', inviteCode: undefined }, mail('pub'))).status).toBe(200)
    expect(await count(slug)).toBe(2)
    expect((await db.collection('registrationClaims').where('eventSlug', '==', slug).get()).size).toBe(0)
    const paid = await seed({ paid: true, passes: [passOf('pub', { type: 'paid', price: 500 })] })
    const o = await order(paid, { passId: 'pub', inviteCode: undefined })
    expect(await settleOrder(String(o.body.orderId), 'p1')).toMatchObject({ kind: 'settled' })
  }, T)
})
