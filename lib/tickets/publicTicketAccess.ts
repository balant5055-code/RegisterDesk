// M2-10 — may the PUBLIC ticket surfaces (/tickets/[registrationId] and the ticket PDF) present this
// registration as a USABLE ticket? PURE.
//
// M2-8 found both surfaces drew a scannable QR and "present this at the gate" for every registration
// M0 did not VOID — so a registration awaiting approval, a rejected or waitlisted one, or one with an
// unexpected status still looked like an entry ticket, and a registration with no ticket code got a QR
// whose payload ended in "undefined" (and the PDF crashed on the missing code).
//
// No new rule: this is exactly the rule the attendee portal already uses for its ticket link
// (lib/attendee/data attendeeTicketUrl — M0 isAttendeeTicket + a usable stored ticket code):
//   usable ⇔ status === 'confirmed' ∧ M0 ticketValidity() does not void it ∧ a non-blank ticket code.
// M0 (lib/registrations/ticketValidity) is not changed; partial refunds and refunds in progress stay
// usable because M0 keeps them valid. Payment state is never read here except through M0.

import { isAttendeeTicket, usableTicketCode } from '@/lib/attendee/data'
import { ticketValidity } from '@/lib/registrations/ticketValidity'

/**
 * Why a registration is not a usable ticket.
 *   voided       M0 voids it (fully refunded / cancelled) — the existing M0 banner and wording apply
 *   pending      awaiting confirmation (manual approval, or any other 'pending')
 *   rejected     not approved by the organizer
 *   not_confirmed waitlisted, or a status M0 does not name
 *   unavailable  would be a ticket, but no usable ticket code is stored
 */
export type PublicTicketBlock = 'voided' | 'pending' | 'rejected' | 'not_confirmed' | 'unavailable'

export type PublicTicketAccess =
  | { usable: true;  ticketCode: string; block: null }
  | { usable: false; ticketCode: string | null; block: PublicTicketBlock }

/** The attendee-facing sentence for each non-usable state (no amounts, no payment detail). */
export const PUBLIC_TICKET_MESSAGE: Record<Exclude<PublicTicketBlock, 'voided'>, { title: string; body: string }> = {
  pending:       { title: 'This registration is awaiting confirmation', body: 'The ticket is not valid for entry until the registration is confirmed.' },
  rejected:      { title: 'This registration was not approved',         body: 'This ticket is not valid for entry. Please contact the organizer if you have questions.' },
  not_confirmed: { title: 'This registration is not confirmed',         body: 'This ticket is not currently valid for entry. Please contact the organizer if you have questions.' },
  unavailable:   { title: 'Ticket code unavailable',                    body: 'This ticket cannot be shown. Please contact the organizer.' },
}

/** The PDF route's ONE answer for a registration with no ticket code: neutral, no status or payment detail. */
export const TICKET_UNAVAILABLE = 'This ticket is not available. Please contact the organizer.'

/** PURE — the verdict for one stored registration. Never throws on missing or malformed fields. */
export function publicTicketAccess(reg: { status?: unknown; paymentStatus?: unknown; ticketCode?: unknown } | null | undefined): PublicTicketAccess {
  const r = reg ?? {}
  const ticketCode = usableTicketCode(r.ticketCode)
  const status = typeof r.status === 'string' ? r.status : ''
  const paymentStatus = typeof r.paymentStatus === 'string' ? r.paymentStatus : null
  if (ticketValidity({ status, paymentStatus }).voided) return { usable: false, ticketCode, block: 'voided' }
  if (!isAttendeeTicket(r)) {
    const block: PublicTicketBlock = status === 'pending' ? 'pending' : status === 'rejected' ? 'rejected' : 'not_confirmed'
    return { usable: false, ticketCode, block }
  }
  if (ticketCode === null) return { usable: false, ticketCode: null, block: 'unavailable' }
  return { usable: true, ticketCode, block: null }
}

/**
 * The status word the ticket PDF prints. A usable or M0-voided ticket keeps M0's own key exactly as before (confirmed,
 * refunded, cancelled…). Any OTHER non-usable registration gets a plain word instead of a raw stored key (the PDF printed
 * "PENDING_PAYMENT" or an arbitrary internal status).
 */
export function pdfStatusWord(access: PublicTicketAccess, m0PdfStatus: unknown): string {
  if (access.usable || access.block === 'voided') return typeof m0PdfStatus === 'string' ? m0PdfStatus : ''
  if (access.block === 'pending')  return 'pending'
  if (access.block === 'rejected') return 'not approved'
  return 'not confirmed'
}
