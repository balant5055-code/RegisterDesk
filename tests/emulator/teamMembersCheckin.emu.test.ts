// Team Registration 2.0 · Phase 5 — individual member check-in, against REAL Firestore (emulator).
//
// The real gate routes (POST /api/checkin/scan, the check-in lookup) and the real organizer undo route; members
// produced by the real Phase 1 creation and Phase 3 migration. Only WHO is calling and the flag are switched.
// Own emulator project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-checkin'
const T = 180_000
const P = process.pid
const OWNER = `tci-owner-${P}`, OTHER = `tci-other-${P}`
const GATE_A = `tci-gate-${P}`          // checkin_staff assigned to event A only
const FIN = `tci-fin-${P}`              // finance: no `checkin`
const EV_A = `tci-a-${P}`, EV_B = `tci-b-${P}`, EV_C = `tci-c-${P}`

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
describeEmu('Team Registration 2.0 · Phase 5 — individual member check-in', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let createRegistration: typeof import('@/lib/firebase/firestore/registrations').createRegistration
  let checkInRegistration: typeof import('@/lib/firebase/firestore/registrations').checkInRegistration
  let MemberLevelCheckinError: typeof import('@/lib/firebase/firestore/registrations').MemberLevelCheckinError
  let scanPOST: (r: NextRequest) => Promise<Response>
  let searchGET: (r: NextRequest, c: { params: Promise<{ eventId: string }> }) => Promise<Response>
  let undoPOST: (r: NextRequest, c: { params: Promise<{ registrationId: string }> }) => Promise<Response>
  const R: Record<string, string> = {}
  let n = 0

  const as = (uid: string | null) => { h.uid = uid }
  const json = async (res: Promise<Response>) => { const r = await res; return { status: r.status, body: await r.json().catch(() => null) as Json } }
  const scan = (ticketCode: string, eventSlug = EV_A) => json(scanPOST(new NextRequest('http://x/api/checkin/scan', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticketCode, source: 'qr', eventSlug }) })))
  const lookup = (ev: string, q: string) => json(searchGET(new NextRequest(`http://x/api/organizer/events/${ev}/checkin/search?q=${encodeURIComponent(q)}`), { params: Promise.resolve({ eventId: ev }) }))
  const undo = (registrationId: string) => json(undoPOST(new NextRequest(`http://x/api/organizer/registrations/${registrationId}/undo-checkin`, { method: 'POST' }), { params: Promise.resolve({ registrationId }) }))
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Json
  const mem = async (id: string, k: number) => (await db.doc(`registrationMembers/${id}_m${k}`).get()).data() as Json
  const code = async (id: string, k: number) => (await mem(id, k)).ticketCode as string
  const hist = async (id: string) => (await db.collection(`registrations/${id}/checkinHistory`).get()).docs.map(d => d.data() as Json)
  const attendance = async (ev: string) => {
    const { getEventStats } = await import('@/lib/firebase/firestore/registrationCounters')
    return (await getEventStats(ev)).counter?.checkedInCount ?? 0
  }
  async function team(ev: string, owner: string, name: string, size: number, over: Json = {}) {
    h.flag = true
    const r = await createRegistration({ eventSlug: ev, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: ev, organizerUid: owner,
      attendee: { name: `${name} Lead`, email: `${name.toLowerCase()}.${++n}.${P}@test.dev` }, approvalMode: 'auto',
      team: { name, members: Array.from({ length: size - 1 }, (_, i) => ({ name: `${name} ${i + 2}` })), size } })
    if (Object.keys(over).length) await db.doc(`registrations/${r.registrationId}`).update(over)
    return r.registrationId
  }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ createRegistration, checkInRegistration, MemberLevelCheckinError } = await import('@/lib/firebase/firestore/registrations'))
    ;({ POST: scanPOST } = await import('@/app/api/checkin/scan/route'))
    ;({ GET: searchGET } = await import('@/app/api/organizer/events/[eventId]/checkin/search/route'))
    ;({ POST: undoPOST } = await import('@/app/api/organizer/registrations/[registrationId]/undo-checkin/route'))
    const { migrateEventTeamMembers } = await import('@/lib/registrations/teamMembersMigration')

    const passes = [{ id: 'p-team', name: 'Team pass', price: 0, unlimited: true, status: 'active' }]
    for (const [ev, owner] of [[EV_A, OWNER], [EV_B, OWNER], [EV_C, OTHER]] as const) {
      const shape = { eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } }, registrationForm: { registrationRules: {} }, pricing: { passes } }
      await db.doc(`users/${owner}/eventDrafts/${ev}`).set({ status: 'published', ...shape })
      await db.doc(`events/${ev}`).set({ uid: owner, draftId: ev, lifecycleStatus: 'published', ...shape })
      await db.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false })
    }
    const member = (uid: string, role: string, perms: string[], eventIds: string[]) => db.doc(`teamMembers/tci-${uid}`).set({
      organizerUid: OWNER, memberUid: uid, email: `${uid}@x.test`, role, permissions: perms, eventIds, status: 'active',
      invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
    })
    await member(GATE_A, 'checkin_staff', ['checkin'], [EV_A])
    await member(FIN, 'finance', ['wallet', 'settlements', 'transactions'], [])

    R.rockets   = await team(EV_A, OWNER, 'Rockets', 4)
    R.comets    = await team(EV_A, OWNER, 'Comets', 3)
    R.race      = await team(EV_A, OWNER, 'Racers', 2)
    R.cancelled = await team(EV_A, OWNER, 'Gone', 2, { status: 'cancelled' })
    R.refunded  = await team(EV_A, OWNER, 'Refund', 2, { paymentStatus: 'refunded' })
    R.pending   = await team(EV_A, OWNER, 'Waiting', 2, { status: 'pending' })
    R.flagOff   = await team(EV_A, OWNER, 'Offline', 3)
    R.bTeam     = await team(EV_B, OWNER, 'Bees', 2)
    R.cTeam     = await team(EV_C, OTHER, 'Cees', 2)
    // Legacy: a team checked in as a group before members existed, then migrated (→ legacy_group).
    R.novas = `${EV_A}-novas`
    await db.doc(`registrations/${R.novas}`).set({ organizerUid: OWNER, eventSlug: EV_A, passId: 'p-team', passName: 'Team pass', eventName: 'A', status: 'confirmed', paymentStatus: 'not_required',
      attendee: { name: 'Nina Lead', email: `nina.${P}@test.dev` }, ticketCode: `RD-TCINOV${String(P).slice(-3)}`, registrationType: 'team',
      team: { name: 'Novas', members: [{ name: 'Noel' }, { name: 'Nadia' }], size: 3 },
      checkedIn: true, checkedInAt: Timestamp.fromMillis(Date.UTC(2026, 9, 4, 6, 30)), checkedInBy: 'old-gate-op', checkedInSource: 'qr', registeredAt: new Date() })
    await db.doc(`ticketCodeClaims/RD-TCINOV${String(P).slice(-3)}`).set({ registrationId: R.novas, eventSlug: EV_A })
    await migrateEventTeamMembers({ eventSlug: EV_A, execute: true })
    // Unmigrated team + an individual, created AFTER the migration (flag off: no members).
    h.flag = false
    R.owls = (await createRegistration({ eventSlug: EV_A, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: 'A', organizerUid: OWNER,
      attendee: { name: 'Owl Lead', email: `owl.${P}@test.dev` }, approvalMode: 'auto', team: { name: 'Owls', members: [{ name: 'Owl Two' }], size: 2 } })).registrationId
    R.solo = (await createRegistration({ eventSlug: EV_A, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: 'A', organizerUid: OWNER,
      attendee: { name: 'Sofia Solo', email: `solo.${P}@test.dev` }, approvalMode: 'auto' })).registrationId
    h.flag = true
  }, T)
  afterAll(() => { vi.unstubAllEnvs(); h.flag = true })

  // ── Admission semantics ─────────────────────────────────────────────────────
  it('a MEMBER’s QR admits that member only: the others, the booking flag and the counter stay as they were', async () => {
    as(OWNER)
    const before = await attendance(EV_A)
    const res = await scan(await code(R.rockets, 3))
    expect(res).toMatchObject({ status: 200, body: { success: true, alreadyCheckedIn: false, attendee: { name: 'Rockets 3' },
      member: { memberId: `${R.rockets}_m3`, memberIndex: 3, teamSize: 4, teamName: 'Rockets', role: 'member', registrationId: R.rockets, checkin: { state: 'checked_in' } } } })
    const m3 = await mem(R.rockets, 3)
    expect(m3.checkin).toMatchObject({ state: 'checked_in', by: OWNER, workspaceUid: OWNER, eventSlug: EV_A, source: 'qr' })
    for (const k of [1, 2, 4]) expect((await mem(R.rockets, k)).checkin).toEqual({ state: 'not_checked_in' })
    const b = await reg(R.rockets)
    expect(b.checkedIn).toBe(false)
    expect(b.memberCheckin).toMatchObject({ admitted: 1, total: 4, complete: false })
    expect(await attendance(EV_A)).toBe(before)
    const hs = await hist(R.rockets)
    expect(hs).toHaveLength(1)
    expect(hs[0]).toMatchObject({ action: 'CHECK_IN', scope: 'member', memberId: `${R.rockets}_m3`, memberName: 'Rockets 3', operatorUid: OWNER, method: 'qr' })
  }, T)

  it('the LEADER’s original booking QR identifies m1 and admits ONLY the leader', async () => {
    as(OWNER)
    const leaderCode = (await reg(R.rockets)).ticketCode as string
    const res = await scan(leaderCode)
    expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: false, member: { memberId: `${R.rockets}_m1`, role: 'leader' } })
    expect((await mem(R.rockets, 1)).checkin).toMatchObject({ state: 'checked_in' })
    for (const k of [2, 4]) expect((await mem(R.rockets, k)).checkin).toEqual({ state: 'not_checked_in' })
    expect(await reg(R.rockets)).toMatchObject({ checkedIn: false, memberCheckin: { admitted: 2, total: 4, complete: false } })
  }, T)

  it('a REPEAT scan is "already checked in" and writes nothing (no history, no summary change)', async () => {
    as(OWNER)
    const res = await scan(await code(R.rockets, 3))
    expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: true, member: { checkin: { state: 'checked_in' } } })
    expect(await hist(R.rockets)).toHaveLength(2)
    expect((await reg(R.rockets)).memberCheckin).toMatchObject({ admitted: 2 })
  }, T)

  it('CONCURRENT scans of one member admit exactly once', async () => {
    as(OWNER)
    const c2 = await code(R.rockets, 2)
    const outs = await Promise.all([scan(c2), scan(c2), scan(c2)])
    expect(outs.filter(o => o.body.alreadyCheckedIn === false)).toHaveLength(1)
    expect(outs.filter(o => o.body.alreadyCheckedIn === true)).toHaveLength(2)
    expect((await hist(R.rockets)).filter(e => e.memberId === `${R.rockets}_m2`)).toHaveLength(1)
    expect((await reg(R.rockets)).memberCheckin).toMatchObject({ admitted: 3, complete: false })
  }, T)

  it('the LAST member completes the booking: its flag turns on and the attendance counter moves ONCE', async () => {
    as(OWNER)
    const before = await attendance(EV_A)
    expect((await scan(await code(R.rockets, 4))).body).toMatchObject({ success: true, alreadyCheckedIn: false })
    const b = await reg(R.rockets)
    expect(b).toMatchObject({ checkedIn: true, checkedInBy: OWNER, checkedInSource: 'members', memberCheckin: { admitted: 4, total: 4, complete: true } })
    expect(await attendance(EV_A)).toBe(before + 1)
    expect((await hist(R.rockets)).filter(e => e.bookingCompleted === true)).toHaveLength(1)
    // A further repeat moves nothing.
    await scan(await code(R.rockets, 4))
    expect(await attendance(EV_A)).toBe(before + 1)
  }, T)

  it('PARTIAL attendance and DIFFERENT members independently: two different members of a team, the rest not in', async () => {
    as(OWNER)
    const before = await attendance(EV_A)
    await Promise.all([scan(await code(R.comets, 1)), scan(await code(R.comets, 3))])     // two members at two gates
    expect((await mem(R.comets, 1)).checkin).toMatchObject({ state: 'checked_in' })
    expect((await mem(R.comets, 3)).checkin).toMatchObject({ state: 'checked_in' })
    expect((await mem(R.comets, 2)).checkin).toEqual({ state: 'not_checked_in' })
    expect(await reg(R.comets)).toMatchObject({ checkedIn: false, memberCheckin: { admitted: 2, total: 3, complete: false } })
    expect(await attendance(EV_A)).toBe(before)
  }, T)

  it('payment, refund and amount fields of the booking are untouched by member admissions', async () => {
    const b = await reg(R.rockets)
    expect(b).toMatchObject({ paymentStatus: 'not_required', amount: 0, status: 'confirmed' })
    expect(b).not.toHaveProperty('refundAmount')
  }, T)

  // ── Refusals ────────────────────────────────────────────────────────────────
  it('CANCELLED, REFUNDED and PENDING bookings refuse their members; nothing is written', async () => {
    as(OWNER)
    expect(await scan(await code(R.cancelled, 2))).toMatchObject({ status: 422, body: { error: 'REGISTRATION_CANCELLED' } })
    expect(await scan(await code(R.refunded, 1))).toMatchObject({ status: 422, body: { error: 'REGISTRATION_REFUNDED' } })
    expect(await scan(await code(R.pending, 2))).toMatchObject({ status: 422, body: { error: 'REGISTRATION_PENDING' } })
    for (const id of [R.cancelled, R.refunded, R.pending]) {
      expect(await hist(id)).toHaveLength(0)
      expect((await mem(id, 1)).checkin).toEqual({ state: 'not_checked_in' })
    }
  }, T)

  it('INVALID codes and a claim pointing at a missing member are "not found" — never handed to the whole booking', async () => {
    as(OWNER)
    expect(await scan('RD-NOSUCH99')).toMatchObject({ status: 404, body: { error: 'TICKET_NOT_FOUND' } })
    const ghost = `RD-TCIGH${String(P).slice(-3)}`
    await db.doc(`ticketCodeClaims/${ghost}`).set({ registrationId: R.race, memberId: `${R.race}_m9`, eventSlug: EV_A })
    expect(await scan(ghost)).toMatchObject({ status: 404, body: { error: 'TICKET_NOT_FOUND' } })
    expect((await reg(R.race)).checkedIn).toBe(false)
    expect(await hist(R.race)).toHaveLength(0)
  }, T)

  // ── Isolation and permissions ───────────────────────────────────────────────
  it('CROSS-EVENT and CROSS-WORKSPACE: a code only admits at its own event, for its own workspace', async () => {
    as(OWNER)
    expect(await scan(await code(R.bTeam, 2), EV_A)).toMatchObject({ status: 422, body: { error: 'WRONG_EVENT' } })
    expect(await scan(await code(R.cTeam, 2), EV_C)).toMatchObject({ status: 404, body: { error: 'TICKET_NOT_FOUND' } })
    as(GATE_A)
    expect(await scan(await code(R.bTeam, 2), EV_B)).toMatchObject({ status: 403, body: { error: 'EVENT_NOT_ASSIGNED' } })
    expect((await mem(R.bTeam, 2)).checkin).toEqual({ state: 'not_checked_in' })
    expect((await mem(R.cTeam, 2)).checkin).toEqual({ state: 'not_checked_in' })
  }, T)

  it('GATE permissions: a gate operator assigned to the event admits; a role without check-in is refused; signed-out is 401', async () => {
    as(GATE_A)
    expect((await scan(await code(R.race, 1))).body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect((await mem(R.race, 1)).checkin).toMatchObject({ by: GATE_A })
    as(FIN)
    expect((await scan(await code(R.race, 2))).status).toBe(403)
    as(null)
    expect((await scan(await code(R.race, 2))).status).toBe(401)
    expect((await mem(R.race, 2)).checkin).toEqual({ state: 'not_checked_in' })
  }, T)

  // ── Legacy group ────────────────────────────────────────────────────────────
  it('LEGACY GROUP members are "already admitted with the team": never re-admitted, their history never overwritten', async () => {
    as(OWNER)
    const before = await mem(R.novas, 2)
    const counterBefore = await attendance(EV_A)
    const res = await scan(await code(R.novas, 2))
    expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: true, member: { checkin: { state: 'legacy_group', at: '2026-10-04T06:30:00.000Z', by: 'old-gate-op' } } })
    expect(await mem(R.novas, 2)).toEqual(before)
    const leader = await scan((await reg(R.novas)).ticketCode as string)
    expect(leader.body).toMatchObject({ alreadyCheckedIn: true, member: { memberIndex: 1, checkin: { state: 'legacy_group' } } })
    expect(await hist(R.novas)).toHaveLength(0)
    expect(await reg(R.novas)).toMatchObject({ checkedIn: true, checkedInBy: 'old-gate-op' })
    expect(await reg(R.novas)).not.toHaveProperty('memberCheckin')
    expect(await attendance(EV_A)).toBe(counterBefore)
  }, T)

  // ── Compatibility ───────────────────────────────────────────────────────────
  it('INDIVIDUAL and UNMIGRATED team bookings keep the booking-level path exactly as before', async () => {
    as(OWNER)
    const s = await scan((await reg(R.solo)).ticketCode as string)
    expect(s.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect(s.body).not.toHaveProperty('member')
    expect(await reg(R.solo)).toMatchObject({ checkedIn: true, checkedInBy: OWNER })
    const o = await scan((await reg(R.owls)).ticketCode as string)
    expect(o.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect(o.body).not.toHaveProperty('member')
    expect(await reg(R.owls)).toMatchObject({ checkedIn: true })
  }, T)

  it('FLAG OFF: the booking-level path as today — the lead’s code admits the booking, member codes are unknown, members untouched', async () => {
    as(OWNER); h.flag = false
    expect((await scan(await code(R.flagOff, 2))).body).toMatchObject({ success: false, error: 'TICKET_NOT_FOUND' })
    const lead = await scan((await reg(R.flagOff)).ticketCode as string)
    expect(lead.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect(lead.body).not.toHaveProperty('member')
    expect(await reg(R.flagOff)).toMatchObject({ checkedIn: true })
    for (const k of [1, 2, 3]) expect((await mem(R.flagOff, k)).checkin).toEqual({ state: 'not_checked_in' })
    h.flag = true
  }, T)

  // ── Lookup (the gate's confirmation card) ───────────────────────────────────
  it('LOOKUP: a member code shows that member, their team position and the booking reference; other events find nothing', async () => {
    as(OWNER)
    const r = await lookup(EV_A, await code(R.comets, 2))
    expect(r.status).toBe(200)
    const row = (r.body.results as Json[])[0]
    expect(row).toMatchObject({ attendeeName: 'Comets 2', checkedIn: false, status: 'confirmed',
      member: { memberIndex: 2, teamSize: 3, teamName: 'Comets', bookingRef: (await reg(R.comets)).ticketCode } })
    expect((row.detail as Json).answers).toEqual([])     // never the lead's form answers on another member's card
    const lead = (await lookup(EV_A, (await reg(R.comets)).ticketCode as string)).body.results as Json[]
    expect(lead[0]).toMatchObject({ attendeeName: 'Comets Lead', checkedIn: true, member: { role: 'leader', memberIndex: 1 } })
    const legacy = (await lookup(EV_A, await code(R.novas, 3))).body.results as Json[]
    expect(legacy[0]).toMatchObject({ checkedIn: true, member: { checkin: { state: 'legacy_group' } } })
    expect((await lookup(EV_A, await code(R.bTeam, 1))).body.results).toEqual([])
    const solo = (await lookup(EV_A, (await reg(R.solo)).ticketCode as string)).body.results as Json[]
    expect(solo[0]).not.toHaveProperty('member')
  }, T)

  // ── Booking-level operations on a member-model team ─────────────────────────
  it('booking-level CHECK-IN (bulk / manual) and UNDO are refused for a member-model team; the refusal is a clear 409', async () => {
    as(OWNER)
    await expect(checkInRegistration(R.comets, OWNER, { byUid: OWNER, workspaceUid: OWNER })).rejects.toBeInstanceOf(MemberLevelCheckinError)
    expect(await reg(R.comets)).toMatchObject({ checkedIn: false })
    expect(await undo(R.rockets)).toMatchObject({ status: 409, body: { error: 'MEMBER_LEVEL_CHECKIN' } })
    expect(await reg(R.rockets)).toMatchObject({ checkedIn: true })
    // Even with the flag OFF, a booking whose members were individually admitted is never undone at booking level.
    h.flag = false
    expect(await undo(R.rockets)).toMatchObject({ status: 409, body: { error: 'MEMBER_LEVEL_CHECKIN' } })
    h.flag = true
    // An individual booking's undo is unchanged.
    expect((await undo(R.solo)).status).toBe(200)
    expect(await reg(R.solo)).toMatchObject({ checkedIn: false })
  }, T)
})
