// Team Registration 2.0 · Phase 8 — on-site teams and per-member ID cards: the PURE rules and source pins.
// Behaviour against Firestore: tests/emulator/teamMembersOnsite.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  memberPrintItemKey, parsePrintItemKey, bookingIdOfPrintItemKey, bookingIdsOfPrintItemKeys, memberPositionLabel,
} from '@/lib/printAssets/memberItems'
import { parseTeamWalkin, sameTeamRoster } from '@/lib/checkin/teamWalkin'
import { validateTeamSubmission } from '@/lib/registrations/teamRegistration'
import { buildVariableMap, PRINT_VARIABLES } from '@/lib/printAssets/render/variables'
import { claimDocId } from '@/lib/printAssets/badgeBilling/decisions'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const RULES = { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 4, teamNameRequired: true } }

describe('print item keys — one card per member, individuals unchanged', () => {
  it('a member key round-trips; an individual key is its registration id', () => {
    const k = memberPrintItemKey('r-1', 'r-1_m3')
    expect(k).toBe('r-1__r-1_m3')
    expect(parsePrintItemKey(k)).toEqual({ registrationId: 'r-1', memberId: 'r-1_m3' })
    expect(parsePrintItemKey('r-1')).toEqual({ registrationId: 'r-1', memberId: null })
  })
  it('never misreads: a "__" in an id, or a member of ANOTHER booking, is not a member key', () => {
    expect(parsePrintItemKey('imp__abc')).toEqual({ registrationId: 'imp__abc', memberId: null })
    expect(parsePrintItemKey('r-1__r-2_m2')).toEqual({ registrationId: 'r-1__r-2_m2', memberId: null })
    expect(parsePrintItemKey('a.b__a.b_m2')).toEqual({ registrationId: 'a.b', memberId: 'a.b_m2' })
  })
  it('billing sees BOOKINGS: a team’s keys collapse to one booking; the claim id is the booking’s, as today', () => {
    expect(bookingIdsOfPrintItemKeys(['r-1__r-1_m1', 'r-1__r-1_m2', 'r-2'])).toEqual(['r-1', 'r-2'])
    expect(claimDocId('d', bookingIdOfPrintItemKey('r-1__r-1_m2'))).toBe(claimDocId('d', 'r-1'))
  })
  it('position label', () => {
    expect(memberPositionLabel({ memberIndex: 2, teamSize: 5 })).toBe('Member 2 of 5')
    expect(memberPositionLabel(null)).toBe('')
  })
})

describe('team tokens on a card', () => {
  it('declared for the designer, and empty on an individual card (existing templates render as before)', () => {
    for (const t of ['teamName', 'memberPosition', 'memberRole', 'teamSize']) expect(PRINT_VARIABLES.some(v => v.token === t)).toBe(true)
    const indiv = buildVariableMap({ registration: { name: 'Solo' } })
    for (const t of ['teamName', 'memberPosition', 'memberRole', 'teamSize', 'memberIndex']) expect(indiv.get(t)).toBe('')
    const member = buildVariableMap({ registration: { name: 'Bala', teamName: 'Rockets', memberPosition: 'Member 2 of 5', memberRole: 'Team member', teamSize: '5' } })
    expect([member.get('name'), member.get('teamName'), member.get('memberPosition')]).toEqual(['Bala', 'Rockets', 'Member 2 of 5'])
  })
})

describe('on-site team parsing (the online validator + who is present)', () => {
  const parse = (team: unknown, present?: unknown, rules: Record<string, unknown> = RULES) => parseTeamWalkin(rules as never, team, present, validateTeamSubmission)
  it('valid team: everyone present by default; an explicit list is sorted', () => {
    expect(parse({ name: 'Rockets', members: [{ name: 'B' }, { name: 'C' }] })).toMatchObject({ ok: true, presentMemberIndexes: [1, 2, 3], team: { size: 3 } })
    expect(parse({ name: 'Rockets', members: [{ name: 'B' }, { name: 'C' }] }, [3, 1])).toMatchObject({ ok: true, presentMemberIndexes: [1, 3] })
    expect(parse({ name: 'Rockets', members: [{ name: 'B' }] }, [])).toMatchObject({ ok: true, presentMemberIndexes: [] })
  })
  it('boundaries and invalid data', () => {
    expect(parse({ name: 'X', members: [] })).toMatchObject({ ok: false, code: 'TEAM_SIZE' })
    expect(parse({ name: 'X', members: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] })).toMatchObject({ ok: false, code: 'TEAM_SIZE' })
    expect(parse({ name: 'X', members: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] })).toMatchObject({ ok: true })
    expect(parse({ name: '', members: [{ name: 'a' }] })).toMatchObject({ ok: false, code: 'TEAM_NAME_REQUIRED' })
    expect(parse({ name: 'X', members: [{ name: 'a', phone: 'abc' }] })).toMatchObject({ ok: false, code: 'TEAM_MEMBER_INVALID' })
    expect(parse({ name: 'X', members: [{ name: 'a' }] }, [0])).toMatchObject({ ok: false, code: 'TEAM_PRESENT_INVALID' })
    expect(parse({ name: 'X', members: [{ name: 'a' }] }, [1, 1])).toMatchObject({ ok: false, code: 'TEAM_PRESENT_INVALID' })
    expect(parse({ name: 'X', members: [{ name: 'a' }] }, 'all')).toMatchObject({ ok: false, code: 'TEAM_PRESENT_INVALID' })
    expect(parse({ name: 'X', members: [{ name: 'a' }] }, undefined, {})).toMatchObject({ ok: false, code: 'TEAM_NOT_ALLOWED' })
  })
  it('a retry is the same submission only with the same roster', () => {
    const t = { name: 'R', members: [{ name: 'B', email: 'b@x.test' }], size: 2 }
    expect(sameTeamRoster(t, { ...t, members: [{ name: 'B', email: 'b@x.test' }] })).toBe(true)
    expect(sameTeamRoster(t, { ...t, members: [{ name: 'B2', email: 'b@x.test' }] })).toBe(false)
    expect(sameTeamRoster(t, null)).toBe(false)
    expect(sameTeamRoster(null, null)).toBe(true)
  })
})

describe('source pins', () => {
  const walkin = src('app/api/checkin/walkin/route.ts')
  const create = src('lib/firebase/firestore/registrations.ts')
  it('the team path is flag-gated on the SERVER and never uses the booking-level check-in', () => {
    expect(walkin).toMatch(/if \(body\.team !== undefined && body\.team !== null\) \{\n    if \(!await isTeamMembersV2Enabled\(\)\)/)
    expect(walkin).toContain(": { checkInOnCreate: { byUid: callerUid, workspaceUid: uid } }),")
    expect(walkin).toContain("memberCheckInOnCreate: { byUid: callerUid, workspaceUid: uid, presentMemberIndexes, method: 'walkin' as const }")
  })
  it('the payment rule and complimentary audit are the existing ones, decided on the team total (Phase 9)', () => {
    // Phase 9 — the team is parsed first so the desk collects the team's total (pass price × participants).
    expect(walkin.indexOf('parseTeamWalkin(')).toBeLessThan(walkin.indexOf('decideWalkinPayment('))
    expect(walkin).toContain('pricePaise: price.subtotalPaise, mode: body.paymentMode')
  })
  it('createRegistration refuses a member check-in without members, and never mixes it with a booking-level one', () => {
    expect(create).toContain('if (input.memberCheckInOnCreate && (input.checkInOnCreate || !input.team)) throw new TeamMembersUnavailableError')
    expect(create).toContain('if (input.memberCheckInOnCreate && !withMembers) throw new TeamMembersUnavailableError()')
  })
  it('a member card is billed under its BOOKING’s claim', () => {
    expect(src('lib/printAssets/badgeBilling/store.ts')).toContain('const cRef = claimRef(job.eventId, bookingId)')
  })
  it('a member card never carries the leader’s contact, company or form answers', () => {
    expect(src('lib/printAssets/generationJob.ts')).toContain("company: '', designation: '', bibNumber: '', formResponses: {},")
  })
})
