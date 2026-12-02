// Team Registration 2.0 · Phase 3 — the migration's pure decisions and the CLI's safety guards.
// Behaviour against Firestore: tests/emulator/teamMembersMigration.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
import { classifyBooking, legacyGroupCheckin, newRunId, runDocId } from '@/lib/registrations/teamMembersMigration'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const team = (o: Record<string, unknown> = {}) => ({
  registrationType: 'team', organizerUid: 'o', eventSlug: 'e', passId: 'p', ticketCode: 'RD-LEAD', status: 'confirmed', paymentStatus: 'paid',
  attendee: { name: 'Asha', email: 'a@x.test' }, team: { name: 'R', members: [{ name: 'B' }, { name: 'C' }], size: 3 }, ...o,
})

describe('classification — never guesses at bad data', () => {
  it('individuals are excluded; member-model bookings are recognised (Phase 1 or an earlier run)', () => {
    expect(classifyBooking({ status: 'confirmed' })).toEqual({ kind: 'individual' })
    expect(classifyBooking({ registrationType: 'individual' })).toEqual({ kind: 'individual' })
    expect(classifyBooking(team({ memberModel: 'v2' }))).toEqual({ kind: 'already_member_model', migrationRunId: null })
    expect(classifyBooking(team({ memberModel: 'v2', memberMigration: { runId: 'r1' } }))).toEqual({ kind: 'already_member_model', migrationRunId: 'r1' })
  })
  it('cancelled, rejected and refunded bookings are skipped (members would claim those people are coming)', () => {
    expect(classifyBooking(team({ status: 'cancelled' }))).toMatchObject({ kind: 'inactive', reason: 'cancelled' })
    expect(classifyBooking(team({ status: 'rejected' }))).toMatchObject({ kind: 'inactive', reason: 'rejected' })
    expect(classifyBooking(team({ paymentStatus: 'refunded' }))).toMatchObject({ kind: 'inactive', reason: 'refunded' })
    expect(classifyBooking(team({ status: 'pending' }))).toMatchObject({ kind: 'eligible' })   // awaiting approval is still live
  })
  it.each([
    [{ team: undefined }, 'TEAM_MISSING'],
    [{ team: { name: 'R', members: 'x', size: 2 } }, 'MEMBERS_NOT_ARRAY'],
    [{ team: { name: 'R', members: [{ email: 'e@x.y' }], size: 2 } }, 'MEMBER_NAME_MISSING'],
    [{ team: { name: 'R', members: [{ name: 'B' }], size: 3 } }, 'SIZE_MISMATCH'],
    [{ team: { name: 'R', members: [{ name: 'B' }] } }, 'SIZE_MISMATCH'],
    [{ team: { name: 'R', members: Array.from({ length: 101 }, () => ({ name: 'x' })), size: 102 } }, 'TOO_MANY_MEMBERS'],
    [{ ticketCode: '' }, 'TICKET_CODE_MISSING'],
    [{ attendee: { email: 'a@x.test' } }, 'LEADER_NAME_MISSING'],
    [{ organizerUid: undefined }, 'OWNERSHIP_MISSING'],
    [{ passId: undefined }, 'PASS_MISSING'],
  ])('%j → invalid %s', (over, code) => {
    expect(classifyBooking(team(over))).toMatchObject({ kind: 'invalid', code })
  })
  it('an eligible booking keeps the lead’s code; recoverable oddities are WARNINGS, not silent fixes', () => {
    const c = classifyBooking(team({ team: { name: '', members: [{ name: ' B ' }], size: 2, captainIndex: 9 }, attendee: { name: 'Asha' } }))
    expect(c).toMatchObject({ kind: 'eligible', ticketCode: 'RD-LEAD', team: { members: [{ name: 'B' }], size: 2 } })
    expect(c.kind === 'eligible' && c.team).not.toHaveProperty('captainIndex')
    expect(c.kind === 'eligible' && c.warnings).toEqual(['CAPTAIN_INDEX_INVALID: ignored', 'LEADER_EMAIL_MISSING', 'TEAM_NAME_MISSING'])
  })
})

describe('legacy-group admission — copies the booking, invents nothing', () => {
  it('not checked in → not_checked_in', () => {
    expect(legacyGroupCheckin({ checkedIn: false })).toEqual({ state: 'not_checked_in' })
    expect(legacyGroupCheckin({})).toEqual({ state: 'not_checked_in' })
  })
  it('checked in → legacy_group with the booking’s own time / operator / source, or null — never checked_in', () => {
    expect(legacyGroupCheckin({ checkedIn: true, checkedInAt: 'T', checkedInBy: 'op', checkedInSource: 'qr' }))
      .toEqual({ state: 'legacy_group', groupAdmittedAt: 'T', groupAdmittedBy: 'op', groupSource: 'qr' })
    expect(legacyGroupCheckin({ checkedIn: true })).toEqual({ state: 'legacy_group', groupAdmittedAt: null, groupAdmittedBy: null, groupSource: null })
  })
})

describe('runs', () => {
  it('run ids sort by time and are unique', () => {
    const a = newRunId(new Date('2026-11-12T10:00:00Z')), b = newRunId(new Date('2026-11-12T10:00:00Z'))
    expect(a.startsWith('20261112100000_')).toBe(true)
    expect(a).not.toBe(b)
    expect(runDocId('x')).toBe('teamMembersV2_x')
  })
})

describe('source pins — what the migration may and may not touch', () => {
  const lib = src('lib/registrations/teamMembersMigration.ts')
  const code = lib.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(l => !l.trim().startsWith('//')).join('\n')
  it('dry run is the default and writes nothing', () => {
    expect(code).toContain('const execute = opts.execute === true')
    const dry = code.slice(code.indexOf('if (!execute) {'), code.indexOf('try {\n      const out = await migrateOneBooking'))
    expect(dry).not.toMatch(/\.(set|update|create|delete)\(/)
  })
  it('never touches counters, payment, refund, team, check-in history or updatedAt', () => {
    expect(code).not.toMatch(/registrationCounters|attendanceShards|checkinHistory|FieldValue\.increment|paymentIntents|registrationRefunds/)
    const regUpdate = code.slice(code.indexOf('txn.update(regRef, {'), code.indexOf('const item: LedgerItem'))
    expect(regUpdate).not.toMatch(/updatedAt|team:|amount|payment|refund|checkedIn/)
  })
  it('members are created with the Phase 1 planner, never set', () => {
    expect(code).toContain('planTeamMembers({')
    expect(code).toContain('txn.create(memberRef(m.memberId)')
    expect(code).not.toContain('txn.set(memberRef')
  })
  it('rollback demands the event repeated, and keeps the ledger', () => {
    expect(code).toContain("if (opts.confirm !== opts.eventSlug) throw new Error")
    expect(code).toContain("txn.update(itemSnap.ref, { status: 'rolled_back'")
    expect(code).not.toMatch(/txn\.delete\(itemSnap\.ref\)|runRef\.delete\(/)
  })
  it('the CLI: explicit target, explicit event, one mode, confirmed rollback, production double-check', () => {
    const cli = src('scripts/migrate-team-members-v2.ts')
    for (const s of [
      "fail('Pass --target=emulator or --target=production (no implicit target).')",
      "if (!EVENT) fail(",
      "if ([EXECUTE, VALIDATE, !!ROLLBACK].filter(Boolean).length > 1) fail(",
      'if (ROLLBACK && CONFIRM !== EVENT) fail(',
      "fail('FIRESTORE_EMULATOR_HOST is set; refusing --target=production.')",
      'CONFIRM_PROJECT !== sa.project_id',
      'execute: EXECUTE',
    ]) expect(cli, s).toContain(s)
  })
})
