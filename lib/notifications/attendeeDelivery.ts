// PL-A8B — DELIVERY of an attendee outbox message (lib/notifications/attendeeOutbox.ts). Server-only; loaded lazily by
// deliverOutboxMessage so the outbox core does not import the registration / email stack.
//
// Everything personal is read HERE, from the authoritative records, through the Admin SDK — never from the outbox
// document (which holds references only). The existing senders render the existing templates and write the existing
// email logs and registration emailStatus. Nothing here writes a financial record or changes a registration's state.
//
//   registration_confirmation — sent only while the registration is still CONFIRMED and not refunded / refund-pending
//     (a registration cancelled or refunded before the message was delivered gets no "you're registered" email — the
//     message settles 'skipped'). The attendee WhatsApp (sendWhatsAppConfirmation — its own once-per-registration
//     guard, its own prepaid allowance) is attempted with every confirmation delivery, exactly as the inline path did.
//   refund_completed — the refund's own reference and amount (it was staged only when the refund's authoritative
//     transaction committed: the money is back with the attendee).

import { adminDb } from '@/lib/firebase/admin'
import { registrationOrderId } from '@/lib/registrations/cancellationLiability'
import { sendConfirmationEmailOutcome, sendConfirmationWhatsApp, type AttendeeEmailOutcome } from '@/lib/registrations/sendConfirmationEmail'
import { sendRefundEmailForRefund } from '@/lib/registrations/sendRefundEmail'
import { sendApprovalEmailOutcome } from '@/lib/registrations/sendApprovalEmail'
import { sendRejectionEmailOutcome } from '@/lib/registrations/sendRejectionEmail'
import { sendCancellationEmailOutcome } from '@/lib/registrations/sendCancellationEmail'
import { confirmationSkipReason, stateNoticeSkipReason, confirmationPreferenceSkip } from '@/lib/registrations/confirmationEligibility'
import { sendMemberTicketEmail } from '@/lib/registrations/sendMemberTicketEmail'
import type { AttendeeFinancials } from '@/lib/fees/attendeeBreakdown'
import type { AttendeeAudience } from './attendeeOutbox'
import { SERVICE_RESTRICTED_MESSAGE, restrictedSkipReason } from '@/lib/events/serviceRestrictions'
import { warmOrganizerLogo } from '@/lib/tickets/brandedTicket'

type Reg = {
  status?: string; paymentStatus?: string; ticketCode?: string; eventName?: string; passName?: string
  organizerUid?: string; eventSlug?: string; amount?: number
  attendee?: { name?: string; email?: string }
} & Record<string, unknown>

// EMAIL-REL-1 — the eligibility rules live in lib/registrations/confirmationEligibility (pure; also used by the manual
// retry and resend paths). Re-exported so existing importers keep their path.
export { confirmationSkipReason, stateNoticeSkipReason }

/**
 * RD-E360-P5 — an email stopped by a Super Admin's restriction (the engine refuses it, lib/notifications/engine) is
 * settled 'skipped' with that reason, not retried as a delivery failure. The organizer can resend it once email is
 * allowed again; nothing is sent automatically later. WhatsApp has its own restriction and is not affected.
 */
export async function deliverAttendeeNotification(a: AttendeeAudience): Promise<AttendeeEmailOutcome> {
  const outcome = await deliver(a)
  return outcome.kind === 'failed' && outcome.error === SERVICE_RESTRICTED_MESSAGE.email
    ? { kind: 'skip', reason: restrictedSkipReason('email') } : outcome
}

async function deliver(a: AttendeeAudience): Promise<AttendeeEmailOutcome> {
  // Phase 5F.2 — the optional event-cancellation WhatsApp (its own gates, STOP, prepaid hold, acceptance)
  if (a.notification === 'event_cancelled_whatsapp') {
    const { deliverEventCancelledWhatsApp } = await import('@/lib/whatsapp/eventCancellation')
    return deliverEventCancelledWhatsApp(a)
  }
  // One team member's own entry QR by WhatsApp (its own gates, STOP, prepaid hold, acceptance)
  if (a.notification === 'member_ticket_whatsapp') {
    const { deliverMemberTicketQr } = await import('@/lib/whatsapp/memberTicketQr')
    return deliverMemberTicketQr(a)
  }
  // EMAIL-REL-2 — the event-level notices, the paid pending-approval acknowledgement and the donation receipt
  // (lib/notifications/attendeeNoticeDelivery: each re-checks its own eligibility now, and logs)
  if (a.notification === 'donation_receipt' || a.notification === 'event_cancelled' || a.notification === 'event_updated' || a.notification === 'registration_pending_approval') {
    const n = await import('./attendeeNoticeDelivery')
    if (a.notification === 'donation_receipt') return n.deliverDonationReceipt(a)
    if (a.notification === 'event_cancelled') return n.deliverEventCancelled(a)
    if (a.notification === 'event_updated') return n.deliverEventUpdated(a)
    return n.deliverPendingApproval(a)
  }
  if (a.notification === 'refund_completed') {
    return sendRefundEmailForRefund({ registrationId: a.registrationId, refundId: a.refundId, amountPaise: a.refundAmountPaise })
  }
  // EMAIL-REL-1 — the rejection / cancellation notice: sent only while the registration is STILL in that state.
  if (a.notification === 'registration_rejected' || a.notification === 'registration_cancelled') {
    const expected = a.notification === 'registration_rejected' ? 'rejected' : 'cancelled'
    const snap = await adminDb.collection('registrations').doc(a.registrationId).get()
    const skip = stateNoticeSkipReason(snap.exists ? snap.data() as Reg : null, expected)
    if (skip) return { kind: 'skip', reason: skip }
    // EMAIL-REL-2 — only the notice of the CURRENT cancellation is sent (cancel → restore → cancel: the first notice, if
    // still undelivered, is superseded — it would otherwise go out with the second cancellation's reason)
    if (a.notification === 'registration_cancelled') {
      const current = (snap.get('cancellation') as { noticeId?: unknown } | undefined)?.noticeId
      if (typeof current === 'string' && current !== a.cancellationId) return { kind: 'skip', reason: 'superseded_by_a_later_cancellation' }
    }
    return expected === 'rejected' ? sendRejectionEmailOutcome(a.registrationId) : sendCancellationEmailOutcome(a.registrationId)
  }
  // Team Registration 2.0 · Phase 7 — one member's own ticket: its own eligibility (verified contact + consent + the
  // booking's validity) is decided inside, from the authoritative records. Never the leader's confirmation path.
  if (a.notification === 'member_ticket') return sendMemberTicketEmail(a.registrationId, a.memberId)
  const snap = await adminDb.collection('registrations').doc(a.registrationId).get()
  const reg = snap.exists ? snap.data() as Reg : null
  const skip = confirmationSkipReason(reg)
  if (skip || !reg) return { kind: 'skip', reason: skip ?? 'registration_missing' }
  // PL-A8C — an approved registration: the existing approval email; its WhatsApp is the approval queue's (unchanged)
  if (a.notification === 'registration_approved') return sendApprovalEmailOutcome(a.registrationId)
  // EMAIL-REL-5 — the organizer's "Registration Confirmations" EMAIL setting, decided at delivery (the one place every
  // confirmation passes: free submit, walk-in, import, settlement). The message is still staged because it also
  // carries the attendee WhatsApp confirmation, which this email setting does not govern. Paid → always sent.
  const emailPrefSkip = reg.organizerUid
    ? confirmationPreferenceSkip((await adminDb.collection('users').doc(reg.organizerUid).get()).get('communications'), reg)
    : null

  const eventSnap = await adminDb.collection('events').doc(reg.eventSlug as string).get()
  const rawDetails = (eventSnap.get('eventDetails') ?? {}) as Record<string, unknown>
  // A WhatsApp QR ticket follows the email below and may carry the organizer's logo: start its download now. Nothing waits for it.
  if (eventSnap.get('pricing.whatsappEnabled') === true && !(reg as { whatsappStatus?: unknown }).whatsappStatus) void warmOrganizerLogo(eventSnap.data(), 'whatsapp')
  const orderId = registrationOrderId(reg)
  const financials = orderId
    ? ((await adminDb.collection('paymentIntents').doc(orderId).get()).get('financials') ?? null) as AttendeeFinancials | null
    : null
  const args = {
    registrationId: a.registrationId, ticketCode: reg.ticketCode as string,
    attendeeName: reg.attendee?.name ?? '', attendeeEmail: reg.attendee?.email as string,
    eventName: reg.eventName ?? '', passName: reg.passName ?? '', rawDetails,
    organizerUid: reg.organizerUid as string, eventSlug: reg.eventSlug as string,
    amountPaid: typeof reg.amount === 'number' ? reg.amount : 0, financials,
  }
  let outcome: AttendeeEmailOutcome
  try {
    outcome = emailPrefSkip ? { kind: 'skip', reason: emailPrefSkip } : await sendConfirmationEmailOutcome(args)
  } finally {
    // As the inline path did (sendConfirmationEmail's `finally`): attempted whatever happened to the email. Its own
    // guard sends it at most once per registration, so a retried email never sends a second WhatsApp. Never throws.
    await sendConfirmationWhatsApp(args)
  }
  return outcome
}
