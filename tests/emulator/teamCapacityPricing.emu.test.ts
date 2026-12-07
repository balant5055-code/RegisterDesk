// Team Registration 2.0 · Phase 9 — capacity counting and team pricing, on REAL Firestore (emulator).
//
// Real: createRegistration / approve / reject / cancel / restore transactions, settleCapturedRegistration (twice, as a
// webhook replay would), the refunded-reservation release, POST create-order / submit / fee-preview / validate-coupon,
// POST /api/checkin/walkin, PATCH /edit (+ the people-count backfill) and the edit-history rollback, the reconciler.
// Switched by the test: WHO is calling (verifyCaller), the teamMembersV2 flag, and the payment gateway (a stub adapter —
// no order ever reaches a provider). Own emulator project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-capacity'
const T = 240_000
const P = process.pid
const OWNER = `tcp-owner-${P}`

const h = vi.hoisted(() => ({ uid: null as string | null, flag: true, seq: 0, orders: [] as string[], deferred: [] as Array<() => unknown> }))
vi.mock('@/lib/team/access', async orig => {
  const actual = await orig<typeof import('@/lib/team/access')>()
  return { ...actual, verifyCaller: async () => (h.uid ? { uid: h.uid, email: null } : null) }
})
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...(await real.getFeatureFlags()), teamMembersV2: h.flag, coupons: true }) }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.deferred.push(fn) } }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {}, crmRecordCertificate: () => {} }))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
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
vi.mock('@/lib/payments/providers', async orig => {
  const real = await orig<typeof import('@/lib/payments/providers')>()
  const adapter = {
    createOrder: async () => {
      const id = `order_tcp_${P}_${++h.seq}`
      h.orders.push(id)
      return { providerOrderId: id, checkout: { provider: 'razorpay', keyId: 'rzp_test_stub' } }
    },
    getCheckoutHandoff: async () => ({ provider: 'razorpay', keyId: 'rzp_test_stub' }),
    fetchOrderPayments: async () => [],
  }
  return { ...real, resolveActivePaymentProviderForNewOrder: async () => ({ ok: true, provider: 'razorpay' }), resolvePaymentProvider: () => adapter }
})

type Json = Record<string, unknown>
const RULES = { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 6, teamNameRequired: true } }
const PASSES = [
  { id: 'p-free', name: 'Free relay', price: 0, quantity: 10, unlimited: false, status: 'active' },
  { id: 'p-paid', name: '10K Marathon Pass', price: 500, unlimited: true, status: 'active' },
  { id: 'p-other', name: 'Other pass', price: 500, unlimited: true, status: 'active' },
]

describeEmu('Team Registration 2.0 · Phase 9 — capacity counting and team pricing', () => {
  let db: import('firebase-admin/firestore').Firestore
  let R: typeof import('@/lib/firebase/firestore/registrations')
  let settle: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
  let releaseRefunded: typeof import('@/lib/firebase/firestore/registrationCounters').releaseRefundedReservation
  let reconcileOneEvent: typeof import('@/lib/reconciliation/events').reconcileOneEvent
  let computeTeamExtraCounts: typeof import('@/lib/registrations/teamExtraCounts').computeTeamExtraCounts
  const route: Record<string, (r: NextRequest, c?: never) => Promise<Response>> = {}
  let n = 0
  const slugs: string[] = []

  const ev = async (tag: string, extra: Json = {}, eventExtra: Json = {}) => {
    const slug = `tcp-${tag}-${P}`
    slugs.push(slug)
    const shape = { eventDetails: { seo: { urlSlug: slug }, info: { name: `Event ${tag}` } }, registrationForm: { registrationRules: RULES }, pricing: { eventType: 'paid', passes: PASSES }, ...extra }
    await db.doc(`users/${OWNER}/eventDrafts/${slug}`).set({ status: 'published', ...shape })
    await db.doc(`events/${slug}`).set({ uid: OWNER, draftId: slug, slug, lifecycleStatus: 'published', totalCapacity: null, ...shape, ...eventExtra })
    return slug
  }
  const team = (size: number, name = `Team ${++n}`) => ({ name, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `Member ${i + 2}` })), size })
  const create = (slug: string, opts: { size?: number; passId?: string; cap?: number | null; approvalMode?: 'auto' | 'manual' } = {}) => R.createRegistration({
    eventSlug: slug, passId: opts.passId ?? 'p-free', passName: 'Free relay', passCapacity: opts.cap === undefined ? 10 : opts.cap,
    eventName: 'E', organizerUid: OWNER, attendee: { name: 'Lead', email: `lead.${P}.${++n}@test.dev` },
    limitPerEmail: false, limitPerMobile: false, approvalMode: opts.approvalMode ?? 'auto',
    ...(opts.size && opts.size > 1 ? { team: team(opts.size) as never } : {}),
  } as never)
  const counter = async (slug: string) => ((await db.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json
  const num = (v: unknown) => (typeof v === 'number' ? v : 0)
  const people = async (slug: string, pid = 'p-free') => {
    const c = await counter(slug)
    return { bookings: num(c.totalCount), extras: num(c.teamExtraCount), passPeople: num((c.passCounts as Json | undefined)?.[pid]) + num((c.passTeamExtraCounts as Json | undefined)?.[pid]) }
  }
  const post = async (name: string, body: Json, url = `/api/x/${name}`) => {
    const r = await route[name](new NextRequest(`http://x${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: r.status, body: await r.json().catch(() => ({})) as Json }
  }
  const patchEdit = async (slug: string, body: Json) => {
    const r = await route.edit(new NextRequest(`http://x/api/organizer/events/${slug}/edit`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ eventId: slug }) } as never)
    return { status: r.status, body: await r.json() as Json }
  }
  const order = (slug: string, extra: Json = {}) => post('createOrder', {
    slug, passId: 'p-paid', attendee: { name: 'Lead', email: `buyer.${P}.${++n}@test.dev`, phone: '+919000000099' }, formResponses: {},
    idempotencyKey: `${P}tcpkey${String(++n).padStart(12, '0')}`, termsAccepted: true, ...extra,
  })
  const intentOf = async (orderId: string) => (await db.doc(`paymentIntents/${orderId}`).get()).data() as Json
  const coupon = async (slug: string, code: string, data: Json) => {
    await db.doc(`events/${slug}/coupons/${code}`).set({ code, active: true, applicablePassIds: [], currentUses: 0, maxUses: null, validFrom: null, validUntil: null, description: '', ...data })
  }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    R = await import('@/lib/firebase/firestore/registrations')
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    ;({ releaseRefundedReservation: releaseRefunded } = await import('@/lib/firebase/firestore/registrationCounters'))
    ;({ reconcileOneEvent } = await import('@/lib/reconciliation/events'))
    ;({ computeTeamExtraCounts } = await import('@/lib/registrations/teamExtraCounts'))
    route.createOrder = (await import('@/app/api/registrations/create-order/route')).POST as never
    route.submit      = (await import('@/app/api/registrations/submit/route')).POST as never
    route.feePreview  = (await import('@/app/api/registrations/fee-preview/route')).POST as never
    route.coupon      = (await import('@/app/api/registrations/validate-coupon/route')).POST as never
    route.walkin      = (await import('@/app/api/checkin/walkin/route')).POST as never
    route.edit        = (await import('@/app/api/organizer/events/[eventId]/edit/route')).PATCH as never
    route.rollback    = (await import('@/app/api/organizer/events/[eventId]/edit-history/route')).POST as never
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  afterAll(async () => {
    vi.unstubAllEnvs(); h.flag = true
    for (const slug of slugs) {
      for (const d of (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs) await db.recursiveDelete(d.ref).catch(() => null)
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) await db.doc(`paymentIntents/${o}`).delete().catch(() => null)
  }, T)

  // ── Capacity ───────────────────────────────────────────────────────────────
  it('PEOPLE-based: a team of 5 uses 5 places; 10 places take two teams; an individual is then refused', async () => {
    const s = await ev('people', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    await create(s, { size: 5 })
    expect(await people(s)).toEqual({ bookings: 1, extras: 4, passPeople: 5 })
    await create(s, { size: 5 })
    expect(await people(s)).toEqual({ bookings: 2, extras: 8, passPeople: 10 })
    await expect(create(s)).rejects.toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
  }, T)

  it('PEOPLE-based: a team that does not fit is refused whole (6 of 7 left → a team of 5 fits, then a team of 3 does not)', async () => {
    const s = await ev('fit', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    await create(s, { size: 4 }); await create(s, { size: 2 })                      // 6 people
    await expect(create(s, { size: 5 })).rejects.toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
    await create(s, { size: 4 })                                                      // exactly 10
    expect((await people(s)).passPeople).toBe(10)
  }, T)

  it('BOOKING-based (explicit) and LEGACY (no setting): a team of 5 is one place', async () => {
    for (const [tag, unit] of [['booking', { capacityUnit: 'registration' }], ['legacy', {}]] as const) {
      const s = await ev(tag, unit, unit)
      for (let i = 0; i < 10; i++) await create(s, { size: 5 })
      expect((await people(s)).bookings).toBe(10)
      await expect(create(s)).rejects.toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
      // People are still tracked (so a later switch is exact), they just do not count here.
      expect((await people(s)).extras).toBe(40)
    }
  }, T)

  it('an individual is one place in both modes (event-level capacity too)', async () => {
    for (const unit of ['person', 'registration']) {
      const s = await ev(`ind-${unit}`, { capacityUnit: unit }, { capacityUnit: unit, totalCapacity: 2 })
      await create(s, { cap: null }); await create(s, { cap: null })
      await expect(create(s, { cap: null })).rejects.toMatchObject({ reason: 'EVENT_CAPACITY_FULL' })
    }
  }, T)

  it('FLAG OFF: a people-based event counts bookings (the setting has no effect)', async () => {
    const s = await ev('flagoff', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    h.flag = false
    try {
      for (let i = 0; i < 10; i++) await create(s, { size: 5 })
      expect((await people(s)).bookings).toBe(10)
      await expect(create(s)).rejects.toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
    } finally { h.flag = true }
  }, T)

  it('CONCURRENCY: 6 teams of 3 racing for 10 people places — exactly 3 win, counters exact, never oversold', async () => {
    const s = await ev('race', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => create(s, { size: 3 })))
    const won = results.filter(r => r.status === 'fulfilled').length
    expect(won).toBe(3)
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
    expect(await people(s)).toEqual({ bookings: 3, extras: 6, passPeople: 9 })
  }, T)

  it('CANCEL / RESTORE: a cancelled team gives back all its places; restoring takes them again (people-based)', async () => {
    const s = await ev('cancel', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    const a = await create(s, { size: 5 }); await create(s, { size: 5 })
    await R.cancelRegistration(a.registrationId, OWNER)
    expect(await people(s)).toEqual({ bookings: 1, extras: 4, passPeople: 5 })
    await R.restoreRegistration(a.registrationId, OWNER)
    expect(await people(s)).toEqual({ bookings: 2, extras: 8, passPeople: 10 })
  }, T)

  it('PENDING approval: a team reserves its people; reject releases them; approval converts them (no double count)', async () => {
    const s = await ev('approve', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    const mk = async (size: number) => {
      const r = await order(s, { registrationType: 'team', team: { name: `Pend ${++n}`, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `M${i}` })) } })
      expect(r.status).toBe(200)
      const intent = await intentOf(r.body.orderId as string)
      await db.doc(`paymentIntents/${r.body.orderId}`).update({ approvalMode: 'manual' })
      return settle({ orderId: r.body.orderId as string, paymentId: `pay_${P}_${++n}`, intent: { ...intent, approvalMode: 'manual' } as never, source: 'webhook' })
    }
    const a = await mk(4) as { registrationId?: string }
    let c = await counter(s)
    expect([num(c.reservedCount), num(c.reservedTeamExtraCount), num(c.totalCount)]).toEqual([1, 3, 0])
    // A paid booking is rejected only after its refund completed (RD-B4 Task 6). The status alone is set here, with the
    // reservation still held, so it is the REJECTION that must release the team's people.
    await db.doc(`registrations/${a.registrationId}`).update({ paymentStatus: 'refunded' })
    await R.rejectRegistration(a.registrationId!, OWNER)
    c = await counter(s)
    expect([num(c.reservedCount), num(c.reservedTeamExtraCount)]).toEqual([0, 0])
    const b = await mk(3) as { registrationId?: string }
    await R.approveRegistration(b.registrationId!, OWNER)
    c = await counter(s)
    expect([num(c.reservedCount), num(c.reservedTeamExtraCount), num(c.totalCount), num(c.teamExtraCount)]).toEqual([0, 0, 1, 2])
  }, T)

  it('REFUND of a pending reserved team releases its people once (a second release is a no-op)', async () => {
    const s = await ev('refund', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    const r = await order(s, { registrationType: 'team', team: { name: 'Refunders', members: [{ name: 'A' }, { name: 'B' }] } })
    const intent = await intentOf(r.body.orderId as string)
    const out = await settle({ orderId: r.body.orderId as string, paymentId: `pay_${P}_${++n}`, intent: { ...intent, approvalMode: 'manual' } as never, source: 'webhook' }) as { registrationId?: string }
    await db.doc(`registrations/${out.registrationId}`).update({ paymentStatus: 'refunded' })
    expect(await releaseRefunded(out.registrationId!)).toBe(true)
    expect(await releaseRefunded(out.registrationId!)).toBe(false)
    const c = await counter(s)
    expect([num(c.reservedCount), num(c.reservedTeamExtraCount)]).toEqual([0, 0])
  }, T)

  // ── Pricing ────────────────────────────────────────────────────────────────
  it('INDIVIDUAL price unchanged; TEAM of 3 × ₹500 = ₹1,500 and of 5 = ₹2,500 on one intent; the client amount is ignored', async () => {
    const s = await ev('price')
    const ind = await order(s, { amount: 1 })
    expect((await intentOf(ind.body.orderId as string)).amount).toBe(50000)
    expect((await intentOf(ind.body.orderId as string)).teamPricing).toBeUndefined()
    for (const [size, paise] of [[3, 150000], [5, 250000]] as const) {
      const r = await order(s, { amount: 100, amountPaise: 100, registrationType: 'team', team: { name: `T${size}-${++n}`, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `M${i}` })) } })
      expect(r.status).toBe(200)
      const intent = await intentOf(r.body.orderId as string)
      expect(intent.amount).toBe(paise)
      expect(intent.teamPricing).toEqual({ unitPaise: 50000, quantity: size, subtotalPaise: paise })
    }
  }, T)

  it('FLAG OFF: a team is priced as one pass (legacy)', async () => {
    const s = await ev('price-off')
    h.flag = false
    try {
      const r = await order(s, { registrationType: 'team', team: { name: 'Legacy', members: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] } })
      expect((await intentOf(r.body.orderId as string)).amount).toBe(50000)
    } finally { h.flag = true }
  }, T)

  it('COUPONS on the team total: fixed ₹250 → ₹2,250; 10% → ₹2,250; expired / invalid / exhausted / ineligible refused', async () => {
    const s = await ev('coupons')
    const t5 = () => ({ registrationType: 'team', team: { name: `C${++n}`, members: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] } })
    await coupon(s, 'FIX250', { type: 'fixed', value: 25000 })
    await coupon(s, 'PCT10', { type: 'percentage', value: 10 })
    await coupon(s, 'OLD', { type: 'fixed', value: 100, validUntil: '2020-01-01' })
    await coupon(s, 'USED', { type: 'fixed', value: 100, maxUses: 1, currentUses: 1 })
    await coupon(s, 'OTHER', { type: 'fixed', value: 100, applicablePassIds: ['p-other'] })
    for (const code of ['FIX250', 'PCT10']) {
      const r = await order(s, { ...t5(), couponCode: code })
      const intent = await intentOf(r.body.orderId as string)
      expect([intent.amount, intent.originalAmount, intent.discountAmount]).toEqual([225000, 250000, 25000])
    }
    for (const [code, msg] of [['OLD', /expired/], ['NOPE', /Invalid/], ['USED', /usage limit/], ['OTHER', /not valid for the selected pass/]] as const) {
      const r = await order(s, { ...t5(), couponCode: code })
      expect(r.status).toBe(400)
      expect(String(r.body.error)).toMatch(msg)
    }
    // The preview routes quote the same total (team size clamped to the event's bounds).
    const v = await post('coupon', { slug: s, passId: 'p-paid', couponCode: 'FIX250', teamSize: 5 })
    expect(v.body).toMatchObject({ valid: true, discountPaise: 25000, finalPaise: 225000 })
    const fp = await post('feePreview', { slug: s, passId: 'p-paid', couponCode: 'PCT10', teamSize: 5 })
    expect(fp.body).toMatchObject({ amountPaise: 225000, originalAmountPaise: 250000, discountPaise: 25000, unitPaise: 50000, quantity: 5 })
    expect((await post('feePreview', { slug: s, passId: 'p-paid', teamSize: 999 })).body).toMatchObject({ originalAmountPaise: 300000, quantity: 6 })
    expect((await post('feePreview', { slug: s, passId: 'p-paid' })).body).toMatchObject({ originalAmountPaise: 50000 })
  }, T)

  it('COUPON usage is consumed ONCE: the same capture settled twice (verify + webhook) creates one booking, one use', async () => {
    const s = await ev('once')
    await coupon(s, 'ONCE', { type: 'fixed', value: 25000, maxUses: 5 })
    const r = await order(s, { couponCode: 'ONCE', registrationType: 'team', team: { name: 'Once', members: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] } })
    const orderId = r.body.orderId as string
    const intent = await intentOf(orderId)
    const paymentId = `pay_${P}_${++n}`
    const [x, y] = await Promise.all([
      settle({ orderId, paymentId, intent: intent as never, source: 'verify' }),
      settle({ orderId, paymentId, intent: intent as never, source: 'webhook' }),
    ]) as Array<{ registrationId?: string }>
    expect(x.registrationId).toBe(y.registrationId)
    expect((await db.doc(`events/${s}/coupons/ONCE`).get()).data()?.currentUses).toBe(1)
    const reg = (await db.doc(`registrations/${x.registrationId}`).get()).data() as Json
    expect([reg.amount, reg.discountAmount, reg.originalAmount]).toEqual([225000, 25000, 250000])
    expect(reg.teamPricing).toEqual({ unitPaise: 50000, quantity: 5, subtotalPaise: 250000 })
    expect((await db.collection('registrations').where('eventSlug', '==', s).get()).size).toBe(1)
  }, T)

  it('FREE pass: a team is free; a 100% coupon on a paid team goes through submit at ₹0', async () => {
    const s = await ev('free')
    const t3 = { registrationType: 'team', team: { name: `F${++n}`, members: [{ name: 'A' }, { name: 'B' }] } }
    const f = await post('submit', { slug: s, passId: 'p-free', attendee: { name: 'Lead', email: `free.${P}.${++n}@test.dev` }, formResponses: {}, termsAccepted: true, ...t3 })
    expect(f.status).toBeLessThan(300)
    await coupon(s, 'ALLFREE', { type: 'free', value: 0 })
    const z = await order(s, { ...t3, team: { ...t3.team, name: `F${++n}` }, couponCode: 'ALLFREE' })
    expect(z.body).toMatchObject({ isCouponFree: true, amount: 0 })
    const sub = await post('submit', { slug: s, passId: 'p-paid', couponCode: 'ALLFREE', attendee: { name: 'Lead', email: `free.${P}.${++n}@test.dev` }, formResponses: {}, termsAccepted: true, ...t3, team: { ...t3.team, name: `F${++n}` } })
    expect(sub.status).toBeLessThan(300)
    const reg = (await db.collection('registrations').where('eventSlug', '==', s).where('couponCode', '==', 'ALLFREE').get()).docs[0].data()
    expect([reg.discountAmount, reg.originalAmount]).toEqual([150000, 150000])
  }, T)

  // Final-audit B2 follow-up — the REAL submit route hands the registering browser its team booking's token (for the
  // success page / ticket link), returns it again on the same attempt's replay, and gives every other booking none.
  it('B2 success · submit: a team booking’s holder gets its booking token (also on replay); individuals and flag-OFF teams get none', async () => {
    const { verifyTicketToken } = await import('@/lib/tickets/generate')
    const s = await ev('b2tok')
    const lead = () => ({ name: 'Lead', email: `b2.${P}.${++n}@test.dev` })
    const teamBody = () => ({ registrationType: 'team', team: { name: `B${++n}`, members: [{ name: 'A' }, { name: 'B' }] } })

    h.flag = true
    const key = `${P}b2key${String(++n).padStart(14, '0')}`
    const body = { slug: s, passId: 'p-free', attendee: lead(), formResponses: {}, termsAccepted: true, idempotencyKey: key, ...teamBody() }
    const t = await post('submit', body)
    expect(t.status, JSON.stringify(t.body)).toBeLessThan(300)
    const id = t.body.registrationId as string
    expect((await db.doc(`registrations/${id}`).get()).get('memberModel')).toBe('v2')
    expect(typeof t.body.bookingToken).toBe('string')
    expect(verifyTicketToken(id, t.body.bookingToken as string)).toBe(true)
    const again = await post('submit', body)                       // the same attempt (idempotency key) replayed
    expect(again.body).toMatchObject({ success: true, registrationId: id, bookingToken: t.body.bookingToken })

    const ind = await post('submit', { slug: s, passId: 'p-free', attendee: lead(), formResponses: {}, termsAccepted: true })
    expect(ind.status, JSON.stringify(ind.body)).toBeLessThan(300)
    expect(ind.body).not.toHaveProperty('bookingToken')

    h.flag = false
    try {
      const legacy = await post('submit', { slug: s, passId: 'p-free', attendee: lead(), formResponses: {}, termsAccepted: true, ...teamBody() })
      expect(legacy.status, JSON.stringify(legacy.body)).toBeLessThan(300)
      expect((await db.doc(`registrations/${legacy.body.registrationId as string}`).get()).get('memberModel')).toBeUndefined()
      expect(legacy.body).not.toHaveProperty('bookingToken')
    } finally { h.flag = true }
  }, T)

  it('WALK-IN team: the desk collects pass price × team; complimentary needs its reason and records ₹0', async () => {
    const s = await ev('walkin', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    h.uid = OWNER
    const w = await post('walkin', { slug: s, passId: 'p-paid', name: 'Desk Lead', email: `desk.${P}.${++n}@test.dev`, paymentMode: 'cash', idempotencyKey: `tcpw${P}k${++n}xxxxxxx`, team: { name: `W${n}`, members: [{ name: 'A' }, { name: 'B' }] } })
    expect(w.status).toBe(201)
    const reg = (await db.doc(`registrations/${w.body.registrationId}`).get()).data() as Json
    expect([reg.amount, (reg.teamPricing as Json).quantity]).toEqual([150000, 3])
    const noReason = await post('walkin', { slug: s, passId: 'p-paid', name: 'Comp', email: `comp.${P}.${++n}@test.dev`, paymentMode: 'complimentary', idempotencyKey: `tcpw${P}k${++n}xxxxxxx`, team: { name: `W${n}`, members: [{ name: 'A' }] } })
    expect(noReason.status).toBe(400)
    const comp = await post('walkin', { slug: s, passId: 'p-paid', name: 'Comp', email: `comp.${P}.${++n}@test.dev`, paymentMode: 'complimentary', reason: 'Sponsor team', idempotencyKey: `tcpw${P}k${++n}xxxxxxx`, team: { name: `W${n}`, members: [{ name: 'A' }] } })
    expect(comp.status).toBe(201)
    expect(((await db.doc(`registrations/${comp.body.registrationId}`).get()).data() as Json).amount).toBe(0)
    expect((await people(s, 'p-paid')).passPeople).toBe(5)
  }, T)

  // ── The setting ────────────────────────────────────────────────────────────
  it('EDIT: refused with the flag off; switching an EXISTING event to people counts its earlier teams first', async () => {
    const s = await ev('switch')
    h.uid = OWNER
    // Legacy team bookings made before any people counter existed.
    for (const size of [4, 3]) {
      const id = `tcp-legacy-${P}-${++n}`
      await db.doc(`registrations/${id}`).set({ eventSlug: s, passId: 'p-free', status: 'confirmed', registrationType: 'team', team: { name: 'L', members: [], size } })
    }
    await db.doc(`registrationCounters/${s}`).set({ eventSlug: s, totalCount: 2, passCounts: { 'p-free': 2 } })
    h.flag = false
    const off = await patchEdit(s, { capacityUnit: 'person' })
    expect([off.status, off.body.code]).toEqual([403, 'TEAM_MEMBERS_V2_DISABLED'])
    h.flag = true
    const on = await patchEdit(s, { capacityUnit: 'person' })
    expect(on.status).toBe(200)
    expect((await db.doc(`events/${s}`).get()).data()?.capacityUnit).toBe('person')
    expect((await db.doc(`users/${OWNER}/eventDrafts/${s}`).get()).data()?.capacityUnit).toBe('person')
    const c = await counter(s)
    expect([num(c.teamExtraCount), (c.passTeamExtraCounts as Json)['p-free']]).toEqual([5, 5])
    // Re-saving the same method writes nothing; switching back is a plain save (the UI asked first).
    expect((await patchEdit(s, { capacityUnit: 'person' })).body.changedFields).toEqual([])
    const back = await patchEdit(s, { capacityUnit: 'registration' })
    expect([back.status, (await db.doc(`events/${s}`).get()).data()?.capacityUnit]).toEqual([200, 'registration'])
    expect((await patchEdit(s, { capacityUnit: 'seats' })).status).toBe(400)
  }, T)

  it('ROLLBACK cannot change the method (it must go through Settings, the flag and the people count)', async () => {
    const s = await ev('rollback', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    h.uid = OWNER
    await patchEdit(s, { capacityUnit: 'registration' })
    let rec = null as null | import('firebase-admin/firestore').QueryDocumentSnapshot
    for (let i = 0; i < 40 && !rec; i++) {
      rec = (await db.collection(`events/${s}/editHistory`).get()).docs[0] ?? null
      if (!rec) await new Promise(r => setTimeout(r, 100))
    }
    expect(rec?.data().before).toEqual({ capacityUnit: 'person' })
    const r = await route.rollback(new NextRequest(`http://x/api/organizer/events/${s}/edit-history`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recordId: rec!.id }) }), { params: Promise.resolve({ eventId: s }) } as never)
    expect(r.status).toBe(400)
    expect((await db.doc(`events/${s}`).get()).data()?.capacityUnit).toBe('registration')
  }, T)

  it('RECONCILER: the live people counters match a recount; drift is reported and repaired', async () => {
    const s = await ev('recon', { capacityUnit: 'person' }, { capacityUnit: 'person' })
    await create(s, { size: 5 }); await create(s, { size: 3 }); await create(s)
    const counts = await computeTeamExtraCounts(s, ['p-free'])
    expect(counts.teamExtraCount).toBe(6)
    expect(await reconcileOneEvent(s, { events: true, passes: true }, false)).toEqual([])
    await db.doc(`registrationCounters/${s}`).update({ teamExtraCount: 99, 'passTeamExtraCounts.p-free': 1 })
    const found = await reconcileOneEvent(s, { events: true, passes: true }, true)
    expect(found.map(m => m.field).sort()).toEqual(['passTeamExtraCounts', 'teamExtraCount'])
    expect(await people(s)).toEqual({ bookings: 3, extras: 6, passPeople: 9 })
  }, T)
})
