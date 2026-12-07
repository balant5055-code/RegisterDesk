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

// ─── The registration success page (B2 follow-up) ─────────────────────────────────────────────────────────────────
//
// The success page (/events/{slug}/register/success?id=…) shows the booking's admitting QR, its ticket code, the PDF
// and the receipt — the same full ticket set as /tickets/{id}. For a member-model booking it is therefore gated by the
// SAME rule (bookingAccessAllowed). The token reaches it from the browser that created the booking: every registration
// API that answers that browser with the registration id (submit, verify-payment, payment-status, create-order's
// "already registered") also returns `bookingToken` — only for a member-model booking, never for anyone else's booking:
// each of those answers already requires proof that the caller made THIS attempt (its idempotency key, the gateway's
// payment signature, or the gateway order id issued only to that browser).

/** PURE — the signed booking token to hand to the booking's own holder; null for every booking that needs none. */
export function bookingTokenForHolder(registrationId: string, reg: { memberModel?: unknown } | null | undefined): string | null {
  return bookingRequiresToken(reg) ? signTicketToken(registrationId) : null
}

/** PURE — the success page's "View full ticket" link: tokened for a member-model booking, as before for every other. */
export function successTicketPageHref(registrationId: string, reg: { memberModel?: unknown } | null | undefined): string {
  const token = bookingTokenForHolder(registrationId, reg)
  return token
    ? `/tickets/${registrationId}?token=${encodeURIComponent(token)}&success=1`
    : `/tickets/${registrationId}?success=1`
}

/**
 * Server-side, for the registration APIs above: reads the booking and returns its holder token (or null). Fails CLOSED —
 * a failed read returns null, which only ever means a member-model holder sees the locked success page and uses the
 * link in their confirmation email instead; an individual booking never needs the token.
 */
export async function bookingTokenForRegistration(registrationId: string | null | undefined): Promise<string | null> {
  if (typeof registrationId !== 'string' || !registrationId) return null
  try {
    const { adminDb } = await import('@/lib/firebase/admin')
    const snap = await adminDb.collection('registrations').doc(registrationId).get()
    return snap.exists ? bookingTokenForHolder(registrationId, snap.data() as { memberModel?: unknown }) : null
  } catch {
    return null
  }
}
