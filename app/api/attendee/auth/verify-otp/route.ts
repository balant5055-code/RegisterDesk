// POST /api/attendee/auth/verify-otp
//
// Body: { email, otp }
//
// Validates the OTP, atomically consumes it (single-use — replay-safe), then
// creates an attendee session + sets the signed httpOnly cookie. Returns the
// attendee identity.
//
// ─── Why the transaction RETURNS an outcome instead of throwing ──────────────
// Firestore discards every write scheduled in a transaction whose callback throws.
// The previous version incremented `attempts` and then threw, so the increment was
// rolled back and the attempt cap never took effect. Every branch below now returns
// a value, so the writes it schedules (attempt increment, delete on expiry /
// lockout / success) are committed. Same pattern as the organizer verify route.
//
// ─── Why every failure looks the same ────────────────────────────────────────
// "No code was ever sent", "wrong code", "expired" and "locked out" return one
// identical body and status. Different answers would tell a caller whether an OTP
// record exists for an email — i.e. whether that email registered for anything.
// The real reason is logged server-side (with a hashed email, never the address).

import { NextRequest, NextResponse } from 'next/server'
import { getClientIp } from '@/lib/rateLimit'
import { consumeSharedLimit } from '@/lib/rateLimit/shared'
import { attendeeEmailTag }          from '@/lib/attendee/authEmailLog'
import { normalizeEmail }            from '@/lib/attendee/identity'
import { createAttendeeSession }     from '@/lib/attendee/auth'
import { getSecurityConfig } from '@/lib/config/resolveSecurityConfig'
import { isStrongServerSecret } from '@/lib/security/serverKeys'
import { ATTENDEE_SESSION_SECRET } from '@/lib/env'
// Attendee Auth Batch B — the check-and-consume transaction now lives in ONE shared module (also used by explicit
// account creation); moved verbatim, plus a purpose check so only a SIGN-IN code signs in.
import { verifyAndConsumeAttendeeOtp, type AttendeeOtpOutcome } from '@/lib/attendee/otpVerification'
import { attendeeAccountState, ACCOUNT_DISABLED_MESSAGE } from '@/lib/attendee/accountState'

/** Batch F (F2) — answered when the attendee secret is missing/weak: before any code is consumed. */
const SIGN_IN_UNAVAILABLE = 'Sign-in is temporarily unavailable. Please try again later.'

/** The one public failure. Identical for missing, wrong, expired and locked-out codes. */
const OTP_FAILURE_MESSAGE = 'Invalid or expired code.'
const OTP_FAILURE_STATUS = 400

/**
 * Minimum time a FAILED verification takes to answer. A missing record is a read-only
 * transaction, a wrong code also commits a write; the floor hides that difference in
 * the common case. It is a mitigation, not a guarantee — tail latency can exceed it.
 */
const OTP_FAILURE_MIN_MS = 300

function failure(): NextResponse {
  return NextResponse.json({ error: OTP_FAILURE_MESSAGE }, { status: OTP_FAILURE_STATUS })
}

/**
 * Keyed, non-reversible tag so failure logs can be correlated without storing the email.
 * The same HMAC tag attendeeAuthEmailLogs rows carry (an unsalted hash would be reversible
 * by hashing candidate addresses).
 */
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

  // Batch F (F2) — no attendee secret, no attendee sign-in: answered BEFORE the limiter (whose keyed ids need
  // the same secret) and before any code is read or consumed. Identical for every email, so it reveals nothing.
  if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {
    console.error('[attendee/verify-otp] ATTENDEE_SESSION_SECRET is missing or weak — attendee sign-in disabled')
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }

  // Per-IP verify throttle — blunts brute force spread across many emails. SHARED across
  // instances (lib/rateLimit/shared, Firestore) at the approved 120 / hour, and fails
  // CLOSED. Each code's own attempt counter (below) remains the per-email bound.
  const rl = await consumeSharedLimit({ scope: 'attendee-otp-verify-ip-hour', key: ip, limit: 120, windowSeconds: 60 * 60 })
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many attempts. Please try again later.' }, { status: 429 })
  }

  // Effective security policy (runtime override → Firestore → code default).
  const sec   = await getSecurityConfig()
  const otpRe = new RegExp(`^\\d{${sec.otpDigits}}$`)

  let email: string, otp: string
  try {
    const body = await req.json() as Record<string, unknown>
    email = typeof body.email === 'string' ? body.email : ''
    otp   = typeof body.otp === 'string' ? body.otp.trim() : ''
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const normalized = normalizeEmail(email)
  if (!normalized || !otpRe.test(otp)) {
    // Shape validation only — decided without touching Firestore, so it reveals nothing.
    return NextResponse.json({ error: 'Invalid email or code.' }, { status: 400 })
  }

  const userAgent = (req.headers.get('user-agent') ?? 'unknown').slice(0, 400)

  // ── Atomic check-and-consume (lib/attendee/otpVerification). Every branch RETURNS, so its writes commit. ──
  let outcome: AttendeeOtpOutcome
  try {
    outcome = await verifyAndConsumeAttendeeOtp({ normalizedEmail: normalized, otp, purpose: 'login', maxAttempts: sec.otpMaxAttempts })
  } catch (err) {
    console.error('[attendee/verify-otp] transaction failed', { error: err instanceof Error ? err.name : 'unknown' })
    // Same floor as every other failure, so an infrastructure error is not a timing signal.
    await holdUntil(startedAt, OTP_FAILURE_MIN_MS)
    return NextResponse.json({ error: 'Could not verify the code. Please try again.' }, { status: 500 })
  }

  if (outcome.kind !== 'ok') {
    console.warn('[attendee/verify-otp] verification failed', {
      reason: outcome.kind,
      email:  emailTag(normalized),
      ...(outcome.kind === 'invalid' ? { attempts: outcome.attempts, max: sec.otpMaxAttempts } : {}),
    })
    await holdUntil(startedAt, OTP_FAILURE_MIN_MS)
    return failure()
  }

  // ── Attendee Auth Batch C — the account state of this (now VERIFIED) email ───────────────────────────────
  // 'none'     → an accountless session, exactly as before (guest history by verified email). NOTHING is provisioned.
  // 'active'   → the session is associated with that account's uid (derived server-side from the verified email).
  // 'disabled' → refused: a disabled account signs in by no method and never falls back to accountless access.
  // Unreadable → refused (fail closed). The code is already consumed; the requester proved the inbox, so the
  // disabled answer tells nothing to anyone who does not own it.
  let accountUid: string | null = null
  try {
    const state = await attendeeAccountState(normalized)
    if (state.kind === 'disabled') {
      console.warn('[attendee/verify-otp] sign-in refused — attendee account disabled', { email: emailTag(normalized) })
      return NextResponse.json({ error: ACCOUNT_DISABLED_MESSAGE, reason: 'ACCOUNT_DISABLED' }, { status: 403 })
    }
    if (state.kind === 'active') accountUid = state.uid
  } catch (err) {
    console.error('[attendee/verify-otp] account state unavailable', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }

  // ── Create session + set cookie ───────────────────────────────────────────
  // Batch F — issuance reads the session epoch (F1) and signs with the attendee's own secret (F2). If
  // either fails, no session and no cookie are issued: a generic 503, never a fallback.
  try {
    await createAttendeeSession({ email: normalized, normalizedEmail: normalized, ip, userAgent, authMethod: 'email_otp', uid: accountUid })
  } catch (err) {
    console.error('[attendee/verify-otp] session could not be issued', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }

  return NextResponse.json({ authenticated: true, email: normalized })
}
