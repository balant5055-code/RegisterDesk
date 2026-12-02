// Team Registration 2.0 · Phase 5 — individual member check-in: the pure projection and source pins on the
// ordering/guards that make a member code admit ONE person. Behaviour: tests/emulator/teamMembersCheckin.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
vi.mock('@/lib/checkin/operators', () => ({ resolveOperatorNames: async () => ({}) }))
import { memberInfo } from '@/lib/checkin/memberCheckin'
import type { RegistrationMemberDoc } from '@/lib/registrations/teamMembers'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const ts = (iso: string) => ({ toDate: () => new Date(iso) })
const member = (o: Partial<RegistrationMemberDoc> = {}): RegistrationMemberDoc => ({
  memberId: 'r1_m2', registrationId: 'r1', memberIndex: 2, role: 'member', isCaptain: false, organizerUid: 'o', eventSlug: 'e',
  passId: 'p', passName: 'P', name: 'Bala', nameLower: 'bala', teamName: 'Rockets', teamNameLower: 'rockets', teamSize: 5,
  ticketCode: 'RD-M2', qrValue: 'RD:e:r1:RD-M2', status: 'active', checkin: { state: 'not_checked_in' }, schemaVersion: 1, ...o,
})

describe('memberInfo — what the gate shows about a member code', () => {
  it('team position and the booking reference; never money', () => {
    const v = memberInfo(member(), { ticketCode: 'RD-LEAD', amount: 5000, paymentId: 'pay_x' })
    expect(v).toEqual({ memberId: 'r1_m2', memberIndex: 2, teamSize: 5, teamName: 'Rockets', role: 'member', isCaptain: false,
      bookingRef: 'RD-LEAD', registrationId: 'r1', checkin: { state: 'not_checked_in' } })
  })
  it('an individual check-in carries its own time and operator (name resolved)', () => {
    const v = memberInfo(member({ checkin: { state: 'checked_in', at: ts('2026-11-12T05:00:00Z'), by: 'u1' } as never }), {}, { u1: 'Gate Meera' })
    expect(v.checkin).toEqual({ state: 'checked_in', at: '2026-11-12T05:00:00.000Z', by: 'u1', byName: 'Gate Meera' })
    expect(v.bookingRef).toBeNull()
  })
  it('legacy_group keeps the HISTORICAL group time and operator, distinct from an individual check-in', () => {
    const v = memberInfo(member({ checkin: { state: 'legacy_group', groupAdmittedAt: ts('2026-10-04T06:30:00Z'), groupAdmittedBy: 'old', groupSource: 'qr' } as never }), {})
    expect(v.checkin).toEqual({ state: 'legacy_group', at: '2026-10-04T06:30:00.000Z', by: 'old', byName: null })
  })
})

describe('scan route — a member code never reaches the booking path', () => {
  const s = src('app/api/checkin/scan/route.ts')
  it('the member branch runs BEFORE the booking lookup and always returns', () => {
    const at = s.indexOf('const memberClaim = await memberClaimFor(ticketCode)')
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(s.indexOf('// ── Lookup registration by ticketCode'))
    const branch = s.slice(at, s.indexOf('// ── Lookup registration by ticketCode'))
    // refused · admitted/already · (Phase 6) a member-intended offline replay the server cannot resolve · and
    // (final-audit) an OLD queued leader code without a memberId, kept as a conflict.
    expect(branch.match(/return NextResponse\.json/g)).toHaveLength(4)
    expect(branch).toContain("error: 'MEMBER_SCAN_REQUIRED'")
    expect(branch).toContain("error: 'MEMBER_CHECKIN_UNAVAILABLE'")
  })
})

describe('memberCheckin — server-side guards and the transaction', () => {
  const s = src('lib/checkin/memberCheckin.ts')
  it('the claim is only consulted with the flag on', () => {
    expect(s).toMatch(/memberClaimFor[\s\S]{0,200}if \(!await isTeamMembersV2Enabled\(\)\) return null/)
  })
  it('workspace, event, gate scope and readiness are checked; booking eligibility re-checked inside the transaction', () => {
    for (const code of ['TICKET_NOT_FOUND', 'WRONG_EVENT', 'EVENT_NOT_ASSIGNED', 'EVENT_NOT_ACCEPTING_CHECKINS', 'MEMBER_INACTIVE']) expect(s).toContain(code)
    expect(s).toContain('isEventSlugInScope')
    expect(s).toMatch(/runTransaction[\s\S]*checkInBlockReason/)
  })
  it('writes only THIS member, the booking summary, and an append-only history entry', () => {
    expect(s).toMatch(/txn\.update\(memberRef/)
    expect(s).toMatch(/txn\.create\(regRef\.collection\(CHECKIN_HISTORY_SUBCOLLECTION\)/)
    expect(s).toContain("scope: 'member'")
    expect(s).toContain("checkedInSource: 'members'")
  })
})

describe('booking-level operations on a member-model team', () => {
  const r = src('lib/firebase/firestore/registrations.ts')
  it('check-in and undo refuse a member-model booking; undo always refuses once members were admitted', () => {
    expect(r).toContain('export class MemberLevelCheckinError')
    // Final-audit H5 — flag on: any member-model booking; whatever the flag: once member attendance is recorded.
    expect(r).toMatch(/memberModel === MEMBER_MODEL_V2\) \|\| memberAttendanceRecorded\(reg as unknown as Record<string, unknown>\)\) throw new MemberLevelCheckinError\(\)/)
    expect(r).toMatch(/mc\.memberModel === MEMBER_MODEL_V2\) \|\| memberAttendanceRecorded\(reg as unknown as Record<string, unknown>\)\) throw new MemberLevelCheckinError\(\)/)
  })
  it.each([
    'app/api/checkin/correct/route.ts',
    'app/api/checkin/undo/route.ts',
    'app/api/organizer/registrations/[registrationId]/undo-checkin/route.ts',
  ])('%s maps the refusal to a 409 MEMBER_LEVEL_CHECKIN', p => {
    expect(src(p)).toMatch(/instanceof MemberLevelCheckinError\)[\s\S]{0,120}'MEMBER_LEVEL_CHECKIN' \}, \{ status: 409 \}/)
  })
  it('bulk check-in labels the refusal', () => {
    expect(src('app/api/organizer/events/[eventId]/registrations/bulk/route.ts')).toContain("instanceof MemberLevelCheckinError) return 'Team members check in individually'")
  })
})

describe('Phase 6 — offline member check-in', () => {
  const sync = src('lib/checkin/offlineSync.ts')
  const hook = src('lib/checkin/useOfflineCheckin.ts')
  const cache = src('app/api/checkin/cache/route.ts')
  const scan = src('app/api/checkin/scan/route.ts')
  const work = src('components/checkin/workspace/CheckinWorkspace.tsx')
  it('the cache ships member tickets only with the flag on, and drops the booking-level entry they cover', () => {
    expect(cache).toMatch(/if \(await isTeamMembersV2Enabled\(\)\) \{/)
    expect(cache).toContain('attendees = [...attendees.filter(a => !covered.has(a.registrationId)), ...memberEntries]')
  })
  it('an offline member scan queues ONE member with its identity, and never the booking', () => {
    expect(hook).toContain('if (att.member) {')
    expect(hook).toContain('memberId: m.memberId, memberIndex: m.memberIndex, teamSize: m.teamSize, teamName: m.teamName,')
    expect(hook).toContain('idempotencyKey: newScanId(),')
  })
  it('the replay names the member, the scan and the device; the server refuses a member scan it cannot resolve', () => {
    expect(sync).toContain("...(item.memberId ? { memberId: item.memberId } : {}),")
    expect(sync).toContain("...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),")
    expect(scan).toContain("if (replayMemberId) {\n    return NextResponse.json({ success: false, error: 'MEMBER_CHECKIN_UNAVAILABLE' }, { status: 409 })")
  })
  it('the gate lists each offline scan with its own state', () => {
    expect(work).toContain('data-testid="offline-scans"')
    expect(work).toContain('const state = scanSyncState(s)')
  })
})

describe('gate UI', () => {
  it('confirmation shows team position + booking and states a legacy group admission distinctly', () => {
    const c = src('components/checkin/AttendeeConfirmation.tsx')
    expect(c).toContain('Member ${attendee.member.memberIndex} of ${attendee.member.teamSize}')
    expect(c).toContain('<Row label="Booking"')
    expect(c).toContain('data-testid="member-legacy-group"')
  })
  it('a member card never promises an identifier step: no identifier box, and the button is a direct "Check In"', () => {
    const c = src('components/checkin/AttendeeConfirmation.tsx')
    expect(c).toContain('{!blocked && !attendee.member && (')
    expect(c).toContain("{assigned || attendee.member ? 'Check In' : 'Continue'}")
  })
  it('a member admission says only this member was admitted, and never offers booking-level undo', () => {
    const w = src('components/checkin/workspace/CheckinWorkspace.tsx')
    expect(w).toContain('Individual check-in — only this team member was admitted.')
    expect(w).toContain('!confirm.member ? () => void undo(')
    expect(w).toContain('MEMBER_LEVEL_CHECKIN:')
  })
})
