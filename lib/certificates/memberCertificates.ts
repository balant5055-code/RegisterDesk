// Team Registration 2.0 · Phase 7 — WHO, on a team booking, receives a certificate. Server-only.
//
// With teamMembersV2 on, a member-model booking is issued ONE certificate PER MEMBER (each with the member's own name
// and ticket code) instead of one for the booking. Everything else is the existing architecture, unchanged:
// generateCertificate, the same template / assignment rules / race results, the same capacity (one unit per
// certificate) and the same deterministic claim — keyed per member (lib/certificates/id.certificateClaimId), so a
// member never gets two certificates and members never collide with each other.
//
// Eligibility per member (on top of the booking's own — confirmed, not cancelled / rejected / refunded —
// assertRegistrationEligibleForCertificate): the member is still on the team, and, where attendance is required
// (the `checked_in` scope), THAT member attended — individually checked in, or admitted with the team before
// individual check-in existed (legacy_group). One member's attendance never earns another a certificate.
// Flag off, or a booking that is not on the member model: null — the caller issues exactly as before.

import { AggregateField, type Query } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import {
  isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION, MEMBER_MODEL_V2, type RegistrationMemberDoc,
} from '@/lib/registrations/teamMembers'
import { memberBelongs } from '@/lib/tickets/memberTickets'
import type { RegistrationDocument } from '@/lib/registrations/types'
import { EXCLUDING_PAYMENT_STATUSES } from './eligibility'
import type { GenerateContextInput } from './generate'

export interface MemberCertificateTarget {
  memberId:   string
  name:       string
  email:      string
  ticketCode: string
  attended:   boolean
}

/** PURE — did THIS member attend (individually, or with the team before members existed)? */
export function memberAttended(m: Pick<RegistrationMemberDoc, 'checkin'>): boolean {
  const s = (m.checkin as { state?: string } | undefined)?.state
  return s === 'checked_in' || s === 'legacy_group'
}

/** PURE — which members of a booking get a certificate. */
export function selectMemberTargets(members: RegistrationMemberDoc[], opts: { requireAttendance: boolean }): MemberCertificateTarget[] {
  return members
    .filter(m => m.status === 'active' && (!opts.requireAttendance || memberAttended(m)))
    .sort((a, b) => a.memberIndex - b.memberIndex)
    .map(m => ({ memberId: m.memberId, name: m.name, email: m.email ?? '', ticketCode: m.ticketCode, attended: memberAttended(m) }))
}

/** The booking's members who receive a certificate, or null ⇒ not a member-model booking (issue as before). */
export async function memberCertificateTargets(
  registrationId: string, reg: RegistrationDocument, opts: { requireAttendance: boolean },
): Promise<MemberCertificateTarget[] | null> {
  const b = reg as RegistrationDocument & { memberModel?: string; memberIds?: unknown }
  if (b.memberModel !== MEMBER_MODEL_V2 || !await isTeamMembersV2Enabled()) return null
  const ids = Array.isArray(b.memberIds) ? (b.memberIds as unknown[]).filter((x): x is string => typeof x === 'string') : []
  if (ids.length === 0) return []
  const snaps = await adminDb.getAll(...ids.map(id => adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(id)))
  const members = snaps.filter(s => s.exists).map(s => s.data() as RegistrationMemberDoc).filter(m => memberBelongs(m, registrationId, b))
  return selectMemberTargets(members, opts)
}

/**
 * PURE — the generation input for one member: the booking's context with the member's own identity.
 *
 * Final-audit H2 — the booking's PARTICIPANT data is the lead's (their bib, their race result, their category, their
 * photo). None of it is known per member, so on a member's certificate it is BLANK — never another person's. The lead
 * (member 1) keeps the booking's own values: they are theirs.
 */
export function memberCertificateInput(base: GenerateContextInput, t: MemberCertificateTarget): GenerateContextInput {
  const own = { ...base, attendeeName: t.name, attendeeEmail: t.email, ticketCode: t.ticketCode, memberId: t.memberId }
  if (isLeaderMemberId(base.registrationId, t.memberId)) return own
  return { ...own, bibNumber: '', distance: '', finishTime: '', position: '', category: '', attendeePhotoKey: undefined }
}

/** PURE — member 1 (the lead, the booking holder): always `{registrationId}_m1` — ids are deterministic, never reused. */
export function isLeaderMemberId(registrationId: string, memberId: string | null | undefined): boolean {
  return !!memberId && memberId === `${registrationId}_m1`
}

// ─── Final-audit H1 · how many certificates a scope yields ─────────────────────────

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/**
 * PURE — how many certificates ONE confirmed booking yields in a bulk scope. A booking not on the member model (or with
 * teamMembersV2 off) is one certificate, in 'checked_in' only when checked in — exactly as before. A member-model
 * booking yields one per ACTIVE member; in 'checked_in' only the members who attended: everyone when the booking was
 * admitted as a group (a migrated legacy_group team, checked in before members existed), else the members admitted
 * individually (`memberCheckin.admitted`) — so a 2-of-5 team yields exactly 2.
 */
export function certificateTargetsOfBooking(reg: Record<string, unknown>, scope: 'checked_in' | 'all', membersOn: boolean): number {
  if (!membersOn || reg.memberModel !== MEMBER_MODEL_V2) return scope === 'checked_in' ? (reg.checkedIn === true ? 1 : 0) : 1
  const active = n(reg.headcount)
  if (scope === 'all') return active
  if (reg.checkedIn === true && reg.checkedInSource !== 'members') return active
  return Math.min(active, n((reg.memberCheckin as { admitted?: unknown } | undefined)?.admitted))
}

const countOf = async (q: Query) => (await q.count().get()).data().count
const sumOf = async (q: Query, field: string) => n((await q.aggregate({ v: AggregateField.sum(field) }).get()).data().v)
const REFUNDED_READ_MAX = 500

/**
 * The certificate targets of a bulk scope, counted TEAM-AWARE: Σ certificateTargetsOfBooking over the event's confirmed
 * bookings — from aggregates (one sum() each; the indexes are declared in firestore.indexes.json), plus the same rule
 * over the (few) refunded bookings, read directly. Null when teamMembersV2 is off, or anything cannot be read — the
 * caller then keeps its booking count (which, for a lower bound, is always safe).
 */
export async function teamAwareCertificateTargets(organizerUid: string, eventSlug: string, scope: 'checked_in' | 'all'): Promise<{ targets: number; refundedTargets: number } | null> {
  if (!await isTeamMembersV2Enabled()) return null
  try {
    const base = adminDb.collection('registrations').where('organizerUid', '==', organizerUid).where('eventSlug', '==', eventSlug).where('status', '==', 'confirmed')
    const teams = base.where('memberModel', '==', MEMBER_MODEL_V2)
    let targets: number
    if (scope === 'all') {
      const [all, teamBookings, people] = await Promise.all([countOf(base), countOf(teams), sumOf(teams, 'headcount')])
      targets = all - teamBookings + people
    } else {
      const [inAll, inTeams, admitted, groupHead, membersHead] = await Promise.all([
        countOf(base.where('checkedIn', '==', true)),
        countOf(teams.where('checkedIn', '==', true)),
        sumOf(teams, 'memberCheckin.admitted'),
        sumOf(teams.where('checkedIn', '==', true), 'headcount'),
        sumOf(teams.where('checkedIn', '==', true).where('checkedInSource', '==', 'members'), 'headcount'),
      ])
      // Individuals checked in + members admitted one by one + whole teams admitted as a group (not by their members).
      targets = (inAll - inTeams) + admitted + Math.max(0, groupHead - membersHead)
    }
    // Every confirmed booking the payment excludes (eligibility.ts), not only the refunded ones.
    const refunded = await base.where('paymentStatus', 'in', [...EXCLUDING_PAYMENT_STATUSES]).limit(REFUNDED_READ_MAX + 1).get()
    if (refunded.size > REFUNDED_READ_MAX) return null
    const refundedTargets = refunded.docs.reduce((s, d) => s + certificateTargetsOfBooking(d.data(), scope, true), 0)
    return { targets: Math.max(0, targets), refundedTargets }
  } catch { return null }
}
