// Attendee Auth Batch B — EXPLICIT attendee account provisioning. Server-only (Firebase Admin).
//
// An attendee account is: a Firebase Auth user carrying the custom claim rd_principal: 'attendee' (Batch A —
// never an organizer, refused by every organizer seam and rule) + an attendees/{uid} record. NEVER users/{uid}.
// It is created only from app/api/attendee/account/signup/complete, AFTER the email code was verified and the
// attendee explicitly consented. Nothing else (guest registration, sign-in, checkout, donation) calls this.
//
// ═══ THE SEQUENCE ════════════════════════════════════════════════════════════
//   0. A per-email LEASE in attendeeAccountClaims/{email} (transaction) — carries a PRE-CHOSEN uid and a short
//      lease, so concurrent attempts serialize (one proceeds, the others are told "busy") and a retry resumes
//      with the SAME uid instead of minting a second identity.
//   1. Look the email up in Firebase Auth. A user with ANOTHER uid is a foreign identity (an organizer, staff or
//      legacy account): a CONFLICT — never touched, never converted, never given an attendee claim.
//   2. Create the Firebase user with the pre-chosen uid, emailVerified (the code proved it), DISABLED — so it
//      cannot sign in at any point before provisioning completes. A retry finds it by uid and resumes.
//   3. Set rd_principal: 'attendee' — only on a user whose claims are empty or already exactly that.
//   4. Create (or safely complete) attendees/{uid} in a transaction — minimal fields, no extra personal data.
//   5. RE-READ and verify: claim present, record active and for this email, and NO users/{uid} document.
//   6. Only then ENABLE the user, and mark the lease 'active'.
// A failure at any step leaves the user DISABLED (or absent) and the lease expiring; the next attempt resumes
// from the top with the same uid. Every step is idempotent.

import { randomBytes } from 'crypto'
import { FieldValue } from 'firebase-admin/firestore'
import type { UserRecord } from 'firebase-admin/auth'
import { adminAuth, adminDb } from '@/lib/firebase/admin'
import { ATTENDEE_ACCOUNTS_COLLECTION, ATTENDEE_PRINCIPAL, PRINCIPAL_CLAIM } from '@/lib/auth/principalClaim'
import { isStaffEmail } from '@/lib/staff/types'

/** Server-only lease + uid reservation per email (no firestore.rules entry matches it ⇒ every client denied). */
export const ATTENDEE_ACCOUNT_CLAIMS_COLLECTION = 'attendeeAccountClaims'
/** How long one attempt holds the per-email lease before another attempt may resume it. */
export const PROVISIONING_LEASE_MS = 60_000
/** The consent wording version the account-creation checkbox shows (stored on the record). */
export const ATTENDEE_ACCOUNT_CONSENT_VERSION = 'attendee-account-v1'

export type ProvisionResult =
  | { ok: true;  uid: string; created: boolean }
  | { ok: false; reason: 'conflict' | 'busy' | 'failed' }

export type SignupClassification =
  | 'new'                 // no identity for this email — a signup code may be sent
  | 'resume'              // OUR partially-provisioned attendee identity — a signup code may be sent (to finish)
  | 'account_exists'      // a complete attendee account already exists — informational notice only
  | 'existing_identity'   // a NON-attendee identity (organizer / staff / legacy) — informational notice only
  | 'no_mailbox'          // a staff credential address (reserved .invalid domain) — nothing can be sent

const claimsCol    = () => adminDb.collection(ATTENDEE_ACCOUNT_CLAIMS_COLLECTION)
const attendeesCol = () => adminDb.collection(ATTENDEE_ACCOUNTS_COLLECTION)
const newUid       = () => `att_${randomBytes(14).toString('hex')}`
const norm         = (e: unknown) => (typeof e === 'string' ? e.trim().toLowerCase() : '')

function isUserNotFound(err: unknown): boolean {
  return (err as { code?: string })?.code === 'auth/user-not-found'
}

async function userByEmail(email: string): Promise<UserRecord | null> {
  try { return await adminAuth.getUserByEmail(email) } catch (err) { if (isUserNotFound(err)) return null; throw err }
}

/** Is this Firebase user OUR attendee identity for the email (by claim, or by the uid we reserved for it)? */
function isOurAttendee(user: UserRecord, reservedUid: string | null): boolean {
  return user.customClaims?.[PRINCIPAL_CLAIM] === ATTENDEE_PRINCIPAL || (reservedUid !== null && user.uid === reservedUid)
}

/**
 * Server-side classification for the signup START route. Read-only. THROWS on an infrastructure failure (the caller
 * then sends nothing — fail closed). The result is never shown to the requester: every case answers the same.
 */
export async function classifySignupEmail(email: string): Promise<SignupClassification> {
  if (isStaffEmail(email)) return 'no_mailbox'
  if (!email || email.includes('/')) return 'no_mailbox'
  const [user, claimSnap] = await Promise.all([userByEmail(email), claimsCol().doc(email).get()])
  if (!user) return 'new'
  const reservedUid = claimSnap.exists ? (claimSnap.data()?.uid as string | undefined) ?? null : null
  if (!isOurAttendee(user, reservedUid)) return 'existing_identity'
  // Attendee Auth Batch C — a COMPLETED account (lease 'active') is never "resumed", even when it is disabled: a
  // disabled account must not be re-entered through account creation (it only receives the informational notice).
  if (claimSnap.exists && claimSnap.data()?.state === 'active') return 'account_exists'
  const rec = await attendeesCol().doc(user.uid).get()
  const complete = !user.disabled
    && user.customClaims?.[PRINCIPAL_CLAIM] === ATTENDEE_PRINCIPAL
    && rec.exists && rec.data()?.status === 'active'
  return complete ? 'account_exists' : 'resume'
}

type Lease = { kind: 'lease'; uid: string; resumed: boolean } | { kind: 'active'; uid: string } | { kind: 'busy' }

/** Releases a lease WE hold (only when it still carries our uid and was never completed). */
async function releaseLease(email: string, uid: string): Promise<void> {
  const ref = claimsCol().doc(email)
  await adminDb.runTransaction(async tx => {
    const s = await tx.get(ref)
    if (s.exists && s.data()?.uid === uid && s.data()?.state !== 'active') tx.delete(ref)
  }).catch(() => { /* the lease simply expires */ })
}

/**
 * Creates — or resumes and completes — the attendee account for an email whose code was just verified. Idempotent:
 * an already-complete account answers ok with created:false. Never throws.
 */
export async function provisionAttendeeAccount(
  email: string,
  opts: { consentAcceptedAt: Date },
): Promise<ProvisionResult> {
  if (!email || email.includes('/') || email !== norm(email) || isStaffEmail(email)) return { ok: false, reason: 'conflict' }

  // ── 0 · the per-email lease (serializes concurrent attempts; keeps the uid stable across retries) ──
  let lease: Lease
  try {
    lease = await adminDb.runTransaction<Lease>(async tx => {
      const ref  = claimsCol().doc(email)
      const snap = await tx.get(ref)
      const now  = Date.now()
      if (snap.exists) {
        const d = snap.data() as { uid?: unknown; state?: unknown; leaseUntil?: unknown; attempts?: unknown }
        if (d.state === 'active' && typeof d.uid === 'string') return { kind: 'active', uid: d.uid }
        if (d.state === 'provisioning' && typeof d.leaseUntil === 'number' && d.leaseUntil > now) return { kind: 'busy' }
        const uid = typeof d.uid === 'string' && d.uid ? d.uid : newUid()
        tx.set(ref, {
          email, uid, state: 'provisioning', leaseUntil: now + PROVISIONING_LEASE_MS,
          attempts: (typeof d.attempts === 'number' ? d.attempts : 0) + 1, updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true })
        return { kind: 'lease', uid, resumed: true }
      }
      const uid = newUid()
      tx.set(ref, {
        email, uid, state: 'provisioning', leaseUntil: now + PROVISIONING_LEASE_MS, attempts: 1,
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      })
      return { kind: 'lease', uid, resumed: false }
    })
  } catch {
    return { ok: false, reason: 'failed' }
  }
  if (lease.kind === 'busy') return { ok: false, reason: 'busy' }
  if (lease.kind === 'active') return { ok: true, uid: lease.uid, created: false }

  const uid = lease.uid
  try {
    // ── 1 · a FOREIGN identity for this email is never touched ──────────────────────────────────────
    let user = await userByEmail(email)
    if (user && user.uid !== uid) {
      await releaseLease(email, uid)
      return { ok: false, reason: 'conflict' }
    }

    // ── 2 · create DISABLED with the reserved uid (or find it from an earlier attempt) ─────────────────
    if (!user) {
      try {
        user = await adminAuth.createUser({ uid, email, emailVerified: true, disabled: true })
      } catch (err) {
        const code = (err as { code?: string })?.code
        if (code === 'auth/uid-already-exists') user = await adminAuth.getUser(uid)
        else if (code === 'auth/email-already-exists') { await releaseLease(email, uid); return { ok: false, reason: 'conflict' } }
        else throw err
      }
    }
    if (norm(user.email) !== email) return { ok: false, reason: 'conflict' }   // our uid, another email: never touch

    // ── 3 · the attendee principal claim — only onto empty claims or exactly ours ─────────────────────
    const claims = user.customClaims ?? {}
    const foreignClaims = Object.keys(claims).filter(k => k !== PRINCIPAL_CLAIM)
    const principal = claims[PRINCIPAL_CLAIM]
    if (foreignClaims.length > 0 || (principal !== undefined && principal !== null && principal !== ATTENDEE_PRINCIPAL)) {
      return { ok: false, reason: 'conflict' }
    }
    if (principal !== ATTENDEE_PRINCIPAL) await adminAuth.setCustomUserClaims(uid, { [PRINCIPAL_CLAIM]: ATTENDEE_PRINCIPAL })

    // ── 4 · attendees/{uid} — create or safely complete (minimal fields) ──────────────────────────────
    await adminDb.runTransaction(async tx => {
      const ref  = attendeesCol().doc(uid)
      const snap = await tx.get(ref)
      if (snap.exists) {
        const d = snap.data() as { uid?: unknown; normalizedEmail?: unknown }
        if (d.uid !== uid || d.normalizedEmail !== email) throw new Error('attendee record mismatch')
        tx.set(ref, {
          principal: ATTENDEE_PRINCIPAL, status: 'active',
          provisioning: { state: 'complete', completedAt: FieldValue.serverTimestamp() },
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true })
      } else {
        tx.set(ref, {
          uid, email, normalizedEmail: email,
          principal: ATTENDEE_PRINCIPAL,
          status: 'active',
          emailVerified: true,
          emailVerifiedAt: FieldValue.serverTimestamp(),
          consent: { version: ATTENDEE_ACCOUNT_CONSENT_VERSION, acceptedAt: opts.consentAcceptedAt },
          createdVia: 'email_code_signup',
          provisioning: { state: 'complete', completedAt: FieldValue.serverTimestamp() },
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        })
      }
    })

    // ── 5 · verify EVERYTHING before the account can sign in ─────────────────────────────────────────
    const [fresh, rec, organizerDoc] = await Promise.all([
      adminAuth.getUser(uid), attendeesCol().doc(uid).get(), adminDb.doc(`users/${uid}`).get(),
    ])
    const healthy = fresh.customClaims?.[PRINCIPAL_CLAIM] === ATTENDEE_PRINCIPAL
      && norm(fresh.email) === email
      && rec.exists && rec.data()?.status === 'active' && rec.data()?.normalizedEmail === email
      && !organizerDoc.exists
    if (!healthy) return { ok: false, reason: 'failed' }   // stays disabled; the lease expires; a retry resumes

    // ── 6 · enable, then mark the lease complete ─────────────────────────────────────────────────────
    if (fresh.disabled) await adminAuth.updateUser(uid, { disabled: false })
    await claimsCol().doc(email).set({
      state: 'active', uid, leaseUntil: 0, completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    return { ok: true, uid, created: !lease.resumed }
  } catch (err) {
    console.error('[attendee/accountProvisioning] incomplete — will resume on retry', { error: err instanceof Error ? err.name : 'unknown' })
    return { ok: false, reason: 'failed' }
  }
}
