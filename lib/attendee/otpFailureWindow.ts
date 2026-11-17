// Attendee Auth Batch F (F3 · L-8) — the ROLLING 24-hour cap on wrong attendee email-OTP codes.
// PURE (no I/O): app/api/attendee/auth/verify-otp applies it INSIDE its check-and-consume transaction.
//
// Why: each code allows security.otpMaxAttempts wrong guesses and a new code resets that count, so
// the per-code cap alone allowed ~25 guesses/hour and ~600/day per email. This bounds the daily
// budget per email to OTP_DAILY_FAILURE_CAP (owner decision 2026-11-15: 20).
//
// Rules:
//   • Only a WRONG code against a live OTP counts as a failure (a missing/expired record proves
//     nothing and costs the attacker nothing).
//   • The window ROLLS: a failure older than 24 h no longer counts, so there is never a permanent
//     lockout — the oldest failure ageing out frees one more attempt.
//   • At the cap, verification is refused BEFORE the code is compared — even a correct code — with
//     the same generic failure as every other outcome (nothing reveals the email or the cap).
//   • A successful sign-in does not erase the history (the window simply rolls on).
//
// Storage: attendeeOtpFailures/{normalizedEmail} = { failures: number[] (epoch ms, ≤ cap entries),
// expiresAt (newest + 24 h, for a TTL policy), updatedAt }. Server-only: no firestore.rules entry
// matches it, so every client is denied by default.

export const ATTENDEE_OTP_FAILURES_COLLECTION = 'attendeeOtpFailures'

/** Owner decision (Batch F, 2026-11-15): 20 wrong codes per email per rolling 24 hours. */
export const OTP_DAILY_FAILURE_CAP = 20

export const OTP_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1_000

/** The failures still inside the rolling window, oldest first (malformed entries ignored). */
export function recentFailures(stored: unknown, now: number): number[] {
  const list = Array.isArray(stored) ? stored : []
  return list
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t <= now && now - t < OTP_FAILURE_WINDOW_MS)
    .sort((a, b) => a - b)
}

/** True when no further verification may be attempted for this email right now. */
export function isDailyCapReached(recent: readonly number[]): boolean {
  return recent.length >= OTP_DAILY_FAILURE_CAP
}

/** The list after one more failure at `now` — bounded to the cap (older entries cannot matter). */
export function withFailure(recent: readonly number[], now: number): number[] {
  return [...recent, now].slice(-OTP_DAILY_FAILURE_CAP)
}

/** When the newest failure leaves the window (for the TTL field). */
export function failureRecordExpiry(failures: readonly number[]): Date {
  const newest = failures.length ? failures[failures.length - 1] : 0
  return new Date(newest + OTP_FAILURE_WINDOW_MS)
}
