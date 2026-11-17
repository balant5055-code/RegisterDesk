// M2-2 — the attendee-facing HTTP shape of ONE registration (GET /api/attendee/registrations/[id]).
//
// Built EXPLICITLY, field by field, from the M2-1 service result (never a spread), so a field
// added to the service later does not reach the browser by accident. Pure — no server imports
// (the M2-1 type import is type-only), so the UI can share the type.
//
// Differences from the M2-1 result (AttendeeRegistrationDetail), all data minimization:
//   • registration `status` is OMITTED — it is an internal value the browser does not need. It
//     is used here, server-side, only to choose the ticket note (lib/attendee/ticketNote);
//   • raw `paymentStatus` is OMITTED (review M-3) — any stored string used to pass straight
//     through. The browser gets paymentStatusLabel (wording) + paymentTone (styling only), the
//     tone computed here with M1's paymentStatusView and checked against PAYMENT_TONES;
//   • `updatedAt` and `pass.id` are OMITTED — the page never uses them;
//   • ticket.valid / ticket.voided are OMITTED (review M-4) — M0's gate verdict says valid for
//     waitlisted and unexpected statuses, which would contradict the attendee wording; the
//     approved note (below) is the attendee's only statement of entry validity. M2-1 keeps them;
//   • ticket.label → only labels M0 is known to produce, else "Status unavailable" (review M-2);
//   • ticket.note  → one of the three approved, amount-free sentences, chosen from M0's
//     valid/voided flags + the status — never M0's own note, which can carry rupee amounts
//     (reviews H-1 / H-2).
// ticket.pageUrl (M0-gated) and every other field are the service's values, unchanged.

import type { AttendeeRegistrationDetail } from '@/lib/attendee/registrationDetail'
import { attendeeTicketLabel, attendeeTicketNote, type TicketNote } from '@/lib/attendee/ticketNote'
import { paymentStatusView, type Tone } from '@/lib/attendee/registrationDisplay'
import type { PaidAtSource } from '@/lib/attendee/paymentDate'
import type { AttendeePaymentSummary } from '@/lib/attendee/paymentSummary'
import type { AttendeeRefundEntry } from '@/lib/attendee/refundHistory'
import { refundFiguresTrusted, type RefundTotalsState } from '@/lib/attendee/refundConsistency'

/** Every tone the attendee UI styles (M1 registrationDisplay Tone). Anything else → NEUTRAL_PAYMENT_TONE. */
export const PAYMENT_TONES: ReadonlySet<Tone> = new Set<Tone>(['ok', 'pending', 'refund', 'muted', 'unknown'])
export const NEUTRAL_PAYMENT_TONE: Tone = 'unknown'

/** A tone from the allow-list, else the neutral one — used on BOTH sides (server builds, UI re-checks). */
export function safePaymentTone(tone: unknown): Tone {
  return typeof tone === 'string' && PAYMENT_TONES.has(tone as Tone) ? (tone as Tone) : NEUTRAL_PAYMENT_TONE
}

/** M2-6A · F3 — the payment block as SENT: the refund figures may be withheld (null) when they cannot be trusted. */
export type AttendeePaymentResponse = Omit<AttendeePaymentSummary, 'refundedPaise' | 'netPaise' | 'refundLabel'> & {
  refundedPaise: number | null
  netPaise:      number | null
  refundLabel:   string | null
}

export interface AttendeeRegistrationDetailResponse {
  registrationId:     string
  ticketCode:         string | null
  /** The ONLY payment wording shown (M1 paymentStatusView — unknown is never "Paid"). */
  paymentStatusLabel: string
  /** Styling only — one of PAYMENT_TONES. Never the raw payment status. */
  paymentTone:        Tone
  registeredAt:       string | null
  /** PAID_AT-2: the approved payment-time pair — both or neither (never a payment id, intent or gateway field). */
  paidAt:             string | null
  paidAtSource:       PaidAtSource | null
  /** M2-3: payment summary + history — amounts, currency, refund wording, method label; never an id or gateway field. */
  /** M2-3 summary. M2-6A · F3: refundedPaise / netPaise / refundLabel are NULL whenever refunds.totals is not
   *  consistent / legacy — an untrusted refund figure is withheld from the API, not only hidden by the UI. */
  payment:            AttendeePaymentResponse
  /** M2-4: refund history — type, state, amount, currency, date; never a refund / payment id, reason or reference. */
  refunds:            { available: boolean; history: AttendeeRefundEntry[]; totals: RefundTotalsState; line: string | null }
  pass:     { name: string }
  attendee: { name: string; email: string; phone: string | null }
  ticket: {
    label:   string
    note:    TicketNote
    pageUrl: string | null
  }
  event: {
    slug:            string
    name:            string
    publiclyVisible: boolean
    schedule: {
      startDate: string | null
      startTime: string | null
      endDate:   string | null
      endTime:   string | null
      timezone:  string | null
    } | null
    timing:   AttendeeRegistrationDetail['event']['timing']
    location: {
      type:           'physical' | 'online' | 'hybrid'
      venueName:      string | null
      address:        string | null
      city:           string | null
      state:          string | null
      country:        string | null
      onlinePlatform: string | null
    } | null
    imageUrl:  string | null
    publicUrl: string | null
  }
}

export function toAttendeeRegistrationResponse(d: AttendeeRegistrationDetail): AttendeeRegistrationDetailResponse {
  const { schedule: s, location: l } = d.event
  return {
    registrationId:     d.registrationId,
    ticketCode:         d.ticketCode,
    paymentStatusLabel: d.paymentStatusLabel,
    paymentTone:        safePaymentTone(paymentStatusView(d.paymentStatus).tone),   // raw status used here only
    registeredAt:       d.registeredAt,
    paidAt:             d.paidAt,
    paidAtSource:       d.paidAtSource,
    payment: {                                              // M2-3 — explicit, field by field (never a spread)
      kind:          d.payment.kind,
      amountPaise:   d.payment.amountPaise,
      currency:      d.payment.currency,
      // M2-6A · F3 — withheld unless the counted total agrees with the refund records (refundConsistency)
      refundedPaise: refundFiguresTrusted(d.refunds.totals) ? d.payment.refundedPaise : null,
      netPaise:      refundFiguresTrusted(d.refunds.totals) ? d.payment.netPaise : null,
      refundLabel:   refundFiguresTrusted(d.refunds.totals) ? d.payment.refundLabel : null,
      methodLabel:   d.payment.methodLabel,
      history:       d.payment.history.map(e => ({ type: e.type, state: e.state, amountPaise: e.amountPaise })),
    },
    refunds: {                                              // M2-4 — explicit, field by field (never a spread)
      available: d.refunds.available === true,
      history:   d.refunds.history.map(e => ({ type: e.type, state: e.state, amountPaise: e.amountPaise, currency: e.currency, date: e.date, dateKind: e.dateKind })),
      totals:    d.refunds.totals,                          // M2-5
      line:      d.refunds.line,
    },
    pass:     { name: d.pass.name },
    attendee: { name: d.attendee.name, email: d.attendee.email, phone: d.attendee.phone },
    ticket: {
      label:   attendeeTicketLabel(d.ticket.label),
      note:    attendeeTicketNote(d.ticket, d.status),      // the status's ONLY use — it is not sent
      pageUrl: d.ticket.pageUrl,
    },
    event: {
      slug:            d.event.slug,
      name:            d.event.name,
      publiclyVisible: d.event.publiclyVisible,
      schedule: s ? { startDate: s.startDate, startTime: s.startTime, endDate: s.endDate, endTime: s.endTime, timezone: s.timezone } : null,
      timing:   d.event.timing,
      location: l ? { type: l.type, venueName: l.venueName, address: l.address, city: l.city, state: l.state, country: l.country, onlinePlatform: l.onlinePlatform } : null,
      imageUrl:  d.event.imageUrl,
      publicUrl: d.event.publicUrl,
    },
  }
}
