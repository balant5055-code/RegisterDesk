// Team Registration 2.0 · Phase 7 — may a team MEMBER be contacted directly? PURE (no I/O).
//
// A member's email and phone were typed by the team leader at registration. Neither is proof that the member owns
// it, and a registration contact number is not unique to a person. So a member is NEVER messaged on those details
// alone. Direct delivery needs BOTH:
//   • a VERIFIED contact — today only an email the member proved through the attendee portal's email OTP (the
//     platform's existing verified-identity rule: lib/attendee/auth); and
//   • the member's own CONSENT for that address — given in that same verified session ("email me my ticket").
// The consent is bound to the address: if the member's email on the booking later differs, it no longer applies.
//
// WhatsApp: no flow verifies a member's phone number, so a member is never sent WhatsApp directly. (Nothing here
// creates a charge: member email is free, and member WhatsApp is not sent.) Everything a member needs still reaches
// the team LEADER, who holds the booking.
//
// ONE EXCEPTION (owner decision 2026-12-17): the event ticket QR on WhatsApp. Every attendee must receive their own
// QR, so while that feature is on a member's ticket goes to the number given for them at registration
// (lib/whatsapp/memberTicketQr.memberTicketRecipient). STOP still suppresses it, and nothing else may use that number.

import type { RegistrationMemberDoc } from './teamMembers'

/** Stored on the member (`contactConsent.email`) when the member opts in from a verified session. */
export interface MemberEmailConsent {
  /** The normalised address the member verified and consented for. */
  address:     string
  state:       'opted_in'
  verifiedVia: 'attendee_email_otp'
  at:          unknown
}

export interface MemberContactFields {
  contactConsent?: { email?: MemberEmailConsent }
}

export type MemberDelivery =
  | { ok: true; to: string }
  | { ok: false; reason: 'no_email' | 'not_verified_or_no_consent' | 'contact_changed' | 'member_inactive' }

/** PURE — may this member be emailed directly, and at which address? */
export function memberEmailDelivery(m: Pick<RegistrationMemberDoc, 'email' | 'status'> & MemberContactFields): MemberDelivery {
  if (m.status !== 'active') return { ok: false, reason: 'member_inactive' }
  if (!m.email) return { ok: false, reason: 'no_email' }
  const c = m.contactConsent?.email
  if (!c || c.state !== 'opted_in' || c.verifiedVia !== 'attendee_email_otp') return { ok: false, reason: 'not_verified_or_no_consent' }
  if (c.address !== m.email) return { ok: false, reason: 'contact_changed' }
  return { ok: true, to: m.email }
}

/** PURE — a member is never sent WhatsApp directly: no flow verifies a member's phone number. */
export function memberWhatsAppDelivery(): { ok: false; reason: 'phone_not_verified' } {
  return { ok: false, reason: 'phone_not_verified' }
}
