// M2-3 — an attendee's payment summary + payment history for ONE of their registrations. Pure (no server imports):
// the M2-1 service builds it from the stored registration, the M2-2 response passes it on field by field.
//
// Source of truth: the attendee's OWN registration document — nothing else. (Payment intents are internal checkout
// documents and the platformTransactions ledger is the organizer's settlement record: neither is attendee history.)
//   • status   — paymentStatus, worded by the existing paymentStatusView (unknown is never "Paid");
//   • amount   — `amount`, paise: the charged amount copied from the server-side intent at settlement;
//   • currency — INR: every order is created in INR (create-order), so it is stated only when an amount is;
//   • refunds  — the SHARED rules (lib/registrations/paymentDisplay): totalRefundedPaise counts processed / completed
//                refunds only (never one in flight); refundLabel words the state. Refund HISTORY is M2-4 — here the
//                summary only keeps the original payment apart from what was refunded;
//   • method   — only what is reliably recorded: a walk-in's paymentMethod (cash / UPI / complimentary); a gateway
//                checkout is "Online payment" (the gateway's own method — card, UPI… — is not stored on the registration);
//   • history  — the registration's payment events. Exactly ONE payment exists per registration: a duplicate capture
//                on the same order is held for review outside the registration and is never shown or summed here; a
//                FAILED attempt never creates a registration, so it is not part of attendee-owned data.
// Never: payment / order ids, intent or ledger data, gateway fields, fees, organizer identifiers.

import { totalRefundedPaise, refundLabel, type PaymentDisplayInput } from '@/lib/registrations/paymentDisplay'

export type PaymentKind = 'online' | 'walk_in' | 'free' | 'unknown'
export type PaymentEventState = 'completed' | 'pending'

export interface AttendeePaymentEvent {
  type:        'payment'
  /** the payment event's state (named `state`, never `status`: the attendee view must never read a status field) */
  state:       PaymentEventState
  /** what was charged for this payment, paise; null when the stored amount is missing or invalid */
  amountPaise: number | null
}

export interface AttendeePaymentSummary {
  kind:          PaymentKind
  /** the ORIGINAL charged amount, paise; null when missing / invalid, or when no payment was needed */
  amountPaise:   number | null
  /** ISO 4217, stated only alongside an amount */
  currency:      'INR' | null
  /** processed / completed refunds, paise (0 when none) — never an in-flight refund */
  refundedPaise: number
  /** the original amount less counted refunds; null when there is nothing to net or the figures disagree */
  netPaise:      number | null
  /** the shared refund wording ("Partially refunded", "Refund pending", "Refunded", "Refund issued") or null */
  refundLabel:   string | null
  /** a concise, reliable method label, or null */
  methodLabel:   string | null
  history:       AttendeePaymentEvent[]
}

const WALK_IN_METHOD: Record<string, string> = {
  cash:          'Paid at venue (cash)',
  upi:           'Paid at venue (UPI)',
  complimentary: 'Complimentary',
}
const PAID_STATES = new Set(['paid', 'refund_pending', 'refunded'])

type RegInput = PaymentDisplayInput & {
  paymentProvider?: unknown; paymentOrderId?: unknown; razorpayOrderId?: unknown; paymentMethod?: unknown
}

const amountOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
const present = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''

/** PURE — the attendee-safe payment summary of one stored registration. */
export function attendeePaymentSummary(reg: RegInput | null | undefined): AttendeePaymentSummary {
  const r = (reg ?? {}) as RegInput
  const status = typeof r.paymentStatus === 'string' ? r.paymentStatus : null
  const walkInMethod = typeof r.paymentMethod === 'string' && Object.prototype.hasOwnProperty.call(WALK_IN_METHOD, r.paymentMethod) ? r.paymentMethod : null
  const online = present(r.paymentProvider) || present(r.paymentOrderId) || present(r.razorpayOrderId) || present(r.paymentId)

  if (status === 'not_required') {
    return { kind: 'free', amountPaise: null, currency: null, refundedPaise: 0, netPaise: null, refundLabel: null, methodLabel: walkInMethod === 'complimentary' ? WALK_IN_METHOD.complimentary : null, history: [] }
  }
  const kind: PaymentKind = walkInMethod ? 'walk_in' : online ? 'online' : 'unknown'
  const amountPaise = amountOf(r.amount)
  const refundedPaise = totalRefundedPaise(r)
  const known = status === 'pending' || (status !== null && PAID_STATES.has(status))
  // a net figure only when there is an amount and the counted refunds fit inside it (anything else needs review — no guess)
  const netPaise = amountPaise !== null && amountPaise > 0 && refundedPaise > 0 && refundedPaise <= amountPaise ? amountPaise - refundedPaise : null
  return {
    kind,
    amountPaise,
    currency:      amountPaise !== null ? 'INR' : null,
    refundedPaise,
    netPaise,
    refundLabel:   refundLabel(r),
    methodLabel:   walkInMethod ? WALK_IN_METHOD[walkInMethod] : online ? 'Online payment' : null,
    // ONE payment per registration; an unknown status has no event we can state truthfully
    history:       known ? [{ type: 'payment', state: status === 'pending' ? 'pending' : 'completed', amountPaise }] : [],
  }
}
