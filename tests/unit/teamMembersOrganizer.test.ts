// Team Registration 2.0 · Phase 4 — pure rules of the organizer member views, and source pins on the gate,
// the queries and the UI. Behaviour against Firestore: tests/emulator/teamMembersOrganizer.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
vi.mock('@/lib/checkin/operators', () => ({ resolveOperatorNames: async () => ({}) }))
import { effectiveMemberStatus, toMemberView, normalizeMemberQuery } from '@/lib/registrations/teamMembersQuery'
import type { RegistrationMemberDoc } from '@/lib/registrations/teamMembers'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const member = (o: Partial<RegistrationMemberDoc> = {}): RegistrationMemberDoc => ({
  memberId: 'r1_m2', registrationId: 'r1', memberIndex: 2, role: 'member', isCaptain: false, organizerUid: 'o', eventSlug: 'e',
  passId: 'p', passName: 'P', name: 'Bala', nameLower: 'bala', teamName: 'Rockets', teamNameLower: 'rockets', teamSize: 3,
  ticketCode: 'RD-M2', qrValue: 'RD:e:r1:RD-M2', status: 'active', checkin: { state: 'not_checked_in' }, schemaVersion: 1, ...o,
})

describe('effective status — the BOOKING decides whether a member is a live participant', () => {
  it.each([
    [{ status: 'confirmed', paymentStatus: 'paid' }, 'active'],
    [{ status: 'confirmed', paymentStatus: 'not_required' }, 'active'],
    [{ status: 'pending' }, 'booking_pending'],
    [{ status: 'cancelled' }, 'booking_cancelled'],
    [{ status: 'rejected' }, 'booking_rejected'],
    [{ status: 'confirmed', paymentStatus: 'refunded' }, 'booking_refunded'],
    [null, 'booking_missing'],
  ])('%j → %s', (parent, want) => expect(effectiveMemberStatus(member(), parent)).toBe(want))
  it('a non-active member of a live booking is not active either', () => {
    expect(effectiveMemberStatus(member({ status: 'cancelled' as never }), { status: 'confirmed' })).toBe('member_inactive')
  })
})

describe('member view', () => {
  it('projects identity, team, ticket and booking status — and NEVER a financial field', () => {
    const parent = { status: 'confirmed', paymentStatus: 'paid', amount: 120000, paymentId: 'pay_x', ticketCode: 'RD-LEAD', refundAmount: 0 }
    const v = toMemberView(member({ email: 'b@x.test', phoneNormalized: '9198' }), parent)
    expect(v).toMatchObject({ memberId: 'r1_m2', name: 'Bala', email: 'b@x.test', phone: '9198', ticketCode: 'RD-M2', effectiveStatus: 'active',
      registration: { id: 'r1', ticketCode: 'RD-LEAD', status: 'confirmed' } })
    expect(JSON.stringify(v)).not.toMatch(/amount|payment|refund|paise/i)
  })
  it('legacy-group admission is shown as the TEAM’s admission, with the operator’s name when known', () => {
    const at = { toDate: () => new Date('2026-10-04T06:30:00Z') }
    const v = toMemberView(member({ checkin: { state: 'legacy_group', groupAdmittedAt: at, groupAdmittedBy: 'op1', groupSource: 'qr' } }), { status: 'confirmed' }, { op1: 'Gate Meera' })
    expect(v.checkin).toEqual({ state: 'legacy_group', admittedAt: '2026-10-04T06:30:00.000Z', admittedBy: 'op1', admittedByName: 'Gate Meera', source: 'qr' })
    const bare = toMemberView(member({ checkin: { state: 'legacy_group', groupAdmittedAt: null, groupAdmittedBy: null, groupSource: null } }), { status: 'confirmed' })
    expect(bare.checkin).toEqual({ state: 'legacy_group', admittedAt: null, admittedBy: null, admittedByName: null, source: null })
  })
  it('an unrecognised check-in state is "unknown", never assumed to be checked in', () => {
    expect(toMemberView(member({ checkin: { state: 'something_new' } as never }), { status: 'confirmed' }).checkin).toEqual({ state: 'unknown' })
  })
})

describe('search normalisation — exactly as the member documents store values', () => {
  it.each([
    ['name', '  JOSÉ  ', 'jose'], ['team', 'Rock', 'rock'], ['email', ' A@B.Test ', 'a@b.test'],
    ['phone', '+91 (98765) 43210', '919876543210'], ['phone', '123', null], ['ticket', ' rd-ab 12 ', 'RD-AB12'],
    ['registration', 'abc-123_X', 'abc-123_X'], ['registration', 'a/b', null], ['name', '   ', null],
  ] as const)('%s %j → %j', (field, q, want) => expect(normalizeMemberQuery(field, q)).toBe(want))
})

describe('source pins — authorization, queries, UI', () => {
  it('the gate: registrations permission + event scope, THEN the flag, THEN the owned published event', () => {
    const g = src('lib/registrations/teamMembersAccess.ts')
    const a = g.indexOf("authorizeEvent(req, 'registrations', eventId)"), f = g.indexOf('isTeamMembersV2Enabled()'),
      d = g.indexOf("draft.status !== 'published'"), s = g.indexOf('resolveOwnedEventSlug(')
    expect(a).toBeGreaterThan(0); expect(a).toBeLessThan(f); expect(f).toBeLessThan(d); expect(d).toBeLessThan(s)
  })
  it('every member route goes through the gate before anything else', () => {
    for (const r of ['team-members/route.ts', 'team-members/[memberId]/route.ts', 'team-rosters/[registrationId]/route.ts']) {
      const s = src(`app/api/organizer/events/[eventId]/${r}`)
      const body = s.slice(s.indexOf('export async function GET'))
      expect(body.indexOf('authorizeTeamMembers(req, eventId)'), r).toBeGreaterThan(0)
      expect(body.indexOf('if (!access.ok) return access.response'), r).toBeLessThan(body.search(/listEventMembers|getMemberDetail|getBookingRoster|searchParams/))
    }
  })
  it('every returned member is re-checked against workspace AND event, member and parent', () => {
    const q = src('lib/registrations/teamMembersQuery.ts')
    expect(q).toContain('if (m.organizerUid !== workspaceUid || m.eventSlug !== eventSlug) return false')
    expect(q).toContain('if (parent && (parent.organizerUid !== workspaceUid || parent.eventSlug !== eventSlug)) return false')
    expect(q).toMatch(/\.where\('organizerUid', '==', workspaceUid\)\.where\('eventSlug', '==', eventSlug\)/)
  })
  it('queries are bounded and paginated — no event-wide load', () => {
    const q = src('lib/registrations/teamMembersQuery.ts')
    expect(q).toContain('export const MEMBER_PAGE_MAX = 50')
    expect(q).toContain('const MAX_SCAN_PER_PAGE = 400')
    expect(q).toMatch(/\.limit\(Math\.min\(want \* 2, 100\)\)/)
    expect(q).not.toMatch(/collection\(REGISTRATION_MEMBERS_COLLECTION\)\s*\.where\('eventSlug'[^)]*\)\s*\.get\(\)/)
  })
  it('each search shape has its composite index declared', () => {
    const idx = JSON.parse(src('firestore.indexes.json')) as { indexes: { collectionGroup: string; fields: { fieldPath: string; order?: string }[] }[] }
    const have = idx.indexes.filter(i => i.collectionGroup === 'registrationMembers').map(i => i.fields.map(f => `${f.fieldPath}:${f.order}`).join(','))
    for (const f of ['nameLower', 'teamNameLower', 'email', 'phoneNormalized']) {
      expect(have, f).toContain(`organizerUid:ASCENDING,eventSlug:ASCENDING,${f}:ASCENDING`)
    }
  })
  it('the UI shows nothing unless the server serves members: roster only for member-model bookings, button only after a successful probe', () => {
    const ui = src('app/(dashboard)/dashboard/events/[eventId]/registrations/TeamMembers.tsx')
    expect(ui).toContain("if (memberModel !== 'v2') return null")
    expect(ui).toContain('if (!enabled) return null')
    expect(ui).toContain('setEnabled(!!r?.ok)')
    const code = ui.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(l => !l.trim().startsWith('//')).join('\n')
    // Phase 10 — the ONE amount this UI shows is a cancelled member's refund REQUEST, computed by the server
    // (GET …/refund-request → `amountPaise`, and the member's own `refundRequest.amountPaise`). It never sends one, and
    // no payment, payment id or refund record appears.
    const phase10 = /refundRequest\.amountPaise|pre\.amountPaise|amountPaise\?: number/g
    expect(code.replace(phase10, '')).not.toMatch(/amount|paymentId|refundAmount/)
    expect(code).not.toMatch(/amountPaise\s*:/)
    const rc = src('app/(dashboard)/dashboard/events/[eventId]/registrations/RegistrationsClient.tsx')
    expect(rc).toContain('<TeamRosterPanel eventId={eventId} registrationId={reg.id}')
    expect(rc).toContain('<TeamMembersButton eventId={eventId} getToken={getToken}')
  })
  it('the registrations list API itself is untouched by Phase 4 (individual and unmigrated bookings keep their path)', () => {
    expect(src('app/api/organizer/events/[eventId]/registrations/route.ts')).not.toMatch(/registrationMembers|teamMembers/)
  })
})
