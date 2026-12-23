// RD-TICKET-PAYMENT — what the ticket PDF may say about the registration's payment. PURE (no server imports).
//
// No new payment rule lives here. Every fact comes from the stored registration through the SHARED rules:
//   • kind / amount / refunds / walk-in method — attendeePaymentSummary (lib/attendee/paymentSummary), which itself
//     reads totalRefundedPaise + refundLabel (lib/registrations/paymentDisplay);
//   • whether a payment exists at all          — hasPaymentRecord (lib/registrations/paymentDisplay);
//   • ₹ formatting                              — formatRupees (lib/attendee/registrationDisplay).
//
// What the ticket states, and only when it is true:
//   • free / no payment needed / unknown status  → NO Payment Details section (null) — an unknown status is never guessed;
//   • pending                                    → "PAYMENT PENDING" and the amount due — never "PAID", no payment id, no date;
//   • paid                                       → "PAID", amount paid, payment date, method;
//   • paid with counted partial refunds          → "PARTIALLY REFUNDED" + the refunded total;
//   • refund in progress / refunded              → that wording, + the refunded total once counted.
// M2-10 privacy rule (owner decision 2026-12-23, kept): a ticket NEVER carries a gateway identifier — no payment id,
// order id, refund id, signature or secret. None of them is even read here. A method is shown only when one is
// RECORDED (a walk-in's cash / UPI); a gateway checkout's own method (card, UPI…) is not stored, so it is left out
// rather than guessed. A missing date or amount leaves its row out.

import { attendeePaymentSummary } from '@/lib/attendee/paymentSummary'
import { formatRupees } from '@/lib/attendee/registrationDisplay'
import { hasPaymentRecord, type PaymentDisplayInput } from '@/lib/registrations/paymentDisplay'

export type TicketPaymentTone = 'ok' | 'pending' | 'refund'

export interface TicketPaymentRow {
  label: string
  value: string
}

export interface TicketPaymentDetails {
  status: { label: string; tone: TicketPaymentTone }
  rows:   TicketPaymentRow[]
}

export type TicketPaymentInput = PaymentDisplayInput & {
  paymentProvider?: unknown; paymentOrderId?: unknown; razorpayOrderId?: unknown; paymentMethod?: unknown
}


/** Walk-in methods as the ticket words them (the stored value, never inferred). */
const WALK_IN_METHOD: Record<string, string> = { cash: 'Cash (at venue)', upi: 'UPI (at venue)' }

/**
 * PURE — the ticket's Payment Details, or null when the section must not appear.
 * `paidOn` is the caller's formatted payment date (from the stored `paidAt`); omitted when unknown.
 */
export function ticketPaymentDetails(reg: TicketPaymentInput | null | undefined, paidOn?: string): TicketPaymentDetails | null {
  const r = (reg ?? {}) as TicketPaymentInput
  const status = typeof r.paymentStatus === 'string' ? r.paymentStatus : null
  if (status !== 'pending' && status !== 'paid' && status !== 'refund_pending' && status !== 'refunded') return null
  if (!hasPaymentRecord(r)) return null          // a ₹0 registration that never went through a gateway: nothing to state

  const s = attendeePaymentSummary(r)
  if (s.kind === 'free') return null
  const amount = s.amountPaise !== null ? formatRupees(s.amountPaise) : null
  const rows: TicketPaymentRow[] = []

  if (status === 'pending') {
    if (amount) rows.push({ label: 'Amount Due', value: amount })
    return { status: { label: 'PAYMENT PENDING', tone: 'pending' }, rows }
  }

  const refunded = s.refundedPaise > 0 ? formatRupees(s.refundedPaise) : null
  const label = status === 'refunded' ? 'REFUNDED'
    : status === 'refund_pending' ? 'REFUND IN PROGRESS'
    : refunded ? 'PARTIALLY REFUNDED'
    : 'PAID'
  const tone: TicketPaymentTone = status === 'paid' && !refunded ? 'ok' : status === 'refunded' ? 'refund' : 'pending'

  if (amount)   rows.push({ label: 'Amount Paid', value: amount })
  if (refunded) rows.push({ label: 'Refunded', value: refunded })
  const walkIn = typeof r.paymentMethod === 'string' && Object.prototype.hasOwnProperty.call(WALK_IN_METHOD, r.paymentMethod)
  const date = typeof paidOn === 'string' ? paidOn.trim() : ''
  if (date)     rows.push({ label: 'Payment Date', value: date })
  if (walkIn)   rows.push({ label: 'Payment Method', value: WALK_IN_METHOD[r.paymentMethod as string] })
  return { status: { label, tone }, rows }
}
