// POST /api/attendee/auth/request-otp
//
// Body: { email }
//
// Sends an Email OTP to an attendee (someone who registered or donated with that
// email). Anti-enumeration: ALWAYS returns { success: true } — the OTP is
// generated/sent only when the email actually exists, so the response never
// reveals whether an email is in the system.
//
// Storage: attendeeOtpRequests/{normalizedEmail} (one active OTP per email,
// hashed). Rate limited per email (cooldown + hourly cap) and per IP.
//
// ─── Timing: why the email-dependent work runs in after() ───────────────────
// The body was already uniform, but the TIME was not: the OTP write was awaited only
// when the email existed, so a slower `success` meant "this email is registered".
// Everything that depends on the email — the per-email limit, the existence lookup,
// the OTP write and the send — runs in `after()`, once the response has been sent.
// Validation errors and the per-IP limits are decided before any email-dependent
// read, and cost the same for every email, so they reveal nothing either.
//
// ─── Limits (Phase 1A, approved values) ─────────────────────────────────────
//   per IP     10 / minute and 60 / hour — SHARED across instances (lib/rateLimit/shared,
//              Firestore). Fails CLOSED: if the shared check cannot run, the request is
//              refused rather than served unthrottled.
//   per email  cooldown (security.otpResendWaitSeconds) + hourly cap
//              (security.otpMaxSendsPerHour), enforced ATOMICALLY with the OTP write
//              (lib/attendee/otpIssuance) so concurrent requests cannot each mint a code.
//
// ─── Delivery ───────────────────────────────────────────────────────────────
// The send result is recorded in attendeeAuthEmailLogs (lib/attendee/authEmailLog) —
// never in the organizer Communication Log — so failures are observable without the
// code, the address or provider internals ever being stored.
//
// ─── Attendee Auth Batch C — disabled accounts ───────────────────────────────
// An email whose attendee ACCOUNT is disabled receives no sign-in code (deferred like everything else, so the answer
// and its timing are unchanged); if the account state cannot be read, nothing is sent (fail closed). Accountless
// emails are unaffected.

import { NextRequest, NextResponse, after } from 'next/server'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { getClientIp } from '@/lib/rateLimit'
import { consumeSharedLimit } from '@/lib/rateLimit/shared'
import { normalizeEmail } from '@/lib/attendee/identity'
import { issueAttendeeOtp } from '@/lib/attendee/otpIssuance'
import { attendeeAccountState } from '@/lib/attendee/accountState'
import { classifyDelivery, writeAttendeeAuthEmailLog } from '@/lib/attendee/authEmailLog'
import { resolvePlatformEmailProvider } from '@/lib/email/platformProvider'
import { isStrongServerSecret } from '@/lib/security/serverKeys'
import { isWellFormedEventSlug } from '@/lib/attendee/approvedContactEligibility'
import { ATTENDEE_SESSION_SECRET } from '@/lib/env'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const TOO_MANY = () => NextResponse.json({ error: 'Too many requests. Please try again later.' }, { status: 429 })

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ip = getClientIp(req)

  // Attendee Auth Batch F (F2) — without the attendee's own secret no session could ever be issued, so no code
  // is sent either. Decided before the limiter and before any email-dependent work: identical for every email.
  if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {
    console.error('[attendee/request-otp] ATTENDEE_SESSION_SECRET is missing or weak — attendee sign-in disabled')
    return NextResponse.json({ error: 'Sign-in is temporarily unavailable. Please try again later.' }, { status: 503 })
  }

  // Per-IP caps, shared across instances. The minute window is checked first so a burst
  // is refused before it can draw down the hourly allowance.
  const perMinute = await consumeSharedLimit({ scope: 'attendee-otp-request-ip-minute', key: ip, limit: 10, windowSeconds: 60 })
  if (!perMinute.allowed) return TOO_MANY()
  const perHour = await consumeSharedLimit({ scope: 'attendee-otp-request-ip-hour', key: ip, limit: 60, windowSeconds: 60 * 60 })
  if (!perHour.allowed) return TOO_MANY()

  let email: string
  let eventSlug: string | null = null
  try {
    const body = await req.json() as Record<string, unknown>
    email = typeof body.email === 'string' ? body.email : ''
    // Attendee Auth Batch E (G2) — OPTIONAL: the event a require-sign-in registration came from. A malformed value
    // is ignored (treated as absent) rather than refused, so the answer never depends on it — it only lets the
    // deferred eligibility check consider that event's approved-contact list.
    if (isWellFormedEventSlug(body.eventSlug)) eventSlug = body.eventSlug
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const normalized = normalizeEmail(email)
  if (!EMAIL_RE.test(normalized) || normalized.length > 320) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 })
  }

  // From here on, ALWAYS return success (anti-enumeration). The work is conditional
  // and deferred until after the response, so its duration reveals nothing.
  after(() => issueOtpIfEligible(normalized, ip, eventSlug))
  return NextResponse.json({ success: true })
}

/**
 * Issues and emails an OTP when `normalized` is eligible and its per-email limits allow
 * it. Runs after the response; never throws (outcomes are logged, codes never are).
 */
async function issueOtpIfEligible(normalized: string, ip: string, eventSlug: string | null): Promise<void> {
  // Batch C — a disabled attendee account signs in by no method; an unreadable state sends nothing (fail closed).
  try {
    if ((await attendeeAccountState(normalized)).kind === 'disabled') return
  } catch (err) {
    console.error('[attendee/request-otp] account state unavailable — nothing sent', { error: err instanceof Error ? err.name : 'unknown' })
    return
  }
  let issued: Awaited<ReturnType<typeof issueAttendeeOtp>>
  try {
    issued = await issueAttendeeOtp(normalized, ip, { eventSlug })
  } catch (err) {
    console.error('[attendee/request-otp] OTP issue failed', { error: err instanceof Error ? err.name : 'unknown' })
    return
  }
  if (issued.kind !== 'issued') return   // ineligible / cooldown / capped: nothing sent, nothing to log

  const provider = await resolvePlatformEmailProvider().catch(() => 'unknown')
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL)) {
    await writeAttendeeAuthEmailLog({
      normalizedEmail: normalized, purpose: 'login', provider,
      outcome: { status: 'unavailable', error: 'provider_unavailable' },
    })
    return
  }

  let outcome: ReturnType<typeof classifyDelivery>
  try {
    const result = await notificationEngine.send(NotificationType.EMAIL_VERIFICATION, {
      to:               normalized,
      name:             normalized.split('@')[0],
      code:             issued.code,
      variant:          'attendee_signin',
      expiresInSeconds: issued.expiresInSeconds,
    })
    outcome = classifyDelivery(result)
  } catch (err) {
    console.error('[attendee/request-otp] email send threw', { error: err instanceof Error ? err.name : 'unknown' })
    outcome = classifyDelivery(null, true)
  }

  await writeAttendeeAuthEmailLog({ normalizedEmail: normalized, purpose: 'login', provider, outcome })
}
