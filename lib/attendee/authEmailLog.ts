// Attendee authentication email delivery log — server-only (Phase 1A).
//
// ─── Why NOT emailLogs ────────────────────────────────────────────────────────
// emailLogs is the organizer Communication Log. Super Admin analytics count it WITHOUT an
// organizer filter (lib/analytics/adminAnalytics.ts, adminCommunications.ts,
// communicationsSources.ts), so platform sign-in codes would distort every organizer
// communication metric; and its rows feed organizer retry controls. Attendee auth mail is
// platform mail with no organizer, so it gets its own server-only collection that no
// organizer screen, retry route or analytics query reads. (Bounce SUPPRESSION does not
// depend on any log row — app/api/webhooks/ses suppresses from the SES recipient list
// platform-wide — so nothing protective is lost by keeping these rows separate.)
//
// ─── What a row contains ──────────────────────────────────────────────────────
//   attendeeAuthEmailLogs/{auto}
//     purpose 'login' · emailTag (keyed HMAC, lib/security/serverKeys) · provider
//     status 'sent'|'failed'|'suppressed'|'unknown'|'unavailable'|'disabled'
//     providerMessageId? · error? (the provider's NORMALIZED, client-safe label only)
//     createdAt · expiresAt (TTL field, 30 days)
// Never: the code, its hash or salt, the email address, the IP, a session id, or the
// provider's raw diagnostic (`errorDetail` can contain the recipient and AWS internals).
//
// Writing a row never throws and never changes the auth response.

import { FieldValue }                from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { keyedId }                   from '@/lib/security/serverKeys'
import type { EmailResult }          from '@/lib/email/provider'

export const ATTENDEE_AUTH_EMAIL_LOG_COLLECTION = 'attendeeAuthEmailLogs'

const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000
const MAX_ERROR_LEN = 120

export type AttendeeAuthEmailStatus = 'sent' | 'failed' | 'suppressed' | 'unknown' | 'unavailable' | 'disabled'

/** Classifies an engine outcome. `thrown` ⇒ the send threw instead of returning a result. */
export function classifyDelivery(result: EmailResult | null | undefined, thrown = false): {
  status: AttendeeAuthEmailStatus; error?: string; providerMessageId?: string
} {
  if (thrown || !result) return { status: 'failed', error: 'send_threw' }
  const error = typeof result.error === 'string' ? result.error.slice(0, MAX_ERROR_LEN) : undefined
  const providerMessageId = typeof result.messageId === 'string' ? result.messageId : undefined
  if (result.success)                        return { status: 'sent', ...(providerMessageId ? { providerMessageId } : {}) }
  if (result.suppressed)                     return { status: 'suppressed', ...(error ? { error } : {}) }
  if (result.deliveryUnknown)                return { status: 'unknown', ...(error ? { error } : {}), ...(providerMessageId ? { providerMessageId } : {}) }
  if (result.error === 'provider_unavailable') return { status: 'unavailable', error: 'provider_unavailable' }
  if (result.error === 'email_disabled')     return { status: 'disabled', error: 'email_disabled' }
  return { status: 'failed', ...(error ? { error } : {}) }
}

/** The non-reversible tag a support engineer can recompute (server-side) for one address. */
export function attendeeEmailTag(normalizedEmail: string): string {
  return keyedId('attendee-auth-email-log', normalizedEmail)
}

/** 'login' — a sign-in code; Batch B: 'signup' — an account-creation code; 'signup_notice' — an informational
 *  account-creation reply that carries no code (account already exists / use an email code); Batch C:
 *  'password_reset' — a password-reset link (the link itself is never logged). */
export type AttendeeAuthEmailPurpose = 'login' | 'signup' | 'signup_notice' | 'password_reset'

export async function writeAttendeeAuthEmailLog(input: {
  normalizedEmail: string
  purpose:         AttendeeAuthEmailPurpose
  provider:        string
  outcome:         ReturnType<typeof classifyDelivery>
}): Promise<void> {
  let emailTag = 'unavailable'
  try { emailTag = attendeeEmailTag(input.normalizedEmail) } catch { /* weak secret: row still records the outcome */ }

  const row: Record<string, unknown> = {
    purpose:   input.purpose,
    emailTag,
    provider:  input.provider,
    status:    input.outcome.status,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: new Date(Date.now() + RETENTION_MS),
  }
  if (input.outcome.providerMessageId) row.providerMessageId = input.outcome.providerMessageId
  if (input.outcome.error)             row.error             = input.outcome.error

  try {
    await adminDb.collection(ATTENDEE_AUTH_EMAIL_LOG_COLLECTION).add(row)
  } catch (err) {
    console.error('[attendee/auth-email-log] write failed', { status: input.outcome.status, error: err instanceof Error ? err.name : 'unknown' })
  }

  if (input.outcome.status !== 'sent') {
    // Observable without PII: the tag, never the address or the code.
    console.warn('[attendee/request-otp] OTP email not delivered', { status: input.outcome.status, error: input.outcome.error, emailTag })
  }
}
