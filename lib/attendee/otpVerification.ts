// The attendee email-code CHECK-AND-CONSUME transaction — server-only. ONE implementation shared by sign-in
// (app/api/attendee/auth/verify-otp) and explicit account creation (app/api/attendee/account/signup/complete,
// Attendee Auth Batch B), so there is never a parallel code system.
//
// Moved verbatim from the verify-otp route (Batch B); the only addition is the PURPOSE check:
//   • a code is issued for exactly one purpose (lib/attendee/otpIssuance · 'login' | 'signup'); a record with no
//     purpose is a pre-Batch-B LOGIN code;
//   • a code presented for another purpose is treated exactly like a missing one — no write, not counted as a
//     wrong code, not consumed — so a sign-in code can never create an account and a signup code never signs in.
//
// ─── Why the transaction RETURNS an outcome instead of throwing ──────────────
// Firestore discards every write scheduled in a transaction whose callback throws. Every branch returns a value,
// so the writes it schedules (attempt increment, failure record, delete on expiry / lockout / success) commit.
//
// Unchanged security behaviour: single use (deleted on success), expiry, the per-code attempt cap, and the rolling
// 24-hour wrong-code cap (Batch F · F3) checked BEFORE the code is compared.

import { adminDb } from '@/lib/firebase/admin'
import { verifyCode } from '@/lib/otp'
import { ATTENDEE_OTP_COLLECTION, type AttendeeOtpPurpose } from '@/lib/attendee/otpIssuance'
import {
  ATTENDEE_OTP_FAILURES_COLLECTION, recentFailures, isDailyCapReached, withFailure, failureRecordExpiry,
} from '@/lib/attendee/otpFailureWindow'

interface OtpDoc {
  codeHash:  string
  salt:      string
  expiresAt: { toMillis?: () => number } | Date
  attempts:  number
  purpose?:  unknown
}

/** Internal outcome of the check-and-consume transaction. Never sent to the client. */
export type AttendeeOtpOutcome =
  | { kind: 'ok' }
  | { kind: 'not_found' }
  | { kind: 'expired' }
  | { kind: 'max_attempts' }
  | { kind: 'daily_cap' }                 // Batch F (F3) — rolling 24-hour wrong-code cap reached
  | { kind: 'invalid'; attempts: number }

/** The purpose a stored code was issued for (a pre-Batch-B record has none: it is a login code). */
export function storedOtpPurpose(value: unknown): AttendeeOtpPurpose {
  return value === 'signup' ? 'signup' : 'login'
}

/**
 * Checks `otp` against the active code for `normalizedEmail` issued for `purpose`, and consumes it on success.
 * Throws only on infrastructure failure (callers answer a generic 500).
 */
export async function verifyAndConsumeAttendeeOtp(input: {
  normalizedEmail: string
  otp:             string
  purpose:         AttendeeOtpPurpose
  maxAttempts:     number
}): Promise<AttendeeOtpOutcome> {
  const { normalizedEmail, otp, purpose, maxAttempts } = input
  const otpRef  = adminDb.collection(ATTENDEE_OTP_COLLECTION).doc(normalizedEmail)
  const failRef = adminDb.collection(ATTENDEE_OTP_FAILURES_COLLECTION).doc(normalizedEmail)   // Batch F (F3)

  return adminDb.runTransaction<AttendeeOtpOutcome>(async tx => {
    // Both documents are read first (Firestore: all reads before writes); the 24-hour failure
    // record is read in THIS transaction so concurrent wrong guesses serialize on it too.
    const [snap, failSnap] = await Promise.all([tx.get(otpRef), tx.get(failRef)])
    if (!snap.exists) return { kind: 'not_found' }
    const d = snap.data() as OtpDoc

    // Batch B — a code for ANOTHER purpose is invisible here: nothing written, nothing counted, not consumed.
    if (storedOtpPurpose(d.purpose) !== purpose) return { kind: 'not_found' }

    const now = Date.now()
    const expiresMs = (d.expiresAt as { toMillis?: () => number })?.toMillis?.()
      ?? (d.expiresAt as Date)?.getTime?.() ?? 0
    if (now > expiresMs) {
      tx.delete(otpRef)
      return { kind: 'expired' }
    }

    // Batch F (F3 · L-8) — the rolling 24-hour cap, checked BEFORE the code: at the cap even the
    // right code is refused (same generic answer). No write: the OTP stays until it expires, and
    // the oldest failure ageing out of the window frees the next attempt (never permanent).
    const recent = recentFailures(failSnap.exists ? (failSnap.data() as { failures?: unknown }).failures : undefined, now)
    if (isDailyCapReached(recent)) return { kind: 'daily_cap' }

    // Checked BEFORE the code, so a locked-out record never authenticates — not even
    // with the right code.
    const attempts = typeof d.attempts === 'number' ? d.attempts : 0
    if (attempts >= maxAttempts) {
      tx.delete(otpRef)
      return { kind: 'max_attempts' }
    }

    if (!verifyCode(otp, d.salt, d.codeHash)) {
      // Read-then-write inside the transaction: concurrent wrong guesses serialize
      // (contention → retry on fresh data), so N wrong guesses persist as N — in the per-code
      // attempt count AND in the rolling 24-hour failure record.
      tx.update(otpRef, { attempts: attempts + 1 })
      const failures = withFailure(recent, now)
      tx.set(failRef, { failures, expiresAt: failureRecordExpiry(failures), updatedAt: new Date(now) })
      return { kind: 'invalid', attempts: attempts + 1 }
    }

    // Correct — consume (single-use): delete so a replay finds nothing.
    tx.delete(otpRef)
    return { kind: 'ok' }
  })
}
