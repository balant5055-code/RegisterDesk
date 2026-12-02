// Team Registration 2.0 · Phase 10 — member cancellation, replacement, member refunds and team analytics: the PURE rules
// and source pins. Behaviour against Firestore: tests/emulator/teamMemberLifecycle.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { memberRefundPlan, MEMBER_REFUND_MESSAGES } from '@/lib/refunds/memberRefund'
import {
  parseMemberReason, parseReplacementPerson, nextMemberCheckinSummary, memberRefundStands, memberAdmitted,
} from '@/lib/registrations/memberLifecycle'
import { memberTicketValidity } from '@/lib/tickets/memberTickets'
import { effectiveMemberStatus, toMemberView } from '@/lib/registrations/teamMembersQuery'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const paidTeam = (over: Record<string, unknown> = {}) => ({
  paymentStatus: 'paid', status: 'confirmed', teamPricing: { unitPaise: 50000, quantity: 5, subtotalPaise: 250000 }, ...over,
})
const intentOf = (over: Record<string, unknown> = {}) => ({ amount: 250000, ...over })

describe('member refund amount — only what the booking’s own records establish', () => {
  it('5 × ₹500, no coupon, no attendee fees ⇒ the member’s place is ₹500', () => {
    expect(memberRefundPlan(paidTeam(), intentOf())).toEqual({ ok: true, amountPaise: 50000, unitPaise: 50000, quantity: 5 })
  })
  it('organizer-absorbed fees (attendee fee 0, charge = subtotal) do not block it', () => {
    expect(memberRefundPlan(paidTeam(), intentOf({ financials: { attendeeFeeTotalPaise: 0, organizerFeeTotalPaise: 6000 } })).ok).toBe(true)
  })
  it('a coupon on the booking ⇒ refused (no discount-allocation rule exists)', () => {
    for (const over of [{ couponCode: 'X' }, { discountAmount: 25000 }]) {
      expect(memberRefundPlan(paidTeam(over), intentOf())).toMatchObject({ ok: false, code: 'COUPON_ALLOCATION_UNDEFINED' })
    }
    expect(memberRefundPlan(paidTeam(), intentOf({ discountAmount: 1 }))).toMatchObject({ ok: false, code: 'COUPON_ALLOCATION_UNDEFINED' })
  })
  it('attendee-borne fees / taxes in the charge ⇒ refused (no fee-allocation rule exists)', () => {
    expect(memberRefundPlan(paidTeam(), intentOf({ amount: 259000 }))).toMatchObject({ ok: false, code: 'FEE_ALLOCATION_UNDEFINED' })
    expect(memberRefundPlan(paidTeam(), intentOf({ financials: { attendeeFeeTotalPaise: 9000 } }))).toMatchObject({ ok: false, code: 'FEE_ALLOCATION_UNDEFINED' })
  })
  it('not priced per participant (legacy / flag-off team, inconsistent breakdown) ⇒ refused', () => {
    expect(memberRefundPlan(paidTeam({ teamPricing: undefined }), intentOf())).toMatchObject({ ok: false, code: 'NOT_PRICED_PER_PARTICIPANT' })
    expect(memberRefundPlan(paidTeam({ teamPricing: { unitPaise: 50000, quantity: 5, subtotalPaise: 240000 } }), intentOf())).toMatchObject({ ok: false, code: 'NOT_PRICED_PER_PARTICIPANT' })
  })
  it('no captured payment (free, walk-in cash without an intent, refunded) ⇒ refused', () => {
    expect(memberRefundPlan(paidTeam({ paymentStatus: 'not_required' }), intentOf())).toMatchObject({ ok: false, code: 'NOT_PAID' })
    expect(memberRefundPlan(paidTeam(), null)).toMatchObject({ ok: false, code: 'NOT_PAID' })
    expect(memberRefundPlan(paidTeam({ paymentStatus: 'refunded' }), intentOf())).toMatchObject({ ok: false, code: 'NOT_PAID' })
  })
  it('every refusal explains itself', () => {
    for (const msg of Object.values(MEMBER_REFUND_MESSAGES)) expect(msg.length).toBeGreaterThan(20)
  })
})

describe('member actions — inputs', () => {
  it('a reason is required (3–500 characters)', () => {
    expect(parseMemberReason('  ').ok).toBe(false)
    expect(parseMemberReason('ok').ok).toBe(false)
    expect(parseMemberReason('Injured')).toEqual({ ok: true, reason: 'Injured' })
    expect(parseMemberReason('x'.repeat(501)).ok).toBe(false)
  })
  it('a replacement is validated like a team member at registration', () => {
    expect(parseReplacementPerson({ name: ' Asha ', email: 'ASHA@X.IN ' })).toEqual({ ok: true, person: { name: 'Asha', email: 'asha@x.in' } })
    expect(parseReplacementPerson({ name: '' }).ok).toBe(false)
    expect(parseReplacementPerson({ name: 'A', email: 'nope' }).ok).toBe(false)
    expect(parseReplacementPerson({ name: 'A', phone: 'abc' }).ok).toBe(false)
    expect(parseReplacementPerson(null).ok).toBe(false)
  })
})

describe('member check-in summary — the Phase 5 rule after the roster changes', () => {
  it('no summary (nobody scanned yet) stays absent', () => {
    expect(nextMemberCheckinSummary(undefined, 2)).toBeNull()
  })
  it('cancelling the last missing member completes the team; a replacement re-opens it', () => {
    expect(nextMemberCheckinSummary({ admitted: 2, total: 3, complete: false }, 2)).toEqual({ admitted: 2, total: 2, complete: true })
    expect(nextMemberCheckinSummary({ admitted: 2, total: 2, complete: true }, 3)).toEqual({ admitted: 2, total: 3, complete: false })
  })
  it('admitted = an individual check-in or a migrated group admission', () => {
    expect(memberAdmitted({ checkin: { state: 'checked_in' } as never })).toBe(true)
    expect(memberAdmitted({ checkin: { state: 'legacy_group' } as never })).toBe(true)
    expect(memberAdmitted({ checkin: { state: 'not_checked_in' } })).toBe(false)
  })
  it('a member refund request stands while open or processed; a rejected / failed one does not', () => {
    for (const s of ['pending_review', 'approved', 'processing', 'processed']) expect(memberRefundStands(s)).toBe(true)
    for (const s of ['rejected', 'failed', undefined]) expect(memberRefundStands(s)).toBe(false)
  })
})

describe('cancelled / replaced members are never valid', () => {
  const reg = { status: 'confirmed', paymentStatus: 'paid' } as never
  it('ticket: void for cancelled and replaced', () => {
    expect(memberTicketValidity(reg, { status: 'active' }).valid).toBe(true)
    for (const s of ['cancelled', 'replaced'] as const) expect(memberTicketValidity(reg, { status: s })).toMatchObject({ valid: false, voided: true })
  })
  it('participant status: inactive while the booking is live', () => {
    expect(effectiveMemberStatus({ status: 'cancelled' }, { status: 'confirmed' })).toBe('member_inactive')
  })
  it('the view carries the lifecycle (and shows an individual check-in, not "unknown")', () => {
    const v = toMemberView({
      memberId: 'r_m2', registrationId: 'r', memberIndex: 2, role: 'member', isCaptain: false, organizerUid: 'o', eventSlug: 'e',
      passId: 'p', passName: 'P', name: 'N', nameLower: 'n', teamName: 'T', teamNameLower: 't', teamSize: 3, ticketCode: 'C', qrValue: 'Q',
      status: 'replaced', checkin: { state: 'checked_in', at: '2026-11-12T00:00:00.000Z' } as never, schemaVersion: 1,
      cancellation: { at: '2026-11-12T01:00:00.000Z', by: 'u', workspaceUid: 'o', reason: 'Injured' }, replacedBy: 'r_m4',
      memberRefund: { requestId: 'rq', amountPaise: 50000, requestedAt: null, requestedBy: 'u' },
    }, { status: 'confirmed' })
    expect(v.checkin).toEqual({ state: 'checked_in', at: '2026-11-12T00:00:00.000Z' })
    expect(v).toMatchObject({ cancellation: { reason: 'Injured' }, replacedBy: 'r_m4', refundRequest: { requestId: 'rq', amountPaise: 50000 } })
  })
})

describe('source pins', () => {
  const life = src('lib/registrations/memberLifecycle.ts')
  it('one transaction per action; the leader, an admitted member and a non-confirmed booking are refused', () => {
    expect(life.match(/adminDb\.runTransaction/g)?.length).toBe(2)
    expect(life).toContain("'LEADER_NOT_CANCELLABLE'")
    expect(life).toContain("'LEADER_NOT_REPLACEABLE'")
    expect(life).toContain("'MEMBER_ALREADY_ADMITTED'")
    expect(life).toContain("'BOOKING_NOT_CONFIRMED'")
    expect(life).toContain("'MEMBER_PLACE_REFUNDED'")
    // The refund guard reads the REAL request collection (a hard-coded name once pointed at nothing).
    expect(life).toContain('adminDb.collection(REFUND_REQUESTS).doc(refundReq)')
  })
  it('the cancelled code stays claimed (never deleted, never reused); a replacement gets a new id and a new claim', () => {
    expect(life).not.toMatch(/ticketCodeClaims[^\n]*\.delete|txn\.delete/)
    expect(life).toContain('memberDocId(regRef.id, ids.length + 1)')
    expect(life).toContain("txn.create(claimRef, { registrationId: regRef.id, memberId: newId")
  })
  it('capacity moves through the Phase 9 counters and rule; the booking amount is never written', () => {
    expect(life).toContain('teamExtraDelta(String(reg.passId), 1, -1)')
    expect(life).toContain('teamExtraDelta(String(reg.passId), 1, 1)')
    expect(life).toContain("effectiveCapacityUnit(event as { capacityUnit?: unknown }, teamsOn)")
    expect(life).not.toMatch(/\bamount\s*:|teamPricing\s*:|paymentStatus\s*:/)
  })
  it('a replacement inherits no consent or verification', () => {
    const create = life.slice(life.indexOf('const doc: RegistrationMemberDoc'), life.indexOf('txn.create(adminDb.collection(REGISTRATION_MEMBERS_COLLECTION)'))
    expect(create.replace(/\/\/.*$/gm, '')).not.toMatch(/contactConsent\s*:|ticketEmailSentAt\s*:/)
  })
  it('member refunds go through the existing refund-request workflow, amount computed in its transaction', () => {
    const rr = src('lib/refunds/refundRequests.ts')
    expect(rr).toContain('const plan = memberRefundPlan(reg, intent)')
    expect(rr).toContain("if (amount > r.remainingPaise) return fail(422, 'AMOUNT_EXCEEDS_REFUNDABLE'")
    const route = src('app/api/organizer/events/[eventId]/team-members/[memberId]/refund-request/route.ts')
    expect(route).toContain('amountPaise: undefined')
    expect(route).not.toMatch(/body\.amount/)
  })
  it('every member route goes through the team-members gate (flag + registrations + ownership)', () => {
    for (const r of ['cancel', 'replace', 'refund-request']) {
      expect(src(`app/api/organizer/events/[eventId]/team-members/[memberId]/${r}/route.ts`)).toContain('authorizeTeamMembers(req, eventId)')
    }
  })
  it('analytics: aggregates only, no member contact fields; the reconciler counts member changes', () => {
    const a = src('lib/analytics/teamAnalytics.ts')
    expect(a).not.toMatch(/\.get\(\)\s*$|\.docs\b|email|phone/m)
    expect(src('lib/registrations/teamExtraCounts.ts')).toContain("AggregateField.sum('headcountAdjust')")
  })
})
