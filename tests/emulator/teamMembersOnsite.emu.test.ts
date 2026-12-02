// Team Registration 2.0 · Phase 8 — ON-SITE TEAM registration and individual ID CARDS, on REAL Firestore (emulator).
//
// Real: POST/GET /api/checkin/walkin (createRegistration's transaction, payment rule, audit, history, idempotency),
// the Phase 5 scan route, the print job routes (create → items → per-card download → sheets), the badge-billing
// claim. Switched by the test: WHO is calling (verifyCaller) and the teamMembersV2 flag. Own emulator project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-onsite'
const T = 240_000
const P = process.pid
const OWNER = `tos-owner-${P}`, OTHER = `tos-other-${P}`
const LEAD = `tos-lead-${P}`       // checkin_lead: checkin + walkin
const STAFF = `tos-staff-${P}`     // checkin_staff: checkin only
const MGR = `tos-mgr-${P}`         // manager: registrations + walkin
const EV = `tos-ev-${P}`, EVI = `tos-indiv-${P}`, EVB = `tos-other-ev-${P}`

const h = vi.hoisted(() => ({ uid: null as string | null, flag: true, deferred: [] as Array<() => unknown> }))
vi.mock('@/lib/team/access', async orig => {
  const actual = await orig<typeof import('@/lib/team/access')>()
  return { ...actual, verifyCaller: async () => (h.uid ? { uid: h.uid, email: null } : null) }
})
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...(await real.getFeatureFlags()), teamMembersV2: h.flag }) }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.deferred.push(fn) } }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifyPrintJobComplete: async () => {} }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {}, crmRecordCertificate: () => {} }))

type Json = Record<string, unknown>
describeEmu('Team Registration 2.0 · Phase 8 — on-site teams and individual ID cards', () => {
  let db: import('firebase-admin/firestore').Firestore
  let walkinPOST: (r: NextRequest) => Promise<Response>
  let walkinGET: (r: NextRequest) => Promise<Response>
  let scanPOST: (r: NextRequest) => Promise<Response>
  let gen: typeof import('@/lib/printAssets/generationJob')
  const routes: Record<string, Json> = {}
  let templateId = ''
  let n = 0

  const as = (uid: string | null) => { h.uid = uid }
  const call = async (handler: (r: NextRequest) => Promise<Response>, url: string, method = 'GET', body?: unknown) => {
    const r = await handler(new NextRequest(`http://x${url}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
    const ct = r.headers.get('content-type') ?? ''
    return { status: r.status, body: ct.includes('json') ? await r.json() as Json : null, ct }
  }
  const key = () => `tos${P}k${++n}xxxxxxx`
  const roster = (count: number, prefix = 'M') => Array.from({ length: count }, (_, i) => ({ name: `${prefix} ${i + 2}` }))
  const walkin = (body: Json) => call(walkinPOST, '/api/checkin/walkin', 'POST', {
    slug: EV, passId: 'p-free', name: 'Asha Lead', email: `asha.${P}.${++n}@test.dev`, paymentMode: 'free', idempotencyKey: key(), ...body,
  })
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Json
  const mem = async (id: string, k: number) => (await db.doc(`registrationMembers/${id}_m${k}`).get()).data() as Json
  const hist = async (id: string) => (await db.collection(`registrations/${id}/checkinHistory`).get()).docs.map(d => d.data() as Json)
  const counter = async (slug = EV) => ((await db.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json
  const drain = async () => { while (h.deferred.length) { const fn = h.deferred.shift()!; await fn() } }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: walkinPOST, GET: walkinGET } = await import('@/app/api/checkin/walkin/route'))
    ;({ POST: scanPOST } = await import('@/app/api/checkin/scan/route'))
    gen = await import('@/lib/printAssets/generationJob')
    const { permissionsForRole } = await import('@/lib/team/types')
    const { createPrintTemplate, savePrintDesign } = await import('@/lib/printAssets/firestore')
    const { PRINT_COLLECTIONS } = await import('@/lib/printAssets/collections')

    const passes = [
      { id: 'p-free', name: 'Relay team', price: 0, unlimited: true, status: 'active' },
      { id: 'p-paid', name: 'Relay paid', price: 500, unlimited: true, status: 'active' },
    ]
    const events: Array<[string, string, Json]> = [
      [EV, OWNER, { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 4, teamNameRequired: true } }],
      [EVI, OWNER, {}],                                     // individual-only event
      [EVB, OTHER, { registrationMode: 'both' }],
    ]
    for (const [ev, owner, rules] of events) {
      const shape = { eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } }, registrationForm: { registrationRules: rules }, pricing: { passes } }
      await db.doc(`users/${owner}/eventDrafts/${ev}`).set({ status: 'published', ...shape })
      await db.doc(`events/${ev}`).set({ uid: owner, draftId: ev, slug: ev, lifecycleStatus: 'published', ...shape })
      await db.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false })
    }
    for (const uid of [OWNER, OTHER]) await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    for (const [uid, role] of [[LEAD, 'checkin_lead'], [STAFF, 'checkin_staff'], [MGR, 'manager']] as const) {
      await db.doc(`teamMembers/tos-${uid}`).set({ organizerUid: OWNER, memberUid: uid, email: `${uid}@x.test`, role, permissions: permissionsForRole(role),
        eventIds: [], status: 'active', invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), inviteToken: null })
    }
    const badge = PRINT_COLLECTIONS.flatMap(c => c.templates).find(t => t.name === 'Runner Badge')!
    const t = await createPrintTemplate(OWNER, OWNER, { eventId: EV, name: 'Team ID card', assetType: 'ID_CARD', canvas: badge.canvas })
    await savePrintDesign(t.id, badge.design, { actorUid: OWNER })
    templateId = t.id
    const base = '@/app/api/organizer'
    routes.create = await import(`${base}/print-jobs/route`)
    routes.items  = await import(`${base}/print-jobs/[jobId]/items/route`)
    routes.itemDl = await import(`${base}/print-jobs/[jobId]/items/[registrationId]/download/route`)
    routes.sheets = await import(`${base}/print-jobs/[jobId]/sheets/route`)
  }, T)
  afterAll(() => { vi.unstubAllEnvs(); h.flag = true })

  // ── On-site team registration ──────────────────────────────────────────────
  it('GET · the desk is told on-site teams are available, with the event’s own team rules (flag on, team event)', async () => {
    as(LEAD)
    const r = await call(walkinGET, `/api/checkin/walkin?slug=${EV}`)
    expect(r.body).toMatchObject({ teamWalkin: { enabled: true, mode: 'both', min: 2, max: 4, teamNameRequired: true } })
    expect((await call(walkinGET, `/api/checkin/walkin?slug=${EVI}`)).body).toMatchObject({ teamWalkin: { enabled: false } })
    h.flag = false
    expect((await call(walkinGET, `/api/checkin/walkin?slug=${EV}`)).body).toMatchObject({ teamWalkin: { enabled: false } })
    h.flag = true
  }, T)

  it('SUCCESS · a whole team present: the booking + m1..mN, own codes and claims, everyone admitted per member, the booking once', async () => {
    as(LEAD)
    const before = Number((await counter()).checkedInCount ?? 0)
    const r = await walkin({ team: { name: 'Rockets', members: roster(2) } })
    expect(r.status).toBe(201)
    const id = r.body!.registrationId as string
    const b = await reg(id)
    expect(b).toMatchObject({ registrationSource: 'walkin', registrationType: 'team', memberModel: 'v2', headcount: 3, status: 'confirmed', paymentStatus: 'not_required',
      checkedIn: true, checkedInSource: 'members', checkedInBy: LEAD, memberCheckin: { admitted: 3, total: 3, complete: true } })
    expect(b.memberIds).toEqual([`${id}_m1`, `${id}_m2`, `${id}_m3`])
    const m1 = await mem(id, 1), m2 = await mem(id, 2)
    expect(m1).toMatchObject({ role: 'leader', ticketCode: b.ticketCode, name: 'Asha Lead', checkin: { state: 'checked_in', by: LEAD, source: 'walkin' } })
    expect(m2).toMatchObject({ role: 'member', memberIndex: 2, teamSize: 3, name: 'M 2', checkin: { state: 'checked_in' } })
    expect(m2.ticketCode).not.toBe(b.ticketCode)
    expect((await db.doc(`ticketCodeClaims/${m2.ticketCode}`).get()).data()).toMatchObject({ registrationId: id, memberId: `${id}_m2` })
    expect((await db.doc(`ticketCodeClaims/${b.ticketCode}`).get()).data()).toMatchObject({ registrationId: id, memberId: `${id}_m1` })
    const hs = await hist(id)
    expect(hs).toHaveLength(3)
    expect(hs.every(e => e.scope === 'member' && e.method === 'walkin' && e.operatorUid === LEAD)).toBe(true)
    expect(Number((await counter()).checkedInCount ?? 0)).toBe(before + 1)          // the booking counted ONCE
    expect((r.body!.members as Json[]).map(m => [m.memberIndex, m.checkedIn])).toEqual([[1, true], [2, true], [3, true]])
    expect(JSON.stringify(r.body)).not.toMatch(/@test\.dev/)                        // contacts never echoed back
    const audit = (await db.collection(`registrations/${id}/auditLog`).get()).docs.map(d => d.data())
    expect(audit[0]).toMatchObject({ action: 'walkin_created', details: { teamName: 'Rockets', teamSize: 3, membersPresent: 3 } })
  }, T)

  it('PARTIAL · only the members present are admitted; the booking is not checked in; the rest scan their own QR later', async () => {
    as(LEAD)
    const before = Number((await counter()).checkedInCount ?? 0)
    const r = await walkin({ team: { name: 'Comets', members: roster(3) }, presentMembers: [1, 3] })
    const id = r.body!.registrationId as string
    expect(await reg(id)).toMatchObject({ checkedIn: false, memberCheckin: { admitted: 2, total: 4, complete: false } })
    expect((await mem(id, 2)).checkin).toEqual({ state: 'not_checked_in' })
    expect((await mem(id, 3)).checkin).toMatchObject({ state: 'checked_in' })
    expect(Number((await counter()).checkedInCount ?? 0)).toBe(before)
    // Member 2 arrives: their OWN code admits them only (Phase 5); member 4 still out.
    const scan = await call(scanPOST, '/api/checkin/scan', 'POST', { ticketCode: (await mem(id, 2)).ticketCode, source: 'qr', eventSlug: EV })
    expect(scan.body).toMatchObject({ success: true, alreadyCheckedIn: false, member: { memberIndex: 2 } })
    expect((await mem(id, 4)).checkin).toEqual({ state: 'not_checked_in' })
    expect(await reg(id)).toMatchObject({ checkedIn: false, memberCheckin: { admitted: 3 } })
  }, T)

  it('VALIDATION · member data, team-size bounds, team name, present list, an individual-only event — refused before any write', async () => {
    as(LEAD)
    const count = async () => (await db.collection('registrations').where('eventSlug', '==', EV).get()).size
    const before = await count()
    expect(await walkin({ team: { name: 'X', members: [{ name: '' }] } })).toMatchObject({ status: 400, body: { reason: 'TEAM_MEMBER_INVALID' } })
    expect(await walkin({ team: { name: 'X', members: [{ name: 'Ok', email: 'not-an-email' }] } })).toMatchObject({ status: 400, body: { reason: 'TEAM_MEMBER_INVALID' } })
    expect(await walkin({ team: { name: 'X', members: [] } })).toMatchObject({ status: 400, body: { reason: 'TEAM_SIZE' } })          // 1 < min 2
    expect(await walkin({ team: { name: 'X', members: roster(4) } })).toMatchObject({ status: 400, body: { reason: 'TEAM_SIZE' } })    // 5 > max 4
    expect(await walkin({ team: { name: '', members: roster(1) } })).toMatchObject({ status: 400, body: { reason: 'TEAM_NAME_REQUIRED' } })
    expect(await walkin({ team: { name: 'X', members: roster(1) }, presentMembers: [3] })).toMatchObject({ status: 400, body: { reason: 'TEAM_PRESENT_INVALID' } })
    expect(await walkin({ team: { name: 'X', members: roster(1) }, presentMembers: [1, 1] })).toMatchObject({ status: 400, body: { reason: 'TEAM_PRESENT_INVALID' } })
    expect(await walkin({ slug: EVI, team: { name: 'X', members: roster(1) } })).toMatchObject({ status: 400, body: { reason: 'TEAM_NOT_ALLOWED' } })
    // Boundaries accepted: exactly min (2) and exactly max (4).
    expect((await walkin({ team: { name: 'Min', members: roster(1) } })).status).toBe(201)
    expect((await walkin({ team: { name: 'Max', members: roster(3) } })).status).toBe(201)
    expect(await count()).toBe(before + 2)
  }, T)

  it('AUTHORIZATION · no walkin permission, another workspace, signed out, an unassigned event — refused', async () => {
    as(STAFF); expect((await walkin({ team: { name: 'X', members: roster(1) } })).status).toBe(403)
    as(OTHER); expect((await walkin({ team: { name: 'X', members: roster(1) } })).status).toBe(404)
    as(null);  expect((await walkin({ team: { name: 'X', members: roster(1) } })).status).toBe(401)
    as(LEAD);  expect((await walkin({ slug: EVB, team: { name: 'X', members: roster(1) } })).status).toBe(404)
  }, T)

  // Phase 9 — a team is priced per participant (pass price × team size, flag on); one booking, one payment.
  it('PAYMENT · a paid pass: cash recorded at the team total (one booking, one payment); complimentary needs the authority AND a reason', async () => {
    as(LEAD)
    const cash = await walkin({ passId: 'p-paid', paymentMode: 'cash', referenceNumber: 'R-1', team: { name: 'Payers', members: roster(2) } })
    expect(cash.status).toBe(201)
    expect(await reg(cash.body!.registrationId as string)).toMatchObject({ paymentStatus: 'paid', amount: 150000, paymentMethod: 'cash', headcount: 3, teamPricing: { unitPaise: 50000, quantity: 3, subtotalPaise: 150000 } })
    expect(await walkin({ passId: 'p-paid', paymentMode: 'free', team: { name: 'F', members: roster(1) } })).toMatchObject({ status: 400, body: { reason: 'PAYMENT_MODE_NOT_ALLOWED' } })
    expect(await walkin({ passId: 'p-paid', paymentMode: 'complimentary', reason: 'Volunteers', team: { name: 'C', members: roster(1) } }))
      .toMatchObject({ status: 403, body: { reason: 'COMPLIMENTARY_NOT_PERMITTED' } })
    as(MGR)
    expect(await walkin({ passId: 'p-paid', paymentMode: 'complimentary', team: { name: 'C', members: roster(1) } })).toMatchObject({ status: 400, body: { reason: 'REASON_REQUIRED' } })
    const comp = await walkin({ passId: 'p-paid', paymentMode: 'complimentary', reason: 'Volunteer crew', team: { name: 'Crew', members: roster(1) } })
    expect(comp.status).toBe(201)
    expect(await reg(comp.body!.registrationId as string)).toMatchObject({ paymentMethod: 'complimentary', amount: 0, complimentary: { reason: 'Volunteer crew', grantedBy: MGR } })
  }, T)

  it('IDEMPOTENCY · a retry returns the same booking and members; a changed roster is refused; concurrent duplicates create one', async () => {
    as(LEAD)
    const k = key(), email = `retry.${P}@test.dev`
    const body = { idempotencyKey: k, email, team: { name: 'Retry', members: roster(2) } }
    const a = await walkin(body)
    const b = await walkin(body)
    expect(b).toMatchObject({ status: 200, body: { idempotentReplay: true, registrationId: a.body!.registrationId } })
    expect((b.body!.members as Json[])).toHaveLength(3)
    expect(await walkin({ ...body, team: { name: 'Retry', members: roster(3) } })).toMatchObject({ status: 409, body: { reason: 'ROSTER_CHANGED' } })
    expect(await walkin({ idempotencyKey: k, email })).toMatchObject({ status: 409, body: { reason: 'ROSTER_CHANGED' } })   // team → individual
    expect((await db.collection('registrationMembers').where('registrationId', '==', a.body!.registrationId).get()).size).toBe(3)
    const k2 = key(), body2 = { idempotencyKey: k2, email: `race.${P}@test.dev`, team: { name: 'Race', members: roster(1) } }
    const [x, y] = await Promise.all([walkin(body2), walkin(body2)])
    expect(x.body!.registrationId).toBe(y.body!.registrationId)
    expect((await db.collection('registrations').where('attendee.email', '==', `race.${P}@test.dev`).get()).size).toBe(1)
  }, T)

  it('COMPATIBILITY · an individual walk-in is exactly as before (checked in at booking level, no members), with the flag on and off', async () => {
    as(LEAD)
    for (const flag of [true, false]) {
      h.flag = flag
      const r = await walkin({})
      expect(r.status).toBe(201)
      expect(r.body).not.toHaveProperty('members')
      const b = await reg(r.body!.registrationId as string)
      expect(b).toMatchObject({ checkedIn: true, checkedInSource: 'walkin', registrationSource: 'walkin' })
      expect(b).not.toHaveProperty('memberModel')
      expect(b).not.toHaveProperty('registrationType')
    }
    h.flag = true
  }, T)

  it('FLAG OFF · an on-site team is refused clearly — never created as a team without members', async () => {
    as(LEAD); h.flag = false
    const before = (await db.collection('registrations').where('eventSlug', '==', EV).get()).size
    expect(await walkin({ team: { name: 'Off', members: roster(1) } })).toMatchObject({ status: 400, body: { reason: 'TEAM_WALKIN_DISABLED' } })
    expect((await db.collection('registrations').where('eventSlug', '==', EV).get()).size).toBe(before)
    h.flag = true
  }, T)

  // ── ID cards ───────────────────────────────────────────────────────────────
  it('ID CARDS · a team booking prints ONE card per member, each with that member’s own code; the team set downloads as one PDF', async () => {
    as(LEAD)
    const r = await walkin({ team: { name: 'Printers', members: roster(2) } })
    const id = r.body!.registrationId as string
    as(OWNER)
    const created = await call((routes.create as { POST: (r: NextRequest) => Promise<Response> }).POST, '/api/organizer/print-jobs', 'POST',
      { templateId, filters: { registrationIds: [id] } })
    expect(created.status).toBe(201)
    const jobId = (created.body!.jobId ?? (created.body!.job as Json)?.jobId) as string
    await drain()
    await gen.processPrintGenerationChunk(jobId)
    const views = await gen.listPrintJobItemViews(jobId)
    expect(views.map(v => [v.registrationId, v.name, v.ticketCode, v.ready])).toEqual([
      [`${id}__${id}_m1`, 'Asha Lead', (await mem(id, 1)).ticketCode, true],
      [`${id}__${id}_m2`, 'M 2', (await mem(id, 2)).ticketCode, true],
      [`${id}__${id}_m3`, 'M 3', (await mem(id, 3)).ticketCode, true],
    ])
    expect(new Set(views.map(v => v.ticketCode)).size).toBe(3)
    // Each card renders individually.
    const dl = routes.itemDl as { GET: (r: NextRequest, c: { params: Promise<{ jobId: string; registrationId: string }> }) => Promise<Response> }
    for (const v of views) {
      const res = await dl.GET(new NextRequest(`http://x/api/organizer/print-jobs/${jobId}/items/${encodeURIComponent(v.registrationId)}/download`), { params: Promise.resolve({ jobId, registrationId: v.registrationId }) })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/pdf')
      expect(res.headers.get('content-disposition')).toContain(v.ticketCode)
    }
    // The complete team set.
    const sheets = await gen.renderPrintSheets((await gen.getPrintGenerationJob(jobId))!, { spec: (await import('@/lib/printAssets/sheet/layout')).DEFAULT_SHEET_SPEC })
    expect(sheets).toMatchObject({ ok: true, cards: 3 })
    // The card's QR value is the MEMBER's (the gate admits that member only — Phase 5).
    const fields = gen.cardFieldsForSubject(EV, { registrationId: id, reg: await reg(id) as never, member: await mem(id, 2) as never })
    expect(fields).toMatchObject({ name: 'M 2', ticketCode: (await mem(id, 2)).ticketCode, qrValue: (await mem(id, 2)).qrValue, memberPosition: 'Member 2 of 3', teamName: 'Printers', email: '', company: '' })
  }, T)

  it('ID CARDS · a refunded or cancelled booking gets no card; a card of another booking / workspace cannot be fetched', async () => {
    as(LEAD)
    const r = await walkin({ team: { name: 'Voided', members: roster(1) } })
    const id = r.body!.registrationId as string
    as(OWNER)
    const job = await gen.createPrintGenerationJob({ templateId, eventId: EV, eventSlug: EV, assetType: 'ID_CARD', filters: { registrationIds: [id] }, organizerUid: OWNER, createdBy: OWNER })
    const jobId = (job as { jobId: string }).jobId
    await gen.processPrintGenerationChunk(jobId)
    expect((await gen.renderPrintCard((await gen.getPrintGenerationJob(jobId))!, `${id}__${id}_m2`)).ok).toBe(true)
    await db.doc(`registrations/${id}`).update({ paymentStatus: 'refunded' })
    expect(await gen.renderPrintCard((await gen.getPrintGenerationJob(jobId))!, `${id}__${id}_m2`)).toMatchObject({ ok: false, status: 410 })
    // A member key of ANOTHER booking is not an item of this job.
    expect(await gen.renderPrintCard((await gen.getPrintGenerationJob(jobId))!, `${id}__other_m2`)).toMatchObject({ ok: false, status: 404 })
    // A new job on a refunded booking seeds no card at all.
    const job2 = await gen.createPrintGenerationJob({ templateId, eventId: EV, eventSlug: EV, assetType: 'ID_CARD', filters: { registrationIds: [id] }, organizerUid: OWNER, createdBy: OWNER })
    expect((await gen.listPrintJobItems((job2 as { jobId: string }).jobId))).toHaveLength(0)
    // Another workspace cannot download this job's card.
    as(OTHER)
    const dl = routes.itemDl as { GET: (r: NextRequest, c: { params: Promise<{ jobId: string; registrationId: string }> }) => Promise<Response> }
    const res = await dl.GET(new NextRequest(`http://x/api/organizer/print-jobs/${jobId}/items/x/download`), { params: Promise.resolve({ jobId, registrationId: `${id}__${id}_m2` }) })
    expect(res.status).toBe(404)
  }, T)

  it('ID CARDS · an individual registration prints exactly one card keyed by its registration id (unchanged); flag off ⇒ no member expansion', async () => {
    as(LEAD)
    const solo = (await walkin({})).body!.registrationId as string
    const team = (await walkin({ team: { name: 'Later', members: roster(1) } })).body!.registrationId as string
    as(OWNER)
    const j = await gen.createPrintGenerationJob({ templateId, eventId: EV, eventSlug: EV, assetType: 'ID_CARD', filters: { registrationIds: [solo] }, organizerUid: OWNER, createdBy: OWNER })
    const items = await gen.listPrintJobItems((j as { jobId: string }).jobId)
    expect(items).toEqual([expect.objectContaining({ registrationId: solo })])
    expect(items[0]).not.toHaveProperty('memberId')
    h.flag = false
    const j2 = await gen.createPrintGenerationJob({ templateId, eventId: EV, eventSlug: EV, assetType: 'ID_CARD', filters: { registrationIds: [team] }, organizerUid: OWNER, createdBy: OWNER })
    expect((await gen.listPrintJobItems((j2 as { jobId: string }).jobId)).map(i => i.registrationId)).toEqual([team])
    h.flag = true
  }, T)

  it('BILLING · a team’s member cards share ONE claim (per booking, as today) — the first bills, the others are "prior"', async () => {
    as(LEAD)
    const id = (await walkin({ team: { name: 'Billed', members: roster(2) } })).body!.registrationId as string
    const { claimBadgeForItem } = await import('@/lib/printAssets/badgeBilling/store')
    const jobId = `pgen_tos_${P}`
    const job = { jobId, eventId: EV, eventSlug: EV, organizerUid: OWNER, assetType: 'ID_CARD', billing: { mode: 'complimentary', round: 1 } }
    for (const k of [1, 2, 3]) await db.doc(`printGenerationJobs/${jobId}/items/${id}__${id}_m${k}`).set({ registrationId: `${id}__${id}_m${k}`, bookingId: id, memberId: `${id}_m${k}` })
    const outs = []
    for (const k of [1, 2, 3]) outs.push(await claimBadgeForItem(job, `${id}__${id}_m${k}`))
    expect(outs.map(o => o.ok && o.billed)).toEqual(['complimentary', 'prior', 'prior'])
    const claims = await db.collection('printBadgeClaims').where('registrationId', '==', id).get()
    expect(claims.size).toBe(1)
    expect(claims.docs[0].id).toBe(`${EV}__${id}`)
  }, T)
})
