// Team Registration 2.0 · final-audit corrections — on REAL Firestore (emulator).
//
// Real: the counter reconciler, the edit route's capacity switch, booking-level check-in / undo, the gate scan route
// (online, offline replay), member cancel / replace, member refund requests (createRefundRequest), the certificate
// scope counts and member selection, the certificate email gate, the public ticket lookup, the certificate download
// and the organizer ticket-link route. Switched by the test: WHO is calling, the teamMembersV2 flag, the payment
// gateway (a stub — nothing reaches a provider), and — to prove the isolation — a failing people-count aggregate.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-audit'
const T = 240_000
const P = process.pid
const OWNER = `tafx-owner-${P}`, OTHER = `tafx-other-${P}`

const h = vi.hoisted(() => ({ uid: null as string | null, flag: true, seq: 0, failExtras: false, deferred: [] as Array<() => unknown> }))
vi.mock('@/lib/team/access', async orig => {
  const actual = await orig<typeof import('@/lib/team/access')>()
  return { ...actual, verifyCaller: async () => (h.uid ? { uid: h.uid, email: null } : null) }
})
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...(await real.getFeatureFlags()), teamMembersV2: h.flag, coupons: true }) }
})
// The isolation proof: make the people-count aggregates fail the way a missing production index does.
vi.mock('@/lib/registrations/teamExtraCounts', async orig => {
  const real = await orig<typeof import('@/lib/registrations/teamExtraCounts')>()
  const boom = () => Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index.'), { code: 9 })
  return {
    ...real,
    computeTeamExtraCounts: async (...a: Parameters<typeof real.computeTeamExtraCounts>) => { if (h.failExtras) throw boom(); return real.computeTeamExtraCounts(...a) },
    backfillTeamExtraCounters: async (...a: Parameters<typeof real.backfillTeamExtraCounters>) => { if (h.failExtras) throw boom(); return real.backfillTeamExtraCounters(...a) },
  }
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
vi.mock('@/lib/rateLimit/policies', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit/policies')>()),
  checkPolicy: () => ({ limited: false, retryAfter: 0 }),
}))
vi.mock('@/lib/payments/providers', async orig => {
  const real = await orig<typeof import('@/lib/payments/providers')>()
  const adapter = {
    createOrder: async () => ({ providerOrderId: `order_tafx_${P}_${++h.seq}`, checkout: { provider: 'razorpay', keyId: 'rzp_test_stub' } }),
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

describeEmu('Team Registration 2.0 · final-audit corrections', () => {
  let db: import('firebase-admin/firestore').Firestore
  let R: typeof import('@/lib/firebase/firestore/registrations')
  let settle: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
  let reconcileOneEvent: typeof import('@/lib/reconciliation/events').reconcileOneEvent
  let createRefundRequest: typeof import('@/lib/refunds/refundRequests').createRefundRequest
  let certs: typeof import('@/lib/certificates/memberCertificates')
  let countScopeTotal: typeof import('@/lib/certificates/jobs').countScopeTotal
  let emailCertificate: typeof import('@/lib/certificates/email').emailCertificate
  const route: Record<string, (r: NextRequest, c?: never) => Promise<Response>> = {}
  let n = 0

  const as = (uid: string | null) => { h.uid = uid }
  const ev = async (tag: string, extra: Json = {}, owner = OWNER) => {
    const slug = `tafx-${tag}-${P}`
    const shape = { eventDetails: { seo: { urlSlug: slug }, info: { name: `Event ${tag}` } }, registrationForm: { registrationRules: RULES }, pricing: { eventType: 'paid', passes: PASSES }, ...extra }
    await db.doc(`users/${owner}/eventDrafts/${slug}`).set({ status: 'published', ...shape })
    await db.doc(`events/${slug}`).set({ uid: owner, draftId: slug, slug, lifecycleStatus: 'published', totalCapacity: null, ...shape })
    await db.doc(`identifierConfigs/${slug}`).set({ eventSlug: slug, enabled: false })
    return slug
  }
  const team = async (slug: string, size: number, owner = OWNER) => (await R.createRegistration({
    eventSlug: slug, passId: 'p-free', passName: 'Relay', passCapacity: 100, eventName: 'E', organizerUid: owner,
    attendee: { name: 'Lead', email: `lead.${P}.${++n}@test.dev`, phone: '+919000000011' }, limitPerEmail: false, limitPerMobile: false, approvalMode: 'auto',
    ...(size > 1 ? { team: { name: `Team ${++n}`, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `Member ${i + 2}`, email: `m${i + 2}.${P}.${n}@test.dev`, phone: '+919000000099' })), size } } : {}),
  } as never)).registrationId
  const mem = async (rid: string, k: number) => (await db.doc(`registrationMembers/${rid}_m${k}`).get()).data() as Json
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Json
  const counter = async (slug: string) => ((await db.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json
  const num = (v: unknown) => (typeof v === 'number' ? v : 0)
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Json, headers: r.headers })
  const scan = async (slug: string, ticketCode: string, extra: Json = {}) =>
    json(await route.scan(new NextRequest('http://x/api/checkin/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticketCode, source: 'qr', eventSlug: slug, ...extra }) })))
  const memberRoute = (name: string, slug: string, memberId: string, body: Json) =>
    route[name](new NextRequest(`http://x/api/organizer/events/${slug}/team-members/${memberId}/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ eventId: slug, memberId }) } as never).then(json)
  const paidTeam = async (slug: string, size: number) => {
    const r = await json(await route.createOrder(new NextRequest('http://x/api/registrations/create-order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      slug, passId: 'p-paid', attendee: { name: 'Payer', email: `payer.${P}.${++n}@test.dev`, phone: '+919000000099' }, formResponses: {},
      idempotencyKey: `${P}tafxkey${String(++n).padStart(12, '0')}`, termsAccepted: true,
      registrationType: 'team', team: { name: `Paid ${++n}`, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `P${i + 2}` })) },
    }) })))
    expect(r.status).toBe(200)
    const intent = (await db.doc(`paymentIntents/${r.body.orderId}`).get()).data() as Json
    const out = await settle({ orderId: r.body.orderId as string, paymentId: `pay_tafx_${P}_${++n}`, intent: intent as never, source: 'webhook' }) as { registrationId: string }
    return { rid: out.registrationId, orderId: r.body.orderId as string }
  }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    R = await import('@/lib/firebase/firestore/registrations')
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    ;({ reconcileOneEvent } = await import('@/lib/reconciliation/events'))
    ;({ createRefundRequest } = await import('@/lib/refunds/refundRequests'))
    certs = await import('@/lib/certificates/memberCertificates')
    ;({ countScopeTotal } = await import('@/lib/certificates/jobs'))
    ;({ emailCertificate } = await import('@/lib/certificates/email'))
    const b = '@/app/api/organizer/events/[eventId]/team-members/[memberId]'
    route.cancel  = (await import(`${b}/cancel/route`)).POST as never
    route.replace = (await import(`${b}/replace/route`)).POST as never
    route.scan    = (await import('@/app/api/checkin/scan/route')).POST as never
    route.edit    = (await import('@/app/api/organizer/events/[eventId]/edit/route')).PATCH as never
    route.lookup  = (await import('@/app/api/events/[slug]/tickets/lookup/route')).POST as never
    route.certDl  = (await import('@/app/api/certificates/download/[registrationId]/route')).GET as never
    route.link    = (await import('@/app/api/organizer/registrations/[registrationId]/ticket-link/route')).GET as never
    route.createOrder = (await import('@/app/api/registrations/create-order/route')).POST as never
    for (const uid of [OWNER, OTHER]) await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  afterAll(() => { vi.unstubAllEnvs(); h.flag = true; h.failExtras = false })

  // ── B1 ─────────────────────────────────────────────────────────────────────
  it('B1 · a failing people count does not stop the event’s other repairs; it is reported, and its values are kept', async () => {
    const s = await ev('recon')
    await team(s, 4)
    await db.doc(`registrationCounters/${s}`).update({ totalCount: 7, teamExtraCount: 42 })   // both drifted
    h.failExtras = true
    try {
      const incomplete: Array<Json> = []
      const found = await reconcileOneEvent(s, { events: true, passes: true }, true, incomplete as never)
      expect(found.map(m => m.field)).toContain('totalCount')
      expect(found.map(m => m.field)).not.toContain('teamExtraCount')
      expect(incomplete).toEqual([expect.objectContaining({ entityType: 'event', entityId: s, check: 'teamExtraCounts', reason: expect.stringContaining('aggregate_failed') })])
      const c = await counter(s)
      expect([num(c.totalCount), num(c.teamExtraCount)]).toEqual([1, 42])     // repaired / kept (not guessed)
    } finally { h.failExtras = false }
    expect((await reconcileOneEvent(s, { events: true, passes: true }, true)).map(m => m.field)).toContain('teamExtraCount')
    expect(num((await counter(s)).teamExtraCount)).toBe(3)
  }, T)

  it('B1 · switching to people-based when the count cannot be completed: a clear 503, method unchanged', async () => {
    const s = await ev('switch')
    as(OWNER)
    h.failExtras = true
    try {
      const r = await json(await route.edit(new NextRequest(`http://x/api/organizer/events/${s}/edit`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ capacityUnit: 'person' }) }),
        { params: Promise.resolve({ eventId: s }) } as never))
      expect([r.status, r.body.code]).toEqual([503, 'CAPACITY_COUNT_UNAVAILABLE'])
      expect((await db.doc(`events/${s}`).get()).data()?.capacityUnit).toBeUndefined()
    } finally { h.failExtras = false }
  }, T)

  // ── H5 + legacy queue ──────────────────────────────────────────────────────
  it('H5 · flag OFF: booking-level check-in (scan and API) and undo are refused once a member was admitted individually', async () => {
    const s = await ev('h5')
    as(OWNER)
    const rid = await team(s, 3)
    expect((await scan(s, (await mem(rid, 2)).ticketCode as string)).body).toMatchObject({ success: true })
    h.flag = false
    try {
      const lead = (await reg(rid)).ticketCode as string
      expect(await scan(s, lead)).toMatchObject({ status: 409, body: { error: 'MEMBER_LEVEL_CHECKIN' } })
      await expect(R.checkInRegistration(rid, OWNER, { byUid: OWNER, workspaceUid: OWNER })).rejects.toMatchObject({ name: 'MemberLevelCheckinError' })
      expect((await reg(rid)).checkedIn).not.toBe(true)
    } finally { h.flag = true }
    // Flag on: still refused (unchanged).
    await expect(R.checkInRegistration(rid, OWNER, { byUid: OWNER, workspaceUid: OWNER })).rejects.toMatchObject({ name: 'MemberLevelCheckinError' })
  }, T)

  it('H5 · a migrated LEGACY GROUP admission cannot be undone at booking level, flag on or off', async () => {
    const s = await ev('legacy')
    as(OWNER)
    const rid = `tafx-legacy-${P}`
    const { Timestamp } = await import('firebase-admin/firestore')
    await db.doc(`registrations/${rid}`).set({ organizerUid: OWNER, eventSlug: s, passId: 'p-free', passName: 'Relay', status: 'confirmed', paymentStatus: 'not_required',
      attendee: { name: 'Nina', email: `nina.${P}@test.dev` }, ticketCode: `RDLG${P}`, registrationType: 'team', team: { name: 'Novas', members: [{ name: 'Noel' }], size: 2 },
      checkedIn: true, checkedInAt: Timestamp.fromMillis(Date.UTC(2026, 10, 1)), checkedInSource: 'qr',
      memberModel: 'v2', headcount: 2, memberIds: [`${rid}_m1`, `${rid}_m2`], memberMigration: { runId: 'run', from: 'legacy-embedded', migratedAt: Timestamp.fromMillis(Date.UTC(2026, 10, 5)) } })
    for (const f of [true, false]) {
      h.flag = f
      try { await expect(R.uncheckInRegistration(rid, OWNER, { byUid: OWNER, workspaceUid: OWNER })).rejects.toMatchObject({ name: 'MemberLevelCheckinError' }) }
      finally { h.flag = true }
    }
    expect((await reg(rid)).checkedIn).toBe(true)
  }, T)

  it('H5 · a team admitted as a group with the flag OFF: its members read "already admitted" when the flag returns', async () => {
    const s = await ev('group')
    as(OWNER)
    const rid = await team(s, 3)
    h.flag = false
    try { expect((await scan(s, (await reg(rid)).ticketCode as string)).body).toMatchObject({ success: true, alreadyCheckedIn: false }) }
    finally { h.flag = true }
    const before = num((await counter(s)).checkedInCount)
    const r = await scan(s, (await mem(rid, 2)).ticketCode as string)
    expect(r.body).toMatchObject({ success: true, alreadyCheckedIn: true })
    expect((await mem(rid, 2)).checkin).toEqual({ state: 'not_checked_in' })       // no invented individual admission
    expect(num((await counter(s)).checkedInCount)).toBe(before)
  }, T)

  it('OFFLINE · a queued pre-member leader code (no memberId) is a conflict — neither the lead alone nor the team', async () => {
    const s = await ev('queue')
    as(OWNER)
    const rid = await team(s, 3)
    const r = await scan(s, (await reg(rid)).ticketCode as string, { source: 'offline-sync', skipIdentifier: true, scannedAt: new Date().toISOString(), idempotencyKey: `tafx${P}queue0001` })
    expect([r.status, r.body.error]).toEqual([409, 'MEMBER_SCAN_REQUIRED'])
    for (const k of [1, 2, 3]) expect((await mem(rid, k)).checkin).toEqual({ state: 'not_checked_in' })
    expect((await reg(rid)).checkedIn).not.toBe(true)
    // An individual booking's offline replay is unchanged.
    const solo = await team(s, 1)
    expect((await scan(s, (await reg(solo)).ticketCode as string, { source: 'offline-sync', skipIdentifier: true, scannedAt: new Date().toISOString(), idempotencyKey: `tafx${P}queue0002` })).body).toMatchObject({ success: true })
  }, T)

  // ── Replacement position ───────────────────────────────────────────────────
  it('POSITION · a replacement shows the replaced member’s place, never "5 of 4"; its id and code are new', async () => {
    const s = await ev('pos')
    as(OWNER)
    const rid = await team(s, 4)
    await memberRoute('cancel', s, `${rid}_m3`, { reason: 'Injured' })
    const r = await memberRoute('replace', s, `${rid}_m3`, { reason: 'Swap', person: { name: 'Sub' } })
    expect(r.body.memberId).toBe(`${rid}_m5`)
    const m5 = await mem(rid, 5)
    expect([m5.memberIndex, m5.teamSize]).toEqual([3, 4])
    const scanned = await scan(s, m5.ticketCode as string)
    expect(scanned.body).toMatchObject({ success: true, member: { memberIndex: 3, teamSize: 4 } })
    const { loadTeamTickets } = await import('@/lib/tickets/memberTickets')
    const team5 = await loadTeamTickets(rid)
    expect(team5!.every(t => t.memberIndex <= t.teamSize)).toBe(true)
  }, T)

  // ── H4 ─────────────────────────────────────────────────────────────────────
  it('H4 · an earlier booking-level partial refund blocks a member refund; member-linked refunds do not', async () => {
    const s = await ev('h4')
    as(OWNER)
    const { rid, orderId } = await paidTeam(s, 3)                         // 3 × ₹500 = ₹1,500
    await memberRoute('cancel', s, `${rid}_m2`, { reason: 'Withdrew' })
    // A booking-level partial refund (the existing service's record): ₹500, linked to no member.
    await db.doc(`paymentIntents/${orderId}`).update({ gatewayRefundsPaise: { rfnd_booking: 50000 } })
    const blocked = await createRefundRequest({ registrationId: rid, workspaceUid: OWNER, callerUid: OWNER, amountPaise: undefined, reason: 'Member withdrew', requestKey: `member_${rid}_m2`, member: { memberId: `${rid}_m2` } })
    expect(blocked).toMatchObject({ ok: false, code: 'BOOKING_REFUND_NOT_ATTRIBUTED' })
    expect((await mem(rid, 2)).memberRefund).toBeUndefined()
    // Without that unattributed refund: allowed; once processed (linked to m2), a second member is also allowed.
    await db.doc(`paymentIntents/${orderId}`).update({ gatewayRefundsPaise: {} })
    const ok = await createRefundRequest({ registrationId: rid, workspaceUid: OWNER, callerUid: OWNER, amountPaise: undefined, reason: 'Member withdrew', requestKey: `member_${rid}_m2`, member: { memberId: `${rid}_m2` } })
    expect(ok).toMatchObject({ ok: true, request: { requestedPaise: 50000 } })
    const requestId = (ok as { request: { requestId: string } }).request.requestId
    await db.doc(`organizerRefundRequests/${requestId}`).update({ status: 'processed', approvedPaise: 50000 })
    await db.doc(`organizerRefundRequestLocks/${rid}`).delete()
    await db.doc(`paymentIntents/${orderId}`).update({ gatewayRefundsPaise: { [`rfnd_${requestId}`]: 50000 } })
    await memberRoute('cancel', s, `${rid}_m3`, { reason: 'Withdrew too' })
    const second = await createRefundRequest({ registrationId: rid, workspaceUid: OWNER, callerUid: OWNER, amountPaise: undefined, reason: 'Member withdrew', requestKey: `member_${rid}_m3`, member: { memberId: `${rid}_m3` } })
    expect(second).toMatchObject({ ok: true, request: { requestedPaise: 50000 } })
    // Never a full refund while the lead is active: ₹1,500 − ₹500 − ₹500 leaves the lead's ₹500 on the payment.
    expect(await reg(rid)).toMatchObject({ paymentStatus: 'paid', status: 'confirmed' })
  }, T)

  // ── H1 / H3 ────────────────────────────────────────────────────────────────
  it('H1 · a team of 5 with 2 admitted yields exactly 2 certificates in the checked-in scope (counts agree)', async () => {
    const s = await ev('h1')
    as(OWNER)
    const rid = await team(s, 5)
    await team(s, 1)                                                              // an individual, not checked in
    const solo = await team(s, 1)
    await R.checkInRegistration(solo, OWNER, { byUid: OWNER, workspaceUid: OWNER })   // an individual, checked in
    await scan(s, (await mem(rid, 1)).ticketCode as string)
    await scan(s, (await mem(rid, 4)).ticketCode as string)
    const r = await reg(rid)
    expect(certs.certificateTargetsOfBooking(r, 'checked_in', true)).toBe(2)
    const targets = await certs.memberCertificateTargets(rid, r as never, { requireAttendance: true })
    expect(targets!.map(t => t.memberId)).toEqual([`${rid}_m1`, `${rid}_m4`])
    expect(await certs.teamAwareCertificateTargets(OWNER, s, 'checked_in')).toEqual({ targets: 3, refundedTargets: 0 })   // 2 members + 1 individual
    expect(await countScopeTotal(OWNER, s, 'checked_in')).toBe(3)
    expect(await countScopeTotal(OWNER, s, 'all')).toBe(7)                           // 5 members + 2 individuals
    h.flag = false
    try { expect(await countScopeTotal(OWNER, s, 'checked_in')).toBe(1) } finally { h.flag = true }   // flag off: as before
  }, T)

  it('H3 · the lead’s certificate email is not withheld; another member’s still is without their own consent', async () => {
    const s = await ev('h3')
    const rid = await team(s, 3)
    const r = await reg(rid)
    const cert = (memberId: string, email: string) => ({ certificateId: `tafx-cert-${P}-${++n}`, registrationId: rid, eventId: s, eventSlug: s, organizerUid: OWNER, memberId, attendeeEmail: email, attendeeName: 'X' }) as never
    const lead = await emailCertificate(cert(`${rid}_m1`, String((r.attendee as Json).email)))
    expect(lead.reason).not.toBe('member_contact_unverified')                      // proceeds to the normal send path
    const mate = await emailCertificate(cert(`${rid}_m2`, String((await mem(rid, 2)).email)))
    expect(mate.reason).toBe('member_contact_unverified')
    const spoof = await emailCertificate(cert(`${rid}_m1`, 'someone.else@test.dev'))   // m1, but not the booking's address
    expect(spoof.reason).toBe('member_contact_unverified')
  }, T)

  // ── B2 ─────────────────────────────────────────────────────────────────────
  it('B2 · public lookup: the lead’s code and a phone return member 1’s OWN ticket, never the booking token', async () => {
    const s = await ev('lookup')
    const rid = await team(s, 3)
    const { signTicketToken } = await import('@/lib/tickets/generate')
    const booking = signTicketToken(rid)
    const call = (body: Json) => route.lookup(new NextRequest(`http://x/api/events/${s}/tickets/lookup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ slug: s }) } as never).then(json)
    // The lead's own code: 200, member 1's own ticket link, never the booking token.
    const byCode = await call({ ticketId: (await reg(rid)).ticketCode })
    expect(byCode.status).toBe(200)
    expect(JSON.stringify(byCode.body)).toContain(`/members/${rid}_m1`)
    expect(JSON.stringify(byCode.body)).not.toContain(booking)
    // By phone (the lead's number): whatever is returned, never the booking token.
    const byPhone = await call({ mobile: '+919000000011' })
    expect(JSON.stringify(byPhone.body)).not.toContain(booking)
    // A member's own code: that member only.
    const m2 = await call({ ticketId: (await mem(rid, 2)).ticketCode })
    expect(m2.status).toBe(200)
    expect(JSON.stringify(m2.body)).toContain(`/members/${rid}_m2`)
    expect(JSON.stringify(m2.body)).not.toContain(booking)
    // An individual booking: unchanged — its own booking token.
    const solo = await team(s, 1)
    const sres = await call({ ticketId: (await reg(solo)).ticketCode })
    expect(sres.status).toBe(200)
    expect(JSON.stringify(sres.body)).toContain(signTicketToken(solo))
  }, T)

  it('B2 · certificate download: a member-model booking needs its booking token or its organizer; individuals unchanged', async () => {
    const s = await ev('certdl')
    const rid = await team(s, 3)
    const { signTicketToken } = await import('@/lib/tickets/generate')
    const get = (id: string, q = '', auth = false) => route.certDl(new NextRequest(`http://x/api/certificates/download/${id}${q}`, { headers: auth ? { authorization: 'Bearer x' } : {} }),
      { params: Promise.resolve({ registrationId: id }) } as never).then(json)
    as(null)
    expect((await get(rid)).body).toMatchObject({ reason: 'not_found' })
    expect((await get(rid, `?access=${signTicketToken('another-booking')}`)).body).toMatchObject({ reason: 'not_found' })
    expect((await get(rid, `?access=${signTicketToken(rid)}`)).body.reason).not.toBe('not_found')   // past the gate
    as(OTHER)
    expect((await get(rid, '', true)).body).toMatchObject({ reason: 'not_found' })                  // another organizer
    as(OWNER)
    expect((await get(rid, '', true)).body.reason).not.toBe('not_found')                              // its organizer
    as(null)
    const solo = await team(s, 1)
    expect((await get(solo)).body.reason).not.toBe('not_found')                                       // individual: unchanged
  }, T)

  it('B2 · organizer ticket link: tokened for a member-model booking, plain for an individual, refused cross-workspace', async () => {
    const s = await ev('link')
    const rid = await team(s, 3), solo = await team(s, 1)
    const { signTicketToken } = await import('@/lib/tickets/generate')
    const get = (id: string) => route.link(new NextRequest(`http://x/api/organizer/registrations/${id}/ticket-link`, { headers: { authorization: 'Bearer x' } }),
      { params: Promise.resolve({ registrationId: id }) } as never).then(json)
    as(OWNER)
    expect((await get(rid)).body).toEqual({ url: `/tickets/${rid}?token=${signTicketToken(rid)}` })
    expect((await get(solo)).body).toEqual({ url: `/tickets/${solo}` })
    as(OTHER)
    expect((await get(rid)).status).toBe(404)
  }, T)
})
