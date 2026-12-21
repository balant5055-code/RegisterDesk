// Team Registration 2.0 · Phase 7 — ONE team member's own ticket, emailed to that member. Server-only.
//
// Called only by the attendee outbox (lib/notifications/attendeeDelivery) for a `member_ticket` message, which is
// staged once per member (deterministic id) — so a repeated request, a retried delivery or a redelivered webhook can
// never send it twice. Everything is RE-DECIDED here from the authoritative records at send time:
//   • the feature is on, the member belongs to the booking, the booking would still admit someone (the gate's rule);
//   • the member's contact is verified and they consented for THIS address (lib/registrations/memberContact).
// The email is the EXISTING transactional ticket email (TICKET_RESENT) through the existing engine and the event's
// own email transport — no new template, no new channel, no charge. Its links carry the MEMBER's capability only.

import { adminDb } from '@/lib/firebase/admin'
import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { fmtEmailDate } from '@/lib/email'
import { getEmailAppUrl } from '@/lib/email/appUrl'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { loadMemberTicket, signMemberTicketToken, memberTicketLinks } from '@/lib/tickets/memberTickets'
import { memberEmailDelivery, type MemberContactFields } from './memberContact'
import type { AttendeeEmailOutcome } from './sendConfirmationEmail'

export async function sendMemberTicketEmail(registrationId: string, memberId: string): Promise<AttendeeEmailOutcome> {
  const t = await loadMemberTicket(registrationId, memberId)
  if (!t.ok) return { kind: 'skip', reason: t.reason === 'disabled' ? 'team_members_disabled' : 'member_missing' }
  if (!t.view.validity.valid) return { kind: 'skip', reason: `ticket_${t.view.validity.pdfStatus}` }
  const delivery = memberEmailDelivery(t.member as typeof t.member & MemberContactFields)
  if (!delivery.ok) return { kind: 'skip', reason: delivery.reason }

  const emailProviderName = await resolveEventEmailProvider(t.reg.eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return { kind: 'skip', reason: 'email_not_configured' }

  const event = await getEventBySlug(t.reg.eventSlug)
  const det = (event?.eventDetails as Record<string, unknown> | null) ?? {}
  const schedule = det.schedule as Record<string, unknown> | null
  const venue = det.venue as Record<string, unknown> | null
  const physical = venue?.physical as Record<string, unknown> | null
  const online = venue?.online as Record<string, unknown> | null
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  const startDate = str(schedule?.startDate)
  const venueName = venue?.type === 'online' ? (str(online?.platform) || 'Online') : str(physical?.name)
  const venueCity = venue?.type !== 'online' ? str(physical?.city) : ''

  const base = getEmailAppUrl()
  const links = memberTicketLinks(registrationId, memberId, signMemberTicketToken(memberId))
  try {
    const result = await notificationEngine.send(NotificationType.TICKET_RESENT, {
      to:             delivery.to,
      attendeeName:   t.view.name,
      eventName:      t.view.eventName,
      eventDate:      fmtEmailDate(startDate) || startDate,
      eventTime:      str(schedule?.startTime) || undefined,
      venueName:      venueName || undefined,
      venueCity:      venueCity || undefined,
      ticketCode:     t.view.ticketCode,
      passName:       `${t.view.passName} · ${t.view.teamName || 'Team'} · Member ${t.view.memberIndex} of ${t.view.teamSize}`,
      registrationId,
      ticketPageUrl:  `${base}${links.pageUrl}`,
      pdfDownloadUrl: `${base}${links.pdfUrl}`,
    }, emailProviderName, { eventSlug: t.view.eventSlug })
    if (result.success) {
      await adminDb.collection('registrationMembers').doc(memberId).update({ ticketEmailSentAt: new Date() }).catch(() => undefined)
      return { kind: 'sent' }
    }
    if (result.suppressed) return { kind: 'suppressed' }
    if (result.deliveryUnknown) return { kind: 'unknown' }
    return { kind: 'failed', error: result.error ?? 'Email delivery failed.' }
  } catch {
    return { kind: 'unknown' }   // an unexpected throw: the provider may have accepted it — never a blind re-send
  }
}
