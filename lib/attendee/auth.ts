// Attendee session management — server-only (Admin SDK + httpOnly cookie).
//
// Attendees hold an opaque, HMAC-signed session cookie. The session record lives in
// attendeeSessions/{sessionId} (sessionId = 256-bit random, unguessable) and carries its own
// expiry, so sessions can be expired/revoked server-side. Today a session is issued by Email
// OTP; the record also carries how it was established (`authMethod`) and, for a future
// attendee account, its `uid` — Batch F prepares the record, it adds no new sign-in method.
//
// ─── Attendee Auth Batch F ───────────────────────────────────────────────────
// F1 · SESSION EPOCH. attendeeSessionEpochs/{normalizedEmail} holds { epoch }. Every session
//      records the epoch current when it was issued; a session whose epoch is LOWER than the
//      current one is revoked. revokeAttendeeSessions(email) raises the epoch atomically, which
//      ends EVERY session for that email at once — Email-OTP sessions and any future
//      email/password session alike — without touching organizer sessions (organizers never
//      hold an attendee_session cookie; this collection is attendee-only).
//      Migration rule: a session or an email with NO epoch reads as 0, so every session that
//      existed before Batch F stays valid until the first revocation for its email.
//      The epoch document is keyed by the normalized email — NOT by a keyed hash — so a later
//      secret rotation can never reset an epoch and resurrect a revoked session.
// F2 · OWN SECRET. The cookie is signed with ATTENDEE_SESSION_SECRET only
//      (lib/security/serverKeys · attendeeSessionSecret). No fallback to any other secret:
//      missing/weak ⇒ no session is issued (createAttendeeSession throws) and none is
//      accepted (verify answers null). Fail closed.
//
// ─── Attendee Auth Batch C ───────────────────────────────────────────────────
// C1 · 'email_password' sessions are now issued (app/api/attendee/auth/password-session) for attendee ACCOUNTS
//      only; email-code sessions for an email that has an account carry its uid. Both kinds use this one record,
//      cookie, epoch and revocation — nothing about accountless sessions changes.
// C2 · DISABLED ACCOUNTS. Every verification also asks lib/attendee/accountState (light, Firestore-only) whether the
//      session's email belongs to a DISABLED attendee account; if so — or if that cannot be read — the session is
//      refused (fail closed). Accountless emails are unaffected (state 'none').

import { randomBytes, createHmac, timingSafeEqual } from 'crypto'
import { cookies }            from 'next/headers'
import { FieldValue }         from 'firebase-admin/firestore'
import { adminDb }            from '@/lib/firebase/admin'
import { ATTENDEE_SESSION_SECRET } from '@/lib/env'
import { attendeeSessionSecret, isStrongServerSecret } from '@/lib/security/serverKeys'
import { isValidEmail, normalizeEmail } from '@/lib/registrations/editValidation'
import { attendeeAccountStateLight } from '@/lib/attendee/accountState'

export const ATTENDEE_COOKIE   = 'attendee_session'
export const SESSION_TTL_MS    = 30 * 24 * 60 * 60 * 1_000   // 30 days
const SESSION_TTL_S            = SESSION_TTL_MS / 1_000
const HEX_64                   = /^[0-9a-f]{64}$/

/** F1 — the per-email session epoch (server-only; firestore.rules denies every client). */
export const ATTENDEE_SESSION_EPOCHS_COLLECTION = 'attendeeSessionEpochs'

/** How a session was established: an email code, or (Batch C) an attendee account's email + password. */
export type AttendeeAuthMethod = 'email_otp' | 'email_password'

const sessionsCol = () => adminDb.collection('attendeeSessions')
const epochsCol   = () => adminDb.collection(ATTENDEE_SESSION_EPOCHS_COLLECTION)

// ─── Token signing (tamper-evident cookie) ──────────────────────────────────

/** Throws WeakServerSecretError when the attendee secret is missing/weak (F2: never a fallback). */
function sign(sessionId: string): string {
  const sig = createHmac('sha256', attendeeSessionSecret()).update(sessionId).digest('hex')
  return `${sessionId}.${sig}`
}

/** Verify the HMAC and return the sessionId, or null when malformed/forged — or when the attendee
 *  secret is missing/weak (F2: fail closed). */
function unsign(token: string): string | null {
  const dot = token.lastIndexOf('.')
  if (dot < 0) return null
  const sessionId = token.slice(0, dot)
  const sig       = token.slice(dot + 1)
  if (!HEX_64.test(sessionId) || !HEX_64.test(sig)) return null
  if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) return null
  const expected = createHmac('sha256', ATTENDEE_SESSION_SECRET).update(sessionId).digest()
  const actual   = Buffer.from(sig, 'hex')
  if (expected.length !== actual.length) return null
  return timingSafeEqual(expected, actual) ? sessionId : null
}

// ─── F1 · session epoch ──────────────────────────────────────────────────────

/** A document id must not contain '/'. An email that does would never have received a code
 *  (the OTP record is keyed the same way), so it can never hold — or keep — a session. */
function epochRef(normalizedEmail: string) {
  if (!normalizedEmail || normalizedEmail.includes('/')) return null
  return epochsCol().doc(normalizedEmail)
}

function epochOf(data: unknown): number {
  const e = (data as { epoch?: unknown } | undefined)?.epoch
  return typeof e === 'number' && Number.isFinite(e) && e >= 0 ? Math.floor(e) : 0
}

/** The current epoch for an email (0 when none was ever recorded). Throws on a read failure. */
export async function readAttendeeSessionEpoch(normalizedEmail: string): Promise<number> {
  const ref = epochRef(normalizedEmail)
  if (!ref) throw new Error('attendee session epoch: unusable email')
  const snap = await ref.get()
  return snap.exists ? epochOf(snap.data()) : 0
}

/**
 * F1 — REVOKES every attendee session for this email (all devices, every auth method) by raising
 * the epoch in a transaction, so concurrent revocations each take effect (no lost increment).
 * Organizer sessions are untouched. Returns the new epoch. Throws on failure — a revocation that
 * did not happen must never be reported as done.
 */
export async function revokeAttendeeSessions(normalizedEmail: string, reason: string): Promise<number> {
  const ref = epochRef(normalizedEmail)
  if (!ref) throw new Error('attendee session epoch: unusable email')
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    const next = (snap.exists ? epochOf(snap.data()) : 0) + 1
    tx.set(ref, { epoch: next, updatedAt: FieldValue.serverTimestamp(), lastReason: String(reason).slice(0, 60) })
    return next
  })
}

// ─── Public types ────────────────────────────────────────────────────────────

export interface AttendeeSession {
  sessionId:       string
  email:           string   // display email as stored at login
  normalizedEmail: string
}

// ─── Create / verify / require / destroy ─────────────────────────────────────

export interface CreateSessionInput {
  email:           string
  normalizedEmail: string
  ip:              string
  userAgent:       string
  /** F1 — how this session was established. Defaults to 'email_otp'. */
  authMethod?:     AttendeeAuthMethod
  /** F1 — the attendee account uid, when the session belongs to an attendee account (Batch C). */
  uid?:            string | null
}

/**
 * Creates a session record and sets the signed httpOnly cookie. Throws (no record, no cookie)
 * when the attendee secret is missing/weak (F2) or the epoch cannot be read (F1).
 *
 * The epoch is read BEFORE the record is written. If a revocation lands in between, the new
 * session carries the older epoch and is rejected on its first use — the safe direction.
 */
export async function createAttendeeSession(input: CreateSessionInput): Promise<AttendeeSession> {
  attendeeSessionSecret()                                   // F2 — fail before any write
  const epoch     = await readAttendeeSessionEpoch(input.normalizedEmail)
  const sessionId = randomBytes(32).toString('hex')   // 256-bit, unguessable
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  const token     = sign(sessionId)

  await sessionsCol().doc(sessionId).set({
    attendeeEmail:           input.email,
    attendeeEmailNormalized: input.normalizedEmail,
    createdAt:               FieldValue.serverTimestamp(),
    updatedAt:               FieldValue.serverTimestamp(),
    lastLoginAt:             FieldValue.serverTimestamp(),
    ip:                      input.ip,
    userAgent:               input.userAgent,
    expiresAt,
    // F1 — revocation and provenance metadata.
    epoch,
    authMethod:              input.authMethod ?? 'email_otp',
    uid:                     input.uid ?? null,
  })

  const jar = await cookies()
  jar.set(ATTENDEE_COOKIE, token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path:     '/',
    maxAge:   SESSION_TTL_S,
  })

  return { sessionId, email: input.email, normalizedEmail: input.normalizedEmail }
}

/**
 * Returns the current attendee session, or null when absent / invalid / expired / REVOKED (F1)
 * / unverifiable. A failed epoch read answers null (fail closed): a session is never accepted
 * without its revocation state having been checked.
 */
export async function verifyAttendeeSession(): Promise<AttendeeSession | null> {
  const jar = await cookies()
  const raw = jar.get(ATTENDEE_COOKIE)?.value
  if (!raw) return null

  const sessionId = unsign(raw)
  if (!sessionId) return null

  const snap = await sessionsCol().doc(sessionId).get()
  if (!snap.exists) return null
  const d = snap.data() as {
    attendeeEmail?: string
    attendeeEmailNormalized?: string
    expiresAt?: { toMillis?: () => number } | Date
    epoch?: unknown
  }

  const expiresMs =
    (d.expiresAt as { toMillis?: () => number })?.toMillis?.() ??
    (d.expiresAt as Date)?.getTime?.() ?? 0
  if (Date.now() > expiresMs) return null

  // F1 — revocation. A pre-Batch-F record has no epoch and reads as 0 (valid until revoked).
  const normalizedEmail = d.attendeeEmailNormalized ?? ''
  let current: number
  try { current = await readAttendeeSessionEpoch(normalizedEmail) } catch { return null }
  if (epochOf(d) < current) return null

  // Batch C (C2) — a DISABLED attendee account signs in by no method, so no session for its email is accepted.
  // Accountless emails read 'none' and pass. A failed read refuses (fail closed).
  try {
    if ((await attendeeAccountStateLight(normalizedEmail)).kind === 'disabled') return null
  } catch { return null }

  return {
    sessionId,
    email:           d.attendeeEmail ?? '',
    normalizedEmail,
  }
}

/**
 * M2-6A · F1 — a session's email is usable ONLY when it is a valid address already in normalized form. Every guarded
 * route queries the attendee's registrations BY this email, so an empty or malformed one must never reach a query
 * (an empty one would match registrations stored with an empty email).
 */
export function isUsableSessionEmail(normalizedEmail: unknown): normalizedEmail is string {
  return typeof normalizedEmail === 'string' && normalizedEmail !== '' && normalizedEmail === normalizeEmail(normalizedEmail) && isValidEmail(normalizedEmail)
}

/**
 * Like verifyAttendeeSession but intended for guard call sites (returns null → caller 401s). M2-6A · F1: a session whose
 * stored email is empty / invalid is treated exactly like no session — the caller answers its generic 401 and runs no
 * query. The email always comes from the server-side session record, never from the request.
 */
export async function requireAttendee(): Promise<AttendeeSession | null> {
  const session = await verifyAttendeeSession()
  return session && isUsableSessionEmail(session.normalizedEmail) ? session : null
}

/** Invalidates the session record and clears the cookie. */
export async function destroyAttendeeSession(): Promise<void> {
  const jar = await cookies()
  const raw = jar.get(ATTENDEE_COOKIE)?.value
  if (raw) {
    const sessionId = unsign(raw)
    if (sessionId) {
      await sessionsCol().doc(sessionId).delete().catch(() => { /* best-effort */ })
    }
  }
  jar.set(ATTENDEE_COOKIE, '', {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path:     '/',
    maxAge:   0,
  })
}
