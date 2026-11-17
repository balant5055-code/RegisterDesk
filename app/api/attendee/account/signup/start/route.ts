// POST /api/attendee/account/signup/start — Attendee Auth Batch B: begin EXPLICIT attendee account creation.
//
// Body: { email }
//
// ALWAYS answers { success: true } once the email is well-formed — whether or not anything is sent, and whatever
// kind of identity the address already has — so the response never reveals an account (anti-enumeration). Every
// email-dependent step runs in `after()`, once the response has been sent, so its duration reveals nothing either.
//
// What happens after the response (server-side classification — lib/attendee/accountProvisioning):
//   • no identity yet / our own half-provisioned attendee identity → an ACCOUNT-CREATION code (purpose 'signup'),
//     issued by the SAME issuance as sign-in codes (shared per-email cooldown + hourly cap, one active code);
//   • a complete attendee account already exists → an informational "you already have an account" email (no code);
//   • a non-attendee identity (organizer / staff / legacy) → an informational "use an email code" email (no code,
//     and nothing says what kind of account it is) — no attendee identity is ever created for that address;
//   • a staff credential address (reserved .invalid domain, no mailbox) → nothing;
//   • any lookup failure → nothing (fail closed).
// Informational emails are limited per email by the shared limiter, so this cannot be used to flood an inbox.
//
// No account is created here. Creation needs the code AND explicit consent (…/signup/complete).

import { NextRequest, NextResponse, after } from 'next/server'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { getClientIp } from '@/lib/rateLimit'
import { consumeSharedLimit } from '@/lib/rateLimit/shared'
import { normalizeEmail } from '@/lib/attendee/identity'
import { issueAttendeeOtp } from '@/lib/attendee/otpIssuance'
import { classifyDelivery, writeAttendeeAuthEmailLog, type AttendeeAuthEmailPurpose } from '@/lib/attendee/authEmailLog'
import { resolvePlatformEmailProvider } from '@/lib/email/platformProvider'
import { isStrongServerSecret } from '@/lib/security/serverKeys'
import { ATTENDEE_SESSION_SECRET } from '@/lib/env'
import { classifySignupEmail } from '@/lib/attendee/accountProvisioning'
import type { OtpEmailVariant } from '@/lib/email/templates/otp'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TOO_MANY = () => NextResponse.json({ error: 'Too many requests. Please try again later.' }, { status: 429 })

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ip = getClientIp(req)

  // Batch F (F2) — without the attendee's own secret no session could be issued after creation: refuse first.
  if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {
    console.error('[attendee/signup/start] ATTENDEE_SESSION_SECRET is missing or weak — attendee sign-in disabled')
    return NextResponse.json({ error: 'Sign-in is temporarily unavailable. Please try again later.' }, { status: 503 })
  }

  // Per-IP caps, shared across instances, fail CLOSED (same values as the sign-in code request).
  const perMinute = await consumeSharedLimit({ scope: 'attendee-signup-ip-minute', key: ip, limit: 10, windowSeconds: 60 })
  if (!perMinute.allowed) return TOO_MANY()
  const perHour = await consumeSharedLimit({ scope: 'attendee-signup-ip-hour', key: ip, limit: 60, windowSeconds: 60 * 60 })
  if (!perHour.allowed) return TOO_MANY()

  let email: string
  try {
    const body = await req.json() as Record<string, unknown>
    email = typeof body.email === 'string' ? body.email : ''
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  const normalized = normalizeEmail(email)
  if (!EMAIL_RE.test(normalized) || normalized.length > 320) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 })
  }

  // From here on, ALWAYS the same answer (anti-enumeration); the work is deferred.
  after(() => handleSignupStart(normalized, ip))
  return NextResponse.json({ success: true })
}

async function send(normalized: string, variant: OtpEmailVariant, code: string, expiresInSeconds: number | undefined, purpose: AttendeeAuthEmailPurpose) {
  const provider = await resolvePlatformEmailProvider().catch(() => 'unknown')
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL)) {
    await writeAttendeeAuthEmailLog({ normalizedEmail: normalized, purpose, provider, outcome: { status: 'unavailable', error: 'provider_unavailable' } })
    return
  }
  let outcome: ReturnType<typeof classifyDelivery>
  try {
    const result = await notificationEngine.send(NotificationType.EMAIL_VERIFICATION, {
      to: normalized, name: normalized.split('@')[0], code, variant,
      ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
    })
    outcome = classifyDelivery(result)
  } catch (err) {
    console.error('[attendee/signup/start] email send threw', { error: err instanceof Error ? err.name : 'unknown' })
    outcome = classifyDelivery(null, true)
  }
  await writeAttendeeAuthEmailLog({ normalizedEmail: normalized, purpose, provider, outcome })
}

/** Runs after the response. Never throws; codes are never logged. */
async function handleSignupStart(normalized: string, ip: string): Promise<void> {
  let kind: Awaited<ReturnType<typeof classifySignupEmail>>
  try {
    kind = await classifySignupEmail(normalized)
  } catch (err) {
    console.error('[attendee/signup/start] classification failed — nothing sent', { error: err instanceof Error ? err.name : 'unknown' })
    return
  }

  if (kind === 'no_mailbox') return

  if (kind === 'account_exists' || kind === 'existing_identity') {
    // Informational only — limited per email (keyed id), fails closed.
    const limit = await consumeSharedLimit({ scope: 'attendee-signup-notice-email', key: normalized, limit: 3, windowSeconds: 60 * 60 })
    if (!limit.allowed) return
    await send(normalized, kind === 'account_exists' ? 'attendee_account_exists' : 'attendee_use_email_code', '', undefined, 'signup_notice')
    return
  }

  // 'new' | 'resume' — an account-creation code through the ONE issuance (cooldown + hourly cap shared with sign-in).
  let issued: Awaited<ReturnType<typeof issueAttendeeOtp>>
  try {
    issued = await issueAttendeeOtp(normalized, ip, { purpose: 'signup' })
  } catch (err) {
    console.error('[attendee/signup/start] code issue failed', { error: err instanceof Error ? err.name : 'unknown' })
    return
  }
  if (issued.kind !== 'issued') return
  await send(normalized, 'attendee_signup', issued.code, issued.expiresInSeconds, 'signup')
}
