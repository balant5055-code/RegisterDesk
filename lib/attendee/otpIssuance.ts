// Attendee email-OTP issuance — server-only (Phase 1A).
//
// ─── Why a transaction ───────────────────────────────────────────────────────
// Issuance used to READ the per-email limit document and then write the OTP and the counter
// in a separate batch. Concurrent requests all passed the cooldown/hourly check before any
// of them wrote, so they each minted a code — and every new code resets `attempts` to 0,
// which turned the per-email guess budget (codes/hour × attempts/code) into whatever an
// attacker's parallelism allowed. The limit check and both writes now commit together:
// concurrent requests serialize on the limit document, the first wins, the rest see the
// cooldown and write nothing.
//
// ─── What is unchanged ───────────────────────────────────────────────────────
// The OTP record shape (attendeeOtpRequests/{normalizedEmail}: codeHash, salt, expiresAt,
// attempts, createdAt, ip — the verify route reads exactly these), the SHA-256+salt hashing
// (lib/otp), one active code per email, and the policy values (security config). The limit
// document keeps its fields (count, windowStart, lastSentAt) and gains `expiresAt` for a TTL.
//
// The returned code exists only to be emailed. It is never logged and never returned to a
// client; callers must not persist it.

import { FieldValue }                from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { attendeeEmailExists }       from '@/lib/attendee/identity'
import { approvedContactOtpEligible } from '@/lib/attendee/approvedContactEligibility'
import { attendeeAccountUidForEmail } from '@/lib/attendee/accountState'
import { generateCode, generateSalt, hashCode } from '@/lib/otp'
import { getSecurityConfig }         from '@/lib/config/resolveSecurityConfig'

export const ATTENDEE_OTP_COLLECTION        = 'attendeeOtpRequests'
export const ATTENDEE_OTP_LIMITS_COLLECTION = 'attendeeOtpRateLimits'

const HOUR_MS = 60 * 60 * 1_000

export type AttendeeOtpIssueOutcome =
  | { kind: 'issued'; code: string; expiresInSeconds: number }
  | { kind: 'cooldown' }
  | { kind: 'capped' }
  | { kind: 'not_eligible' }

function millis(v: unknown): number {
  const t = (v as { toMillis?: () => number } | null)?.toMillis?.()
  return typeof t === 'number' && Number.isFinite(t) ? t : 0
}

/**
 * Attendee Auth Batch B — what a code is FOR. Stored on the code record and checked by the shared verifier
 * (lib/attendee/otpVerification): a sign-in code never creates an account and a signup code never signs in. A
 * record without the field (issued before Batch B) is a sign-in code.
 */
export type AttendeeOtpPurpose = 'login' | 'signup'

/** Batch E (G2) / Batch B — optional context of a code request. */
export interface AttendeeOtpIssueOptions {
  /** The event a require-sign-in registration came from; enables the approved-contact eligibility path. */
  eventSlug?: string | null
  /**
   * Batch B — 'signup' issues an explicit ACCOUNT-CREATION code. Its eligibility is decided by the caller
   * (app/api/attendee/account/signup/start classifies the email server-side first), so the sign-in history check
   * below is not applied to it. Default 'login'.
   */
  purpose?: AttendeeOtpPurpose
}

/**
 * Issues a new OTP for `normalizedEmail` when it belongs to a registration / paid donation — or (Batch E ·
 * G2) is an approved contact of `opts.eventSlug` while that event is open, or (Batch B) the caller is issuing an
 * account-creation code — and the per-email cooldown and hourly cap allow it. The cooldown and hourly cap are
 * SHARED by both purposes (one active code per email). Atomic with respect to concurrent calls.
 * Throws only on infrastructure failure (the caller logs; nothing is sent).
 */
export async function issueAttendeeOtp(normalizedEmail: string, ip: string, opts: AttendeeOtpIssueOptions = {}): Promise<AttendeeOtpIssueOutcome> {
  const purpose: AttendeeOtpPurpose = opts.purpose === 'signup' ? 'signup' : 'login'
  // Eligibility first and OUTSIDE the transaction: it is a read-only query over two
  // collections, and an ineligible email must write nothing at all. The approved-contact path is
  // consulted only when the history check fails, and fails closed on its own (never throws).
  // Attendee Auth Batch C — an attendee ACCOUNT (Create Account completed) may sign in by email code even before it
  // has any registration: the account itself is the history. (A DISABLED account never reaches here — request-otp
  // refuses it first — and verify-otp refuses it again.)
  if (purpose === 'login') {
    const eligible = (await attendeeEmailExists(normalizedEmail))
      || (opts.eventSlug ? await approvedContactOtpEligible(opts.eventSlug, normalizedEmail) : false)
      || (await attendeeAccountUidForEmail(normalizedEmail)) !== null
    if (!eligible) return { kind: 'not_eligible' }
  }

  const sec          = await getSecurityConfig()
  const resendWaitMs = sec.otpResendWaitSeconds * 1_000
  const ttlMs        = sec.otpTtlSeconds * 1_000

  // Generated once, outside the callback: a retried transaction re-runs the callback and
  // must store the same code that is later emailed.
  const code = generateCode(sec.otpDigits)
  const salt = generateSalt()

  const otpRef   = adminDb.collection(ATTENDEE_OTP_COLLECTION).doc(normalizedEmail)
  const limitRef = adminDb.collection(ATTENDEE_OTP_LIMITS_COLLECTION).doc(normalizedEmail)

  return adminDb.runTransaction<AttendeeOtpIssueOutcome>(async tx => {
    const limitSnap = await tx.get(limitRef)
    const now       = Date.now()

    let count       = 0
    let windowStart = now
    if (limitSnap.exists) {
      const d          = limitSnap.data() as { count?: unknown; windowStart?: unknown; lastSentAt?: unknown }
      const lastSentAt = millis(d.lastSentAt)
      const start      = millis(d.windowStart)
      if (now - lastSentAt < resendWaitMs) return { kind: 'cooldown' }
      if (start > 0 && now - start < HOUR_MS) {
        count       = typeof d.count === 'number' ? d.count : 0
        windowStart = start
        if (count >= sec.otpMaxSendsPerHour) return { kind: 'capped' }
      }
    }

    tx.set(otpRef, {
      normalizedEmail,
      codeHash:  hashCode(code, salt),
      salt,
      expiresAt: new Date(now + ttlMs),
      attempts:  0,
      createdAt: FieldValue.serverTimestamp(),
      ip,
      purpose,                                   // Batch B — 'login' | 'signup' (see AttendeeOtpPurpose)
    })
    tx.set(limitRef, {
      count:       count + 1,
      windowStart: new Date(windowStart),
      lastSentAt:  new Date(now),
      // Cleanup: after both the hourly window and the cooldown have passed, plus an hour.
      expiresAt:   new Date(Math.max(windowStart + HOUR_MS, now + resendWaitMs) + HOUR_MS),
    })
    return { kind: 'issued', code, expiresInSeconds: sec.otpTtlSeconds }
  })
}
