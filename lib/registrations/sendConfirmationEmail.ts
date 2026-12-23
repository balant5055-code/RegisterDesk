// Shared confirmation email sender.
//
// Used by three callers:
//   - /api/registrations/submit        (free passes, auto-confirmed)
//   - /api/registrations/verify-payment (paid passes, client-side verification)
//   - /api/webhooks/razorpay            (paid passes, server-side recovery)
//
// Never throws: email failures are logged and stored in Firestore but must never
// interrupt the registration or webhook-recovery flow.

import { FieldValue }                     from 'firebase-admin/firestore'
import { adminDb }                         from '@/lib/firebase/admin'
import { buildAttendeeFeeBreakdown, type AttendeeFinancials } from '@/lib/fees/attendeeBreakdown'
import { fmtEmailDate }                    from '@/lib/email'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { signTicketToken }                 from '@/lib/tickets/generate'
import { signReceiptToken }                from '@/lib/receipts/token'
import { writeEmailLog }                   from '@/lib/email-logs/write'
import { generateIcs }                     from '@/lib/calendar/ics'
import { loadOrganizerEmailBranding, resolveEmailBranding } from '@/lib/email/branding'
import { sendWhatsAppConfirmation }         from './sendWhatsAppConfirmation'
import { runAfterResponse }                 from '@/lib/server/afterResponse'
import { getEmailAppUrl } from '@/lib/email/appUrl'
import { teamTicketsForEmail } from '@/lib/tickets/memberTickets'
import { meetingAccessForRegistration } from './meetingAccess'
import { bookingTicketPageUrl } from '@/lib/tickets/bookingAccess'

// ─── Args ─────────────────────────────────────────────────────────────────────

export interface ConfirmationEmailArgs {
  registrationId: string
  ticketCode:     string
  attendeeName:   string
  attendeeEmail:  string
  eventName:      string
  passName:       string
  /** Full EventDetailsDraft object stored in Firestore under eventDetails. */
  rawDetails:     Record<string, unknown>
  organizerUid:   string
  eventSlug:      string
  /** Paise amount paid — when > 0, a receipt download link is included in the email. */
  amountPaid?:    number
  /**
   * RD-FEE-RESTORE-01 — the canonical fee record from the payment intent, when one exists.
   *
   * Optional: absent for free registrations, for every organizer-absorbs registration (the
   * record carries no attendee fees, so `buildAttendeeFeeBreakdown` returns null anyway) and
   * for any caller that has not got it. The email then renders exactly as it does today.
   *
   * Passed as DATA rather than fetched here: the two callers already hold the intent, and a
   * read inside the mailer would add a Firestore round trip to every confirmation.
   */
  financials?:    AttendeeFinancials | null
}

/**
 * PL-A8B — what one attempt at an attendee email came to, for the durable outbox worker:
 *   sent       the provider accepted it                                   → delivered
 *   failed     a DEFINITE rejection / error                               → retried with backoff
 *   unknown    no definite answer (it may have gone out)                  → never re-sent (terminal)
 *   suppressed the provider deliberately did not send                     → terminal
 *   skip       nothing to send (email not configured for the event, …)    → terminal, by design
 * `error` is the provider's client-safe reason (EmailResult.error), never a raw diagnostic.
 */
export type AttendeeEmailOutcome =
  | { kind: 'sent' } | { kind: 'failed'; error: string } | { kind: 'unknown' } | { kind: 'suppressed' } | { kind: 'skip'; reason: string }

// ─── Sender ───────────────────────────────────────────────────────────────────

/**
 * The registration confirmation: the (free) email, then — INDEPENDENTLY — the attendee WhatsApp.
 *
 * RD-B6 Task 8 — WhatsApp used to be the last statement of the email path, so an event with no
 * email configured (the early return below) or any error before the email was sent (provider
 * lookup, token signing, branding, meeting access) silently skipped WhatsApp too. It is now
 * handed off in a `finally`: it runs whatever happened to the email, and keeps all of its own
 * guards (the event switch, the prepaid allowance, one attempt per registration). An email error
 * still reaches the caller exactly as before.
 */
export async function sendConfirmationEmail(args: ConfirmationEmailArgs): Promise<void> {
  try {
    await sendConfirmationEmailOnly(args)
  } finally {
    // Paid channel, applied after the free email and only when the organizer enabled WhatsApp and
    // the event has prepaid capacity. It never throws and never affects the registration or email.
    // Scheduled with after() so the platform keeps the function alive until it finishes — a detached
    // `void` here was frozen with the response and sent minutes late or never (2026-10-26).
    await runAfterResponse(`whatsapp-confirmation ${args.registrationId}`, () => sendWhatsAppConfirmation({
      registrationId: args.registrationId,
      organizerUid:   args.organizerUid,
      eventSlug:      args.eventSlug,
      attendeeName:   args.attendeeName,
      eventName:      args.eventName,
      ticketCode:     args.ticketCode,
    }))
  }
}

/**
 * The attendee confirmation WhatsApp for a registration — the ONE hand-off to the live WhatsApp sender for confirmations
 * (its own guards: the event switch, the prepaid allowance, one attempt per registration). Used by sendConfirmationEmail
 * above and, PL-A8B, by the durable outbox delivery of a paid confirmation (lib/notifications/attendeeDelivery). Never throws.
 */
export async function sendConfirmationWhatsApp(args: Pick<ConfirmationEmailArgs, 'registrationId' | 'organizerUid' | 'eventSlug' | 'attendeeName' | 'eventName' | 'ticketCode'>): Promise<void> {
  await sendWhatsAppConfirmation({
    registrationId: args.registrationId,
    organizerUid:   args.organizerUid,
    eventSlug:      args.eventSlug,
    attendeeName:   args.attendeeName,
    eventName:      args.eventName,
    ticketCode:     args.ticketCode,
  }).catch(() => undefined)
}

/** PL-A8B — the confirmation email alone (no WhatsApp), reporting its outcome. Same send, log and status writes. */
export async function sendConfirmationEmailOutcome(args: ConfirmationEmailArgs): Promise<AttendeeEmailOutcome> {
  return sendConfirmationEmailOnly(args)
}

async function sendConfirmationEmailOnly(args: ConfirmationEmailArgs): Promise<AttendeeEmailOutcome> {
  // RD-EMAIL-PROVIDER — resolved once: the transport used AND the transport logged.
  const emailProviderName = await resolveEventEmailProvider(args.eventSlug)

  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return { kind: 'skip', reason: 'email_not_configured' }  // email not configured — skip silently

  const {
    registrationId, ticketCode, attendeeName, attendeeEmail,
    eventName, passName, rawDetails, organizerUid, eventSlug, amountPaid, financials,
  } = args

  // Extract schedule + venue from the denormalised EventDetailsDraft
  const schedule  = rawDetails.schedule as Record<string, unknown> | null
  const startDate = typeof schedule?.startDate === 'string' ? schedule.startDate : ''
  const startTime = typeof schedule?.startTime === 'string' ? schedule.startTime : ''

  const venueRaw  = rawDetails.venue as Record<string, unknown> | null
  const venueType = typeof venueRaw?.type === 'string' ? venueRaw.type : ''
  const physical  = venueRaw?.physical as Record<string, unknown> | null
  const online    = venueRaw?.online   as Record<string, unknown> | null
  const venueName = venueType === 'online'
    ? (typeof online?.platform === 'string' ? online.platform : 'Online')
    : (typeof physical?.name   === 'string' ? physical.name   : '')
  const venueCity = venueType !== 'online'
    ? (typeof physical?.city === 'string' ? physical.city : '')
    : ''

  const baseUrl = getEmailAppUrl()
  const pdfToken     = signTicketToken(registrationId)
  const pdfUrl       = `${baseUrl}/api/tickets/${registrationId}/pdf?token=${encodeURIComponent(pdfToken)}`
  const receiptToken = amountPaid && amountPaid > 0 ? signReceiptToken(registrationId) : null
  const receiptUrl   = receiptToken
    ? `${baseUrl}/api/receipts/${registrationId}?token=${encodeURIComponent(receiptToken)}`
    : undefined

  // Build ICS attachment if organizer enabled calendarInvite
  const commConfig   = rawDetails.communication as Record<string, unknown> | null
  const calendarInviteEnabled =
    (commConfig?.confirmation as Record<string, unknown> | null)?.calendarInvite === true

  let icsContent: string | undefined
  if (calendarInviteEnabled && startDate) {
    const endDate    = typeof schedule?.endDate   === 'string' ? schedule.endDate   : startDate
    const endTime    = typeof schedule?.endTime   === 'string' ? schedule.endTime   : ''
    const description = (rawDetails.info as Record<string, unknown> | null)
    const desc       = typeof description?.shortDesc === 'string'
      ? description.shortDesc
      : typeof description?.fullDesc === 'string' ? description.fullDesc : ''
    const physicalAddr = [
      typeof physical?.addressLine1 === 'string' ? physical.addressLine1 : '',
      typeof physical?.city         === 'string' ? physical.city         : '',
    ].filter(Boolean).join(', ')
    const locationStr = venueType === 'online'
      ? (typeof online?.platform === 'string' ? `${online.platform} (Online)` : 'Online')
      : physicalAddr || venueName
    try {
      icsContent = generateIcs({
        uid:         `${eventSlug}@registerdesk.in`,
        title:       eventName,
        description: desc,
        location:    locationStr,
        url:         `${baseUrl}/events/${eventSlug}`,
        startDate,
        endDate,
        startTime,
        endTime,
      })
    } catch { /* ICS generation failure must not break email sending */ }
  }

  // RD-PRODUCT-01C — white-label the confirmation email with the organizer's saved
  // branding. Absent/disabled → undefined → default RegisterDesk shell (unchanged).
  const eventLogo = ((rawDetails.media as Record<string, unknown> | null)?.logo as Record<string, unknown> | null)?.value
  const branding = resolveEmailBranding(
    await loadOrganizerEmailBranding(organizerUid),
    { logoUrl: typeof eventLogo === 'string' ? eventLogo : null },
  )

  // RD-MEETING-ACCESS-01 — online / hybrid joining details, only for a confirmed registration of
  // this event (checked against the registration document, server-side).
  const meetingAccess = await meetingAccessForRegistration({ registrationId, eventSlug, eventDetails: rawDetails })
  // Team Registration 2.0 · Phase 7 — the leader receives every member's own ticket (member-model bookings only).
  const teamTickets = await teamTicketsForEmail(registrationId, baseUrl)
  // Final-audit B2 — a member-model booking's page needs the booking token, so the holder's link carries it (read
  // here: the confirmation is built from its args, which do not say whether the booking is on the member model).
  const ticketPageUrl = bookingTicketPageUrl(baseUrl, registrationId,
    await adminDb.collection('registrations').doc(registrationId).get().then(s => s.data() as { memberModel?: unknown } | undefined).catch(() => undefined))

  let emailStatus: 'sent' | 'failed' = 'failed'
  let emailFailureReason: string | undefined
  // RD-COMMS-P2-D — the provider gave no definite answer: it may have been delivered. Recorded on the
  // log, which the manual retry then refuses to resend blindly.
  let emailDeliveryUnknown = false
  let emailSuppressed = false
  // EMAIL-DELIV-1 — the SES MessageId, stored on the log so the delivery webhook updates THIS message's row.
  let providerMessageId: string | undefined

  try {
    const result = await notificationEngine.send(NotificationType.REGISTRATION_CONFIRMATION, {
      to:             attendeeEmail,
      attendeeName,
      eventName,
      branding,
      eventDate:      fmtEmailDate(startDate) || startDate,
      eventTime:      startTime  || undefined,
      venueName:      venueName  || undefined,
      venueCity:      venueCity  || undefined,
      ticketCode,
      passName,
      registrationId,
      ticketPageUrl,
      pdfDownloadUrl:     pdfUrl,
      receiptDownloadUrl: receiptUrl,
      icsContent,
      // RD-FEE-RESTORE-01 — null for organizer-absorbs and free registrations (the record
      // carries no attendee fees), so the email is unchanged for every registration sent today.
      feeBreakdown: buildAttendeeFeeBreakdown(financials) ?? undefined,
      meetingAccess: meetingAccess ?? undefined,
      teamTickets,
    }, emailProviderName, { eventSlug: eventSlug })

    emailStatus = result.success ? 'sent' : 'failed'
    providerMessageId = result.messageId || undefined
    if (!result.success) {
      emailFailureReason = result.error
      emailDeliveryUnknown = result.deliveryUnknown === true
      emailSuppressed = result.suppressed === true
      console.error(`[email] Registration email failed for ${registrationId}:`, result.error)
    }
  } catch (err) {
    emailFailureReason = err instanceof Error ? err.message : 'Unknown error'
    console.error(`[email] Unexpected error sending registration email for ${registrationId}:`, err)
  }

  // Persist email status on the registration doc — fire-and-forget (non-critical).
  adminDb.collection('registrations').doc(registrationId).update({
    emailStatus,
    ...(emailStatus === 'sent'
      ? { emailSentAt: FieldValue.serverTimestamp() }
      : { emailFailureReason }),
  }).catch(updateErr =>
    console.error(`[email] Failed to persist emailStatus for ${registrationId}:`, updateErr),
  )

  // Write email log entry — fire-and-forget.
  void writeEmailLog({
    organizerUid,
    eventId:        eventSlug,
    eventSlug,
    eventName,
    templateKey:    'registration_submitted',
    recipientEmail: attendeeEmail,
    recipientName:  attendeeName,
    subject:        `You're registered: ${eventName}`,   // EMAIL-REL-1 — the subject REGISTRATION_CONFIRMATION renders (templates/registration.ts)
    status:         emailStatus === 'sent' ? 'sent' : 'failed',
    provider:       emailProviderName,
    providerMessageId,
    error:          emailFailureReason,
    registrationId,
    ...(emailDeliveryUnknown ? { deliveryUnknown: true } : {}),
  })
  // RD-B6 Task 8 — the attendee WhatsApp is handed off by sendConfirmationEmail (above), in a
  // `finally`, so it no longer depends on any of this.
  return emailStatus === 'sent' ? { kind: 'sent' }
    : emailSuppressed ? { kind: 'suppressed' }
    : emailDeliveryUnknown ? { kind: 'unknown' }
    : { kind: 'failed', error: emailFailureReason ?? 'not sent' }
}
