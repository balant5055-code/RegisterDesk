// POST /api/attendee/auth/password-reset — Attendee Auth Batch C: REQUEST a password reset for an attendee ACCOUNT.
//
// Body: { email }
//
// Anti-enumeration: ALWAYS { success: true } (after shape validation and the per-IP limits, which cost the same for
// every email). Everything that depends on the email runs in after(), once the response has been sent:
//   • only an ACTIVE attendee account (lib/attendee/accountState, full check) gets an email — accountless, disabled,
//     organizer / staff / legacy addresses get nothing, so this flow can never reset an organizer's password;
//   • a per-email limit (3 / hour, shared, fails closed);
//   • Firebase mints the reset code (Admin generatePasswordResetLink — Firebase's own one-time, expiring oobCode);
//     the email carries a link to OUR reset page (/attendee/reset?oobCode=…), where the code is checked and applied by
//     Firebase (verifyPasswordResetCode / confirmPasswordReset on the 'rd-attendee' app). No reset token is stored
//     here, and neither the link nor the code is ever logged (attendeeAuthEmailLogs records the delivery outcome only).

import { NextRequest, NextResponse, after } from 'next/server'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { getClientIp } from '@/lib/rateLimit'
import { consumeSharedLimit } from '@/lib/rateLimit/shared'
import { normalizeEmail } from '@/lib/attendee/identity'
import { classifyDelivery, writeAttendeeAuthEmailLog } from '@/lib/attendee/authEmailLog'
import { resolvePlatformEmailProvider } from '@/lib/email/platformProvider'
import { attendeeAccountState } from '@/lib/attendee/accountState'
import { attendeeResetUrl } from '@/lib/attendee/passwordReset'
import { adminAuth } from '@/lib/firebase/admin'
import { APP_URL } from '@/lib/env'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TOO_MANY = () => NextResponse.json({ error: 'Too many requests. Please try again later.' }, { status: 429 })

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ip = getClientIp(req)
  const perMinute = await consumeSharedLimit({ scope: 'attendee-reset-ip-minute', key: ip, limit: 5, windowSeconds: 60 })
  if (!perMinute.allowed) return TOO_MANY()
  const perHour = await consumeSharedLimit({ scope: 'attendee-reset-ip-hour', key: ip, limit: 30, windowSeconds: 60 * 60 })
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

  after(() => sendResetIfAccount(normalized))
  return NextResponse.json({ success: true })
}

/** Runs after the response. Never throws; the link and code are never logged. */
async function sendResetIfAccount(normalized: string): Promise<void> {
  try {
    if ((await attendeeAccountState(normalized)).kind !== 'active') return
  } catch (err) {
    console.error('[attendee/password-reset] account state unavailable — nothing sent', { error: err instanceof Error ? err.name : 'unknown' })
    return
  }
  const limit = await consumeSharedLimit({ scope: 'attendee-reset-email-hour', key: normalized, limit: 3, windowSeconds: 60 * 60 })
  if (!limit.allowed) return

  let actionUrl: string | null
  try {
    actionUrl = attendeeResetUrl(await adminAuth.generatePasswordResetLink(normalized), APP_URL)
  } catch (err) {
    console.error('[attendee/password-reset] reset code could not be generated', { error: err instanceof Error ? err.name : 'unknown' })
    return
  }
  if (!actionUrl) { console.error('[attendee/password-reset] reset link had no code'); return }

  const provider = await resolvePlatformEmailProvider().catch(() => 'unknown')
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL)) {
    await writeAttendeeAuthEmailLog({ normalizedEmail: normalized, purpose: 'password_reset', provider, outcome: { status: 'unavailable', error: 'provider_unavailable' } })
    return
  }
  let outcome: ReturnType<typeof classifyDelivery>
  try {
    const result = await notificationEngine.send(NotificationType.EMAIL_VERIFICATION, {
      to: normalized, name: normalized.split('@')[0], code: '', variant: 'attendee_password_reset', actionUrl,
    })
    outcome = classifyDelivery(result)
  } catch (err) {
    console.error('[attendee/password-reset] email send threw', { error: err instanceof Error ? err.name : 'unknown' })
    outcome = classifyDelivery(null, true)
  }
  await writeAttendeeAuthEmailLog({ normalizedEmail: normalized, purpose: 'password_reset', provider, outcome })
}
