// Team Registration 2.0 · final-audit corrections — the PURE rules, the index definitions and source pins.
// Behaviour on Firestore: tests/emulator/teamAuditFixes.emu.test.ts. Browser: scripts/qa/teamAuditFixesBrowserQa.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// ── A recording fake of the Admin SDK: every query the team code builds is captured with its filters and aggregate ──
type Recorded = { collection: string; eq: string[]; sum: string | null; kind: 'count' | 'sum' | 'get' }
const rec = vi.hoisted(() => ({ queries: [] as Recorded[], flag: true }))
vi.mock('@/lib/firebase/admin', () => {
  const make = (collection: string, eq: string[]): unknown => ({
    where: (f: string, op: string) => { if (op !== '==') throw new Error(`non-equality filter ${f} ${op}`); return make(collection, [...eq, f]) },
    limit: () => make(collection, eq),
    count: () => ({ get: async () => { rec.queries.push({ collection, eq, sum: null, kind: 'count' }); return { data: () => ({ count: 0 }) } } }),
    aggregate: (spec: Record<string, { _field?: string; field?: string }>) => ({
      get: async () => {
        const a = Object.values(spec)[0] as unknown as { aggregateType?: string; _field?: { segments?: string[] } | string; field?: string }
        const field = typeof a._field === 'string' ? a._field : Array.isArray((a._field as { segments?: string[] })?.segments) ? (a._field as { segments: string[] }).segments.join('.') : String((a as { fieldPath?: string }).fieldPath ?? a.field ?? '')
        rec.queries.push({ collection, eq, sum: field, kind: 'sum' })
        return { data: () => ({ v: 0, size: 0, adjust: 0 }) }
      },
    }),
    get: async () => { rec.queries.push({ collection, eq, sum: null, kind: 'get' }); return { size: 0, docs: [], data: () => ({}), exists: false } },
    doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }),
  })
  return { adminDb: { collection: (c: string) => make(c, []) }, adminAuth: {} }
})
vi.mock('@/lib/config/resolveFeatureFlags', () => ({ getFeatureFlags: async () => ({ teamMembersV2: rec.flag }) }))

import { AggregateField } from 'firebase-admin/firestore'
import { computeTeamExtraCounts } from '@/lib/registrations/teamExtraCounts'
import { readTeamAnalytics } from '@/lib/analytics/teamAnalytics'
import {
  teamAwareCertificateTargets, certificateTargetsOfBooking, memberCertificateInput, isLeaderMemberId, selectMemberTargets,
} from '@/lib/certificates/memberCertificates'
import { memberAttendanceRecorded } from '@/lib/registrations/teamMembers'
import { bookingRequiresToken, bookingAccessAllowed, bookingTicketPageUrl } from '@/lib/tickets/bookingAccess'
import { signTicketToken } from '@/lib/tickets/generate'
import { cardFieldsForSubject } from '@/lib/printAssets/generationJob'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const indexes = (JSON.parse(readFileSync(join(process.cwd(), 'firestore.indexes.json'), 'utf8')) as {
  indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string }> }>
}).indexes.filter(i => i.queryScope === 'COLLECTION').map(i => ({ col: i.collectionGroup, fields: i.fields.map(f => f.fieldPath).filter(f => f !== '__name__') }))

const setEq = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x))
/** A declared index serves this query: equality fields first (any order), then the summed field. */
function served(q: Recorded): boolean {
  const k = new Set(q.eq).size
  if (q.kind !== 'sum' && k <= 1) return true                          // single-field index (automatic)
  return indexes.some(i => i.col === q.collection
    && setEq(i.fields.slice(0, k), [...new Set(q.eq)])
    && (q.kind !== 'sum' || i.fields[k] === q.sum))
}

describe('B1 · every team aggregate is served by a DECLARED composite index (derived from the real query builders)', () => {
  beforeEach(() => { rec.queries = []; rec.flag = true })
  it('the AggregateField shape the fake reads is the SDK’s own', () => {
    const a = AggregateField.sum('team.size') as unknown as Record<string, unknown>
    expect(JSON.stringify(a)).toContain('team.size')
  })
  it('people counts (reconciler / capacity switch): confirmed + reserved, event + per pass', async () => {
    await computeTeamExtraCounts('ev', ['p1', 'p2'])
    const sums = rec.queries.filter(q => q.kind === 'sum')
    expect(sums.length).toBe(12)                                       // 2 fields × (2 event + 2×2 pass) queries
    expect(new Set(sums.map(q => q.sum))).toEqual(new Set(['team.size', 'headcountAdjust']))
    const unserved = rec.queries.filter(q => !served(q))
    expect(unserved).toEqual([])
  })
  it('team analytics', async () => {
    await readTeamAnalytics({ eventSlug: 'ev', organizerUid: 'o', capacityUnit: 'person', passes: [{ id: 'p1', name: 'P' }] }).catch(() => null)
    expect(rec.queries.length).toBeGreaterThan(8)
    expect(rec.queries.filter(q => !served(q))).toEqual([])
  })
  it('certificate scope targets (H1) — both scopes', async () => {
    await teamAwareCertificateTargets('o', 'ev', 'checked_in')
    await teamAwareCertificateTargets('o', 'ev', 'all')
    const agg = rec.queries.filter(q => q.kind !== 'get')
    expect(agg.length).toBeGreaterThanOrEqual(8)
    expect(rec.queries.filter(q => !served(q))).toEqual([])
  })
  it('the reconciler isolates a failed people count (reported unverifiable, values kept) — pinned', () => {
    const s = src('lib/reconciliation/events.ts')
    expect(s).toContain('computeTeamExtraCounts(slug, passIds).catch(')
    expect(s).toContain("incomplete?.push(unverifiable('event', slug, 'teamExtraCounts',")
    expect(s).toContain('if (extras && num(c.teamExtraCount) !== extras.teamExtraCount)')
    expect(s).toContain("...(incomplete.length ? { unverifiable: incomplete } : {})")
    expect(src('app/api/organizer/events/[eventId]/edit/route.ts')).toContain("code: 'CAPACITY_COUNT_UNAVAILABLE'")
  })
})

describe('H5 · member attendance recorded on the booking (flag-independent)', () => {
  const ts = (ms: number) => ({ toMillis: () => ms })
  it('any individual admission', () => {
    expect(memberAttendanceRecorded({ memberCheckin: { admitted: 1 } })).toBe(true)
    expect(memberAttendanceRecorded({ memberCheckin: { admitted: 0 } })).toBe(false)
  })
  it('a legacy group admission = checked in at booking level BEFORE the migration', () => {
    const migrated = { memberModel: 'v2', checkedIn: true, checkedInSource: 'qr', memberMigration: { migratedAt: ts(2000) } }
    expect(memberAttendanceRecorded({ ...migrated, checkedInAt: ts(1000) })).toBe(true)
    expect(memberAttendanceRecorded({ ...migrated, checkedInAt: ts(3000) })).toBe(false)   // a later group check-in
    expect(memberAttendanceRecorded({ ...migrated, checkedInAt: ts(1000), checkedInSource: 'members' })).toBe(false)
  })
  it('individual and unmigrated bookings never', () => {
    expect(memberAttendanceRecorded({ checkedIn: true, checkedInSource: 'qr' })).toBe(false)
    expect(memberAttendanceRecorded(null)).toBe(false)
  })
  it('applied to check-in, undo and the scan route regardless of the flag', () => {
    const r = src('lib/firebase/firestore/registrations.ts')
    expect(r.match(/memberAttendanceRecorded\(reg as unknown as Record<string, unknown>\)\) throw new MemberLevelCheckinError\(\)/g)?.length).toBe(2)
    const s = src('app/api/checkin/scan/route.ts')
    expect(s).toContain("if (memberAttendanceRecorded(fresh as unknown as Record<string, unknown>)) return { kind: 'member_level' }")
    expect(src('lib/checkin/memberCheckin.ts')).toContain("if (reg.checkedIn === true && reg.checkedInSource !== 'members') return { kind: 'already', sameScan: false }")
  })
  it('old offline queue (leader code, no memberId) becomes a conflict — never a silent single or team admission', () => {
    const s = src('app/api/checkin/scan/route.ts')
    expect(s.indexOf("error: 'MEMBER_SCAN_REQUIRED'")).toBeLessThan(s.indexOf('const out = await admitMember({'))
    expect(s).toContain('if (memberClaim && isOfflineReplay && !replayMemberId) {')
  })
})

describe('H1 · certificates per booking in a scope', () => {
  const team = (o: Record<string, unknown> = {}) => ({ memberModel: 'v2', headcount: 5, ...o })
  it('a 2-of-5 team yields exactly 2 in checked_in; 5 in all', () => {
    expect(certificateTargetsOfBooking(team({ memberCheckin: { admitted: 2, total: 5, complete: false } }), 'checked_in', true)).toBe(2)
    expect(certificateTargetsOfBooking(team(), 'all', true)).toBe(5)
  })
  it('a team admitted as a group (legacy) yields every active member; a team completed by members yields its admitted', () => {
    expect(certificateTargetsOfBooking(team({ checkedIn: true, checkedInSource: 'qr' }), 'checked_in', true)).toBe(5)
    expect(certificateTargetsOfBooking(team({ checkedIn: true, checkedInSource: 'members', memberCheckin: { admitted: 5 } }), 'checked_in', true)).toBe(5)
    expect(certificateTargetsOfBooking(team(), 'checked_in', true)).toBe(0)
  })
  it('individuals — and everything with the flag off — exactly as before', () => {
    expect(certificateTargetsOfBooking({ checkedIn: true }, 'checked_in', true)).toBe(1)
    expect(certificateTargetsOfBooking({ checkedIn: false }, 'checked_in', true)).toBe(0)
    expect(certificateTargetsOfBooking(team({ checkedIn: true, checkedInSource: 'qr' }), 'checked_in', false)).toBe(1)
    expect(certificateTargetsOfBooking(team(), 'all', false)).toBe(1)
  })
  it('per-member selection: only admitted members in checked_in', () => {
    const m = (i: number, state: string, status = 'active') => ({ memberId: `r_m${i}`, memberIndex: i, name: `M${i}`, ticketCode: `C${i}`, status, checkin: { state } }) as never
    const t = selectMemberTargets([m(1, 'checked_in'), m(2, 'checked_in'), m(3, 'not_checked_in'), m(4, 'not_checked_in'), m(5, 'not_checked_in')], { requireAttendance: true })
    expect(t.map(x => x.memberId)).toEqual(['r_m1', 'r_m2'])
  })
  it('the job pages every confirmed booking when the flag is on (and filters by the rule); unchanged when off', () => {
    const j = src('lib/certificates/jobs.ts')
    expect(j).toContain("if (job.scope === 'checked_in' && !membersOn) q = q.where('checkedIn', '==', true)")
    expect(j).toContain("certificateTargetsOfBooking(r as unknown as Record<string, unknown>, 'checked_in', true) > 0")
  })
})

describe('H2 · member certificate data isolation', () => {
  const base = { registrationId: 'r', attendeeName: 'Lead', attendeeEmail: 'lead@x.in', ticketCode: 'L', bibNumber: '101', distance: '10K', finishTime: '00:41:10', position: '3', category: 'M30', attendeePhotoKey: 'photos/lead.jpg' } as never
  it('a member gets their own identity and NONE of the lead’s participant data', () => {
    const v = memberCertificateInput(base, { memberId: 'r_m3', name: 'Chen', email: '', ticketCode: 'C3', attended: true })
    expect(v).toMatchObject({ attendeeName: 'Chen', ticketCode: 'C3', memberId: 'r_m3', bibNumber: '', distance: '', finishTime: '', position: '', category: '' })
    expect((v as { attendeePhotoKey?: string }).attendeePhotoKey).toBeUndefined()
  })
  it('the lead keeps the booking’s own values (they are theirs)', () => {
    const v = memberCertificateInput(base, { memberId: 'r_m1', name: 'Lead', email: 'lead@x.in', ticketCode: 'L', attended: true })
    expect(v).toMatchObject({ bibNumber: '101', finishTime: '00:41:10', attendeePhotoKey: 'photos/lead.jpg' })
    expect(isLeaderMemberId('r', 'r_m1')).toBe(true)
    expect(isLeaderMemberId('r', 'r_m5')).toBe(false)
  })
})

describe('H3 · the lead’s certificate delivery', () => {
  it('email: member 1 with the booking’s own address is the booking holder; WhatsApp: member 1 uses the booking phone', () => {
    expect(src('lib/certificates/email.ts')).toContain("certificate.memberId === `${certificate.registrationId}_m1`")
    // CERT-P4 — the WhatsApp is sent by a confirmed delivery, still only to the booking holder (member 1 included)
    expect(src('lib/certificates/deliveryRecipients.ts')).toContain('!c.memberId || c.memberId === `${c.registrationId}_m1`')
    expect(src('lib/certificates/whatsapp.ts')).toContain('if (!isHolderCertificate(args)) return skipped(')
  })
})

describe('B2 · booking access', () => {
  it('only a member-model booking needs the signed token; any other booking is unchanged', () => {
    expect(bookingRequiresToken({ memberModel: 'v2' })).toBe(true)
    expect(bookingRequiresToken({})).toBe(false)
    expect(bookingAccessAllowed('r1', {}, undefined)).toBe(true)
    expect(bookingAccessAllowed('r1', { memberModel: 'v2' }, undefined)).toBe(false)
    expect(bookingAccessAllowed('r1', { memberModel: 'v2' }, signTicketToken('r1'))).toBe(true)
    expect(bookingAccessAllowed('r1', { memberModel: 'v2' }, signTicketToken('r2'))).toBe(false)   // another booking's token
    expect(bookingAccessAllowed('r1', { memberModel: 'v2' }, 'not-a-token')).toBe(false)
  })
  it('the holder’s email link carries the token only when needed', () => {
    expect(bookingTicketPageUrl('https://x', 'r1', {})).toBe('https://x/tickets/r1')
    expect(bookingTicketPageUrl('https://x', 'r1', { memberModel: 'v2' })).toBe(`https://x/tickets/r1?token=${signTicketToken('r1')}`)
    for (const f of ['lib/registrations/sendConfirmationEmail.ts', 'lib/registrations/sendApprovalEmail.ts', 'lib/registrations/resendTicketEmail.ts']) {
      expect(src(f), f).toContain('bookingTicketPageUrl(')
      expect(src(f), f).not.toMatch(/ticketPageUrl:\s*`\$\{baseUrl\}\/tickets\//)
    }
    // EMAIL-REL-1 (production, merged with this feature): the organizer's retry no longer builds the email itself — it
    // re-arms and delivers the registration's ONE outbox message, which is sent by sendConfirmationEmail (above), so
    // the retried email carries the same token-aware link. The route must not build a ticket link of its own.
    const retry = src('app/api/organizer/email-logs/[logId]/retry/route.ts')
    expect(retry).toContain('rearmConfirmationForRetry(')
    expect(retry).toContain('deliverAttendeeNow(')
    expect(retry).not.toMatch(/ticketPageUrl\s*:/)
    expect(retry).not.toMatch(/\/tickets\/\$\{/)
  })
  it('page, certificate download and lookup are gated; member views carry no booking code', () => {
    expect(src('app/tickets/[registrationId]/page.tsx')).toContain('if (!bookingAccessAllowed(registrationId, reg as { memberModel?: unknown }, bookingToken)) {')
    expect(src('app/api/certificates/download/[registrationId]/route.ts')).toContain("bookingAccessAllowed(registrationId, reg as { memberModel?: unknown }, req.nextUrl.searchParams.get('access'))")
    expect(src('app/api/events/[slug]/tickets/lookup/route.ts')).toContain('downloadUrl:  lead ?? ')
    for (const f of ['lib/tickets/memberTickets.ts', 'app/tickets/[registrationId]/members/[memberId]/page.tsx', 'lib/attendee/data.ts']) expect(src(f), f).not.toContain('bookingRef')
  })
})

describe('ID-card contact privacy', () => {
  const reg = { attendee: { name: 'Lead', email: 'lead@x.in', phone: '+91 90000 00001' }, ticketCode: 'L', passName: 'P', eventName: 'E', status: 'confirmed' } as never
  const member = (o: Record<string, unknown>) => ({ memberId: 'r_m2', registrationId: 'r', memberIndex: 2, role: 'member', name: 'Chen', email: 'chen@x.in', phoneNormalized: '+919000000002', ticketCode: 'C2', qrValue: 'Q', teamName: 'T', teamSize: 3, status: 'active', ...o }) as never
  it('a member card prints no typed contact; a verified, consented email only', () => {
    const f = cardFieldsForSubject('ev', { registrationId: 'r', reg, member: member({}) })
    expect([f.email, f.phone]).toEqual(['', ''])
    const v = cardFieldsForSubject('ev', { registrationId: 'r', reg, member: member({ contactConsent: { email: { state: 'opted_in', verifiedVia: 'attendee_email_otp', address: 'chen@x.in' } } }) })
    expect([v.email, v.phone]).toEqual(['chen@x.in', ''])
  })
  it('the lead’s card prints the booking’s own contact; never on a teammate’s', () => {
    const lead = cardFieldsForSubject('ev', { registrationId: 'r', reg, member: member({ memberId: 'r_m1', memberIndex: 1, role: 'leader', email: 'lead@x.in' }) })
    expect(lead.email).toBe('lead@x.in')
    const mate = cardFieldsForSubject('ev', { registrationId: 'r', reg, member: member({}) })
    expect(JSON.stringify(mate)).not.toContain('lead@x.in')
    expect(JSON.stringify(mate)).not.toContain('90000 00001')
  })
})

describe('Replacement position', () => {
  it('a replacement takes the replaced member’s position; its id is new', () => {
    const s = src('lib/registrations/memberLifecycle.ts')
    expect(s).toContain('const position = m.memberIndex')
    expect(s).toContain('memberId: newId, registrationId: regRef.id, memberIndex: position,')
    expect(s).toContain('const newId = memberDocId(regRef.id, ids.length + 1)')
  })
})
