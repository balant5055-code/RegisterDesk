// Team Registration 2.0 · Phase 7 — individual member tickets, notifications and certificates: the PURE rules and
// source pins. Behaviour against Firestore: tests/emulator/teamMembersTickets.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
import { signTicketToken } from '@/lib/tickets/generate'
import {
  signMemberTicketToken, verifyMemberTicketToken, memberTicketHolder, memberTicketValidity, memberBelongs, memberTicketLinks,
} from '@/lib/tickets/memberTickets'
import { memberEmailDelivery, memberWhatsAppDelivery } from '@/lib/registrations/memberContact'
import { certificateClaimId } from '@/lib/certificates/id'
import { selectMemberTargets, memberAttended, memberCertificateInput } from '@/lib/certificates/memberCertificates'
import { teamTicketsBlock } from '@/lib/email/templates/teamTickets'
import { readAttendeeAudience, memberTicketOutboxId } from '@/lib/notifications/attendeeOutbox'
import type { RegistrationMemberDoc } from '@/lib/registrations/teamMembers'
import type { RegistrationDocument } from '@/lib/registrations/types'
import type { GenerateContextInput } from '@/lib/certificates/generate'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const member = (o: Partial<RegistrationMemberDoc> = {}): RegistrationMemberDoc => ({
  memberId: 'r1_m2', registrationId: 'r1', memberIndex: 2, role: 'member', isCaptain: false, organizerUid: 'org', eventSlug: 'ev',
  passId: 'p', passName: 'P', name: 'Bala', nameLower: 'bala', teamName: 'Rockets', teamNameLower: 'rockets', teamSize: 3,
  ticketCode: 'RD-M2', qrValue: 'RD:ev:r1:RD-M2', status: 'active', checkin: { state: 'not_checked_in' }, schemaVersion: 1, ...o,
})
const reg = (o: Record<string, unknown> = {}) => ({
  status: 'confirmed', paymentStatus: 'paid', organizerUid: 'org', eventSlug: 'ev', ticketCode: 'RD-LEAD', passName: 'P', eventName: 'E',
  memberModel: 'v2', memberIds: ['r1_m1', 'r1_m2', 'r1_m3'], attendee: { name: 'Lead', email: 'lead@x.test' }, ...o,
}) as unknown as RegistrationDocument

describe('member ticket capability', () => {
  it('a member token opens THAT member only; a booking token opens its own members; nothing crosses bookings', () => {
    const mt = signMemberTicketToken('r1_m2')
    expect(verifyMemberTicketToken('r1_m2', mt)).toBe(true)
    expect(verifyMemberTicketToken('r1_m3', mt)).toBe(false)
    expect(memberTicketHolder('r1', 'r1_m2', mt)).toBe('member')
    expect(memberTicketHolder('r1', 'r1_m3', mt)).toBeNull()
    expect(memberTicketHolder('r1', 'r1_m3', signTicketToken('r1'))).toBe('booking')
    expect(memberTicketHolder('r2', 'r1_m3', signTicketToken('r1'))).toBeNull()
    expect(memberTicketHolder('r1', 'r1_m2', '')).toBeNull()
  })
  it('domain-separated: a member token is never a booking token (and the reverse)', () => {
    expect(signMemberTicketToken('r1')).not.toBe(signTicketToken('r1'))
    expect(verifyMemberTicketToken('r1_m2', signTicketToken('r1_m2'))).toBe(false)
  })
  it('links carry the capability and nothing else', () => {
    expect(memberTicketLinks('r1', 'r1_m2', 'tok')).toEqual({
      pageUrl: '/tickets/r1/members/r1_m2?token=tok', pdfUrl: '/api/tickets/r1/members/r1_m2/pdf?token=tok' })
  })
})

describe('member ticket validity = the parent booking’s (the gate’s rule)', () => {
  it('a confirmed booking: valid; refunded / cancelled: voided (no QR)', () => {
    expect(memberTicketValidity(reg(), member())).toMatchObject({ valid: true, voided: false })
    expect(memberTicketValidity(reg({ paymentStatus: 'refunded' }), member())).toMatchObject({ valid: false, voided: true, label: 'Refunded' })
    expect(memberTicketValidity(reg({ status: 'cancelled' }), member())).toMatchObject({ valid: false, voided: true, label: 'Cancelled' })
    expect(memberTicketValidity(reg({ status: 'pending' }), member())).toMatchObject({ valid: false, voided: false })
  })
  it('a member no longer on the team: voided', () => {
    expect(memberTicketValidity(reg(), member({ status: 'removed' as never }))).toMatchObject({ valid: false, voided: true })
  })
  it('belongs only to its own booking, workspace and event, on the member model', () => {
    expect(memberBelongs(member(), 'r1', reg())).toBe(true)
    expect(memberBelongs(member(), 'r2', reg())).toBe(false)
    expect(memberBelongs(member({ organizerUid: 'other' }), 'r1', reg())).toBe(false)
    expect(memberBelongs(member({ eventSlug: 'other' }), 'r1', reg())).toBe(false)
    expect(memberBelongs(member(), 'r1', reg({ memberModel: undefined }))).toBe(false)
    expect(memberBelongs(member({ memberId: 'r1_m9' }), 'r1', reg())).toBe(false)
  })
})

describe('direct member contact needs a VERIFIED contact AND consent', () => {
  const consent = (address: string) => ({ email: { address, state: 'opted_in' as const, verifiedVia: 'attendee_email_otp' as const, at: null } })
  it('the leader-typed email alone is never enough', () => {
    expect(memberEmailDelivery(member({ email: 'b@x.test' }))).toEqual({ ok: false, reason: 'not_verified_or_no_consent' })
    expect(memberEmailDelivery(member())).toEqual({ ok: false, reason: 'no_email' })
  })
  it('verified + consented for THIS address: deliverable; a changed address voids the consent', () => {
    expect(memberEmailDelivery({ ...member({ email: 'b@x.test' }), contactConsent: consent('b@x.test') })).toEqual({ ok: true, to: 'b@x.test' })
    expect(memberEmailDelivery({ ...member({ email: 'new@x.test' }), contactConsent: consent('b@x.test') })).toEqual({ ok: false, reason: 'contact_changed' })
    expect(memberEmailDelivery({ ...member({ email: 'b@x.test', status: 'removed' as never }), contactConsent: consent('b@x.test') })).toMatchObject({ ok: false })
  })
  it('WhatsApp is never sent to a member directly (no verified phone)', () => {
    expect(memberWhatsAppDelivery()).toEqual({ ok: false, reason: 'phone_not_verified' })
  })
})

describe('member ticket notification on the outbox', () => {
  it('one deterministic id per member; the stored audience round-trips; malformed ones are refused', () => {
    expect(memberTicketOutboxId('r1_m2')).toBe('member_ticket_r1_m2')
    expect(memberTicketOutboxId('r1_m2')).toBe(memberTicketOutboxId('r1_m2'))
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'member_ticket', registrationId: 'r1', memberId: 'r1_m2' }))
      .toEqual({ kind: 'attendee', notification: 'member_ticket', registrationId: 'r1', memberId: 'r1_m2' })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'member_ticket', registrationId: 'r1' })).toBeNull()
  })
})

describe('the leader’s team block in the confirmation email', () => {
  it('absent ⇒ nothing (every other email byte-identical); present ⇒ names, positions, codes, links — escaped, no contacts', () => {
    expect(teamTicketsBlock(undefined)).toBe('')
    const html = teamTicketsBlock({ teamName: 'Rock<s>', members: [
      { name: 'Asha', memberIndex: 1, teamSize: 2, role: 'leader', ticketCode: 'RD-1', ticketPageUrl: 'https://x/t?a=1&b=2' },
      { name: '<b>Bala</b>', memberIndex: 2, teamSize: 2, role: 'member', ticketCode: 'RD-2', ticketPageUrl: 'https://x/t2' },
    ] })
    expect(html).toContain('Rock&lt;s&gt;')
    expect(html).toContain('&lt;b&gt;Bala&lt;/b&gt;')
    expect(html).toContain('Member 2 of 2')
    expect(html).toContain('RD-2')
    expect(html).not.toMatch(/@/)
  })
})

describe('certificates per member', () => {
  it('the individual claim id is byte-identical to before; each member has its own', () => {
    const legacy = createHash('sha256').update('e|r1|participation').digest('hex')
    expect(certificateClaimId('e', 'r1', 'participation')).toBe(legacy)
    expect(certificateClaimId('e', 'r1', 'participation', null)).toBe(legacy)
    const a = certificateClaimId('e', 'r1', 'participation', 'r1_m2'), b = certificateClaimId('e', 'r1', 'participation', 'r1_m3')
    expect(a).not.toBe(legacy)
    expect(a).not.toBe(b)
  })
  it('attendance is the member’s own (checked in, or admitted with the team before members existed)', () => {
    expect(memberAttended(member())).toBe(false)
    expect(memberAttended(member({ checkin: { state: 'checked_in' } as never }))).toBe(true)
    expect(memberAttended(member({ checkin: { state: 'legacy_group', groupAdmittedAt: null, groupAdmittedBy: null, groupSource: null } }))).toBe(true)
  })
  it('targets: active members; with attendance required, only those who attended', () => {
    const ms = [member({ memberId: 'r1_m1', memberIndex: 1, checkin: { state: 'checked_in' } as never }), member(), member({ memberId: 'r1_m3', memberIndex: 3, status: 'removed' as never })]
    expect(selectMemberTargets(ms, { requireAttendance: false }).map(t => t.memberId)).toEqual(['r1_m1', 'r1_m2'])
    expect(selectMemberTargets(ms, { requireAttendance: true }).map(t => t.memberId)).toEqual(['r1_m1'])
  })
  it('a member certificate carries the member’s identity on the booking’s context', () => {
    const base = { registrationId: 'r1', attendeeName: 'Lead', attendeeEmail: 'lead@x.test', ticketCode: 'RD-LEAD', eventName: 'E' } as GenerateContextInput
    expect(memberCertificateInput(base, { memberId: 'r1_m2', name: 'Bala', email: '', ticketCode: 'RD-M2', attended: false }))
      .toMatchObject({ registrationId: 'r1', attendeeName: 'Bala', attendeeEmail: '', ticketCode: 'RD-M2', memberId: 'r1_m2', eventName: 'E' })
  })
})

describe('source pins', () => {
  it('a member certificate is never sent by WhatsApp (no verified phone) — except the lead’s own (final-audit H3)', () => {
    // Member 1 IS the booking holder: the booking's phone is theirs. CERT-P4: only a confirmed delivery sends it.
    expect(src('lib/certificates/generate.ts')).not.toContain('sendCertificateWhatsApp')
    expect(src('lib/certificates/whatsapp.ts')).toContain('if (!isHolderCertificate(args)) return skipped(')
  })
  it('a member certificate is emailed only to a verified + consented address', () => {
    const s = src('lib/certificates/email.ts')
    expect(s).toContain('const withheld = await memberCertificateWithheld(certificate)')
    expect(s.indexOf('memberCertificateWithheld(certificate)')).toBeLessThan(s.indexOf('claimCertificateEmail(certificate.certificateId'))
  })
  it('the public lookup: a member code returns that member only; the leader’s code keeps the booking’s ticket; phone alone never a member', () => {
    const s = src('app/api/events/[slug]/tickets/lookup/route.ts')
    expect(s).toContain("if (claim && t && !(t.ok && t.member.role === 'leader')) {")
    expect(s).toMatch(/if \(idRaw\) \{\n    const claim = await memberClaimFor/)
  })
  it('the individual certificate lookup ignores member certificates', () => {
    expect(src('lib/certificates/firestore.ts')).toContain('const own = snap.docs.find(d => !(d.data() as { memberId?: unknown }).memberId && d.data().status !== \'replaced\')')
  })
})
