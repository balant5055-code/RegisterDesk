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
import type { AttendeeFinancials } from '@/lib/fees/attendeeBreakdown'
import type { AttendeeAudience } from './attendeeOutbox'

type Reg = {
  status?: string; paymentStatus?: string; ticketCode?: string; eventName?: string; passName?: string
  organizerUid?: string; eventSlug?: string; amount?: number
  attendee?: { name?: string; email?: string }
} & Record<string, unknown>

/** PURE — may a confirmation still be sent for this registration? null = yes, else the skip reason. */
export function confirmationSkipReason(reg: Reg | null): string | null {
  if (!reg) return 'registration_missing'
  if (reg.status !== 'confirmed') return `registration_${reg.status ?? 'unknown'}`
  if (reg.paymentStatus === 'refunded' || reg.paymentStatus === 'refund_pending') return `payment_${reg.paymentStatus}`
  if (!reg.attendee?.email || !reg.ticketCode || !reg.eventSlug || !reg.organizerUid) return 'registration_incomplete'
  return null
}

export async function deliverAttendeeNotification(a: AttendeeAudience): Promise<AttendeeEmailOutcome> {
  if (a.notification === 'refund_completed') {
    return sendRefundEmailForRefund({ registrationId: a.registrationId, refundId: a.refundId, amountPaise: a.refundAmountPaise })
  }
  const snap = await adminDb.collection('registrations').doc(a.registrationId).get()
  const reg = snap.exists ? snap.data() as Reg : null
  const skip = confirmationSkipReason(reg)
  if (skip || !reg) return { kind: 'skip', reason: skip ?? 'registration_missing' }
  // PL-A8C — an approved registration: the existing approval email; its WhatsApp is the approval queue's (unchanged)
  if (a.notification === 'registration_approved') return sendApprovalEmailOutcome(a.registrationId)

  const eventSnap = await adminDb.collection('events').doc(reg.eventSlug as string).get()
  const rawDetails = (eventSnap.get('eventDetails') ?? {}) as Record<string, unknown>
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
    outcome = await sendConfirmationEmailOutcome(args)
  } finally {
    // As the inline path did (sendConfirmationEmail's `finally`): attempted whatever happened to the email. Its own
    // guard sends it at most once per registration, so a retried email never sends a second WhatsApp. Never throws.
    await sendConfirmationWhatsApp(args)
  }
  return outcome
}
