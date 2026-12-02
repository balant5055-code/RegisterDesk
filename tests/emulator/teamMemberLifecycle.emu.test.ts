// Team Registration 2.0 · Phase 10 — member cancellation, replacement, member refund requests and team analytics, on
// REAL Firestore (emulator).
//
// Real: the cancel / replace / refund-request routes (authorizeTeamMembers, memberLifecycle transactions,
// createRefundRequest), the gate scan (online + offline replay), the offline cache, createRegistration / create-order /
// settleCapturedRegistration for the bookings, the reconciler, the migration validator and the team analytics
// aggregates. Switched by the test: WHO is calling, the teamMembersV2 flag, and the payment gateway (a stub — no
// order or refund ever reaches a provider). Own emulator project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-lifecycle'
const T = 240_000
const P = process.pid
const OWNER = `tml-owner-${P}`, OTHER = `tml-other-${P}`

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
      const id = `order_tml_${P}_${++h.seq}`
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
  { id: 'p-free', name: 'Relay', price: 0, quantity: 100, unlimited: false, status: 'active' },
  { id: 'p-paid', name: '10K Marathon Pass', price: 500, unlimited: true, status: 'active' },
]

describeEmu('Team Registration 2.0 · Phase 10 — member cancellation, replacement, refunds and analytics', () => {
  let db: import('firebase-admin/firestore').Firestore
  let R: typeof import('@/lib/firebase/firestore/registrations')
  let settle: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
  let reconcileOneEvent: typeof import('@/lib/reconciliation/events').reconcileOneEvent
  let validateEventTeamMembers: typeof import('@/lib/registrations/teamMembersMigration').validateEventTeamMembers
  let readTeamAnalytics: typeof import('@/lib/analytics/teamAnalytics').readTeamAnalytics
  let rejectRefundRequest: typeof import('@/lib/refunds/refundRequests').rejectRefundRequest
  const route: Record<string, (r: NextRequest, c?: never) => Promise<Response>> = {}
  let n = 0

  const as = (uid: string | null) => { h.uid = uid }
  const ev = async (tag: string, extra: Json = {}, owner = OWNER) => {
    const slug = `tml-${tag}-${P}`
    const shape = { eventDetails: { seo: { urlSlug: slug }, info: { name: `Event ${tag}` } }, registrationForm: { registrationRules: RULES }, pricing: { eventType: 'paid', passes: PASSES }, ...extra }
    await db.doc(`users/${owner}/eventDrafts/${slug}`).set({ status: 'published', ...shape })
    await db.doc(`events/${slug}`).set({ uid: owner, draftId: slug, slug, lifecycleStatus: 'published', totalCapacity: null, ...shape })
    await db.doc(`identifierConfigs/${slug}`).set({ eventSlug: slug, enabled: false })
    return slug
  }
  const team = async (slug: string, size: number, opts: { passId?: string; cap?: number | null; owner?: string } = {}) => (await R.createRegistration({
    eventSlug: slug, passId: opts.passId ?? 'p-free', passName: 'Relay', passCapacity: opts.cap === undefined ? 100 : opts.cap,
    eventName: 'E', organizerUid: opts.owner ?? OWNER, attendee: { name: 'Lead', email: `lead.${P}.${++n}@test.dev` },
    limitPerEmail: false, limitPerMobile: false, approvalMode: 'auto',
    ...(size > 1 ? { team: { name: `Team ${++n}`, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `Member ${i + 2}` })), size } } : {}),
  } as never)).registrationId
  const mem = async (rid: string, k: number) => (await db.doc(`registrationMembers/${rid}_m${k}`).get()).data() as Json
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Json
  const counter = async (slug: string) => ((await db.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json
  const num = (v: unknown) => (typeof v === 'number' ? v : 0)
  const hit = async (name: string, url: string, body: unknown, eventId: string, memberId: string, method = 'POST') => {
    const r = await route[name](new NextRequest(`http://x${url}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) }),
      { params: Promise.resolve({ eventId, memberId }) } as never)
    return { status: r.status, body: await r.json().catch(() => ({})) as Json }
  }
  const base = (slug: string, memberId: string) => `/api/organizer/events/${slug}/team-members/${memberId}`
  const cancel = (slug: string, memberId: string, reason = 'Injured before race day') => hit('cancel', `${base(slug, memberId)}/cancel`, { reason }, slug, memberId)
  const replace = (slug: string, memberId: string, person: Json = { name: `Sub ${++n}` }, reason = 'Teammate replaced') => hit('replace', `${base(slug, memberId)}/replace`, { reason, person }, slug, memberId)
  const refundReq = (slug: string, memberId: string, body: Json = { reason: 'Member withdrew from the event' }) => hit('refund', `${base(slug, memberId)}/refund-request`, body, slug, memberId)
  const refundPreview = (slug: string, memberId: string) => hit('refundGet', `${base(slug, memberId)}/refund-request`, null, slug, memberId, 'GET')
  const scan = async (slug: string, ticketCode: string, extra: Json = {}) => {
    const r = await route.scan(new NextRequest('http://x/api/checkin/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticketCode, source: 'qr', eventSlug: slug, ...extra }) }))
    return { status: r.status, body: await r.json().catch(() => ({})) as Json }
  }
  const paidTeam = async (slug: string, size: number, extra: Json = {}) => {
    const r = await route.createOrder(new NextRequest('http://x/api/registrations/create-order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      slug, passId: 'p-paid', attendee: { name: 'Payer', email: `payer.${P}.${++n}@test.dev`, phone: '+919000000099' }, formResponses: {},
      idempotencyKey: `${P}tmlkey${String(++n).padStart(12, '0')}`, termsAccepted: true,
      registrationType: 'team', team: { name: `Paid ${++n}`, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `P${i + 2}` })) }, ...extra,
    }) }))
    const body = await r.json() as Json
    expect(r.status).toBe(200)
    const intent = (await db.doc(`paymentIntents/${body.orderId}`).get()).data() as Json
    const out = await settle({ orderId: body.orderId as string, paymentId: `pay_tml_${P}_${++n}`, intent: intent as never, source: 'webhook' }) as { registrationId: string }
    return out.registrationId
  }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    R = await import('@/lib/firebase/firestore/registrations')
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    ;({ reconcileOneEvent } = await import('@/lib/reconciliation/events'))
    ;({ validateEventTeamMembers } = await import('@/lib/registrations/teamMembersMigration'))
    ;({ readTeamAnalytics } = await import('@/lib/analytics/teamAnalytics'))
    ;({ rejectRefundRequest } = await import('@/lib/refunds/refundRequests'))
    const b = '@/app/api/organizer/events/[eventId]/team-members/[memberId]'
    route.cancel    = (await import(`${b}/cancel/route`)).POST as never
    route.replace   = (await import(`${b}/replace/route`)).POST as never
    const rr = await import(`${b}/refund-request/route`)
    route.refund    = rr.POST as never
    route.refundGet = rr.GET as never
    route.scan      = (await import('@/app/api/checkin/scan/route')).POST as never
    route.cache     = (await import('@/app/api/checkin/cache/route')).GET as never
    route.createOrder = (await import('@/app/api/registrations/create-order/route')).POST as never
    for (const uid of [OWNER, OTHER]) await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  afterAll(() => { vi.unstubAllEnvs(); h.flag = true })

  // ── Cancellation ───────────────────────────────────────────────────────────
  it('CANCEL · one member out: status, who/when/why, booking stays confirmed, others untouched, one audit row', async () => {
    const s = await ev('cancel', { capacityUnit: 'person' })
    as(OWNER)
    const rid = await team(s, 4)
    const before = await counter(s)
    const r = await cancel(s, `${rid}_m3`)
    expect(r).toMatchObject({ status: 200, body: { memberId: `${rid}_m3`, bookingCompleted: false } })
    const m3 = await mem(rid, 3)
    expect(m3).toMatchObject({ status: 'cancelled', cancellation: { by: OWNER, workspaceUid: OWNER, reason: 'Injured before race day' } })
    for (const k of [1, 2, 4]) expect((await mem(rid, k)).status).toBe('active')
    const b = await reg(rid)
    expect([b.status, b.headcount, b.headcountAdjust, b.cancelledMemberCount]).toEqual(['confirmed', 3, -1, 1])
    expect(num((await counter(s)).teamExtraCount)).toBe(num(before.teamExtraCount) - 1)
    expect(num((await counter(s)).totalCount)).toBe(num(before.totalCount))
    const audit = (await db.collection(`registrations/${rid}/auditLog`).get()).docs.map(d => d.data())
    expect(audit.filter(a => a.action === 'member_cancelled')).toHaveLength(1)
  }, T)

  it('CANCEL · duplicate and concurrent requests cancel once; counters move once', async () => {
    const s = await ev('dup')
    as(OWNER)
    const rid = await team(s, 4)
    const extra = num((await counter(s)).teamExtraCount)
    const [a, b] = await Promise.all([cancel(s, `${rid}_m2`), cancel(s, `${rid}_m2`)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect([a, b].find(x => x.status === 409)!.body.code).toBe('MEMBER_ALREADY_CANCELLED')
    expect((await cancel(s, `${rid}_m2`)).body.code).toBe('MEMBER_ALREADY_CANCELLED')
    expect(num((await counter(s)).teamExtraCount)).toBe(extra - 1)
    expect((await reg(rid)).cancelledMemberCount).toBe(1)
  }, T)

  it('CANCEL · refused: the leader, an admitted member, another workspace’s member, flag off', async () => {
    const s = await ev('refuse')
    const other = await ev('other', {}, OTHER)
    as(OWNER)
    const rid = await team(s, 3)
    expect((await cancel(s, `${rid}_m1`)).body.code).toBe('LEADER_NOT_CANCELLABLE')
    expect((await scan(s, (await mem(rid, 2)).ticketCode as string)).body).toMatchObject({ success: true })
    expect((await cancel(s, `${rid}_m2`)).body.code).toBe('MEMBER_ALREADY_ADMITTED')
    const otherRid = await team(other, 3, { owner: OTHER })
    expect((await cancel(s, `${otherRid}_m2`)).status).toBe(404)        // not this event / workspace
    as(OTHER)
    expect((await cancel(s, `${rid}_m3`)).status).toBeGreaterThanOrEqual(403)   // not this workspace's event
    as(OWNER)
    h.flag = false
    try { expect((await cancel(s, `${rid}_m3`)).status).toBe(404) } finally { h.flag = true }
    expect((await mem(rid, 3)).status).toBe('active')
  }, T)

  it('QR · a cancelled member’s code is refused online and on offline replay; the cache marks it; history is kept', async () => {
    const s = await ev('qr')
    as(OWNER)
    const rid = await team(s, 3)
    await scan(s, (await mem(rid, 1)).ticketCode as string)
    const histBefore = (await db.collection(`registrations/${rid}/checkinHistory`).get()).size
    await cancel(s, `${rid}_m3`)
    const code3 = (await mem(rid, 3)).ticketCode as string
    expect((await scan(s, code3)).body).toMatchObject({ error: 'MEMBER_INACTIVE' })
    const off = await scan(s, code3, { source: 'offline-sync', skipIdentifier: true, memberId: `${rid}_m3`, scannedAt: new Date().toISOString(), idempotencyKey: `tml${P}offline00001` })
    expect(off.body.success).not.toBe(true)
    expect((await mem(rid, 3)).checkin).toEqual({ state: 'not_checked_in' })
    expect((await db.collection(`registrations/${rid}/checkinHistory`).get()).size).toBe(histBefore)
    // The cancelled code still has its claim: it can never be issued again.
    expect((await db.doc(`ticketCodeClaims/${code3}`).get()).data()).toMatchObject({ memberId: `${rid}_m3` })
    const c = await route.cache(new NextRequest(`http://x/api/checkin/cache?slug=${s}`))
    const body = await c.json() as { attendees?: Array<{ ticketCode: string; member?: { memberStatus: string } }> }
    expect(body.attendees?.find(a => a.ticketCode === code3)?.member?.memberStatus).toBe('cancelled')
  }, T)

  it('COMPLETION · cancelling the only member still missing completes the team (Phase 5 rule), counted once', async () => {
    const s = await ev('complete')
    as(OWNER)
    const rid = await team(s, 3)
    await scan(s, (await mem(rid, 1)).ticketCode as string)
    await scan(s, (await mem(rid, 2)).ticketCode as string)
    const r = await cancel(s, `${rid}_m3`)
    expect(r.body.bookingCompleted).toBe(true)
    expect(await reg(rid)).toMatchObject({ checkedIn: true, checkedInSource: 'members', checkedInCompletedBy: 'member_cancellation', memberCheckin: { admitted: 2, total: 2, complete: true } })
  }, T)

  // ── Capacity ───────────────────────────────────────────────────────────────
  it('CAPACITY · people-based: a cancellation frees exactly one place; the replacement takes it once', async () => {
    // The pass's live quantity is the cap every path enforces (createRegistration and the replacement alike).
    const capped = (q: number) => ({ pricing: { eventType: 'paid', passes: [{ ...PASSES[0], quantity: q }, PASSES[1]] } })
    const s = await ev('cap', { capacityUnit: 'person', ...capped(5) })
    as(OWNER)
    const rid = await team(s, 4, { cap: 5 })
    await team(s, 1, { cap: 5 })                                                   // 5 of 5 people
    await expect(team(s, 1, { cap: 5 })).rejects.toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
    await cancel(s, `${rid}_m4`)                                                  // 4 of 5
    await team(s, 1, { cap: 5 })                                                   // the freed place is used: 5 of 5
    expect((await replace(s, `${rid}_m4`)).body.code).toBe('PASS_CAPACITY_FULL')   // no room for the replacement now
    const s2 = await ev('cap2', { capacityUnit: 'person', ...capped(4) })
    const rid2 = await team(s2, 4, { cap: 4 })
    await cancel(s2, `${rid2}_m2`)
    expect((await replace(s2, `${rid2}_m2`)).status).toBe(201)
    await expect(team(s2, 1, { cap: 4 })).rejects.toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
    expect(num((await counter(s2)).teamExtraCount)).toBe(3)
  }, T)

  it('CAPACITY · booking-based: cancelling a member never frees the booking’s unit', async () => {
    const s = await ev('capb', { capacityUnit: 'registration', pricing: { eventType: 'paid', passes: [{ ...PASSES[0], quantity: 1 }, PASSES[1]] } })
    as(OWNER)
    const rid = await team(s, 3, { cap: 1 })
    await cancel(s, `${rid}_m2`)
    await expect(team(s, 1, { cap: 1 })).rejects.toMatchObject({ reason: 'PASS_CAPACITY_FULL' })
    expect(num((await counter(s)).totalCount)).toBe(1)
  }, T)

  it('BOOKING CANCEL after member changes releases exactly the booking’s remaining people', async () => {
    const s = await ev('bcancel', { capacityUnit: 'person' })
    as(OWNER)
    const rid = await team(s, 4)
    await cancel(s, `${rid}_m2`)
    expect(num((await counter(s)).teamExtraCount)).toBe(2)
    await R.cancelRegistration(rid, OWNER)
    expect([num((await counter(s)).teamExtraCount), num((await counter(s)).totalCount)]).toEqual([0, 0])
  }, T)

  // ── Replacement ────────────────────────────────────────────────────────────
  it('REPLACE · new id, new code and claim; old code refused forever; new code admitted; no inherited consent; amount unchanged', async () => {
    const s = await ev('replace')
    as(OWNER)
    const rid = await team(s, 4)
    await db.doc(`registrationMembers/${rid}_m3`).update({ contactConsent: { email: { address: 'old@x.in', consentedAt: 'x' } } })
    const amountBefore = (await reg(rid)).amount
    await cancel(s, `${rid}_m3`)
    const r = await replace(s, `${rid}_m3`, { name: 'Ravi Sub', email: 'ravi@x.in' })
    expect(r).toMatchObject({ status: 201, body: { memberId: `${rid}_m5`, replacesMemberId: `${rid}_m3` } })
    const m5 = await mem(rid, 5)
    const m3 = await mem(rid, 3)
    expect(m5).toMatchObject({ status: 'active', role: 'member', replacesMemberId: `${rid}_m3`, email: 'ravi@x.in', checkin: { state: 'not_checked_in' } })
    expect(m5.contactConsent).toBeUndefined()
    expect(m5.ticketCode).not.toBe(m3.ticketCode)
    expect(m3).toMatchObject({ status: 'replaced', replacedBy: `${rid}_m5` })
    expect((await db.doc(`ticketCodeClaims/${m5.ticketCode}`).get()).data()).toMatchObject({ registrationId: rid, memberId: `${rid}_m5` })
    expect((await scan(s, m3.ticketCode as string)).body).toMatchObject({ error: 'MEMBER_INACTIVE' })
    expect((await scan(s, m5.ticketCode as string)).body).toMatchObject({ success: true, member: { memberIndex: 3 } })   // final-audit: the replacement takes member 3's place (id stays _m5)
    const b = await reg(rid)
    expect([b.amount, b.headcount, b.replacementMemberCount, (b.memberIds as string[]).length]).toEqual([amountBefore, 4, 1, 5])
    expect((await replace(s, `${rid}_m3`)).body.code).toBe('MEMBER_ALREADY_REPLACED')
    expect((await replace(s, `${rid}_m2`)).body.code).toBe('MEMBER_NOT_CANCELLED')
    expect((await replace(s, `${rid}_m1`)).body.code).toBe('MEMBER_NOT_CANCELLED')
    const c = await route.cache(new NextRequest(`http://x/api/checkin/cache?slug=${s}`))
    const cached = (await c.json() as { attendees?: Array<{ ticketCode: string; member?: { memberStatus: string } }> }).attendees ?? []
    expect(cached.find(a => a.ticketCode === m5.ticketCode)?.member?.memberStatus).toBe('active')
    expect(cached.find(a => a.ticketCode === m3.ticketCode)?.member?.memberStatus).toBe('replaced')
  }, T)

  it('REPLACE · concurrent: two cancelled members replaced at once get distinct new ids; one member replaced twice at once → once', async () => {
    const s = await ev('concur')
    as(OWNER)
    const rid = await team(s, 5)
    await cancel(s, `${rid}_m2`); await cancel(s, `${rid}_m3`)
    const both = await Promise.all([replace(s, `${rid}_m2`), replace(s, `${rid}_m3`)])
    expect(both.map(x => x.status)).toEqual([201, 201])
    expect(new Set(both.map(x => x.body.memberId)).size).toBe(2)
    await cancel(s, `${rid}_m4`)
    const same = await Promise.all([replace(s, `${rid}_m4`), replace(s, `${rid}_m4`)])
    expect(same.map(x => x.status).sort()).toEqual([201, 409])
    const b = await reg(rid)
    expect([b.headcount, (b.memberIds as string[]).length]).toEqual([5, 8])
  }, T)

  it('REPLACE · the team-size limit is enforced', async () => {
    const s = await ev('size')
    as(OWNER)
    const rid = await team(s, 4)
    await cancel(s, `${rid}_m2`)
    // The organizer has since lowered the maximum team size to 3: a fourth active member is refused.
    await db.doc(`events/${s}`).update({ 'registrationForm.registrationRules.teamSettings.maxTeamSize': 3 })
    expect((await replace(s, `${rid}_m2`)).body.code).toBe('TEAM_FULL')
  }, T)

  // ── Refund requests ────────────────────────────────────────────────────────
  it('REFUND · a cancelled member’s place = its pass price, from the server; one request per member; request is linked', async () => {
    const s = await ev('refund')
    as(OWNER)
    const rid = await paidTeam(s, 5)
    expect((await refundReq(s, `${rid}_m2`)).body.code).toBe('MEMBER_NOT_CANCELLED')
    await cancel(s, `${rid}_m2`)
    expect((await refundPreview(s, `${rid}_m2`)).body).toEqual({ eligible: true, amountPaise: 50000 })
    const r = await refundReq(s, `${rid}_m2`, { reason: 'Member withdrew from the event', amountPaise: 1, amount: 999999 })
    expect(r.status).toBe(201)
    expect(r.body.request).toMatchObject({ requestedPaise: 50000, registrationId: rid })
    const reqDoc = (await db.collection('organizerRefundRequests').where('registrationId', '==', rid).get()).docs[0].data()
    expect(reqDoc).toMatchObject({ memberId: `${rid}_m2`, requestedPaise: 50000, status: 'pending_review', refundType: 'partial' })
    expect((await mem(rid, 2)).memberRefund).toMatchObject({ amountPaise: 50000, requestedBy: OWNER })
    // The same member again while open → the same request; another member → one open request per booking.
    expect((await refundReq(s, `${rid}_m2`)).status).toBe(200)
    await cancel(s, `${rid}_m3`)
    expect((await refundReq(s, `${rid}_m3`)).body.code).toBe('OPEN_REQUEST')
    // A refunded place cannot be handed to a replacement.
    expect((await replace(s, `${rid}_m2`)).body.code).toBe('MEMBER_PLACE_REFUNDED')
    // Rejected ⇒ the member may be requested again, and may then be replaced.
    const requestId = String(reqDoc.requestId)
    expect((await rejectRefundRequest(requestId, 'tml-admin', 'Not eligible under the event policy')).ok).toBe(true)
    expect((await replace(s, `${rid}_m2`)).status).toBe(201)
    expect((await refundReq(s, `${rid}_m2`)).body.code).toBe('MEMBER_REPLACED')
    expect((await refundReq(s, `${rid}_m3`)).status).toBe(201)
    // The payment and the booking's amount are untouched by any request.
    expect((await reg(rid))).toMatchObject({ paymentStatus: 'paid', amount: 250000 })
  }, T)

  it('REFUND · refused where the records do not establish a member’s share: coupon; legacy / free booking', async () => {
    const s = await ev('refund-coupon')
    as(OWNER)
    await db.doc(`events/${s}/coupons/FIX250`).set({ code: 'FIX250', type: 'fixed', value: 25000, active: true, applicablePassIds: [], currentUses: 0, maxUses: null, validFrom: null, validUntil: null, description: '' })
    const rid = await paidTeam(s, 5, { couponCode: 'FIX250' })
    await cancel(s, `${rid}_m2`)
    expect((await refundPreview(s, `${rid}_m2`)).body).toMatchObject({ eligible: false, code: 'COUPON_ALLOCATION_UNDEFINED' })
    expect((await refundReq(s, `${rid}_m2`)).body.code).toBe('COUPON_ALLOCATION_UNDEFINED')
    expect((await db.collection('organizerRefundRequests').where('registrationId', '==', rid).get()).size).toBe(0)
    const free = await team(s, 3)
    await cancel(s, `${free}_m2`)
    expect((await refundReq(s, `${free}_m2`)).status).toBe(409)
  }, T)

  // ── Reconciliation and analytics ──────────────────────────────────────────
  it('RECONCILE · counters, roster and the migration validator agree after cancels and replacements', async () => {
    const s = await ev('recon', { capacityUnit: 'person' })
    as(OWNER)
    const a = await team(s, 4), b = await team(s, 3)
    await cancel(s, `${a}_m2`); await replace(s, `${a}_m2`); await cancel(s, `${b}_m3`)
    expect(await reconcileOneEvent(s, { events: true, passes: true }, false)).toEqual([])
    expect((await validateEventTeamMembers(s)).issues).toEqual([])
  }, T)

  it('ANALYTICS · bookings vs people, cancelled / replaced, checked in, partial and full teams, by pass', async () => {
    const s = await ev('stats', { capacityUnit: 'person' })
    as(OWNER)
    const a = await team(s, 4), b = await team(s, 3)
    await team(s, 1)                                                       // an individual: never in the team section
    await cancel(s, `${a}_m4`); await replace(s, `${a}_m4`); await cancel(s, `${b}_m3`)
    await scan(s, (await mem(a, 1)).ticketCode as string)                 // a: 1 of 4 in → partial
    await scan(s, (await mem(b, 1)).ticketCode as string)
    await scan(s, (await mem(b, 2)).ticketCode as string)                 // b: 2 of 2 in → full
    const t = await readTeamAnalytics({ eventSlug: s, organizerUid: OWNER, capacityUnit: 'person', passes: [{ id: 'p-free', name: 'Relay' }, { id: 'p-paid', name: 'Paid' }] })
    expect(t).toMatchObject({
      teamBookings: 2, legacyTeamBookings: 0, fullyAttendedTeams: 1, partiallyAttendedTeams: 1, groupAdmittedTeams: 0,
      activeMembers: 6, cancelledMembers: 2, replacementMembers: 1, totalMembers: 8, checkedInMembers: 3, notCheckedInMembers: 3,
    })
    expect(t!.byPass).toEqual([{ passId: 'p-free', passName: 'Relay', activeMembers: 6, checkedInMembers: 3 }])
    // Reconciles with the roster: active members = the member docs that are active on confirmed bookings.
    const active = (await db.collection('registrationMembers').where('eventSlug', '==', s).where('status', '==', 'active').get()).size
    expect(active).toBe(6)
    expect(await readTeamAnalytics({ eventSlug: await ev('stats-empty'), organizerUid: OWNER, capacityUnit: 'registration', passes: [] })).toBeNull()
  }, T)
})
