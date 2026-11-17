// Server-only. "Approved Contact List" helpers.
//
// ═══ PRODUCT RULE (2026-11-16) — NOT A REGISTRATION GATE ═════════════════════
// Every event allows guest registration. submit / create-order NO LONGER call
// checkApprovedContactAccess / verifiedRegistrationEmails: the list does not restrict who may register,
// and no email code, sign-in or account is ever required to register. A typed email is still never
// treated as verified identity — it simply grants nothing. `approvedContactEmails` remains in use for
// the OPTIONAL attendee-portal code eligibility (lib/attendee/approvedContactEligibility) and the admin
// preview. The registration-check functions below are kept only so their pure tests document the rule
// that applied before; they must not be re-wired into a registration path without a product decision.
//
// ─── Historical description (before 2026-11-16) ──────────────────────────────
// The ONE rule, formerly shared by POST /api/registrations/submit (free) and
// POST /api/registrations/create-order (paid).
//
// ═══ WHY THIS EXISTS ═════════════════════════════════════════════════════════
// The event builder offers "Only pre-approved contacts can register" and stores the list at
// accessControl.approvedContacts — but the only server-side access check was validateInviteCode,
// which returns valid for every mode except invite_code. Anyone with the link could register.
//
// ═══ IDENTITY: ONLY A VERIFIED EMAIL COUNTS ══════════════════════════════════
// The attendee email in a registration request is typed by the client, so matching it against
// the list alone would let anyone register by typing an approved person's address. Eligibility
// is decided from an email the platform has VERIFIED through the ATTENDEE flow only:
//   • the attendee session (Email OTP → HMAC-signed httpOnly cookie, server-revocable — and, since
//     Attendee Auth Batch F, epoch-checked so a revoked session never counts).
// Attendee Auth Batch E (D3): a Firebase ID token — an ORGANIZER / staff credential — no longer
// counts, even with `email_verified`. Organizer credentials are never treated as attendee
// credentials; an organizer who is also an approved contact verifies by attendee email code like
// everyone else (Batch E · G2 lets an approved contact receive that code without prior history).
// The registration must also be FOR that verified email — an approved contact cannot register
// someone else under their own verification.
//
// Phone numbers in the list cannot be verified by either mechanism, so a contact listed with a
// phone only cannot register; that is reported to the attendee rather than silently allowed.
// Everything fails CLOSED: no verified identity, an empty or malformed list, or a mismatch all
// refuse. The list itself never leaves the server — refusals never say who IS on it.

import type { DecodedIdToken } from 'firebase-admin/auth'
import { normalizeEmail } from '@/lib/attendee/identity'
import { requireAttendee } from '@/lib/attendee/auth'

export type ApprovedContactCheck =
  | { ok: true }
  | { ok: false; status: 403; reason: string; error: string }

const isApprovedContactsMode = (accessControl: unknown): boolean =>
  !!accessControl && typeof accessControl === 'object' && (accessControl as { type?: unknown }).type === 'approved_contacts'

/** Normalised, plausibly-valid emails from the stored list (malformed rows are ignored). */
export function approvedContactEmails(accessControl: unknown): Set<string> {
  const list = (accessControl as { approvedContacts?: unknown } | null)?.approvedContacts
  const out = new Set<string>()
  if (!Array.isArray(list)) return out
  for (const row of list) {
    const raw = row && typeof row === 'object' ? (row as { email?: unknown }).email : undefined
    if (typeof raw !== 'string') continue
    const e = normalizeEmail(raw)
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) out.add(e)
  }
  return out
}

/**
 * PURE. May this registration proceed under the event's access control?
 * Any mode other than approved_contacts is not this function's concern (open / invite_code
 * keep their existing handling) and always passes.
 */
export function checkApprovedContactAccess(input: {
  accessControl:  unknown
  attendeeEmail:  string
  verifiedEmails: (string | null | undefined)[]
}): ApprovedContactCheck {
  if (!isApprovedContactsMode(input.accessControl)) return { ok: true }

  const approved = approvedContactEmails(input.accessControl)
  if (approved.size === 0) {
    return { ok: false, status: 403, reason: 'APPROVED_CONTACTS_UNAVAILABLE', error: 'This event is not accepting registrations.' }
  }
  const verified = new Set(input.verifiedEmails.filter((e): e is string => typeof e === 'string' && !!e.trim()).map(normalizeEmail))
  if (verified.size === 0) {
    return {
      ok: false, status: 403, reason: 'APPROVED_CONTACT_VERIFICATION_REQUIRED',
      error: 'Registration for this event is limited to approved contacts. Verify your email address (attendee sign-in) to continue.',
    }
  }
  const attendee = normalizeEmail(input.attendeeEmail ?? '')
  if (!verified.has(attendee)) {
    return {
      ok: false, status: 403, reason: 'APPROVED_CONTACT_EMAIL_MISMATCH',
      error: 'Please register with the email address you verified.',
    }
  }
  if (!approved.has(attendee)) {
    return {
      ok: false, status: 403, reason: 'NOT_APPROVED_CONTACT',
      error: 'Registration for this event is limited to approved contacts, and this email address is not on the list.',
    }
  }
  return { ok: true }
}

/**
 * The emails this request has VERIFIED. Reads the attendee session cookie only when the event
 * actually uses approved contacts, so open / invite-code checkouts do no extra work.
 *
 * Attendee Auth Batch E (D3): ONLY the attendee session counts (guard form — valid, unexpired,
 * not revoked, usable email). `_decodedToken` (a Firebase ID token) is accepted for call-site
 * compatibility and deliberately IGNORED: an organizer/staff credential is never attendee identity.
 */
export async function verifiedRegistrationEmails(
  accessControl: unknown,
  _decodedToken: DecodedIdToken | null | undefined,
): Promise<string[]> {
  void _decodedToken   // D3 — intentionally unused: a Firebase token is never attendee identity
  if (!isApprovedContactsMode(accessControl)) return []
  try {
    const session = await requireAttendee()
    return session ? [session.normalizedEmail] : []
  } catch {
    // no request cookie context / unreadable session ⇒ no verified identity from it (fail closed)
    return []
  }
}
