// Final-audit B2 — who may open a booking's FULL ticket set. Server-only.
//
// Historically the booking ticket page (/tickets/{registrationId}) and the certificate download treated the bare
// registration id as the capability: only the booking holder ever received it. Team Registration 2.0 changed that —
// every member's own QR (RD:{slug}:{registrationId}:{code}) and ticket URL carries the booking's registration id, and a
// member-model booking's page shows the lead's admitting QR, every teammate's ticket and a receipt with the lead's
// contact details. So, for a MEMBER-MODEL booking only, the registration id is no longer enough: a valid signed booking
// token (the existing HMAC of the registration id — lib/tickets/generate.signTicketToken, the same capability the PDF
// already requires) is. Every other booking is exactly as before, so no link already sent stops working.
//
// Flag-independent on purpose: members keep their links whether or not teamMembersV2 is on.

import { signTicketToken, verifyTicketToken } from '@/lib/tickets/generate'
import { MEMBER_MODEL_V2 } from '@/lib/registrations/teamMembers'

/** PURE — does this booking's full ticket set need the signed booking token? (member-model bookings only). */
export function bookingRequiresToken(reg: { memberModel?: unknown } | null | undefined): boolean {
  return !!reg && reg.memberModel === MEMBER_MODEL_V2
}

/** May this request open the booking's full ticket set / certificate? Token checked for THIS registration id only. */
export function bookingAccessAllowed(registrationId: string, reg: { memberModel?: unknown } | null | undefined, token: unknown): boolean {
  if (!bookingRequiresToken(reg)) return true
  return typeof token === 'string' && verifyTicketToken(registrationId, token)
}

/**
 * The booking holder's ticket page link: carries the signed booking token for a member-model booking (whose page now
 * requires it), and is the plain historical link for every other booking. Used by every email that links the page.
 */
export function bookingTicketPageUrl(baseUrl: string, registrationId: string, reg: { memberModel?: unknown } | null | undefined): string {
  const page = `${baseUrl}/tickets/${registrationId}`
  return bookingRequiresToken(reg) ? `${page}?token=${encodeURIComponent(signTicketToken(registrationId))}` : page
}
