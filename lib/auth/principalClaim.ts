// Attendee Auth · Batch A — the PRINCIPAL CLAIM rule, as a pure leaf module (no imports).
//
// Shared by the server seams (lib/auth/principal, lib/team/access, lib/admin/auth, the organizer
// auth routes, lib/organizer/ensureProfile) and by the browser (components/auth/AuthProvider,
// the organizer login page), so it must never import server code. firestore.rules and
// storage.rules carry the SAME rule as `isAttendeePrincipal()`:
//
//     request.auth.token.get('rd_principal', null) != null
//
// THE RULE: a Firebase identity whose token carries ANY non-null `rd_principal` custom claim is a
// non-organizer principal. Not only the value 'attendee' — any value, including an empty string
// or a value a later phase introduces — so a typo or a new principal kind can never fall through
// to organizer access (review note N1). The claim is set ONLY by server-side attendee account
// creation (Admin SDK); a client can never write a custom claim, so its presence is unforgeable.
// Its ABSENCE proves nothing: legacy, unclassified identities stay exactly as they are (D4).

/** The custom claim that marks a non-organizer principal (an attendee account). */
export const PRINCIPAL_CLAIM = 'rd_principal'

/** The value attendee account creation writes. Enforcement does NOT depend on it (see hasPrincipalClaim). */
export const ATTENDEE_PRINCIPAL = 'attendee'

/** Firestore collection of attendee account records (`attendees/{uid}`) — server-only. */
export const ATTENDEE_ACCOUNTS_COLLECTION = 'attendees'

/** The error code the organizer auth routes answer an attendee principal with. */
export const ATTENDEE_PRINCIPAL_ERROR = 'ATTENDEE_ACCOUNT'

/**
 * True when the claims carry ANY non-null `rd_principal` value. Accepts a decoded ID token
 * (server) or `IdTokenResult.claims` (browser). Mirrors the rules' `get('rd_principal', null) != null`.
 */
export function hasPrincipalClaim(claims: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!claims || typeof claims !== 'object') return false
  const value = claims[PRINCIPAL_CLAIM]
  return value !== undefined && value !== null
}
