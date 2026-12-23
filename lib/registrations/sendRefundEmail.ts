// Shared refund confirmation email sender.
// PL-A8B — the refund route and webhook no longer call sendRefundEmail fire-and-forget: every completed refund stages a
// durable outbox message (refund_email_{refundId}) in its authoritative transaction, delivered through
// sendRefundEmailForRefund below. sendRefundEmail (the legacy, registration-level form) is kept for compatibility.
//
// Reads refundAmount and refundId from the registration doc which has already been
// updated before this function is called.
//
// Never throws.

import { adminDb }                   from '@/lib/firebase/admin'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { writeEmailLog }             from '@/lib/email-logs/write'
import { loadOrganizerEmailBranding, resolveEmailBranding } from '@/lib/email/branding'
import type { RegistrationDocument } from './types'
import type { AttendeeEmailOutcome } from './sendConfirmationEmail'

/**
 * PL-A8B — the refund email for ONE completed refund: its own reference and amount (a partial refund, or one of several
 * manual refunds, is reported as itself — never the registration's cumulative figure). Called by the durable outbox
 * worker only, after the refund's authoritative transaction committed. Same template, branding, provider and log.
 */
export async function sendRefundEmailForRefund(a: { registrationId: string; refundId: string; amountPaise: number }): Promise<AttendeeEmailOutcome> {
  const regSnap = await adminDb.collection('registrations').doc(a.registrationId).get()
  if (!regSnap.exists) return { kind: 'skip', reason: 'registration_missing' }
  const reg = regSnap.data() as RegistrationDocument
  if (!reg.attendee?.email) return { kind: 'skip', reason: 'no_recipient' }
  const emailProviderName = await resolveEventEmailProvider(reg.eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return { kind: 'skip', reason: 'email_not_configured' }
  const branding = resolveEmailBranding(await loadOrganizerEmailBranding(reg.organizerUid))
  let outcome: AttendeeEmailOutcome
  let providerMessageId: string | undefined   // EMAIL-DELIV-1 — so the delivery webhook finds this row
  try {
    const result = await notificationEngine.send(NotificationType.REFUND_SUCCESS, {
      to: reg.attendee.email, attendeeName: reg.attendee.name, eventName: reg.eventName, ticketCode: reg.ticketCode,
      passName: reg.passName, refundAmount: a.amountPaise, refundId: a.refundId, branding,
    }, emailProviderName, { eventSlug: reg.eventSlug })
    providerMessageId = result.messageId || undefined
    outcome = result.success ? { kind: 'sent' }
      : result.suppressed ? { kind: 'suppressed' }
      : result.deliveryUnknown ? { kind: 'unknown' }
      : { kind: 'failed', error: result.error ?? 'not sent' }
  } catch (err) {
    outcome = { kind: 'failed', error: err instanceof Error ? err.message : 'send failed' }
  }
  void writeEmailLog({
    organizerUid: reg.organizerUid, eventId: reg.eventSlug, eventSlug: reg.eventSlug, eventName: reg.eventName,
    templateKey: 'refund_confirmed', recipientEmail: reg.attendee.email, recipientName: reg.attendee.name,
    subject: `Refund confirmed for ${reg.eventName}`, status: outcome.kind === 'sent' ? 'sent' : 'failed',
    provider: emailProviderName, registrationId: a.registrationId, providerMessageId,
    // EMAIL-DELIV-1 — WHY it was not sent (a suppressed address is never resent; it used to be stored without a reason)
    ...(outcome.kind === 'suppressed' ? { error: 'Recipient is suppressed' } : outcome.kind === 'failed' ? { error: outcome.error } : {}),
    ...(outcome.kind === 'unknown' ? { deliveryUnknown: true } : {}),
  })
  return outcome
}

export async function sendRefundEmail(registrationId: string): Promise<void> {
  const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!regSnap.exists) return
  const reg = regSnap.data() as RegistrationDocument

  // RD-EMAIL-PROVIDER — resolved once: the transport used AND the transport logged.
  const emailProviderName = await resolveEventEmailProvider(reg.eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return

  if (!reg.refundId || reg.refundAmount == null) {
    console.warn(`[refund-email] Missing refundId or refundAmount for ${registrationId} — skipping`)
    return
  }

  let emailStatus: 'sent' | 'failed' = 'failed'
  // EMAIL-DELIV-1 — the message id, the reason and an ambiguous result are logged (the row used to carry none of them).
  let providerMessageId: string | undefined
  let emailFailureReason: string | undefined
  let emailDeliveryUnknown = false
  const branding = resolveEmailBranding(await loadOrganizerEmailBranding(reg.organizerUid))   // RD-PRODUCT-01C

  try {
    const result = await notificationEngine.send(NotificationType.REFUND_SUCCESS, {
      to:           reg.attendee.email,
      attendeeName: reg.attendee.name,
      eventName:    reg.eventName,
      ticketCode:   reg.ticketCode,
      passName:     reg.passName,
      refundAmount: reg.refundAmount,
      refundId:     reg.refundId,
      branding,
    }, emailProviderName, { eventSlug: reg.eventSlug })
    emailStatus = result.success ? 'sent' : 'failed'
    providerMessageId = result.messageId || undefined
    if (!result.success) {
      emailFailureReason = result.error
      emailDeliveryUnknown = result.deliveryUnknown === true
      console.error(`[refund-email] Failed for ${registrationId}:`, result.error)
    }
  } catch (err) {
    emailFailureReason = err instanceof Error ? err.message : 'Unknown error'
    console.error(`[refund-email] Unexpected error for ${registrationId}:`, err)
  }

  void writeEmailLog({
    organizerUid:   reg.organizerUid,
    eventId:        reg.eventSlug,
    eventSlug:      reg.eventSlug,
    eventName:      reg.eventName,
    templateKey:    'refund_confirmed',
    recipientEmail: reg.attendee.email,
    recipientName:  reg.attendee.name,
    subject:        `Refund confirmed for ${reg.eventName}`,
    status:         emailStatus === 'sent' ? 'sent' : 'failed',
    provider:       emailProviderName,
    providerMessageId,
    error:          emailFailureReason,
    registrationId,
    ...(emailDeliveryUnknown ? { deliveryUnknown: true } : {}),
  })
}
