// Shared registration-cancellation email sender.
//
// EMAIL-REL-1 — delivered ONLY through the durable notification outbox: cancelRegistration (when its caller asks for the
// notice — the single-registration organizer cancel, as before) stages `reg_cancel_{registrationId}_{cancellationId}` in
// its own transaction, and the outbox worker calls sendCancellationEmailOutcome after re-checking that the registration
// is STILL cancelled (a cancellation restored before delivery is not announced). Before, the cancel route called this
// fire-and-forget after its response, so the email could be dropped with no trace and no retry.
//
// The reason is the one cancelRegistration recorded on the registration (`cancellation.reason`). The outcome is recorded
// on its OWN field (`cancellationEmail`), never the confirmation's `emailStatus`; the email log is awaited. Never throws.
//
// This is distinct from an event-level cancellation (no email exists for that today).

import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { adminDb }                   from '@/lib/firebase/admin'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { loadOrganizerEmailBranding, resolveEmailBranding } from '@/lib/email/branding'
import { recordNoticeOutcome }       from './sendRejectionEmail'
import type { AttendeeEmailOutcome } from './sendConfirmationEmail'
import type { RegistrationDocument } from './types'

/** The subject REGISTRATION_CANCELLED renders (lib/email/templates/registration-cancelled.ts) — logged as sent. */
export const cancellationSubject = (eventName: string) => `Your registration for ${eventName} has been cancelled`

export async function sendCancellationEmailOutcome(registrationId: string): Promise<AttendeeEmailOutcome> {
  const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!regSnap.exists) return { kind: 'skip', reason: 'registration_missing' }
  const reg = regSnap.data() as RegistrationDocument & { cancellation?: { reason?: unknown } }
  const reason = typeof reg.cancellation?.reason === 'string' && reg.cancellation.reason.trim() ? reg.cancellation.reason : undefined

  // RD-EMAIL-PROVIDER — resolved once: the transport used AND the transport logged.
  const emailProviderName = await resolveEventEmailProvider(reg.eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return { kind: 'skip', reason: 'email_not_configured' }

  const branding = resolveEmailBranding(await loadOrganizerEmailBranding(reg.organizerUid))   // RD-PRODUCT-01C
  let outcome: AttendeeEmailOutcome
  let providerMessageId: string | undefined
  try {
    const result = await notificationEngine.send(NotificationType.REGISTRATION_CANCELLED, {
      to:           reg.attendee.email,
      attendeeName: reg.attendee.name,
      eventName:    reg.eventName,
      ticketCode:   reg.ticketCode,
      reason,
      branding,
    }, emailProviderName, { eventSlug: reg.eventSlug })
    providerMessageId = result.messageId
    outcome = result.success ? { kind: 'sent' }
      : result.suppressed ? { kind: 'suppressed' }
      : result.deliveryUnknown ? { kind: 'unknown' }
      : { kind: 'failed', error: result.error ?? 'send failed' }
  } catch (err) {
    outcome = { kind: 'failed', error: err instanceof Error ? err.message : 'Unknown error' }
  }
  if (outcome.kind !== 'sent') console.error(`[cancel-email] ${outcome.kind} for ${registrationId}`)
  await recordNoticeOutcome({
    registrationId, reg, outcome, providerMessageId, provider: emailProviderName,
    field: 'cancellationEmail', templateKey: 'registration_cancelled', subject: cancellationSubject(reg.eventName),
  })
  return outcome
}

/** @deprecated EMAIL-REL-1 — kept for compatibility; the reason now comes from the registration. Never throws. */
export async function sendCancellationEmail(registrationId: string, _reason?: string): Promise<void> {
  void _reason
  await sendCancellationEmailOutcome(registrationId).catch(() => undefined)
}
