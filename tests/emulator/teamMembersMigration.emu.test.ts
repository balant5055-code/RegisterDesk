// Team Registration 2.0 · Phase 3 — the historical member migration, against REAL Firestore (emulator).
//
// Legacy bookings are seeded exactly as historical data looks (embedded `team`, one ticket, a leader claim,
// sometimes a booking-level check-in with history). The migration, validation and rollback under test are the
// real library the CLI calls. Runs in its OWN emulator project; the only things stubbed are the ticket-code
// generator (to force collisions) and, for the Phase 1 compatibility case, the flag.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-migration'
const T = 180_000
const P = process.pid
const OWNER = `mig-owner-${P}`

const h = vi.hoisted(() => ({ forcedCodes: [] as string[], flagOn: false }))
vi.mock('@/lib/registrations/ticketCode', async orig => {
  const real = await orig<typeof import('@/lib/registrations/ticketCode')>()
  return { ...real, generateTicketCode: () => h.forcedCodes.shift() ?? real.generateTicketCode() }
})
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...(await real.getFeatureFlags()), teamMembersV2: h.flagOn }) }
})
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

describeEmu('Team Registration 2.0 · Phase 3 — historical member migration', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let Transaction: typeof import('firebase-admin/firestore').Transaction
  let mig: typeof import('@/lib/registrations/teamMembersMigration')
  let n = 0
  const EV_A = `mig-a-${P}`, EV_B = `mig-b-${P}`, EV_HIST = `mig-hist-${P}`, EV_BAD = `mig-bad-${P}`, EV_RB = `mig-rb-${P}`, EV_P1 = `mig-p1-${P}`

  /** A booking as historical data has it. Returns its id and ticket. */
  async function legacy(ev: string, over: Record<string, unknown> = {}, opts: { claim?: false | 'other' } = {}) {
    const k = ++n
    const id = `${ev}-reg${String(k).padStart(3, '0')}`
    const ticketCode = `RD-MG${String(P).slice(-3)}${String(k).padStart(3, '0')}`
    const doc: Record<string, unknown> = {
      id, organizerUid: OWNER, eventSlug: ev, eventName: 'Legacy Relay', passId: 'p-team', passName: 'Relay team',
      attendee: { name: `Lead ${k}`, email: `lead${k}@legacy.test`, phone: '+91 90000 1' + String(k).padStart(4, '0') },
      status: 'confirmed', paymentStatus: 'paid', amount: 120000, razorpayOrderId: `order_leg_${k}`, paymentId: `pay_leg_${k}`,
      ticketCode, ticket: { ticketId: id, qrValue: `RD:${ev}:${id}:${ticketCode}` },
      registrationType: 'team',
      team: { name: `Team ${k}`, members: [{ name: `M${k}-2`, email: `m${k}b@legacy.test` }, { name: `M${k}-3` }], size: 3 },
      checkedIn: false, registeredAt: Timestamp.fromMillis(Date.UTC(2026, 5, 1)), updatedAt: Timestamp.fromMillis(Date.UTC(2026, 5, 2)),
      ...over,
    }
    await db.doc(`registrations/${id}`).set(doc)
    if (opts.claim !== false) {
      await db.doc(`ticketCodeClaims/${ticketCode}`).set(opts.claim === 'other'
        ? { registrationId: 'someone-else', eventSlug: ev, createdAt: Timestamp.now() }
        : { registrationId: id, eventSlug: ev, createdAt: Timestamp.fromMillis(Date.UTC(2026, 5, 1)) })
    }
    return { id, ticketCode }
  }
  const data = async (path: string) => (await db.doc(path).get()).data()
  const members = async (id: string) => (await db.collection('registrationMembers').where('registrationId', '==', id).get()).docs
    .map(d => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string })).sort((a, b) => (a.memberIndex as number) - (b.memberIndex as number))
  const countWhere = async (coll: string, field: string, v: string) => (await db.collection(coll).where(field, '==', v).get()).size
  /** A complete picture of what an event's data looks like, for exact before/after comparison. */
  async function snapshotEvent(ev: string) {
    const regs = await db.collection('registrations').where('eventSlug', '==', ev).get()
    const out: Record<string, unknown> = {}
    for (const d of regs.docs) {
      out[`registrations/${d.id}`] = d.data()
      const hist = await db.collection(`registrations/${d.id}/checkinHistory`).get()
      for (const h2 of hist.docs) out[`registrations/${d.id}/checkinHistory/${h2.id}`] = h2.data()
      const tc = (d.data() as { ticketCode?: string }).ticketCode
      if (tc) out[`ticketCodeClaims/${tc}`] = (await db.doc(`ticketCodeClaims/${tc}`).get()).data() ?? null
    }
    const mem = await db.collection('registrationMembers').where('eventSlug', '==', ev).get()
    for (const d of mem.docs) out[`registrationMembers/${d.id}`] = d.data()
    const claims = await db.collection('ticketCodeClaims').where('eventSlug', '==', ev).get()
    for (const d of claims.docs) out[`ticketCodeClaims/${d.id}`] = d.data()
    out.counter = (await db.doc(`registrationCounters/${ev}`).get()).data() ?? null
    return out
  }

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp, Transaction } = await import('firebase-admin/firestore'))
    mig = await import('@/lib/registrations/teamMembersMigration')
    for (const ev of [EV_A, EV_B, EV_HIST, EV_BAD, EV_RB, EV_P1]) {
      await db.doc(`registrationCounters/${ev}`).set({ eventSlug: ev, totalCount: 7, checkedInCount: 2, passCounts: { 'p-team': 7 }, revenuePaise: 840000 })
    }
  }, T)
  afterAll(() => { vi.unstubAllEnvs() })

  // ── Dry run ─────────────────────────────────────────────────────────────────
  it('DRY RUN (the default) reads and reports, and writes NOTHING — not even a run record', async () => {
    await legacy(EV_A); await legacy(EV_A)
    await db.doc(`registrations/${EV_A}-solo`).set({ organizerUid: OWNER, eventSlug: EV_A, status: 'confirmed', ticketCode: 'RD-SOLOA1', attendee: { name: 'Solo' } })
    const before = await snapshotEvent(EV_A)
    const runsBefore = (await db.collection('migrationRuns').get()).size
    const r = await mig.migrateEventTeamMembers({ eventSlug: EV_A })
    expect(r).toMatchObject({ mode: 'dry-run', runId: null })
    expect(r.counts).toMatchObject({ scanned: 3, individualExcluded: 1, teamBookings: 2, eligible: 2, membersPlanned: 6, migrated: 0, membersCreated: 0 })
    expect(r.bookings.every(b => b.outcome === 'planned')).toBe(true)
    expect(await snapshotEvent(EV_A)).toEqual(before)
    expect((await db.collection('migrationRuns').get()).size).toBe(runsBefore)
  }, T)

  // ── Execute ─────────────────────────────────────────────────────────────────
  let runA = ''
  it('EXECUTE migrates each team booking: deterministic ids, lead keeps identity and code, new codes claimed, history untouched', async () => {
    const before = await snapshotEvent(EV_A)
    const r = await mig.migrateEventTeamMembers({ eventSlug: EV_A, execute: true, actor: 'qa' })
    runA = r.runId!
    expect(r.counts).toMatchObject({ teamBookings: 2, migrated: 2, membersCreated: 6, claimsCreated: 4, leaderClaimsUpdated: 2, errors: 0, conflicts: 0 })
    for (const key of Object.keys(before).filter(k => k.startsWith('registrations/') && !k.includes('/checkinHistory/'))) {
      const id = key.split('/')[1]
      const prior = before[key] as Record<string, unknown>
      const now = await data(key) as Record<string, unknown>
      if (!prior.team) { expect(now).toEqual(prior); continue }                     // the individual: untouched
      // Additive only: every prior field — payment, refund, ticket, team, check-in, updatedAt — is byte-identical.
      const { memberModel, headcount, memberIds, memberMigration, ...rest } = now
      expect(rest).toEqual(prior)
      expect({ memberModel, headcount, memberIds }).toEqual({ memberModel: 'v2', headcount: 3, memberIds: [1, 2, 3].map(i => `${id}_m${i}`) })
      expect(memberMigration).toMatchObject({ runId: runA, from: 'legacy-embedded' })
      const ms = await members(id)
      expect(ms.map(m => m.id)).toEqual([1, 2, 3].map(i => `${id}_m${i}`))
      expect(ms[0]).toMatchObject({ role: 'leader', ticketCode: prior.ticketCode, name: (prior.attendee as { name: string }).name, email: (prior.attendee as { email: string }).email })
      for (const m of ms) expect(m).toMatchObject({ migratedFrom: 'legacy-embedded', migrationRunId: runA, status: 'active', checkin: { state: 'not_checked_in' }, eventSlug: EV_A })
      expect(await data(`ticketCodeClaims/${prior.ticketCode}`)).toEqual({ ...(before[`ticketCodeClaims/${prior.ticketCode}`] as object), memberId: `${id}_m1`, migrationRunId: runA })
      for (const m of ms.slice(1)) expect(await data(`ticketCodeClaims/${m.ticketCode}`)).toMatchObject({ registrationId: id, memberId: m.id, migrationRunId: runA })
      expect(await data(`migrationRuns/teamMembersV2_${runA}/items/${id}`)).toMatchObject({ status: 'migrated', memberIds: ms.map(m => m.id), leaderClaim: 'updated' })
    }
    expect((await data(`registrationCounters/${EV_A}`))).toEqual(before.counter)    // capacity / attendance untouched
    expect(await data(`migrationRuns/teamMembersV2_${runA}`)).toMatchObject({ status: 'completed', eventSlug: EV_A, actor: 'qa' })
    expect(await mig.validateEventTeamMembers(EV_A)).toMatchObject({ ok: true, counts: { memberModelBookings: 2, members: 6, claimsChecked: 6 } })
  }, T)

  it('REPEATED migration is a no-op: every booking is recognised, nothing is written again', async () => {
    const before = await snapshotEvent(EV_A)
    const r = await mig.migrateEventTeamMembers({ eventSlug: EV_A, execute: true })
    expect(r.counts).toMatchObject({ migrated: 0, alreadyMemberModel: 2, membersCreated: 0 })
    expect(r.bookings.filter(b => b.outcome === 'already_member_model').every(b => b.reason === `run ${runA}`)).toBe(true)
    expect(await snapshotEvent(EV_A)).toEqual(before)
  }, T)

  // ── Partial failure / retry and collisions ─────────────────────────────────
  it('a PARTIAL failure fails only that booking (nothing of it committed); a re-run completes it', async () => {
    const ev = `mig-partial-${P}`
    await db.doc(`registrationCounters/${ev}`).set({ eventSlug: ev, totalCount: 3 })
    const a = await legacy(ev), b = await legacy(ev), c = await legacy(ev)
    const orig = Transaction.prototype.create
    const spy = vi.spyOn(Transaction.prototype, 'create').mockImplementation(function (this: InstanceType<typeof Transaction>, ref, d) {
      if ((ref as { path: string }).path === `registrationMembers/${b.id}_m2`) throw new Error('simulated write failure')
      return orig.call(this, ref, d)
    } as typeof orig)
    const r1 = await mig.migrateEventTeamMembers({ eventSlug: ev, execute: true })
    spy.mockRestore()
    expect(r1.counts).toMatchObject({ migrated: 2, errors: 1 })
    expect(r1.bookings.find(x => x.registrationId === b.id)).toMatchObject({ outcome: 'error', reason: 'simulated write failure' })
    expect(await members(b.id)).toHaveLength(0)
    expect(await data(`registrations/${b.id}`)).not.toHaveProperty('memberModel')
    expect(await data(`migrationRuns/teamMembersV2_${r1.runId}`)).toMatchObject({ status: 'completed_with_issues' })
    const r2 = await mig.migrateEventTeamMembers({ eventSlug: ev, execute: true })
    expect(r2.counts).toMatchObject({ migrated: 1, alreadyMemberModel: 2, errors: 0 })
    for (const x of [a, b, c]) expect(await members(x.id)).toHaveLength(3)
    expect((await mig.validateEventTeamMembers(ev)).ok).toBe(true)
  }, T)

  it('a TICKET-CODE COLLISION retries with fresh codes; the taken code is never reused or overwritten', async () => {
    const ev = `mig-col-${P}`
    const bk = await legacy(ev)
    const taken = `RD-MGTAKEN${String(P).slice(-2)}`
    await db.doc(`ticketCodeClaims/${taken}`).set({ registrationId: 'elsewhere', eventSlug: 'other-event' })
    h.forcedCodes = [taken]
    const r = await mig.migrateEventTeamMembers({ eventSlug: ev, execute: true })
    expect(h.forcedCodes).toEqual([])
    expect(r.counts).toMatchObject({ migrated: 1, codeCollisionsRetried: 1 })
    expect((await members(bk.id)).map(m => m.ticketCode)).not.toContain(taken)
    expect(await data(`ticketCodeClaims/${taken}`)).toEqual({ registrationId: 'elsewhere', eventSlug: 'other-event' })
  }, T)

  // ── Check-in history / legacy group ─────────────────────────────────────────
  it('a CHECKED-IN booking: every member is legacy_group with the BOOKING’s record; none is checked_in; history and counts untouched', async () => {
    const at = Timestamp.fromMillis(Date.UTC(2026, 6, 4, 6, 30))
    const g = await legacy(EV_HIST, { checkedIn: true, checkedInAt: at, checkedInBy: 'gate-op-7', checkedInSource: 'qr', checkedInWorkspaceUid: OWNER })
    await db.collection(`registrations/${g.id}/checkinHistory`).add({ action: 'CHECK_IN', operatorUid: 'gate-op-7', method: 'qr', occurredAt: at, registrationId: g.id, eventSlug: EV_HIST })
    // A booking checked in with no recorded operator or time: nothing may be filled in.
    const bare = await legacy(EV_HIST, { checkedIn: true })
    const before = await snapshotEvent(EV_HIST)
    const r = await mig.migrateEventTeamMembers({ eventSlug: EV_HIST, execute: true })
    expect(r.counts).toMatchObject({ migrated: 2, legacyGroupBookings: 2 })
    for (const m of await members(g.id)) {
      expect(m.checkin).toEqual({ state: 'legacy_group', groupAdmittedAt: at, groupAdmittedBy: 'gate-op-7', groupSource: 'qr' })
    }
    for (const m of await members(bare.id)) expect(m.checkin).toEqual({ state: 'legacy_group', groupAdmittedAt: null, groupAdmittedBy: null, groupSource: null })
    const after = await snapshotEvent(EV_HIST)
    for (const k of Object.keys(before).filter(k => k.includes('/checkinHistory/'))) expect(after[k]).toEqual(before[k])
    expect(after.counter).toEqual(before.counter)
    expect((await db.collection('registrationMembers').where('eventSlug', '==', EV_HIST).where('checkin.state', '==', 'checked_in').get()).size).toBe(0)
  }, T)

  // ── Invalid / incomplete / inactive / conflicting ──────────────────────────
  it('invalid, incomplete, inactive and conflicting bookings are SKIPPED with the exact reason and left untouched', async () => {
    const bad = {
      size:      await legacy(EV_BAD, { team: { name: 'X', members: [{ name: 'a' }], size: 4 } }),
      notArray:  await legacy(EV_BAD, { team: { name: 'X', members: 'nope', size: 2 } }),
      noName:    await legacy(EV_BAD, { team: { name: 'X', members: [{ email: 'x@y.z' }], size: 2 } }),
      noTeam:    await legacy(EV_BAD, { team: null }),
      noCode:    await legacy(EV_BAD, { ticketCode: null }, { claim: false }),
      noLeader:  await legacy(EV_BAD, { attendee: { email: 'x@y.z' } }),
      cancelled: await legacy(EV_BAD, { status: 'cancelled' }),
      rejected:  await legacy(EV_BAD, { status: 'rejected' }),
      refunded:  await legacy(EV_BAD, { paymentStatus: 'refunded' }),
      claimElse: await legacy(EV_BAD, {}, { claim: 'other' }),
      orphan:    await legacy(EV_BAD),
      noClaim:   await legacy(EV_BAD, {}, { claim: false }),   // valid: the lead's missing claim is CREATED
    }
    await db.doc(`registrationMembers/${bad.orphan.id}_m2`).set({ registrationId: bad.orphan.id, eventSlug: EV_BAD, note: 'pre-existing' })
    const before = await snapshotEvent(EV_BAD)
    const dry = await mig.migrateEventTeamMembers({ eventSlug: EV_BAD })
    const r = await mig.migrateEventTeamMembers({ eventSlug: EV_BAD, execute: true })
    const why = (id: string) => r.bookings.find(b => b.registrationId === id)
    expect(why(bad.size.id)).toMatchObject({ outcome: 'invalid', reason: expect.stringContaining('SIZE_MISMATCH') })
    expect(why(bad.notArray.id)).toMatchObject({ outcome: 'invalid', reason: expect.stringContaining('MEMBERS_NOT_ARRAY') })
    expect(why(bad.noName.id)).toMatchObject({ outcome: 'invalid', reason: expect.stringContaining('MEMBER_NAME_MISSING') })
    expect(why(bad.noTeam.id)).toMatchObject({ outcome: 'invalid', reason: expect.stringContaining('TEAM_MISSING') })
    expect(why(bad.noCode.id)).toMatchObject({ outcome: 'invalid', reason: expect.stringContaining('TICKET_CODE_MISSING') })
    expect(why(bad.noLeader.id)).toMatchObject({ outcome: 'invalid', reason: expect.stringContaining('LEADER_NAME_MISSING') })
    for (const k of ['cancelled', 'rejected', 'refunded'] as const) expect(why(bad[k].id)).toMatchObject({ outcome: 'skipped_inactive', reason: k })
    expect(why(bad.claimElse.id)).toMatchObject({ outcome: 'conflict', reason: 'LEADER_CLAIM_CONFLICT' })
    expect(why(bad.orphan.id)).toMatchObject({ outcome: 'conflict', reason: 'MEMBER_DOCS_EXIST' })
    expect(why(bad.noClaim.id)).toMatchObject({ outcome: 'migrated' })
    // The dry run predicted exactly the same conflicts.
    for (const id of [bad.claimElse.id, bad.orphan.id]) expect(dry.bookings.find(b => b.registrationId === id)?.outcome).toBe('conflict')
    expect(r.counts).toMatchObject({ invalid: 6, skippedInactive: 3, conflicts: 2, migrated: 1, leaderClaimsCreated: 1 })
    // Everything except the one valid booking is exactly as it was.
    const after = await snapshotEvent(EV_BAD)
    for (const k of Object.keys(before)) if (!k.includes(bad.noClaim.id) && !k.endsWith(bad.noClaim.ticketCode)) expect(after[k], k).toEqual(before[k])
    expect(await data(`ticketCodeClaims/${bad.noClaim.ticketCode}`)).toMatchObject({ registrationId: bad.noClaim.id, memberId: `${bad.noClaim.id}_m1`, migrationRunId: r.runId })
    // Validation sees the pre-existing orphan member document, and says so.
    expect((await mig.validateEventTeamMembers(EV_BAD)).issues).toContainEqual(expect.objectContaining({ code: 'ORPHAN_MEMBER', memberId: `${bad.orphan.id}_m2` }))
  }, T)

  // ── Cross-event isolation ───────────────────────────────────────────────────
  it('CROSS-EVENT isolation: migrating one event never reads or writes another; rollback refuses a mismatched event', async () => {
    const other = await legacy(EV_B)
    const beforeB = await snapshotEvent(EV_B)
    const r = await mig.migrateEventTeamMembers({ eventSlug: `mig-empty-${P}`, execute: true })
    expect(r.counts.scanned).toBe(0)
    expect(await snapshotEvent(EV_B)).toEqual(beforeB)
    expect(await members(other.id)).toHaveLength(0)
    await expect(mig.rollbackTeamMembersRun({ eventSlug: EV_B, runId: runA, confirm: EV_B })).rejects.toThrow(/belongs to event/)
    await expect(mig.rollbackTeamMembersRun({ eventSlug: EV_A, runId: runA, confirm: EV_B })).rejects.toThrow(/--confirm must repeat/)
    expect(await snapshotEvent(EV_B)).toEqual(beforeB)
  }, T)

  // ── Rollback ────────────────────────────────────────────────────────────────
  it('ROLLBACK restores the EXACT prior state, refuses changed bookings, and keeps the ledger as evidence', async () => {
    const keep = await legacy(EV_RB)
    const created = await legacy(EV_RB, {}, { claim: false })        // lead's claim will be CREATED, then removed
    const edited = await legacy(EV_RB)
    const admitted = await legacy(EV_RB)
    const at = Timestamp.fromMillis(Date.UTC(2026, 6, 4))
    const grouped = await legacy(EV_RB, { checkedIn: true, checkedInAt: at, checkedInBy: 'op-1', checkedInSource: 'qr' })
    const before = await snapshotEvent(EV_RB)
    const r = await mig.migrateEventTeamMembers({ eventSlug: EV_RB, execute: true })
    expect(r.counts.migrated).toBe(5)
    // After the migration, two bookings change in ways a rollback must not undo silently:
    await db.doc(`registrationMembers/${edited.id}_m2`).update({ name: 'Renamed', updatedAt: Timestamp.now() })
    await db.doc(`registrationMembers/${admitted.id}_m3`).update({ checkin: { state: 'checked_in', at: Timestamp.now(), by: 'op-2' } })

    const rb = await mig.rollbackTeamMembersRun({ eventSlug: EV_RB, runId: r.runId!, confirm: EV_RB, actor: 'qa' })
    expect(rb.counts).toMatchObject({ items: 5, rolledBack: 3, refused: 2 })
    expect(rb.bookings.find(b => b.registrationId === edited.id)).toMatchObject({ outcome: 'refused', reason: `MEMBER_EDITED:${edited.id}_m2` })
    expect(rb.bookings.find(b => b.registrationId === admitted.id)).toMatchObject({ outcome: 'refused', reason: `MEMBER_CHECKED_IN:${admitted.id}_m3` })

    const after = await snapshotEvent(EV_RB)
    for (const bk of [keep, created, grouped]) {
      // Byte-identical booking and lead claim (or absent again); no member and no created claim remains.
      expect(after[`registrations/${bk.id}`], bk.id).toEqual(before[`registrations/${bk.id}`])
      expect(after[`ticketCodeClaims/${bk.ticketCode}`] ?? null).toEqual(before[`ticketCodeClaims/${bk.ticketCode}`] ?? null)
      expect(await members(bk.id)).toHaveLength(0)
      expect(await countWhere('ticketCodeClaims', 'registrationId', bk.id)).toBe(created.id === bk.id ? 0 : 1)
    }
    // The refused bookings are exactly as the migration (plus the later change) left them — not half undone.
    for (const bk of [edited, admitted]) {
      expect(await members(bk.id)).toHaveLength(3)
      expect(await data(`registrations/${bk.id}`)).toMatchObject({ memberModel: 'v2' })
    }
    // Audit evidence kept.
    expect(await data(`migrationRuns/teamMembersV2_${r.runId}/items/${keep.id}`)).toMatchObject({ status: 'rolled_back', rolledBackBy: 'qa' })
    expect(await data(`migrationRuns/teamMembersV2_${r.runId}/items/${edited.id}`)).toMatchObject({ status: 'migrated' })
    expect(await data(`migrationRuns/teamMembersV2_${r.runId}`)).toMatchObject({ rollback: { counts: { rolledBack: 3, refused: 2 } } })
    // Idempotent: a second rollback touches only what is still migrated (and refuses it again).
    const again = await mig.rollbackTeamMembersRun({ eventSlug: EV_RB, runId: r.runId!, confirm: EV_RB })
    expect(again.counts).toMatchObject({ alreadyRolledBack: 3, refused: 2, rolledBack: 0 })
    // A rolled-back booking can be migrated again cleanly.
    const re = await mig.migrateEventTeamMembers({ eventSlug: EV_RB, execute: true })
    expect(re.counts).toMatchObject({ migrated: 3, alreadyMemberModel: 2 })
  }, T)

  // ── Individuals and Phase 1 bookings ────────────────────────────────────────
  it('INDIVIDUAL registrations and PHASE 1 member-model bookings are never touched; validation covers both kinds', async () => {
    h.flagOn = true
    const { createRegistration } = await import('@/lib/firebase/firestore/registrations')
    await db.doc(`events/${EV_P1}`).set({ uid: OWNER, lifecycleStatus: 'published', pricing: { passes: [{ id: 'p-team', name: 'Relay team', price: 0, unlimited: true }] },
      eventDetails: { info: { name: 'P1' } }, registrationForm: { registrationRules: {} } })
    const p1 = await createRegistration({ eventSlug: EV_P1, passId: 'p-team', passName: 'Relay team', passCapacity: null, eventName: 'P1', organizerUid: OWNER,
      attendee: { name: 'Native Lead', email: `native.${P}@test.dev` }, approvalMode: 'auto',
      team: { name: 'Natives', members: [{ name: 'N2' }], size: 2 } })
    h.flagOn = false
    const indiv = `${EV_P1}-indiv`
    await db.doc(`registrations/${indiv}`).set({ organizerUid: OWNER, eventSlug: EV_P1, status: 'confirmed', ticketCode: 'RD-INDIVP1', attendee: { name: 'Solo' }, registrationType: 'individual' })
    const leg = await legacy(EV_P1)
    const before = await snapshotEvent(EV_P1)
    const r = await mig.migrateEventTeamMembers({ eventSlug: EV_P1, execute: true })
    expect(r.counts).toMatchObject({ individualExcluded: 1, alreadyMemberModel: 1, migrated: 1 })
    expect(r.bookings.find(b => b.registrationId === p1.registrationId)).toMatchObject({ outcome: 'already_member_model', reason: 'written with members (Phase 1)' })
    const after = await snapshotEvent(EV_P1)
    expect(after[`registrations/${indiv}`]).toEqual(before[`registrations/${indiv}`])
    expect(after[`registrations/${p1.registrationId}`]).toEqual(before[`registrations/${p1.registrationId}`])
    for (const id of [`${p1.registrationId}_m1`, `${p1.registrationId}_m2`]) expect(after[`registrationMembers/${id}`]).toEqual(before[`registrationMembers/${id}`])
    expect(await members(leg.id)).toHaveLength(3)
    expect(await mig.validateEventTeamMembers(EV_P1)).toMatchObject({ ok: true, counts: { memberModelBookings: 2, members: 5 } })
    // Rolling back this run never reaches the Phase 1 booking.
    const rb = await mig.rollbackTeamMembersRun({ eventSlug: EV_P1, runId: r.runId!, confirm: EV_P1 })
    expect(rb.counts).toMatchObject({ items: 1, rolledBack: 1 })
    expect(await members(p1.registrationId)).toHaveLength(2)
  }, T)

  it('the feature flag is untouched: teamMembersV2 still resolves OFF after migrations', async () => {
    const real = await vi.importActual<typeof import('@/lib/config/resolveFeatureFlags')>('@/lib/config/resolveFeatureFlags')
    expect((await real.getFeatureFlags()).teamMembersV2).toBe(false)
  }, T)
})
