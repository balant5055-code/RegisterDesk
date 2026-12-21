// Shared rejection email sender.
//
// EMAIL-REL-1 — delivered ONLY through the durable notification outbox: rejectRegistration stages the message
// `reg_reject_{registrationId}` in its own transaction (lib/notifications/attendeeOutbox), and the outbox worker calls
// sendRejectionEmailOutcome — after re-checking that the registration is STILL rejected (attendeeDelivery). Before, the
// reject routes called this fire-and-forget after their response, so a frozen / recycled serverless instance could drop
// the email with no trace and no retry.
//
// The reason is read from the registration (`rejection.reason`, written by rejectRegistration), never carried in the
// outbox. The outcome is recorded on its OWN registration field (`rejectionEmail`) — it no longer overwrites
// `emailStatus`, which is the CONFIRMATION email's status (shown as "Confirmation email" in the organizer UI) — and the
// email log is awaited (it used to be a dropped `void` write). Never throws.

import { FieldValue }               from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { writeEmailLog }             from '@/lib/email-logs/write'
import type { AttendeeEmailOutcome } from './sendConfirmationEmail'
import type { RegistrationDocument } from './types'

/** The subject REGISTRATION_REJECTED renders (lib/email/templates/rejected.ts) — logged as sent. */
export const rejectionSubject = (eventName: string) => `Registration update for ${eventName}`

export async function sendRejectionEmailOutcome(registrationId: string): Promise<AttendeeEmailOutcome> {
  const regRef  = adminDb.collection('registrations').doc(registrationId)
  const regSnap = await regRef.get()
  if (!regSnap.exists) return { kind: 'skip', reason: 'registration_missing' }
  const reg = regSnap.data() as RegistrationDocument & { rejection?: { reason?: unknown } }
  const reason = typeof reg.rejection?.reason === 'string' && reg.rejection.reason.trim() ? reg.rejection.reason : undefined

  // RD-EMAIL-PROVIDER — resolved once: the transport used AND the transport logged.
  const emailProviderName = await resolveEventEmailProvider(reg.eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return { kind: 'skip', reason: 'email_not_configured' }

  let outcome: AttendeeEmailOutcome
  let providerMessageId: string | undefined
  try {
    const result = await notificationEngine.send(NotificationType.REGISTRATION_REJECTED, {
      to:           reg.attendee.email,
      attendeeName: reg.attendee.name,
      eventName:    reg.eventName,
      ticketCode:   reg.ticketCode,
      reason,
    }, emailProviderName, { eventSlug: reg.eventSlug })
    providerMessageId = result.messageId
    outcome = result.success ? { kind: 'sent' }
      : result.suppressed ? { kind: 'suppressed' }
      : result.deliveryUnknown ? { kind: 'unknown' }
      : { kind: 'failed', error: result.error ?? 'send failed' }
  } catch (err) {
    outcome = { kind: 'failed', error: err instanceof Error ? err.message : 'Unknown error' }
  }
  if (outcome.kind !== 'sent') console.error(`[reject-email] ${outcome.kind} for ${registrationId}`)
  await recordNoticeOutcome({
    registrationId, reg, outcome, providerMessageId, provider: emailProviderName,
    field: 'rejectionEmail', templateKey: 'registration_rejected', subject: rejectionSubject(reg.eventName),
  })
  return outcome
}

/**
 * EMAIL-REL-1 — records a rejection / cancellation notice's outcome: on its own registration field (never the
 * confirmation's `emailStatus`) and in the email log, both AWAITED. Never throws.
 */
export async function recordNoticeOutcome(i: {
  registrationId: string; reg: RegistrationDocument; outcome: AttendeeEmailOutcome; providerMessageId?: string; provider: string
  field: 'rejectionEmail' | 'cancellationEmail'; templateKey: 'registration_rejected' | 'registration_cancelled'; subject: string
}): Promise<void> {
  const { outcome } = i
  const status = outcome.kind === 'sent' ? 'sent' : 'failed'
  const error = outcome.kind === 'failed' ? outcome.error
    : outcome.kind === 'unknown' ? 'No definite answer from the email provider'
    : outcome.kind === 'suppressed' ? 'Recipient suppressed' : undefined
  await Promise.all([
    adminDb.collection('registrations').doc(i.registrationId).update({
      [i.field]: { status, at: FieldValue.serverTimestamp(), ...(error ? { error: error.slice(0, 300) } : {}) },
    }).catch(e => console.error(`[${i.templateKey}] Failed to persist ${i.field}:`, e)),
    writeEmailLog({
      organizerUid:   i.reg.organizerUid,
      eventId:        i.reg.eventSlug,
      eventSlug:      i.reg.eventSlug,
      eventName:      i.reg.eventName,
      templateKey:    i.templateKey,
      recipientEmail: i.reg.attendee.email,
      recipientName:  i.reg.attendee.name,
      subject:        i.subject,
      status,
      provider:       i.provider,
      error,
      registrationId: i.registrationId,
      ...(i.providerMessageId ? { providerMessageId: i.providerMessageId } : {}),
      ...(outcome.kind === 'unknown' ? { deliveryUnknown: true } : {}),
    }).catch(() => undefined),
  ])
}

/** @deprecated EMAIL-REL-1 — kept for compatibility; the reason now comes from the registration. Never throws. */
export async function sendRejectionEmail(registrationId: string, _reason?: string): Promise<void> {
  void _reason
  await sendRejectionEmailOutcome(registrationId).catch(() => undefined)
}
