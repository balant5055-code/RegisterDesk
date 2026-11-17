// Positive principal classification — server-only (Phase 1B-1; attendee ENFORCED since Batch A).
//
// WHAT a verified Firebase identity IS, decided positively and in a fixed priority:
//
//   1. attendee   — ANY non-null `rd_principal` custom claim (lib/auth/principalClaim — not only
//                   the value 'attendee'; review note N1). Wins over everything, including an
//                   organizer profile, and needs no read.
//   2. staff      — the existing positive staff rules: the reserved `.invalid` credential
//                   address (lib/staff/types · isStaffEmail) OR a staffAccounts/{uid} record
//                   (the same two facts lib/team/access · isStaffCredential uses)
//   3. organizer  — a users/{uid} profile with role === 'organizer'
//   4. attendee   — (Batch A) no claim, no staff record, no organizer profile, but an
//                   attendees/{uid} account record exists: the authoritative record wins even if
//                   a claim was lost. Read ONLY in this otherwise-unknown case, so organizers and
//                   staff pay no extra read.
//   5. unknown    — anything else. A valid token, a verified email, or the absence of a
//                   staff record / team membership is NEVER, by itself, an organizer.
//
// ─── What is enforced (Attendee Auth Batch A) ─────────────────────────────────
// verifyCaller REFUSES an 'attendee' principal (lib/team/access). 'unknown' stays LOG-ONLY
// (D4: unclassified legacy Firebase users are not newly blocked). This module itself never
// authorizes, never creates or changes a profile, and never reads or writes custom claims
// beyond the decoded token it is handed. A read failure classifies as 'unknown' with basis
// 'classification_error' and is never allowed to fail the request.

import type { DecodedIdToken } from 'firebase-admin/auth'
import { adminDb } from '@/lib/firebase/admin'
import { isStaffEmail, STAFF_COLLECTION } from '@/lib/staff/types'
import { ORGANIZER_ROLE } from '@/lib/organizer/identity'
import { keyedId } from '@/lib/security/serverKeys'
import { ATTENDEE_ACCOUNTS_COLLECTION, hasPrincipalClaim, PRINCIPAL_CLAIM, ATTENDEE_PRINCIPAL } from '@/lib/auth/principalClaim'

/** Re-exported from the pure leaf (lib/auth/principalClaim) so existing importers are unchanged. */
export { PRINCIPAL_CLAIM, ATTENDEE_PRINCIPAL }

export type PrincipalKind = 'attendee' | 'staff' | 'organizer' | 'unknown'

export type PrincipalBasis =
  | 'attendee_claim'
  | 'attendee_record'
  | 'staff_email'
  | 'staff_account'
  | 'organizer_profile'
  | 'no_positive_evidence'
  | 'classification_error'

export interface Principal {
  kind:  PrincipalKind
  basis: PrincipalBasis
}

/** The minimal snapshot shape shared with lib/admin/organizerStatus (no second read). */
export interface ProfileSnapshotLike {
  exists: boolean
  data(): unknown
}

export interface PrincipalClassification {
  principal: Principal
  /**
   * The users/{uid} snapshot read during classification, when it was read successfully —
   * handed to the moderation check so the seam does not read the same document twice.
   */
  profileSnap?: ProfileSnapshotLike
}

/**
 * True when the decoded token carries a principal claim — ANY non-null `rd_principal` value
 * (Batch A · N1; previously only the exact string 'attendee'). Such a token is never an organizer.
 */
export function hasAttendeeClaim(decoded: Pick<DecodedIdToken, 'uid'> & Record<string, unknown>): boolean {
  return hasPrincipalClaim(decoded)
}

/** Does an attendee account record exist for this uid? Throws on a read failure (callers decide). */
async function attendeeRecordExists(uid: string): Promise<boolean> {
  return (await adminDb.doc(`${ATTENDEE_ACCOUNTS_COLLECTION}/${uid}`).get()).exists
}

/**
 * Batch A · the gate for every ORGANIZER PROFILE creation / repair path (organizer send-otp and
 * verify-otp, social-profile, ensureOrganizerProfile): true when the identity is an attendee
 * principal by its verified token claim OR by its authoritative attendees/{uid} record.
 *
 * FAILS CLOSED: if the record cannot be read, the answer is true (refuse). These paths are about
 * to WRITE an organizer profile, and an unreadable Firestore would fail them anyway. Unlike
 * classifyPrincipal (which sits on every organizer request), this costs one read and is used only
 * on the rare profile-writing paths.
 */
export async function isAttendeeIdentity(
  uid: string,
  claims?: Readonly<Record<string, unknown>> | null,
): Promise<boolean> {
  if (hasPrincipalClaim(claims)) return true
  if (!uid) return true
  try { return await attendeeRecordExists(uid) } catch { return true }
}

/**
 * Classifies a VERIFIED token. Read-only: at most one users/{uid} and one staffAccounts/{uid}
 * document read, issued together — and none at all for a principal claim or a staff
 * credential address. Only when neither record identifies the caller (the otherwise-'unknown'
 * case) is attendees/{uid} read as well. Never throws.
 */
export async function classifyPrincipal(
  decoded: Pick<DecodedIdToken, 'uid' | 'email'> & Record<string, unknown>,
): Promise<PrincipalClassification> {
  try {
    // 1 · Explicit attendee claim — precedence over any profile.
    if (hasAttendeeClaim(decoded)) return { principal: { kind: 'attendee', basis: 'attendee_claim' } }

    // 2a · Staff credential address — free, no read (server-minted `.invalid` namespace).
    if (isStaffEmail(decoded.email ?? null)) return { principal: { kind: 'staff', basis: 'staff_email' } }

    // 2b + 3 · The two positive records, read together. Top-level `.doc(path)` form, the same
    // shape the moderation seam already reads with.
    const [profileSnap, staffSnap] = await Promise.all([
      adminDb.doc(`users/${decoded.uid}`).get(),
      adminDb.doc(`${STAFF_COLLECTION}/${decoded.uid}`).get(),
    ])

    if (staffSnap.exists) return { principal: { kind: 'staff', basis: 'staff_account' }, profileSnap }

    const role = profileSnap.exists ? (profileSnap.data() as { role?: unknown } | undefined)?.role : undefined
    if (role === ORGANIZER_ROLE) return { principal: { kind: 'organizer', basis: 'organizer_profile' }, profileSnap }

    // 4 · Batch A — the authoritative attendee record, read ONLY in the otherwise-unknown case. A
    // failed read leaves the caller 'unknown' exactly as before (D4: never newly blocked by an
    // outage), keeping the profile snapshot for the moderation check.
    try {
      if (await attendeeRecordExists(decoded.uid)) return { principal: { kind: 'attendee', basis: 'attendee_record' }, profileSnap }
    } catch {
      return { principal: { kind: 'unknown', basis: 'classification_error' }, profileSnap }
    }

    return { principal: { kind: 'unknown', basis: 'no_positive_evidence' }, profileSnap }
  } catch {
    return { principal: { kind: 'unknown', basis: 'classification_error' } }
  }
}

/**
 * Privacy-safe record of a non-organizer classification: an attendee principal (REFUSED by
 * verifyCaller since Batch A — `enforcement: 'refused'`) or an unknown / failed classification
 * (still LOG-ONLY — `enforcement: 'off'`, D4). Organizer and staff outcomes are not logged.
 *
 * Contains: kind, basis, route path, and a 16-hex keyed HMAC of the uid (existing
 * lib/security/serverKeys mechanism — no new secret). Never: the uid, email, phone, token
 * or claim payload. Never throws.
 */
export function logPrincipalOutcome(principal: Principal, uid: string, req: Request): void {
  try {
    if (principal.kind === 'organizer' || principal.kind === 'staff') return
    let ref = 'unavailable'
    try { ref = keyedId('principal-log', uid).slice(0, 16) } catch { /* weak/missing secret: omit the correlation id */ }
    let path = ''
    try { path = new URL(req.url).pathname } catch { /* not a URL: omit */ }
    const refused = principal.kind === 'attendee'
    console.info(refused ? '[auth/principal] attendee principal refused' : '[auth/principal] log-only classification', {
      kind:  principal.kind,
      basis: principal.basis,
      ref,
      path,
      enforcement: refused ? 'refused' : 'off',
    })
  } catch { /* logging must never affect authorization */ }
}
