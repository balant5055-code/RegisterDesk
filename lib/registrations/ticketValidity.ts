// PL-A7 · P2-13 — what an attendee's TICKET says about itself, decided by the SAME rule the entry gate applies
// (lib/registrations/checkinEligibility.ts — the canonical check-in rule every check-in route consults). PURE.
//
// Before: the ticket page and PDF showed "Confirmed" and a scannable QR for a FULLY REFUNDED registration, while the gate
// rejected it as refunded — the attendee was told a ticket was valid that the door would refuse. Now:
//   • refunded (paymentStatus 'refunded')  → "Refunded", NOT valid, QR withheld (the gate refuses it)
//   • cancelled                            → "Cancelled", NOT valid, QR withheld (the gate refuses it)
//   • pending / rejected                   → as before (the gate refuses them; the label already says why)
//   • refund in progress (refund_pending)  → still VALID — the gate admits it until the refund completes — with a note
//   • partially refunded (still paid)      → still VALID — partial refunds keep the registration (P1-B) — with the amount
// Server-side check-in stays the authority; this only stops the ticket contradicting it.

import { checkInBlockReason, type CheckInBlockReason } from '@/lib/registrations/checkinEligibility'
import { totalRefundedPaise, type PaymentDisplayInput } from '@/lib/registrations/paymentDisplay'

export interface TicketValidity {
  /** the status the ticket shows */
  label: string
  /** the PDF's status key (statusStyle) */
  pdfStatus: string
  /** would the entry gate admit this ticket right now? (checkInBlockReason === null) */
  valid: boolean
  /** the gate's reason when it would refuse */
  blockReason: CheckInBlockReason | null
  /** withhold the QR: a terminal refusal (refunded / cancelled) — never re-enabled by the gate */
  voided: boolean
  /** an extra sentence for the attendee, or null */
  note: string | null
}

const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: p % 100 ? 2 : 0, maximumFractionDigits: 2 })}`

/** PURE — the ticket's own statement about itself. */
export function ticketValidity(reg: { status: string } & PaymentDisplayInput): TicketValidity {
  const blockReason = checkInBlockReason(reg)
  const refunded = totalRefundedPaise(reg)
  if (blockReason === 'REFUNDED') {
    return { label: 'Refunded', pdfStatus: 'refunded', valid: false, blockReason, voided: true,
      note: `This registration was refunded${refunded > 0 ? ` (${rupees(refunded)})` : ''}. The ticket is no longer valid for entry.` }
  }
  if (blockReason === 'CANCELLED') {
    return { label: 'Cancelled', pdfStatus: 'cancelled', valid: false, blockReason, voided: true, note: 'This registration has been cancelled. The ticket is no longer valid for entry.' }
  }
  if (blockReason === 'PENDING') return { label: 'Pending', pdfStatus: 'pending', valid: false, blockReason, voided: false, note: null }
  if (blockReason === 'REJECTED') return { label: 'Not approved', pdfStatus: 'rejected', valid: false, blockReason, voided: false, note: null }
  const base = reg.status === 'confirmed' ? 'Confirmed' : reg.status === 'waitlisted' ? 'Waitlisted' : reg.status
  if (reg.paymentStatus === 'refund_pending') {
    return { label: `${base} · refund in progress`, pdfStatus: reg.status, valid: true, blockReason: null, voided: false,
      note: 'A refund of this registration is being processed. The ticket remains valid for entry until the refund completes.' }
  }
  if (refunded > 0) {
    return { label: base, pdfStatus: reg.status, valid: true, blockReason: null, voided: false,
      note: `Partially refunded: ${rupees(refunded)}. Your registration and ticket remain valid.` }
  }
  return { label: base, pdfStatus: reg.status, valid: true, blockReason: null, voided: false, note: null }
}
