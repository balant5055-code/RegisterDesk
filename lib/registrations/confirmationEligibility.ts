// EMAIL-REL-1 — THE eligibility rules for attendee registration notices. PURE (no I/O), shared by every path that can
// send them: the durable outbox (inline delivery after submit / settlement / approval, and the cron drain), the
// organizer's email-log retry, and the ticket resend. Every caller applies them to the registration it has JUST read on
// the server — never to an email log, an old outbox payload, previously rendered content or anything a browser sent.

/** The registration fields the rules read. */
export type NoticeRegistration = {
  status?: unknown; paymentStatus?: unknown; amount?: unknown; ticketCode?: unknown; eventSlug?: unknown; organizerUid?: unknown
  attendee?: { email?: unknown } | null
} & Record<string, unknown>

/** The payment states in which a confirmed registration may be told it is registered. */
const CONFIRMABLE_PAYMENT: ReadonlySet<string> = new Set(['paid', 'not_required'])

const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : null)

/**
 * May a confirmation ("you're registered" / your ticket) be sent for this registration? null = yes, else the reason.
 *   • only a CONFIRMED registration — never cancelled, rejected, pending (approval or payment) or waitlisted;
 *   • never while a refund is in progress or done (paymentStatus refund_pending / refunded) — a refund in progress is
 *     not confirmed again: the registration is on its way out, and a fresh "you're registered" would mislead;
 *   • never while payment is incomplete: the payment status must be 'paid' or 'not_required'. A legacy record with no
 *     payment status passes only when it carries no amount (a free registration written before the field existed);
 *   • the record must name the attendee's address, the ticket, the event and the organizer.
 */
export function confirmationSkipReason(reg: NoticeRegistration | null | undefined): string | null {
  if (!reg) return 'registration_missing'
  if (reg.status !== 'confirmed') return `registration_${str(reg.status) ?? 'unknown'}`
  if (reg.paymentStatus === 'refunded' || reg.paymentStatus === 'refund_pending') return `payment_${reg.paymentStatus}`
  const ps = str(reg.paymentStatus)
  if (ps !== null ? !CONFIRMABLE_PAYMENT.has(ps) : (typeof reg.amount === 'number' && reg.amount > 0)) return 'payment_incomplete'
  if (!str(reg.attendee?.email) || !str(reg.ticketCode) || !str(reg.eventSlug) || !str(reg.organizerUid)) return 'registration_incomplete'
  return null
}

/**
 * Batch 7.2 (H-1) — the SAME rule for a WhatsApp confirmation ("registration confirmed" over WhatsApp): every status and
 * payment rule of confirmationSkipReason, but the attendee's email is not required (the message goes to their phone —
 * the sender validates the phone itself; the ticket code is optional in the template). Only the record's event and
 * organizer must be named. null = may be sent.
 */
export function whatsappConfirmationSkipReason(reg: NoticeRegistration | null | undefined): string | null {
  const r = confirmationSkipReason(reg)
  if (r !== 'registration_incomplete') return r          // every status / payment refusal, unchanged
  return !str(reg?.eventSlug) || !str(reg?.organizerUid) ? 'registration_incomplete' : null
}

/**
 * May a rejection / cancellation notice be sent? Only while the registration is STILL in that state (a cancellation that
 * was restored before delivery is not announced), and only with an address to send to.
 */
export function stateNoticeSkipReason(reg: NoticeRegistration | null | undefined, expected: 'rejected' | 'cancelled'): string | null {
  if (!reg) return 'registration_missing'
  if (reg.status !== expected) return `registration_${str(reg.status) ?? 'unknown'}`
  if (!str(reg.attendee?.email) || !str(reg.eventSlug) || !str(reg.organizerUid)) return 'registration_incomplete'
  return null
}

/** The organizer-facing sentence for a refused confirmation retry / resend (no payment detail beyond the state). */
export function confirmationRefusalMessage(reason: string): string {
  if (reason === 'registration_cancelled') return 'This registration is cancelled, so its confirmation is not sent.'
  if (reason === 'registration_rejected')  return 'This registration was rejected, so its confirmation is not sent.'
  if (reason === 'registration_pending')   return 'This registration is not confirmed yet, so its confirmation is not sent.'
  if (reason === 'payment_refunded')       return 'This registration has been refunded, so its confirmation is not sent.'
  if (reason === 'payment_refund_pending') return 'A refund of this registration is in progress, so its confirmation is not sent.'
  if (reason === 'payment_incomplete')     return 'The payment for this registration is not complete, so its confirmation is not sent.'
  if (reason === 'registration_missing')   return 'Registration not found.'
  if (reason === 'registration_incomplete') return 'This registration is missing details needed for its confirmation.'
  return 'This registration is not confirmed, so its confirmation is not sent.'
}

/**
 * EMAIL-REL-5 — PURE: does the organizer's "Registration Confirmations" setting (users/{uid}.communications
 * .sendRegistrationConfirmation; default ON when absent — legacy accounts unchanged) stop THIS confirmation?
 *
 * Applies to the automatic confirmation of a FREE registration (free submit, walk-in, import). A PAID registration's
 * confirmation is the attendee's payment acknowledgement and ticket — a required transactional email the optional
 * setting never suppresses. Approval / rejection / cancellation / refund notices are not governed by it either.
 */
export function confirmationPreferenceSkip(
  communications: unknown,
  reg: { amount?: unknown; paymentStatus?: unknown } | null | undefined,
): string | null {
  const c = communications && typeof communications === 'object' ? communications as Record<string, unknown> : {}
  if (c.sendRegistrationConfirmation !== false) return null
  const paid = (typeof reg?.amount === 'number' && reg.amount > 0) || reg?.paymentStatus === 'paid'
  return paid ? null : 'organizer_disabled_confirmations'
}
