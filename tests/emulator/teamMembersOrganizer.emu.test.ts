// Team Registration 2.0 · Phase 4 — organizer roster, member search and member detail, against REAL Firestore.
//
// Members are produced by the two real write paths: Phase 1 creation (createRegistration with the flag on) and
// the Phase 3 migration (legacy bookings, incl. a checked-in one → legacy_group). The routes under test are the
// real handlers; only WHO is calling (verifyCaller) and the flag are switched by the test. Own emulator project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-organizer'
const T = 180_000
const P = process.pid
const OWNER = `tor-owner-${P}`, OTHER = `tor-other-${P}`
const MGR_B = `tor-mgrb-${P}`          // manager assigned ONLY to event B
const LEAD  = `tor-lead-${P}`          // gate lead: no `registrations`
const EV_A = `tor-a-${P}`, EV_B = `tor-b-${P}`, EV_C = `tor-c-${P}`   // C belongs to OTHER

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
describeEmu('Team Registration 2.0 · Phase 4 — organizer roster, search and detail', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let createRegistration: typeof import('@/lib/firebase/firestore/registrations').createRegistration
  let listGET: (r: NextRequest, c: { params: Promise<{ eventId: string }> }) => Promise<Response>
  let detailGET: (r: NextRequest, c: { params: Promise<{ eventId: string; memberId: string }> }) => Promise<Response>
  let rosterGET: (r: NextRequest, c: { params: Promise<{ eventId: string; registrationId: string }> }) => Promise<Response>
  const ids: Record<string, string> = {}
  let n = 0

  const as = (uid: string | null) => { h.uid = uid }
  const call = async (res: Promise<Response>) => { const r = await res; return { status: r.status, body: await r.json().catch(() => null) as Json } }
  const list = (ev: string, qs: Record<string, string> = {}) =>
    call(listGET(new NextRequest(`http://x/api/organizer/events/${ev}/team-members?${new URLSearchParams(qs)}`), { params: Promise.resolve({ eventId: ev }) }))
  const detail = (ev: string, memberId: string) =>
    call(detailGET(new NextRequest(`http://x/api/organizer/events/${ev}/team-members/${memberId}`), { params: Promise.resolve({ eventId: ev, memberId }) }))
  const roster = (ev: string, registrationId: string) =>
    call(rosterGET(new NextRequest(`http://x/api/organizer/events/${ev}/team-rosters/${registrationId}`), { params: Promise.resolve({ eventId: ev, registrationId }) }))
  const names = (b: Json) => (b.members as Json[]).map(m => m.name as string)

  async function phase1Team(ev: string, owner: string, lead: { name: string; email?: string; phone?: string }, team: { name: string; members: { name: string; email?: string; phone?: string }[] }) {
    const r = await createRegistration({
      eventSlug: ev, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: ev, organizerUid: owner,
      attendee: { name: lead.name, email: lead.email ?? `lead${++n}.${P}@test.dev`, ...(lead.phone ? { phone: lead.phone } : {}) },
      approvalMode: 'auto', team: { ...team, size: team.members.length + 1 },
    })
    return r.registrationId
  }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ createRegistration } = await import('@/lib/firebase/firestore/registrations'))
    ;({ GET: listGET } = await import('@/app/api/organizer/events/[eventId]/team-members/route'))
    ;({ GET: detailGET } = await import('@/app/api/organizer/events/[eventId]/team-members/[memberId]/route'))
    ;({ GET: rosterGET } = await import('@/app/api/organizer/events/[eventId]/team-rosters/[registrationId]/route'))
    const { migrateEventTeamMembers } = await import('@/lib/registrations/teamMembersMigration')

    const passes = [{ id: 'p-team', name: 'Team pass', price: 0, unlimited: true, status: 'active' }]
    for (const [ev, owner] of [[EV_A, OWNER], [EV_B, OWNER], [EV_C, OTHER]] as const) {
      const shape = { eventDetails: { seo: { urlSlug: ev }, info: { name: ev } }, registrationForm: { registrationRules: {} }, pricing: { passes } }
      await db.doc(`users/${owner}/eventDrafts/${ev}`).set({ status: 'published', ...shape })
      await db.doc(`events/${ev}`).set({ uid: owner, draftId: ev, lifecycleStatus: 'published', ...shape })
    }
    const member = (uid: string, role: string, perms: string[], eventIds: string[]) => db.doc(`teamMembers/tor-${uid}`).set({
      organizerUid: OWNER, memberUid: uid, email: `${uid}@x.test`, role, permissions: perms, eventIds, status: 'active',
      invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
    })
    await member(MGR_B, 'manager', ['events', 'registrations', 'checkin', 'walkin', 'participants'], [EV_B])
    await member(LEAD, 'checkin_lead', ['checkin', 'walkin'], [])
    await db.doc(`staffAccounts/tor-gate-${P}`).set({ displayName: 'Gate Meera', organizerUid: OWNER, status: 'active' })

    h.flag = true
    // Event A — Phase 1 members.
    ids.rockets = await phase1Team(EV_A, OWNER, { name: 'Asha Kumar', email: `Asha.${P}@Example.TEST`, phone: '+91 98765 43210' },
      { name: 'Rockets', members: [{ name: 'José Ortega', phone: '(987) 650-0001' }, { name: 'Bala R' }] })
    ids.big = await phase1Team(EV_A, OWNER, { name: 'Zed Captain' }, { name: 'Big Squad', members: Array.from({ length: 29 }, (_, i) => ({ name: `Zz Runner ${String(i + 2).padStart(2, '0')}` })) })
    ids.cancelled = await phase1Team(EV_A, OWNER, { name: 'Carl Cancelled' }, { name: 'Gone Team', members: [{ name: 'Cara Gone' }] })
    await db.doc(`registrations/${ids.cancelled}`).update({ status: 'cancelled' })
    ids.pending = await phase1Team(EV_A, OWNER, { name: 'Pia Pending' }, { name: 'Waiting Team', members: [{ name: 'Pat Waiting' }] })
    await db.doc(`registrations/${ids.pending}`).update({ status: 'pending' })
    ids.refunded = await phase1Team(EV_A, OWNER, { name: 'Rhea Refunded' }, { name: 'Refund Team', members: [{ name: 'Ravi Refund' }] })
    await db.doc(`registrations/${ids.refunded}`).update({ paymentStatus: 'refunded' })
    ids.broken = await phase1Team(EV_A, OWNER, { name: 'Moe Missing' }, { name: 'Holes', members: [{ name: 'Hal Hole' }, { name: 'Hana Hole' }] })
    await db.doc(`registrationMembers/${ids.broken}_m2`).delete()
    // Event A — legacy bookings: one checked in (→ legacy_group via the REAL migration), one left unmigrated.
    const legacy = async (id: string, team: string, over: Json) => {
      await db.doc(`registrations/${id}`).set({ organizerUid: OWNER, eventSlug: EV_A, passId: 'p-team', passName: 'Team pass', status: 'confirmed', paymentStatus: 'not_required',
        attendee: { name: `${team} Lead`, email: `${id}@legacy.test` }, ticketCode: `RD-TOR${String(P).slice(-3)}${id.slice(-2)}`, registrationType: 'team',
        team: { name: team, members: [{ name: `${team} Two` }], size: 2 }, checkedIn: false, registeredAt: new Date(), ...over })
    }
    ids.comets = `${EV_A}-comets`
    await legacy(ids.comets, 'Comets', { checkedIn: true, checkedInAt: Timestamp.fromMillis(Date.UTC(2026, 9, 4, 6, 30)), checkedInBy: `tor-gate-${P}`, checkedInSource: 'qr' })
    await migrateEventTeamMembers({ eventSlug: EV_A, execute: true })
    ids.unmigrated = `${EV_A}-unmig`
    await legacy(ids.unmigrated, 'Not Yet', {})
    ids.individual = `${EV_A}-solo`
    await db.doc(`registrations/${ids.individual}`).set({ organizerUid: OWNER, eventSlug: EV_A, status: 'confirmed', ticketCode: 'RD-TORSOLO', attendee: { name: 'Asha Solo' } })
    // Event B (same owner) and C (other workspace): people with the SAME names, to prove isolation.
    ids.bTeam = await phase1Team(EV_B, OWNER, { name: 'Asha Kumar', email: `asha.b.${P}@example.test` }, { name: 'Rockets', members: [{ name: 'Bala R' }] })
    ids.cTeam = await phase1Team(EV_C, OTHER, { name: 'Asha Kumar' }, { name: 'Rockets', members: [{ name: 'Bala R' }] })
  }, T)
  afterAll(() => { vi.unstubAllEnvs(); h.flag = true })

  // ── Flag ────────────────────────────────────────────────────────────────────
  it('FLAG OFF · every member endpoint answers 404 TEAM_MEMBERS_DISABLED (the feature does not exist)', async () => {
    as(OWNER); h.flag = false
    for (const r of [await list(EV_A), await roster(EV_A, ids.rockets), await detail(EV_A, `${ids.rockets}_m1`)]) {
      expect(r).toMatchObject({ status: 404, body: { error: 'TEAM_MEMBERS_DISABLED' } })
    }
    h.flag = true
  }, T)

  // ── Roster ──────────────────────────────────────────────────────────────────
  it('ROSTER · team, booking reference, size vs count, leader first, contacts, own ticket codes, live status', async () => {
    as(OWNER)
    const r = await roster(EV_A, ids.rockets)
    expect(r.status).toBe(200)
    const reg = (await db.doc(`registrations/${ids.rockets}`).get()).data()!
    expect(r.body).toMatchObject({ state: 'ok', registration: { id: ids.rockets, ticketCode: reg.ticketCode, status: 'confirmed', teamName: 'Rockets', teamSize: 3, headcount: 3 }, missingMemberIds: [] })
    const ms = r.body.members as Json[]
    expect(ms.map(m => [m.memberIndex, m.role, m.name])).toEqual([[1, 'leader', 'Asha Kumar'], [2, 'member', 'José Ortega'], [3, 'member', 'Bala R']])
    expect(ms[0]).toMatchObject({ email: `asha.${P}@example.test`, phone: '919876543210', ticketCode: reg.ticketCode, effectiveStatus: 'active', checkin: { state: 'not_checked_in' } })
    expect(ms[1]).toMatchObject({ email: null, phone: '9876500001' })
    expect(new Set(ms.map(m => m.ticketCode)).size).toBe(3)
    // No financial fields anywhere in the payload.
    expect(JSON.stringify(r.body)).not.toMatch(/amount|paymentId|paise|refundAmount|razorpay/i)
  }, T)

  it('LEGACY GROUP · shown distinctly: admitted with the team (booking time, resolved operator name), never individually', async () => {
    as(OWNER)
    const r = await roster(EV_A, ids.comets)
    for (const m of r.body.members as Json[]) {
      expect(m.checkin).toEqual({ state: 'legacy_group', admittedAt: '2026-10-04T06:30:00.000Z', admittedBy: `tor-gate-${P}`, admittedByName: 'Gate Meera', source: 'qr' })
      expect(m.migrated).toBe(true)
    }
  }, T)

  it('UNMIGRATED team and INDIVIDUAL bookings keep their current screen (not_member_model); MISSING member docs are reported', async () => {
    as(OWNER)
    expect((await roster(EV_A, ids.unmigrated)).body).toEqual({ state: 'not_member_model', registration: { id: ids.unmigrated, registrationType: 'team' } })
    expect((await roster(EV_A, ids.individual)).body).toEqual({ state: 'not_member_model', registration: { id: ids.individual, registrationType: null } })
    const b = (await roster(EV_A, ids.broken)).body
    expect(b).toMatchObject({ state: 'ok', missingMemberIds: [`${ids.broken}_m2`] })
    expect(names(b)).toEqual(['Moe Missing', 'Hana Hole'])
    // Individual / unmigrated people never appear among members.
    expect(names((await list(EV_A, { field: 'name', q: 'asha', inactive: '1' })).body)).toEqual(['Asha Kumar'])
    expect(names((await list(EV_A, { field: 'team', q: 'not yet', inactive: '1' })).body)).toEqual([])
  }, T)

  // ── Search ──────────────────────────────────────────────────────────────────
  it('SEARCH · by name prefix (case- and accent-insensitive), email, normalised phone, ticket code, team name and booking id', async () => {
    as(OWNER)
    expect(names((await list(EV_A, { field: 'name', q: 'jose' })).body)).toEqual(['José Ortega'])
    expect(names((await list(EV_A, { field: 'name', q: 'ASHA K' })).body)).toEqual(['Asha Kumar'])
    expect(names((await list(EV_A, { field: 'email', q: ` ASHA.${P}@example.test ` })).body)).toEqual(['Asha Kumar'])
    expect(names((await list(EV_A, { field: 'phone', q: '+91-98765-43210' })).body)).toEqual(['Asha Kumar'])
    const roster1 = (await roster(EV_A, ids.rockets)).body.members as Json[]
    expect(names((await list(EV_A, { field: 'ticket', q: String(roster1[2].ticketCode).toLowerCase() })).body)).toEqual(['Bala R'])
    expect(names((await list(EV_A, { field: 'ticket', q: String(roster1[0].ticketCode) })).body)).toEqual(['Asha Kumar'])   // booking code → leader
    expect(names((await list(EV_A, { field: 'team', q: 'rock' })).body).sort()).toEqual(['Asha Kumar', 'Bala R', 'José Ortega'])
    expect(names((await list(EV_A, { field: 'registration', q: ids.rockets })).body)).toEqual(['Asha Kumar', 'José Ortega', 'Bala R'])
    expect((await list(EV_A, { field: 'name', q: 'nobody-like-this' })).body.members).toEqual([])
    expect((await list(EV_A, { field: 'bogus', q: 'x' })).status).toBe(400)
  }, T)

  it('PAGINATION · a large roster is read page by page with no duplicates and no gaps', async () => {
    as(OWNER)
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const r = await list(EV_A, { field: 'team', q: 'big squad', limit: '7', ...(cursor ? { cursor } : {}) })
      expect(r.status).toBe(200)
      const page = r.body.members as Json[]
      expect(page.length).toBeLessThanOrEqual(7)
      seen.push(...page.map(m => m.memberId as string))
      cursor = (r.body.nextCursor as string | null) ?? undefined
      pages++
    } while (cursor && pages < 20)
    expect(pages).toBe(5)
    expect(seen).toHaveLength(30)
    expect(new Set(seen).size).toBe(30)
    // A tampered cursor is ignored (first page), never an error or a different event's data.
    const bad = await list(EV_A, { field: 'team', q: 'big squad', limit: '7', cursor: 'not-a-cursor' })
    expect(bad.status).toBe(200)
    expect((bad.body.members as Json[])).toHaveLength(7)
  }, T)

  it('PARENT STATUS · cancelled, pending and refunded bookings are not active participants (hidden by default, labelled when shown)', async () => {
    as(OWNER)
    const live = names((await list(EV_A, { field: 'name', q: 'c' })).body)
    expect(live).not.toContain('Carl Cancelled')
    expect(names((await list(EV_A, { field: 'name', q: 'p' })).body)).not.toContain('Pia Pending')
    expect(names((await list(EV_A, { field: 'name', q: 'r' })).body)).not.toContain('Rhea Refunded')
    const all = (await list(EV_A, { field: 'team', q: '', inactive: '1', limit: '50' })).body.members as Json[]
    const status = (n2: string) => all.find(m => m.name === n2)?.effectiveStatus
    expect(status('Carl Cancelled')).toBe('booking_cancelled')
    expect(status('Pia Pending')).toBe('booking_pending')
    expect(status('Rhea Refunded')).toBe('booking_refunded')
    expect(status('Asha Kumar')).toBe('active')
    expect((await roster(EV_A, ids.cancelled)).body.members).toEqual(expect.arrayContaining([expect.objectContaining({ effectiveStatus: 'booking_cancelled' })]))
  }, T)

  // ── Detail ──────────────────────────────────────────────────────────────────
  it('DETAIL · identity, team, booking reference and status, ticket, member + effective status, check-in — no money', async () => {
    as(OWNER)
    const r = await detail(EV_A, `${ids.rockets}_m2`)
    expect(r.status).toBe(200)
    expect(r.body.member).toMatchObject({ memberId: `${ids.rockets}_m2`, name: 'José Ortega', teamName: 'Rockets', memberStatus: 'active', effectiveStatus: 'active',
      registration: { id: ids.rockets, status: 'confirmed' }, checkin: { state: 'not_checked_in' } })
    expect(JSON.stringify(r.body)).not.toMatch(/amount|paymentId|paise|refund/i)
    expect((await detail(EV_A, `${ids.comets}_m2`)).body.member).toMatchObject({ checkin: { state: 'legacy_group', admittedByName: 'Gate Meera' } })
  }, T)

  // ── Authorization ───────────────────────────────────────────────────────────
  it('CROSS-EVENT · event A never yields event B’s members, by search, detail or roster', async () => {
    as(OWNER)
    expect(names((await list(EV_A, { field: 'email', q: `asha.b.${P}@example.test` })).body)).toEqual([])
    expect((await detail(EV_A, `${ids.bTeam}_m1`)).status).toBe(404)
    expect((await roster(EV_A, ids.bTeam)).status).toBe(404)
    expect(names((await list(EV_B, { field: 'name', q: 'asha' })).body)).toEqual(['Asha Kumar'])   // B itself works
    const bCode = (await db.doc(`registrations/${ids.bTeam}`).get()).data()!.ticketCode
    expect((await list(EV_A, { field: 'ticket', q: bCode })).body.members).toEqual([])
  }, T)

  it('CROSS-ORGANIZER · another workspace’s event and members are unreachable either way', async () => {
    as(OWNER)
    expect((await list(EV_C)).status).toBe(404)
    expect((await detail(EV_A, `${ids.cTeam}_m1`)).status).toBe(404)
    expect((await roster(EV_A, ids.cTeam)).status).toBe(404)
    as(OTHER)
    expect((await list(EV_A)).status).toBe(404)
    expect((await roster(EV_A, ids.rockets)).status).toBe(404)
    expect(names((await list(EV_C, { field: 'name', q: 'asha' })).body)).toEqual(['Asha Kumar'])   // their own works
  }, T)

  it('PERMISSION and SCOPE · the platform rule applies: a gate lead (no registrations) is refused; signed-out is 401', async () => {
    // The workspace's own rule (lib/team/types isEventInScope): event assignment narrows GATE roles only — a
    // manager is workspace-wide and already reaches every event of the workspace through the organizer screens.
    // The member APIs follow that rule rather than inventing a stricter one; the DATA of each event is still
    // isolated (CROSS-EVENT test above): an event-A request never returns an event-B member.
    as(MGR_B)
    expect((await list(EV_B, { field: 'name', q: 'bala' })).status).toBe(200)
    expect(names((await list(EV_A, { field: 'email', q: `asha.b.${P}@example.test` })).body)).toEqual([])
    as(LEAD)
    expect((await list(EV_A)).status).toBe(403)
    expect((await roster(EV_A, ids.rockets)).status).toBe(403)
    as(null)
    expect((await list(EV_A)).status).toBe(401)
  }, T)
})
