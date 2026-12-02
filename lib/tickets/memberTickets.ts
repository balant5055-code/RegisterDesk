// Team Registration 2.0 · Phase 7 — every team member's OWN ticket. Server-only.
//
// THE PARENT BOOKING STAYS THE SOURCE OF TRUTH. A member ticket is valid exactly when the booking would admit someone
// (lib/registrations/ticketValidity — the gate's own rule) AND the member is still active on the team. Nothing here
// reads or writes money, capacity or pricing.
//
// ACCESS — two capabilities, both server-minted HMACs, both scoped to one member:
//   • the BOOKING's ticket token (lib/tickets/generate.signTicketToken(registrationId)) — the team leader holds the
//     booking, and with it every member's ticket. It never reaches a member ticket of ANOTHER booking: the member must
//     belong to the registration in the URL, and the token is checked against that registration.
//   • a MEMBER ticket token, HMAC(TICKET_SECRET, "member-ticket:" + memberId) — domain-separated, so a booking token
//     is never a member token and vice versa. Sent only to the leader (to forward) and to a member whose contact is
//     verified and who asked for it (lib/registrations/memberContact).
// No route here reads by ticket code or phone: a shared contact number never resolves to a member.

import crypto from 'crypto'
import { adminDb } from '@/lib/firebase/admin'
import { TICKET_SECRET } from '@/lib/env'
import { verifyTicketToken } from '@/lib/tickets/generate'
import { ticketValidity, type TicketValidity } from '@/lib/registrations/ticketValidity'
import {
  isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION, MEMBER_MODEL_V2, type RegistrationMemberDoc,
} from '@/lib/registrations/teamMembers'
import type { RegistrationDocument } from '@/lib/registrations/types'

const HEX_64 = /^[0-9a-f]{64}$/
const MEMBER_ID = /^[A-Za-z0-9_-]{1,160}$/
const memberMac = (memberId: string) => crypto.createHmac('sha256', TICKET_SECRET).update(`member-ticket:${memberId}`)

/** The member's own ticket capability. */
export function signMemberTicketToken(memberId: string): string {
  return memberMac(memberId).digest('hex')
}

/** Timing-safe check of a member ticket token. */
export function verifyMemberTicketToken(memberId: string, token: string): boolean {
  if (!HEX_64.test(token) || !MEMBER_ID.test(memberId)) return false
  try { return crypto.timingSafeEqual(memberMac(memberId).digest(), Buffer.from(token, 'hex')) } catch { return false }
}

/** Who a valid token speaks for: the booking holder (leader) or that member. */
export type TicketHolder = 'booking' | 'member'

/** PURE (given the HMACs) — which capability, if any, this token is for THIS member of THIS booking. */
export function memberTicketHolder(registrationId: string, memberId: string, token: string): TicketHolder | null {
  if (!token) return null
  if (verifyTicketToken(registrationId, token)) return 'booking'
  if (verifyMemberTicketToken(memberId, token)) return 'member'
  return null
}

export type MemberRow = RegistrationMemberDoc & { createdAt?: unknown; updatedAt?: unknown }

/** One member's ticket as it may be shown: identity within the team, never anyone's contact details. */
export interface MemberTicketView {
  memberId:     string
  registrationId: string
  memberIndex:  number
  teamSize:     number
  teamName:     string
  role:         'leader' | 'member'
  name:         string
  ticketCode:   string
  qrValue:      string
  passName:     string
  eventName:    string
  eventSlug:    string
  /** The booking's own reference (its ticket code). */
  validity:     TicketValidity
}

/** PURE — a member ticket's validity: the booking's (the gate's rule), voided if the member left the team. */
export function memberTicketValidity(reg: RegistrationDocument, member: Pick<RegistrationMemberDoc, 'status'>): TicketValidity {
  const v = ticketValidity(reg)
  if (member.status !== 'active') {
    return { label: 'No longer on the team', pdfStatus: 'cancelled', valid: false, blockReason: v.blockReason, voided: true,
      note: 'This team member is no longer on the booking. The ticket is not valid for entry.' }
  }
  return v
}

/** PURE — is this member really part of this booking (ids, workspace, event, member model)? */
export function memberBelongs(m: RegistrationMemberDoc, registrationId: string, reg: RegistrationDocument & { memberModel?: string; memberIds?: unknown }): boolean {
  return m.registrationId === registrationId && reg.memberModel === MEMBER_MODEL_V2
    && Array.isArray(reg.memberIds) && (reg.memberIds as unknown[]).includes(m.memberId)
    && m.organizerUid === reg.organizerUid && m.eventSlug === reg.eventSlug
}

export function toMemberTicketView(m: RegistrationMemberDoc, reg: RegistrationDocument): MemberTicketView {
  return {
    memberId: m.memberId, registrationId: m.registrationId, memberIndex: m.memberIndex, teamSize: m.teamSize,
    teamName: m.teamName, role: m.role, name: m.name, ticketCode: m.ticketCode, qrValue: m.qrValue,
    passName: reg.passName ?? m.passName, eventName: reg.eventName ?? '', eventSlug: reg.eventSlug,
    validity: memberTicketValidity(reg, m),
  }
}

export type MemberTicketLoad =
  | { ok: true; member: MemberRow; reg: RegistrationDocument; view: MemberTicketView }
  | { ok: false; reason: 'disabled' | 'not_found' }

/**
 * Loads ONE member's ticket of ONE booking, server-verified end to end. `not_found` for every miss (unknown ids,
 * a member of another booking, a booking that is not on the member model), so the answer never says which.
 */
export async function loadMemberTicket(registrationId: string, memberId: string): Promise<MemberTicketLoad> {
  if (!await isTeamMembersV2Enabled()) return { ok: false, reason: 'disabled' }
  if (!MEMBER_ID.test(memberId) || !MEMBER_ID.test(registrationId)) return { ok: false, reason: 'not_found' }
  const [mSnap, rSnap] = await adminDb.getAll(
    adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(memberId), adminDb.collection('registrations').doc(registrationId))
  if (!mSnap.exists || !rSnap.exists) return { ok: false, reason: 'not_found' }
  const member = mSnap.data() as MemberRow
  const reg = rSnap.data() as RegistrationDocument
  if (!memberBelongs(member, registrationId, reg)) return { ok: false, reason: 'not_found' }
  return { ok: true, member, reg, view: toMemberTicketView(member, reg) }
}

/**
 * Every member ticket of a booking, in member order — for the LEADER (who holds the booking). Null when the flag is
 * off or the booking is not on the member model (the booking's own ticket is then the only one, as before).
 */
export async function loadTeamTickets(registrationId: string, reg?: RegistrationDocument): Promise<MemberTicketView[] | null> {
  if (!await isTeamMembersV2Enabled()) return null
  const booking = reg ?? ((await adminDb.collection('registrations').doc(registrationId).get()).data() as RegistrationDocument | undefined)
  const b = booking as (RegistrationDocument & { memberModel?: string; memberIds?: unknown }) | undefined
  if (!b || b.memberModel !== MEMBER_MODEL_V2 || !Array.isArray(b.memberIds) || b.memberIds.length === 0) return null
  const ids = (b.memberIds as unknown[]).filter((x): x is string => typeof x === 'string' && MEMBER_ID.test(x))
  const snaps = ids.length ? await adminDb.getAll(...ids.map(id => adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(id))) : []
  return snaps
    .filter(s => s.exists)
    .map(s => s.data() as MemberRow)
    .filter(m => memberBelongs(m, registrationId, b))
    .sort((x, y) => x.memberIndex - y.memberIndex)
    .map(m => toMemberTicketView(m, b))
}

/**
 * The leader's email list of team tickets (lib/email/templates/teamTickets) — or undefined, so the email is unchanged
 * for every booking that is not on the member model (and for all bookings with the flag off). Each link carries that
 * MEMBER's own capability, so the leader can forward one ticket per person. Never throws: a read problem leaves the
 * confirmation as it always was.
 */
export async function teamTicketsForEmail(registrationId: string, baseUrl: string): Promise<import('@/lib/email/provider').TeamTicketsEmail | undefined> {
  try {
    const team = await loadTeamTickets(registrationId)
    if (!team || team.length === 0) return undefined
    return {
      teamName: team[0].teamName,
      members: team.map(m => ({
        name: m.name, memberIndex: m.memberIndex, teamSize: m.teamSize, role: m.role, ticketCode: m.ticketCode,
        ticketPageUrl: `${baseUrl}${memberTicketLinks(registrationId, m.memberId, signMemberTicketToken(m.memberId)).pageUrl}`,
      })),
    }
  } catch { return undefined }
}

/** Relative links to a member's ticket page and PDF, carrying the given capability. */
export function memberTicketLinks(registrationId: string, memberId: string, token: string): { pageUrl: string; pdfUrl: string } {
  const r = encodeURIComponent(registrationId), m = encodeURIComponent(memberId), t = encodeURIComponent(token)
  return {
    pageUrl: `/tickets/${r}/members/${m}?token=${t}`,
    pdfUrl:  `/api/tickets/${r}/members/${m}/pdf?token=${t}`,
  }
}
