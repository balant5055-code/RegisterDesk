// POST /api/attendee/account/signup/complete — Attendee Auth Batch B: CREATE the attendee account, explicitly.
//
// Body: { email, otp, consent: true, password? }
//
// Attendee Auth Batch C — `password` is OPTIONAL (8–128 characters). It is checked for shape BEFORE the code (like
// consent: a bad password never consumes the code) and, once the account exists, set on the Firebase user by the
// Admin SDK — Firebase stores and verifies it; nothing here hashes or stores a password. It is set only on an account
// created now or one that has no password yet, so this route can never REPLACE an existing password (that is the
// password-reset flow's job). A disabled account is refused before any session (lib/attendee/accountState).
//
// Order (each step refuses before the next runs):
//   1. ATTENDEE_SESSION_SECRET present and strong (Batch F · F2) — else a generic 503, nothing read or consumed.
//   2. Per-IP verify throttle (shared, fails closed).
//   3. Shape validation (email + code format) — decided without Firestore.
//   4. EXPLICIT CONSENT: `consent` must be the literal `true`. Checked BEFORE the code, so a missing consent never
//      consumes or counts the code — the attendee can tick the box and submit again.
//   5. The account-creation code (purpose 'signup') through the SHARED check-and-consume transaction
//      (lib/attendee/otpVerification): single use, expiry, per-code attempts, the rolling 24-hour wrong-code cap.
//      A sign-in code is not accepted here. Every failure is the same generic answer, held to a minimum time.
//   6. Provisioning (lib/attendee/accountProvisioning): disabled user → claim → attendees/{uid} → verify → enable.
//      Idempotent and resumable; an existing organizer / staff / legacy identity is a conflict and is never touched.
//   7. The Batch F attendee session (epoch-stamped, own secret, authMethod 'email_otp', with the account uid).

import { NextRequest, NextResponse } from 'next/server'
import { getClientIp } from '@/lib/rateLimit'
import { consumeSharedLimit } from '@/lib/rateLimit/shared'
import { attendeeEmailTag } from '@/lib/attendee/authEmailLog'
import { normalizeEmail } from '@/lib/attendee/identity'
import { createAttendeeSession } from '@/lib/attendee/auth'
import { getSecurityConfig } from '@/lib/config/resolveSecurityConfig'
import { isStrongServerSecret } from '@/lib/security/serverKeys'
import { ATTENDEE_SESSION_SECRET } from '@/lib/env'
import { verifyAndConsumeAttendeeOtp, type AttendeeOtpOutcome } from '@/lib/attendee/otpVerification'
import { provisionAttendeeAccount } from '@/lib/attendee/accountProvisioning'
import { attendeeAccountState, ACCOUNT_DISABLED_MESSAGE } from '@/lib/attendee/accountState'
import { attendeePasswordProblem } from '@/lib/attendee/passwordPolicy'
import { recordCredentialBaseline } from '@/lib/attendee/passwordSession'
import { adminAuth } from '@/lib/firebase/admin'

const SIGN_IN_UNAVAILABLE   = 'Sign-in is temporarily unavailable. Please try again later.'
const OTP_FAILURE_MESSAGE   = 'Invalid or expired code.'
const OTP_FAILURE_MIN_MS    = 300
/** After a VERIFIED code (the requester owns the inbox): an account could not be created for this email. */
const ACCOUNT_UNAVAILABLE   = 'We couldn’t create an account for this email. You can still sign in with an email code to see your registrations.'
/** Provisioning paused (another attempt in progress, or a step failed): safe to retry with a new code. */
const ACCOUNT_RETRY         = 'We couldn’t finish creating your account. Please request a new code and try again.'

function emailTag(normalized: string): string {
  try { return attendeeEmailTag(normalized).slice(0, 16) } catch { return 'unavailable' }
}
async function holdUntil(startedAt: number, minMs: number): Promise<void> {
  const wait = startedAt + minMs - Date.now()
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now()
  const ip = getClientIp(req)

  if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {
    console.error('[attendee/signup/complete] ATTENDEE_SESSION_SECRET is missing or weak — attendee sign-in disabled')
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }

  const rl = await consumeSharedLimit({ scope: 'attendee-signup-verify-ip-hour', key: ip, limit: 120, windowSeconds: 60 * 60 })
  if (!rl.allowed) return NextResponse.json({ error: 'Too many attempts. Please try again later.' }, { status: 429 })

  const sec   = await getSecurityConfig()
  const otpRe = new RegExp(`^\\d{${sec.otpDigits}}$`)

  let email: string, otp: string, consent: unknown, password: string | null = null
  try {
    const body = await req.json() as Record<string, unknown>
    email   = typeof body.email === 'string' ? body.email : ''
    otp     = typeof body.otp === 'string' ? body.otp.trim() : ''
    consent = body.consent
    // Batch C — optional; absent / null / '' ⇒ no password (email-code sign-in only, as in Batch B).
    if (body.password !== undefined && body.password !== null && body.password !== '') {
      if (typeof body.password !== 'string') return NextResponse.json({ error: 'Invalid password.' }, { status: 400 })
      password = body.password
    }
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  const normalized = normalizeEmail(email)
  if (!normalized || !otpRe.test(otp)) return NextResponse.json({ error: 'Invalid email or code.' }, { status: 400 })

  // Explicit consent — the literal `true` only; checked BEFORE the code is read, counted or consumed.
  if (consent !== true) {
    return NextResponse.json({ error: 'Please confirm that you want to create an account.', reason: 'CONSENT_REQUIRED' }, { status: 400 })
  }
  // Batch C — the optional password's shape, also BEFORE the code (never consumes it).
  if (password !== null) {
    const problem = attendeePasswordProblem(password)
    if (problem) return NextResponse.json({ error: problem, reason: 'PASSWORD_INVALID' }, { status: 400 })
  }
  const consentAcceptedAt = new Date()

  let outcome: AttendeeOtpOutcome
  try {
    outcome = await verifyAndConsumeAttendeeOtp({ normalizedEmail: normalized, otp, purpose: 'signup', maxAttempts: sec.otpMaxAttempts })
  } catch (err) {
    console.error('[attendee/signup/complete] transaction failed', { error: err instanceof Error ? err.name : 'unknown' })
    await holdUntil(startedAt, OTP_FAILURE_MIN_MS)
    return NextResponse.json({ error: 'Could not verify the code. Please try again.' }, { status: 500 })
  }
  if (outcome.kind !== 'ok') {
    console.warn('[attendee/signup/complete] verification failed', { reason: outcome.kind, email: emailTag(normalized) })
    await holdUntil(startedAt, OTP_FAILURE_MIN_MS)
    return NextResponse.json({ error: OTP_FAILURE_MESSAGE }, { status: 400 })
  }

  // The code proved the inbox. Provision (idempotent, resumable, never touches a foreign identity).
  const provisioned = await provisionAttendeeAccount(normalized, { consentAcceptedAt })
  if (!provisioned.ok) {
    console.warn('[attendee/signup/complete] provisioning did not complete', { reason: provisioned.reason, email: emailTag(normalized) })
    return provisioned.reason === 'conflict'
      ? NextResponse.json({ error: ACCOUNT_UNAVAILABLE, reason: 'ACCOUNT_UNAVAILABLE' }, { status: 409 })
      : NextResponse.json({ error: ACCOUNT_RETRY, reason: 'ACCOUNT_RETRY' }, { status: 503 })
  }

  // Batch C — a completed account may since have been DISABLED: it is never signed in (by any method).
  try {
    if ((await attendeeAccountState(normalized)).kind !== 'active') {
      console.warn('[attendee/signup/complete] account not active — no session', { email: emailTag(normalized) })
      return NextResponse.json({ error: ACCOUNT_DISABLED_MESSAGE, reason: 'ACCOUNT_DISABLED' }, { status: 403 })
    }
  } catch (err) {
    console.error('[attendee/signup/complete] account state unavailable', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }

  // Batch C — the optional password, set by Firebase (Admin SDK) only on a new account or one without a password.
  let passwordSet = false
  if (password !== null) {
    try {
      const user = await adminAuth.getUser(provisioned.uid)
      const hasPassword = user.providerData.some(p => p.providerId === 'password') || !!user.passwordHash
      if (provisioned.created || !hasPassword) {
        await adminAuth.updateUser(provisioned.uid, { password })
        passwordSet = true
        // The first password is not a credential CHANGE: remember the baseline so this attendee's own sessions stay.
        // (If this fails, the first password sign-in simply revokes older sessions — the safe direction.)
        await recordCredentialBaseline(provisioned.uid).catch(() => undefined)
      }
    } catch (err) {
      // The account exists; only the password was not set — the attendee can set one with "Forgot password".
      console.error('[attendee/signup/complete] password not set', { error: err instanceof Error ? err.name : 'unknown' })
    }
  }

  try {
    await createAttendeeSession({
      email: normalized, normalizedEmail: normalized, ip,
      userAgent: (req.headers.get('user-agent') ?? 'unknown').slice(0, 400),
      authMethod: 'email_otp', uid: provisioned.uid,
    })
  } catch (err) {
    // The account exists and is complete; only the session failed — the attendee can sign in by email code.
    console.error('[attendee/signup/complete] session could not be issued', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }

  // Generic: the same answer whether the account was created now or completed from an earlier attempt.
  return NextResponse.json({ success: true, authenticated: true, ...(password !== null ? { passwordSet } : {}) })
}
