// Never throws — email failures are logged but must not block the promote flow.

import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { writeEmailLog }    from '@/lib/email-logs/write'
import type { WaitlistDocument } from './types'

/** EMAIL-REL-1 — what happened, so a caller can report it truthfully ('not_configured': no email provider). */
export type WaitlistEmailOutcome = 'sent' | 'failed' | 'not_configured'

export async function sendSpotAvailableEmail(
  entry:       WaitlistDocument,
  registerUrl: string,
): Promise<WaitlistEmailOutcome> {
  // RD-EMAIL-PROVIDER — resolved once: the transport used AND the transport logged.
  const emailProviderName = await resolveEventEmailProvider(entry.eventSlug)

  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return 'not_configured'

  let emailStatus: 'sent' | 'failed' = 'failed'
  let emailFailureReason: string | undefined
  // EMAIL-DELIV-1 — the message id (delivery webhook) and an ambiguous result (never resent blindly) are logged.
  let providerMessageId: string | undefined
  let emailDeliveryUnknown = false

  try {
    const result = await notificationEngine.send(NotificationType.WAITLIST_SPOT_AVAILABLE, {
      to:           entry.attendee.email,
      attendeeName: entry.attendee.name,
      eventName:    entry.eventName,
      passName:     entry.passName,
      registerUrl,
    }, emailProviderName, { eventSlug: entry.eventSlug })
    emailStatus = result.success ? 'sent' : 'failed'
    providerMessageId = result.messageId || undefined
    if (!result.success) { emailFailureReason = result.error; emailDeliveryUnknown = result.deliveryUnknown === true }
  } catch (err) {
    emailFailureReason = err instanceof Error ? err.message : 'Unknown error'
    console.error(`[spot-available-email] Unexpected error for ${entry.id}:`, err)
  }

  // EMAIL-REL-1 — the log is AWAITED (a dropped `void` write lost it with a recycled instance); never throws.
  await writeEmailLog({
    organizerUid:   entry.organizerUid,
    eventId:        entry.eventSlug,
    eventSlug:      entry.eventSlug,
    eventName:      entry.eventName,
    templateKey:    'spot_available',
    recipientEmail: entry.attendee.email,
    recipientName:  entry.attendee.name,
    subject:        `A spot is available for ${entry.eventName}`,
    status:         emailStatus === 'sent' ? 'sent' : 'failed',
    provider:       emailProviderName,
    providerMessageId,
    error:          emailFailureReason,
    ...(emailDeliveryUnknown ? { deliveryUnknown: true } : {}),
  }).catch(() => undefined)
  return emailStatus
}
