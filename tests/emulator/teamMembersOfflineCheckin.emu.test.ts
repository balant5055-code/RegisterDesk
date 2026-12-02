// Team Registration 2.0 · Phase 6 — OFFLINE individual member check-in, against REAL Firestore (emulator).
//
// The device side (IndexedDB queue, replay loop) is pure / browser code and is proven in
// tests/unit/teamMembersOfflineCheckin.test.ts and the real-Chromium QA. Here: the SERVER contract an offline
// member scan depends on — the offline cache (GET /api/checkin/cache), the replay (POST /api/checkin/scan with
// source 'offline-sync') and the removed-operator handover — driven exactly as the device's replay drives them.
// Members are produced by the real Phase 1 creation and the real Phase 3 migration. Own emulator project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-offline'
const T = 180_000
const P = process.pid
const OWNER = `tof-owner-${P}`
const GATE  = `tof-gate-${P}`      // checkin_staff, event A only
const GATE2 = `tof-gate2-${P}`     // a second gate device's operator, event A only
const MGR   = `tof-mgr-${P}`       // manager: may approve a handover
const GONE  = `tof-gone-${P}`      // a removed gate operator (staff tombstone)
const EV_A = `tof-a-${P}`, EV_B = `tof-b-${P}`

const h = vi.hoisted(() => ({ uid: null as string | null, flag: true }))
vi.mock('@/lib/team/access', async orig => {
  const actual = await orig<typeof import('@/lib/team/access')>()
  return { ...actual, verifyCaller: async () => (h.uid ? { uid: h.uid, email: null } : null) }
})
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...(await real.getFeatureFlags()), teamMembersV2: h.flag }) }
})
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

type Json = Record<string, unknown>
describeEmu('Team Registration 2.0 · Phase 6 — offline individual member check-in (server)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let createRegistration: typeof import('@/lib/firebase/firestore/registrations').createRegistration
  let scanPOST: (r: NextRequest) => Promise<Response>
  let cacheGET: (r: NextRequest) => Promise<Response>
  let handoverPOST: (r: NextRequest) => Promise<Response>
  const R: Record<string, string> = {}
  let n = 0

  const as = (uid: string | null) => { h.uid = uid }
  const json = async (res: Promise<Response>) => { const r = await res; return { status: r.status, body: await r.json().catch(() => null) as Json } }
  const post = (handler: (r: NextRequest) => Promise<Response>, url: string, body: unknown) =>
    json(handler(new NextRequest(`http://x${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })))
  /** The device's replay body (lib/checkin/offlineSync.replayBody), for one queued member scan. */
  const replay = (ticketCode: string, o: Json = {}) => post(scanPOST, '/api/checkin/scan', {
    ticketCode, source: 'offline-sync', eventSlug: EV_A, skipIdentifier: true, ...o,
  })
  const cache = async (slug: string) => json(cacheGET(new NextRequest(`http://x/api/checkin/cache?slug=${slug}`)))
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Json
  const mem = async (id: string, k: number) => (await db.doc(`registrationMembers/${id}_m${k}`).get()).data() as Json
  const code = async (id: string, k: number) => (await mem(id, k)).ticketCode as string
  const hist = async (id: string) => (await db.collection(`registrations/${id}/checkinHistory`).get()).docs.map(d => d.data() as Json)
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
  const key = (s: string) => `k-${P}-${s}-0000`
  async function team(ev: string, name: string, size: number, over: Json = {}) {
    h.flag = true
    const r = await createRegistration({ eventSlug: ev, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: ev, organizerUid: OWNER,
      attendee: { name: `${name} Lead`, email: `${name.toLowerCase()}.${++n}.${P}@test.dev` }, approvalMode: 'auto',
      team: { name, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `${name} ${i + 2}` })), size } })
    if (Object.keys(over).length) await db.doc(`registrations/${r.registrationId}`).update(over)
    return r.registrationId
  }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ createRegistration } = await import('@/lib/firebase/firestore/registrations'))
    ;({ POST: scanPOST } = await import('@/app/api/checkin/scan/route'))
    ;({ GET: cacheGET } = await import('@/app/api/checkin/cache/route'))
    ;({ POST: handoverPOST } = await import('@/app/api/checkin/offline-handover/route'))
    const { migrateEventTeamMembers } = await import('@/lib/registrations/teamMembersMigration')

    const passes = [{ id: 'p-team', name: 'Team pass', price: 0, unlimited: true, status: 'active' }]
    for (const ev of [EV_A, EV_B]) {
      const shape = { eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } }, registrationForm: { registrationRules: {} }, pricing: { passes } }
      await db.doc(`users/${OWNER}/eventDrafts/${ev}`).set({ status: 'published', ...shape })
      await db.doc(`events/${ev}`).set({ uid: OWNER, draftId: ev, lifecycleStatus: 'published', ...shape })
      await db.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false })
    }
    const member = (uid: string, role: string, perms: string[], eventIds: string[]) => db.doc(`teamMembers/tof-${uid}`).set({
      organizerUid: OWNER, memberUid: uid, email: `${uid}@x.test`, role, permissions: perms, eventIds, status: 'active',
      invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
    })
    await member(GATE, 'checkin_staff', ['checkin'], [EV_A])
    await member(GATE2, 'checkin_staff', ['checkin'], [EV_A])
    await member(MGR, 'manager', ['events', 'registrations', 'checkin', 'walkin', 'participants'], [])
    await db.doc(`staffAccounts/${GONE}`).set({ displayName: 'Removed Ravi', organizerUid: OWNER, status: 'removed', eventIds: [] })

    R.rockets   = await team(EV_A, 'Rockets', 4)
    R.comets    = await team(EV_A, 'Comets', 3)
    R.handover  = await team(EV_A, 'Handover', 2)
    R.cancelled = await team(EV_A, 'Gone', 2, { status: 'cancelled' })
    R.refunded  = await team(EV_A, 'Refund', 2, { paymentStatus: 'refunded' })
    R.flagOff   = await team(EV_A, 'Offline', 2)
    R.bTeam     = await team(EV_B, 'Bees', 2)
    R.novas = `${EV_A}-novas`
    await db.doc(`registrations/${R.novas}`).set({ organizerUid: OWNER, eventSlug: EV_A, passId: 'p-team', passName: 'Team pass', eventName: 'A', status: 'confirmed', paymentStatus: 'not_required',
      attendee: { name: 'Nina Lead', email: `nina.${P}@test.dev` }, ticketCode: `RD-TOFNOV${String(P).slice(-3)}`, registrationType: 'team',
      team: { name: 'Novas', members: [{ name: 'Noel' }, { name: 'Nadia' }], size: 3 },
      checkedIn: true, checkedInAt: Timestamp.fromMillis(Date.UTC(2026, 9, 4, 6, 30)), checkedInBy: 'old-gate-op', checkedInSource: 'qr', registeredAt: new Date() })
    await db.doc(`ticketCodeClaims/RD-TOFNOV${String(P).slice(-3)}`).set({ registrationId: R.novas, eventSlug: EV_A })
    await migrateEventTeamMembers({ eventSlug: EV_A, execute: true })
    h.flag = false
    R.owls = (await createRegistration({ eventSlug: EV_A, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: 'A', organizerUid: OWNER,
      attendee: { name: 'Owl Lead', email: `owl.${P}@test.dev` }, approvalMode: 'auto', team: { name: 'Owls', members: [{ name: 'Owl Two' }], size: 2 } })).registrationId
    R.solo = (await createRegistration({ eventSlug: EV_A, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: 'A', organizerUid: OWNER,
      attendee: { name: 'Sofia Solo', email: `solo.${P}@test.dev` }, approvalMode: 'auto' })).registrationId
    h.flag = true
  }, T)
  afterAll(() => { vi.unstubAllEnvs(); h.flag = true })

  // ── Offline cache ───────────────────────────────────────────────────────────
  it('CACHE · flag on: every member’s own ticket, the leader’s code as member 1, legacy members as legacy_group', async () => {
    as(GATE)
    const r = await cache(EV_A)
    expect(r.status).toBe(200)
    const list = r.body.attendees as Json[]
    const byCode = new Map(list.map(a => [a.ticketCode as string, a]))
    const leadCode = (await reg(R.rockets)).ticketCode as string
    expect(byCode.get(leadCode)).toMatchObject({ attendeeName: 'Rockets Lead', registrationId: R.rockets,
      member: { memberId: `${R.rockets}_m1`, memberIndex: 1, teamSize: 4, teamName: 'Rockets', role: 'leader', bookingRef: leadCode, organizerUid: OWNER, state: 'not_checked_in', memberStatus: 'active' } })
    expect(byCode.get(await code(R.rockets, 3))).toMatchObject({ attendeeName: 'Rockets 3', member: { memberIndex: 3, role: 'member', bookingRef: leadCode } })
    // No whole-booking entry remains for a member-model booking.
    expect(list.filter(a => a.registrationId === R.rockets)).toHaveLength(4)
    expect(list.filter(a => a.registrationId === R.rockets).every(a => a.member)).toBe(true)
    expect(byCode.get(await code(R.novas, 2))).toMatchObject({ checkedIn: true, checkedInAt: '2026-10-04T06:30:00.000Z', member: { state: 'legacy_group' } })
    expect(byCode.get(await code(R.cancelled, 2))).toMatchObject({ status: 'cancelled', member: { memberIndex: 2 } })
    // Individual and unmigrated bookings: exactly the old shape.
    expect(byCode.get((await reg(R.solo)).ticketCode as string)).not.toHaveProperty('member')
    expect(byCode.get((await reg(R.owls)).ticketCode as string)).not.toHaveProperty('member')
    // Another event's members never appear.
    expect(list.some(a => a.registrationId === R.bTeam)).toBe(false)
    // Never money.
    expect(JSON.stringify(r.body)).not.toMatch(/amount|paymentId|razorpay/i)
  }, T)

  it('CACHE · flag off: the cache is exactly the booking-level list (no member tickets)', async () => {
    as(GATE); h.flag = false
    const list = (await cache(EV_A)).body.attendees as Json[]
    expect(list.some(a => a.member)).toBe(false)
    expect(list.filter(a => a.registrationId === R.rockets)).toHaveLength(1)
    h.flag = true
  }, T)

  it('CACHE · a gate operator cannot pull another event’s list', async () => {
    as(GATE)
    expect((await cache(EV_B)).status).toBe(403)
  }, T)

  // ── Replay: admission semantics ────────────────────────────────────────────
  it('REPLAY · admits THAT member only, attributed to the operator, with device time and server time kept apart', async () => {
    as(GATE)
    const scannedAt = minutesAgo(25)
    const r = await replay(await code(R.rockets, 2), { scannedAt, memberId: `${R.rockets}_m2`, idempotencyKey: key('r2'), deviceId: `dev-${P}-aaaa`, gateSessionId: `gs-${P}-aaaa` })
    expect(r.body).toMatchObject({ success: true, alreadyCheckedIn: false, member: { memberIndex: 2 } })
    const m2 = await mem(R.rockets, 2)
    expect(m2.checkin).toMatchObject({ state: 'checked_in', by: GATE, syncedBy: GATE, deviceScannedAt: scannedAt, idempotencyKey: key('r2'),
      deviceId: `dev-${P}-aaaa`, gateSessionId: `gs-${P}-aaaa`, source: 'offline-sync' })
    const serverAt = (m2.checkin as { at: { toMillis(): number } }).at.toMillis()
    expect(serverAt).toBeGreaterThan(Date.parse(scannedAt))     // server time ≠ device time
    for (const k of [1, 3, 4]) expect((await mem(R.rockets, k)).checkin).toEqual({ state: 'not_checked_in' })
    expect(await reg(R.rockets)).toMatchObject({ checkedIn: false, memberCheckin: { admitted: 1, total: 4 } })
    const [e] = await hist(R.rockets)
    expect(e).toMatchObject({ scope: 'member', memberId: `${R.rockets}_m2`, operatorUid: GATE, syncedByUid: GATE, method: 'offline',
      deviceScannedAt: scannedAt, idempotencyKey: key('r2'), deviceId: `dev-${P}-aaaa`, gateSessionId: `gs-${P}-aaaa` })
  }, T)

  it('NETWORK INTERRUPTED · the same scan replayed again (first answer lost) is recognised as the same scan; nothing written twice', async () => {
    as(GATE)
    const r = await replay(await code(R.rockets, 2), { scannedAt: minutesAgo(25), memberId: `${R.rockets}_m2`, idempotencyKey: key('r2') })
    expect(r.body).toMatchObject({ success: true, alreadyCheckedIn: true, sameScan: true })
    expect(await hist(R.rockets)).toHaveLength(1)
    expect((await reg(R.rockets)).memberCheckin).toMatchObject({ admitted: 1 })
  }, T)

  it('MULTIPLE DEVICES · the same member scanned offline on two devices: one admission, the other a duplicate (not "same scan")', async () => {
    const c3 = await code(R.rockets, 3)
    const [a, b] = await Promise.all([
      (as(GATE), replay(c3, { scannedAt: minutesAgo(20), memberId: `${R.rockets}_m3`, idempotencyKey: key('d1'), deviceId: `dev-${P}-aaaa` })),
      (as(GATE2), replay(c3, { scannedAt: minutesAgo(19), memberId: `${R.rockets}_m3`, idempotencyKey: key('d2'), deviceId: `dev-${P}-bbbb` })),
    ])
    const bodies = [a.body, b.body]
    expect(bodies.filter(x => x.alreadyCheckedIn === false)).toHaveLength(1)
    const dup = bodies.find(x => x.alreadyCheckedIn === true)!
    expect(dup).toMatchObject({ success: true })
    expect(dup).not.toHaveProperty('sameScan')
    expect((await hist(R.rockets)).filter(e => e.memberId === `${R.rockets}_m3`)).toHaveLength(1)
    // The first admission stands: its operator, device time and key are never overwritten by the loser.
    const m3 = (await mem(R.rockets, 3)).checkin as Json
    expect([key('d1'), key('d2')]).toContain(m3.idempotencyKey)
    expect(m3.by).toBe(m3.idempotencyKey === key('d1') ? GATE : GATE2)
  }, T)

  it('MULTIPLE MEMBERS offline · each replays independently; the last completes the booking once', async () => {
    as(GATE)
    await replay(await code(R.rockets, 1), { memberId: `${R.rockets}_m1`, idempotencyKey: key('m1'), scannedAt: minutesAgo(15) })
    expect(await reg(R.rockets)).toMatchObject({ checkedIn: false, memberCheckin: { admitted: 3 } })
    await replay(await code(R.rockets, 4), { memberId: `${R.rockets}_m4`, idempotencyKey: key('m4'), scannedAt: minutesAgo(14) })
    expect(await reg(R.rockets)).toMatchObject({ checkedIn: true, checkedInBy: GATE, checkedInSource: 'members', memberCheckin: { admitted: 4, complete: true } })
  }, T)

  // ── Replay: refusals (conflicts on the device — kept, never dropped) ─────────
  it('REFUSED · cancelled and refunded bookings; a legacy-group member is "already" and never overwritten', async () => {
    as(GATE)
    expect(await replay(await code(R.cancelled, 2), { memberId: `${R.cancelled}_m2`, idempotencyKey: key('c') })).toMatchObject({ status: 422, body: { error: 'REGISTRATION_CANCELLED' } })
    expect(await replay(await code(R.refunded, 1), { memberId: `${R.refunded}_m1`, idempotencyKey: key('f') })).toMatchObject({ status: 422, body: { error: 'REGISTRATION_REFUNDED' } })
    const before = await mem(R.novas, 2)
    const lg = await replay(await code(R.novas, 2), { memberId: `${R.novas}_m2`, idempotencyKey: key('n') })
    expect(lg.body).toMatchObject({ success: true, alreadyCheckedIn: true, member: { checkin: { state: 'legacy_group', by: 'old-gate-op' } } })
    expect(lg.body).not.toHaveProperty('sameScan')
    expect(await mem(R.novas, 2)).toEqual(before)
    expect(await hist(R.novas)).toHaveLength(0)
  }, T)

  it('REFUSED · a device that believes it scanned a DIFFERENT member is refused (409), nothing written', async () => {
    as(GATE)
    const r = await replay(await code(R.comets, 2), { memberId: `${R.comets}_m3`, idempotencyKey: key('mm') })
    expect(r).toMatchObject({ status: 409, body: { error: 'MEMBER_MISMATCH' } })
    expect((await mem(R.comets, 2)).checkin).toEqual({ state: 'not_checked_in' })
    expect((await mem(R.comets, 3)).checkin).toEqual({ state: 'not_checked_in' })
  }, T)

  it('EVENT CHANGED while pending · a scan replays with ITS event; replayed at another event it is WRONG_EVENT', async () => {
    as(OWNER)
    const b2 = await code(R.bTeam, 2)
    expect(await replay(b2, { memberId: `${R.bTeam}_m2`, idempotencyKey: key('wb'), eventSlug: EV_A })).toMatchObject({ status: 422, body: { error: 'WRONG_EVENT' } })
    const ok = await replay(b2, { memberId: `${R.bTeam}_m2`, idempotencyKey: key('wb'), eventSlug: EV_B })
    expect(ok.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect((await mem(R.bTeam, 2)).checkin).toMatchObject({ state: 'checked_in', eventSlug: EV_B })
  }, T)

  it('FLAG OFF while a member scan is pending · refused (409 MEMBER_CHECKIN_UNAVAILABLE) — even the leader’s code never admits the team', async () => {
    as(GATE); h.flag = false
    const leadCode = (await reg(R.flagOff)).ticketCode as string
    expect(await replay(leadCode, { memberId: `${R.flagOff}_m1`, idempotencyKey: key('o1') })).toMatchObject({ status: 409, body: { error: 'MEMBER_CHECKIN_UNAVAILABLE' } })
    expect(await replay(await code(R.flagOff, 2), { memberId: `${R.flagOff}_m2`, idempotencyKey: key('o2') })).toMatchObject({ status: 409, body: { error: 'MEMBER_CHECKIN_UNAVAILABLE' } })
    expect((await reg(R.flagOff)).checkedIn).toBe(false)
    expect(await hist(R.flagOff)).toHaveLength(0)
    h.flag = true
  }, T)

  // ── Operators ──────────────────────────────────────────────────────────────
  it('ACCOUNT / OPERATOR · the replay is attributed to the CALLER only: a signed-out or removed account cannot replay', async () => {
    const c = await code(R.comets, 1)
    as(null)
    expect((await replay(c, { memberId: `${R.comets}_m1`, idempotencyKey: key('x1') })).status).toBe(401)
    as(GONE)
    // The removed account has no workspace any more: refused (404 — indistinguishable from a stranger), nothing written.
    expect([403, 404]).toContain((await replay(c, { memberId: `${R.comets}_m1`, idempotencyKey: key('x1') })).status)
    expect((await mem(R.comets, 1)).checkin).toEqual({ state: 'not_checked_in' })
  }, T)

  it('OPERATOR REMOVED · under a manager’s handover the member is admitted as the ORIGINAL operator, the manager as syncer', async () => {
    as(MGR)
    const c2 = await code(R.handover, 2)
    const appr = await post(handoverPOST, '/api/checkin/offline-handover', { eventSlug: EV_A, originalOperatorUid: GONE, reason: 'Ravi left before the uplink returned', ticketCodes: [c2] })
    expect(appr.status).toBe(201)
    const hid = appr.body.handoverId as string
    const scannedAt = minutesAgo(40)
    // A gate operator cannot use the manager's approval.
    as(GATE)
    expect((await replay(c2, { memberId: `${R.handover}_m2`, idempotencyKey: key('h'), scannedAt, handoverId: hid, originalOperatorUid: GONE })).body)
      .toMatchObject({ success: false })
    as(MGR)
    const r = await replay(c2, { memberId: `${R.handover}_m2`, idempotencyKey: key('h'), scannedAt, handoverId: hid, originalOperatorUid: GONE })
    expect(r.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect((await mem(R.handover, 2)).checkin).toMatchObject({ state: 'checked_in', by: GONE, syncedBy: MGR, handoverId: hid, deviceScannedAt: scannedAt })
    expect((await mem(R.handover, 1)).checkin).toEqual({ state: 'not_checked_in' })
    const [e] = await hist(R.handover)
    expect(e).toMatchObject({ operatorUid: GONE, syncedByUid: MGR, handoverId: hid, handoverApprovedBy: MGR, deviceScannedAt: scannedAt, scope: 'member' })
    expect(e.reason).toBe('Offline handover: Ravi left before the uplink returned')
    // The approval covers the tickets it names only.
    const other = await replay(await code(R.handover, 1), { memberId: `${R.handover}_m1`, idempotencyKey: key('h1'), handoverId: hid, originalOperatorUid: GONE })
    expect(other).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
  }, T)

  // ── Compatibility ──────────────────────────────────────────────────────────
  it('INDIVIDUAL and UNMIGRATED bookings replay booking-level as before; a lost-answer retry is the same scan', async () => {
    as(GATE)
    const solo = (await reg(R.solo)).ticketCode as string
    const s1 = await replay(solo, { idempotencyKey: key('s'), scannedAt: minutesAgo(5) })
    expect(s1.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect(s1.body).not.toHaveProperty('member')
    expect(await reg(R.solo)).toMatchObject({ checkedIn: true, checkedInBy: GATE, checkedInIdempotencyKey: key('s') })
    expect((await replay(solo, { idempotencyKey: key('s') })).body).toMatchObject({ alreadyCheckedIn: true, sameScan: true })
    expect((await replay(solo, { idempotencyKey: key('s-other') })).body).not.toHaveProperty('sameScan')
    const [e] = await hist(R.solo)
    expect(e).toMatchObject({ method: 'offline', operatorUid: GATE, idempotencyKey: key('s') })
    const owls = await replay((await reg(R.owls)).ticketCode as string, { idempotencyKey: key('ow') })
    expect(owls.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect(owls.body).not.toHaveProperty('member')
  }, T)

  it('payment, refund and amount fields are untouched by offline member admissions', async () => {
    expect(await reg(R.rockets)).toMatchObject({ paymentStatus: 'not_required', amount: 0, status: 'confirmed' })
  }, T)
})
