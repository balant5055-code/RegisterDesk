// Shared ticket-email resend (GA-7E S1). Server-only.
//
// Extracted VERBATIM from the organizer resend-email route so the organizer route AND
// the admin support route share ONE implementation and one send path — reusing the
// notification engine (TICKET_RESENT) and the ticket-token signer. No second mail
// engine. The CALLER handles authorization and its own audit trail; this only performs
// the guards + send + emailStatus persistence.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { signTicketToken } from '@/lib/tickets/generate'
import { fmtEmailDate } from '@/lib/email'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import type { RegistrationDocument } from '@/lib/registrations/types'
import { getEmailAppUrl } from '@/lib/email/appUrl'
import { meetingAccessForRegistration } from './meetingAccess'
import { confirmationSkipReason, confirmationRefusalMessage, type NoticeRegistration } from './confirmationEligibility'
import { bookingTicketPageUrl } from '@/lib/tickets/bookingAccess'

export type ResendResult = { ok: true } | { ok: false; error: string; status: number }

/** EMAIL-REL-1 — the refusal for an ineligible resend (the wording the route always used for the three old cases). */
function resendRefusal(reason: string): string {
  if (reason === 'registration_cancelled') return 'Cannot resend email for a cancelled registration.'
  if (reason === 'registration_rejected')  return 'Cannot resend email for a rejected registration.'
  if (reason === 'payment_refunded')       return 'Cannot resend email for a refunded registration.'
  return `Cannot resend email: ${confirmationRefusalMessage(reason)}`
}

/**
 * PL-A9B · P2-2 — one resend per registration per window. A transactional claim on the registration
 * (`ticketResendClaimedAt`) is taken BEFORE the send, so two clicks / two tabs / organizer + Super Admin at once send ONE
 * email. A DEFINITE failure releases the claim (retry at once); an AMBIGUOUS outcome keeps it (never a blind re-send).
 */
export const RESEND_WINDOW_MS = 2 * 60_000
export const RESEND_TOO_SOON = 'A ticket email for this registration was just sent. Wait two minutes before sending it again.'

/**
 * Resends the ticket email for a registration. Enforces the same eligibility guards as
 * before (not cancelled/rejected/refunded, email provider configured), sends via the
 * notification engine, and persists emailStatus. Never throws.
 */
export async function resendRegistrationTicketEmail(registrationId: string): Promise<ResendResult> {
  const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!regSnap.exists) return { ok: false, error: 'Registration not found', status: 404 }
  const reg = regSnap.data() as RegistrationDocument

  // EMAIL-REL-1 — THE confirmation eligibility rule (lib/registrations/confirmationEligibility), the same one the outbox
  // applies at delivery: never a cancelled / rejected / pending / refunded / refund-pending / unpaid registration. Checked
  // here for a fast answer, and AGAIN on the registration re-read inside the claim transaction below, so a cancellation
  // or refund committed a moment before the resend is respected. (Before: only cancelled / rejected / refunded were
  // refused — a pending or refund-pending registration could be sent a ticket.)
  const ineligible = confirmationSkipReason(reg as unknown as NoticeRegistration)
  if (ineligible) return { ok: false, error: resendRefusal(ineligible), status: 422 }
  // RD-EMAIL-PROVIDER — this ticket belongs to an event; resend uses that event's transport.
  const emailProviderName = await resolveEventEmailProvider(reg.eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) {
    return { ok: false, error: 'Email provider is not configured. Set SES_FROM_EMAIL and AWS credentials.', status: 503 }
  }

  // PL-A9B · P2-2 — claim this resend (transactional; see RESEND_WINDOW_MS)
  const regRef = adminDb.collection('registrations').doc(registrationId)
  const claimed = await adminDb.runTransaction(async tx => {
    const fresh = await tx.get(regRef)
    const now = confirmationSkipReason((fresh.exists ? fresh.data() : null) as NoticeRegistration | null)
    if (now) return now   // EMAIL-REL-1 — the state changed since the read above: refuse, claim nothing
    const at = fresh.get('ticketResendClaimedAt') as Timestamp | undefined
    if (at && typeof at.toMillis === 'function' && Date.now() - at.toMillis() < RESEND_WINDOW_MS) return 'too_soon' as const
    tx.update(regRef, { ticketResendClaimedAt: Timestamp.now() })
    return 'claimed' as const
  }).catch(() => 'too_soon' as const)
  if (claimed === 'too_soon') return { ok: false, error: RESEND_TOO_SOON, status: 429 }
  if (claimed !== 'claimed') return { ok: false, error: resendRefusal(claimed), status: 422 }

  // Event date/venue details for the email body.
  const event    = await getEventBySlug(reg.eventSlug)
  const rawDet   = (event?.eventDetails as Record<string, unknown> | null) ?? {}
  const schedule = rawDet.schedule as Record<string, unknown> | null
  const startDate = typeof schedule?.startDate === 'string' ? schedule.startDate : ''
  const startTime = typeof schedule?.startTime === 'string' ? schedule.startTime : ''

  const venueRaw  = rawDet.venue as Record<string, unknown> | null
  const venueType = typeof venueRaw?.type === 'string' ? venueRaw.type : ''
  const physical  = venueRaw?.physical as Record<string, unknown> | null
  const online    = venueRaw?.online   as Record<string, unknown> | null
  const venueName = venueType === 'online'
    ? (typeof online?.platform === 'string' ? online.platform : 'Online')
    : (typeof physical?.name === 'string' ? physical.name : '')
  const venueCity = venueType !== 'online'
    ? (typeof physical?.city === 'string' ? physical.city : '')
    : ''

  const baseUrl = getEmailAppUrl()
  const pdfToken = signTicketToken(registrationId)
  const pdfUrl   = `${baseUrl}/api/tickets/${registrationId}/pdf?token=${encodeURIComponent(pdfToken)}`

  // RD-MEETING-ACCESS-01 — a resend carries the joining details too, but only for a CONFIRMED
  // registration of this event (a pending / waitlisted resend gets the ticket without them).
  const meetingAccess = await meetingAccessForRegistration({
    registrationId, eventSlug: reg.eventSlug, eventDetails: rawDet, registration: reg,
  })

  let emailStatus: 'sent' | 'failed' = 'failed'
  let emailFailureReason: string | undefined
  let ambiguous = false
  try {
    const result = await notificationEngine.send(NotificationType.TICKET_RESENT, {
      to:             reg.attendee.email,
      attendeeName:   reg.attendee.name,
      eventName:      reg.eventName,
      eventDate:      fmtEmailDate(startDate) || startDate,
      eventTime:      startTime || undefined,
      venueName:      venueName || undefined,
      venueCity:      venueCity || undefined,
      ticketCode:     reg.ticketCode,
      passName:       reg.passName,
      registrationId,
      ticketPageUrl:  bookingTicketPageUrl(baseUrl, registrationId, reg as { memberModel?: unknown }),   // final-audit B2
      pdfDownloadUrl: pdfUrl,
      meetingAccess:  meetingAccess ?? undefined,
    }, emailProviderName, { eventSlug: reg.eventSlug })
    emailStatus = result.success ? 'sent' : 'failed'
    if (!result.success) emailFailureReason = result.error
    ambiguous = !result.success && result.deliveryUnknown === true
  } catch (err) {
    emailFailureReason = err instanceof Error ? err.message : 'Unknown error'
    ambiguous = true                                     // an unexpected throw: the provider may have accepted it
    console.error(`[email] resend-ticket error for ${registrationId}:`, err)
  }
  // a DEFINITE failure: release the claim so the organizer can retry straight away
  if (emailStatus === 'failed' && !ambiguous) await regRef.update({ ticketResendClaimedAt: FieldValue.delete() }).catch(() => {})

  adminDb.collection('registrations').doc(registrationId).update({
    emailStatus,
    ...(emailStatus === 'sent' ? { emailSentAt: FieldValue.serverTimestamp() } : { emailFailureReason }),
  }).catch(err => console.error(`[email] Failed to persist emailStatus for ${registrationId}:`, err))

  if (emailStatus === 'sent') return { ok: true }
  return { ok: false, error: emailFailureReason ?? 'Email delivery failed.', status: 502 }
}
