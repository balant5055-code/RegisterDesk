// R-F · A — WHO a settled paid registration belongs to (registrations.uid). Pure, server-only.
//
// registrations.uid authorizes the attendee's own ticket PDF and receipt (reg.uid === the caller's uid). Before R-F the
// settlement wrote `uidOverride ?? intent.uid`: the uid of WHATEVER Firebase session presented the payment at
// verify-payment REPLACED the uid recorded on the intent at order creation — a different signed-in account (a shared
// or borrowed device, an organizer / staff session) silently became the registration's owner, and the real buyer lost
// access. The intent is the server-side snapshot of the checkout, so it is the authority:
//   • the intent records a uid → THAT uid, always; a session presenting another one never replaces it (a conflict,
//     reported, never merged);
//   • the intent records none (a guest checkout) → the registration stays a GUEST registration, unless the verifying
//     session is the buyer by a VERIFIED email equal to the checkout's attendee email. Never by phone, never by an
//     unverified email, never by "whoever is signed in";
//   • a malformed recorded uid is ambiguous evidence → no owner (fails safe: the registration stays reachable by its
//     ticket / email links, never handed to a session).
// Organizer / staff identity is untouched: the registration's organizerUid comes from the event, never from here.

export interface SettlementSession {
  /** the verified Firebase ID token's uid */
  uid: string
  /** the token's email, and whether Firebase verified it */
  email: string | null
  emailVerified: boolean
}

export type SettlementUidSource = 'intent' | 'session_verified_email' | 'none'
export type SettlementUidConflict = 'session_differs_from_intent' | 'intent_uid_malformed' | 'session_email_unverified' | 'session_email_mismatch'

export interface SettlementUid { uid: string | null; source: SettlementUidSource; conflict: SettlementUidConflict | null }

/** Firebase's own bounds (1–128 characters); whitespace and '/' never appear in a real uid */
const UID_RE = /^[^\s/]{1,128}$/
const normEmail = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null)

export function resolveSettlementUid(
  intent: { uid?: unknown; attendee?: { email?: unknown } | null },
  session: SettlementSession | null | undefined,
): SettlementUid {
  const recorded = intent.uid
  if (recorded !== undefined && recorded !== null && recorded !== '') {
    if (typeof recorded !== 'string' || !UID_RE.test(recorded)) return { uid: null, source: 'none', conflict: 'intent_uid_malformed' }
    return { uid: recorded, source: 'intent', conflict: session && session.uid !== recorded ? 'session_differs_from_intent' : null }
  }
  if (!session || !UID_RE.test(session.uid)) return { uid: null, source: 'none', conflict: null }
  if (!session.emailVerified) return { uid: null, source: 'none', conflict: 'session_email_unverified' }
  const buyer = normEmail(intent.attendee?.email), signedIn = normEmail(session.email)
  if (!buyer || !signedIn || buyer !== signedIn) return { uid: null, source: 'none', conflict: 'session_email_mismatch' }
  return { uid: session.uid, source: 'session_verified_email', conflict: null }
}
