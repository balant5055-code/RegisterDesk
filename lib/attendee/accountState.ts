// Attendee Auth · Batch C — the ONE attendee ACCOUNT-STATE rule. Server-only (Firebase Admin).
//
// An attendee ACCOUNT exists for an email only when explicit Create Account (Batch B) COMPLETED for it: the
// per-email lease attendeeAccountClaims/{email} is 'active'. A partially provisioned identity is NOT an account — its email keeps
// using email codes exactly like any accountless attendee, and Create Account resumes it.
//
// ═══ THE POLICY ══════════════════════════════════════════════════════════════
//   'none'      no account — accountless email-code sign-in and guest history work as before (G1 / Batch F).
//   'active'    an enabled account — email code AND email/password sign-in; sessions carry its uid.
//   'disabled'  the account exists but may not sign in by ANY method (password or email code), and its existing
//               sessions are refused. It is NEVER treated as accountless: the email does not fall back to
//               accountless access while the account is disabled. Registrations and tickets are untouched, and
//               guest registration stays open to everyone (G1) — this governs SIGN-IN only.
// A disabled account is: attendees/{uid}.status !== 'active', or (full check) the Firebase user disabled,
// missing, or no longer carrying the attendee claim.
//
// Fail CLOSED: a read failure THROWS (callers refuse the sign-in / treat the session as absent).
// Organizer and staff identities are never consulted or changed here (they are never attendee accounts).

import { FieldValue } from 'firebase-admin/firestore'
import { adminAuth, adminDb } from '@/lib/firebase/admin'
import { ATTENDEE_ACCOUNTS_COLLECTION, ATTENDEE_PRINCIPAL, PRINCIPAL_CLAIM } from '@/lib/auth/principalClaim'
// The lease collection name is repeated (not imported) so this module stays a leaf for lib/attendee/auth, which
// calls attendeeAccountStateLight on every session check; a test pins it equal to accountProvisioning's constant.
export const ACCOUNT_LEASES_COLLECTION = 'attendeeAccountClaims'

/** Shown to a requester who has PROVEN the inbox (a verified code / password) when the account is disabled. */
export const ACCOUNT_DISABLED_MESSAGE = 'This attendee account has been disabled and can’t sign in. Please contact support.'

export type AttendeeAccountState =
  | { kind: 'none' }
  | { kind: 'active';   uid: string }
  | { kind: 'disabled'; uid: string }

const norm = (e: unknown) => (typeof e === 'string' ? e.trim().toLowerCase() : '')

/** The uid of the COMPLETED account for this email, or null. Firestore only. Throws on a read failure. */
export async function attendeeAccountUidForEmail(email: string): Promise<string | null> {
  const e = norm(email)
  if (!e || e.includes('/')) return null
  const lease = await adminDb.collection(ACCOUNT_LEASES_COLLECTION).doc(e).get()
  if (!lease.exists) return null
  // The lease row is the authority: provisioning writes it FIRST and marks it 'active' only after the account is
  // complete (lib/attendee/accountProvisioning). One document read — this runs on every attendee request.
  const d = lease.data() as { state?: unknown; uid?: unknown }
  return d.state === 'active' && typeof d.uid === 'string' && d.uid ? d.uid : null   // provisioning / abandoned ⇒ none
}

/**
 * LIGHT check (Firestore only — used on every attendee request): the account state from the lease and the record.
 * Disabling an account through setAttendeeAccountDisabled always writes the record, so this sees it.
 */
export async function attendeeAccountStateLight(email: string): Promise<AttendeeAccountState> {
  const uid = await attendeeAccountUidForEmail(email)
  if (!uid) return { kind: 'none' }
  const rec = await adminDb.collection(ATTENDEE_ACCOUNTS_COLLECTION).doc(uid).get()
  const ok = rec.exists && rec.data()?.status === 'active' && rec.data()?.normalizedEmail === norm(email)
  return ok ? { kind: 'active', uid } : { kind: 'disabled', uid }
}

/**
 * FULL check (Firestore + Firebase Auth — used at every SIGN-IN): additionally the Firebase user must exist, be
 * enabled, keep the attendee claim and the same email. Anything else is 'disabled' (never 'none').
 */
export async function attendeeAccountState(email: string): Promise<AttendeeAccountState> {
  const light = await attendeeAccountStateLight(email)
  if (light.kind !== 'active') return light
  let user: Awaited<ReturnType<typeof adminAuth.getUser>>
  try {
    user = await adminAuth.getUser(light.uid)
  } catch (err) {
    if ((err as { code?: string })?.code === 'auth/user-not-found') return { kind: 'disabled', uid: light.uid }
    throw err
  }
  const healthy = !user.disabled && user.customClaims?.[PRINCIPAL_CLAIM] === ATTENDEE_PRINCIPAL && norm(user.email) === norm(email)
  return healthy ? light : { kind: 'disabled', uid: light.uid }
}

/**
 * Disables (or re-enables) an attendee ACCOUNT. Writes the record status, the Firebase user's disabled flag, revokes
 * its Firebase refresh tokens and — on disable — every attendee session for the email (Batch F epoch). Refuses any uid
 * that is not an attendee account (an organizer / staff identity is never touched). Throws on failure.
 */
export async function setAttendeeAccountDisabled(uid: string, disabled: boolean, reason: string): Promise<void> {
  const recRef = adminDb.collection(ATTENDEE_ACCOUNTS_COLLECTION).doc(uid)
  const [rec, user] = await Promise.all([recRef.get(), adminAuth.getUser(uid)])
  if (!rec.exists || user.customClaims?.[PRINCIPAL_CLAIM] !== ATTENDEE_PRINCIPAL) throw new Error('not an attendee account')
  const email = norm(rec.data()?.normalizedEmail)
  if (!email || norm(user.email) !== email) throw new Error('attendee account mismatch')
  await recRef.set({
    status: disabled ? 'disabled' : 'active',
    statusChangedAt: FieldValue.serverTimestamp(), statusReason: String(reason).slice(0, 80),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
  await adminAuth.updateUser(uid, { disabled })
  if (disabled) {
    await adminAuth.revokeRefreshTokens(uid)
    const { revokeAttendeeSessions } = await import('@/lib/attendee/auth')   // lazy: auth.ts imports this module
    await revokeAttendeeSessions(email, 'account_disabled')
  }
}
