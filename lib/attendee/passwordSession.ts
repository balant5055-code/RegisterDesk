// Attendee Auth · Batch C — exchanging an ATTENDEE email/password sign-in for the attendee session. Server-only.
//
// The browser signs in on the SEPARATE, in-memory 'rd-attendee' Firebase app (lib/firebase/attendeeApp) — never the
// default (organizer) app — and immediately hands the fresh ID token here, then signs that app out. Firebase
// verified the password; this module decides whether that verified identity is an ATTENDEE ACCOUNT allowed to sign
// in, and nothing else. Every check must hold, or nothing is issued:
//
//   1. verifyIdToken(token, checkRevoked = true) — signature, audience, expiry, revoked refresh tokens, and a
//      disabled Firebase user (Firebase answers auth/user-disabled).
//   2. the token came from a PASSWORD sign-in (firebase.sign_in_provider === 'password') moments ago
//      (auth_time ≤ FRESH_SIGN_IN_S): an old or replayed token, or one minted by another method, is refused.
//   3. the attendee principal claim is EXACTLY rd_principal: 'attendee' (Batch A) and the email is verified.
//   4. lib/attendee/accountState (FULL check) says the token's email is an ACTIVE account with THIS uid — so an
//      organizer / staff / legacy identity, a half-provisioned identity, or a disabled account never gets a session.
//   5. no users/{uid} organizer profile exists for that uid.
//
// Credential change → revocation. Firebase advances the user's tokensValidAfterTime when the password is reset or
// refresh tokens are revoked. The attendee record remembers the last value it saw (credentialsValidAfterMs); when a
// password sign-in finds a NEWER one, every earlier attendee session for the email is revoked (Batch F epoch) before
// the new session is issued — so a password reset signs out every other device on the next password sign-in.

import { FieldValue } from 'firebase-admin/firestore'
import type { DecodedIdToken } from 'firebase-admin/auth'
import { adminAuth, adminDb } from '@/lib/firebase/admin'
import { ATTENDEE_ACCOUNTS_COLLECTION, ATTENDEE_PRINCIPAL, PRINCIPAL_CLAIM } from '@/lib/auth/principalClaim'
import { attendeeAccountState } from '@/lib/attendee/accountState'
import { revokeAttendeeSessions } from '@/lib/attendee/auth'

/** A password sign-in must be exchanged within this many seconds of happening. */
export const FRESH_SIGN_IN_S = 5 * 60

export type PasswordExchange =
  | { ok: true;  uid: string; email: string }
  | { ok: false; kind: 'invalid' | 'disabled' | 'unavailable' }

const norm = (e: unknown) => (typeof e === 'string' ? e.trim().toLowerCase() : '')

function tokenErrorKind(err: unknown): 'invalid' | 'disabled' | 'unavailable' {
  const code = (err as { code?: string })?.code ?? ''
  if (code === 'auth/user-disabled') return 'disabled'
  if (code.startsWith('auth/')) return 'invalid'          // expired / revoked / malformed / wrong project …
  return 'unavailable'                                     // network / infrastructure: never reported as a bad password
}

/** Steps 1–5. Never throws. */
export async function verifyAttendeePasswordToken(idToken: string, nowMs = Date.now()): Promise<PasswordExchange> {
  let decoded: DecodedIdToken
  try {
    decoded = await adminAuth.verifyIdToken(idToken, true)
  } catch (err) {
    return { ok: false, kind: tokenErrorKind(err) }
  }
  const email = norm(decoded.email)
  if (decoded.firebase?.sign_in_provider !== 'password') return { ok: false, kind: 'invalid' }
  if (typeof decoded.auth_time !== 'number' || nowMs / 1000 - decoded.auth_time > FRESH_SIGN_IN_S) return { ok: false, kind: 'invalid' }
  if (decoded[PRINCIPAL_CLAIM] !== ATTENDEE_PRINCIPAL || decoded.email_verified !== true || !email) return { ok: false, kind: 'invalid' }
  try {
    const state = await attendeeAccountState(email)
    if (state.kind === 'disabled' && state.uid === decoded.uid) return { ok: false, kind: 'disabled' }
    if (state.kind !== 'active' || state.uid !== decoded.uid) return { ok: false, kind: 'invalid' }
    if ((await adminDb.doc(`users/${decoded.uid}`).get()).exists) return { ok: false, kind: 'invalid' }
  } catch {
    return { ok: false, kind: 'unavailable' }
  }
  return { ok: true, uid: decoded.uid, email }
}

/** The Firebase user's current tokensValidAfterTime, in ms (0 when absent). Throws on a read failure. */
export async function credentialsValidAfterMs(uid: string): Promise<number> {
  const user = await adminAuth.getUser(uid)
  const ms = Date.parse(user.tokensValidAfterTime ?? '')
  return Number.isFinite(ms) ? ms : 0
}

/**
 * Records the credential baseline WITHOUT revoking anything (used right after Create Account set the first password,
 * so the attendee's own new session is not treated as stale). Throws on failure.
 */
export async function recordCredentialBaseline(uid: string): Promise<void> {
  const ms = await credentialsValidAfterMs(uid)
  await adminDb.collection(ATTENDEE_ACCOUNTS_COLLECTION).doc(uid).set({ credentialsValidAfterMs: ms, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
}

/**
 * Before issuing a password session: if Firebase reports a credential change since the last one this record saw
 * (password reset / refresh-token revocation), revoke every earlier attendee session for the email, then remember the
 * new baseline. Returns whether a revocation happened. Throws on failure (the caller refuses — fail closed).
 */
export async function revokeIfCredentialsChanged(uid: string, email: string): Promise<boolean> {
  const ref = adminDb.collection(ATTENDEE_ACCOUNTS_COLLECTION).doc(uid)
  const [current, rec] = await Promise.all([credentialsValidAfterMs(uid), ref.get()])
  const seen = rec.data()?.credentialsValidAfterMs
  const changed = typeof seen !== 'number' || current > seen
  if (changed) {
    await revokeAttendeeSessions(email, 'credentials_changed')
    await ref.set({ credentialsValidAfterMs: current, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
  }
  return changed
}
