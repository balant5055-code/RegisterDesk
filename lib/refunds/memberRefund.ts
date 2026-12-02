// Team Registration 2.0 · Phase 10 — the amount a CANCELLED team member's place is worth, when the booking's own
// records establish it without any allocation policy. PURE.
//
// The ONLY case the existing financial model determines on its own:
//   • the booking was priced per participant (Phase 9 `teamPricing`: unitPaise × quantity = subtotalPaise), and
//   • no coupon / discount touched it (otherwise: who gets how much of the discount is a policy nobody has set), and
//   • the payment captured EXACTLY that subtotal (otherwise attendee-borne platform / gateway fees or GST are in the
//     charge, and whether — and how — they are returned per member is a policy nobody has set).
// Then each participant paid exactly `unitPaise`, and that is the member's attributable amount.
//
// Everything else is REFUSED with a reason; nothing is pro-rated or guessed. The money itself still moves only
// through the existing refund workflow (organizer request → Super Admin approval → the protected gateway refund
// service), which re-checks what is left to refund, its idempotency and the accounting.

type Raw = Record<string, unknown>
const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) ? v : 0)

export type MemberRefundRefusal =
  | 'NOT_PRICED_PER_PARTICIPANT'
  | 'COUPON_ALLOCATION_UNDEFINED'
  | 'FEE_ALLOCATION_UNDEFINED'
  | 'NOT_PAID'

export const MEMBER_REFUND_MESSAGES: Record<MemberRefundRefusal, string> = {
  NOT_PRICED_PER_PARTICIPANT: 'This booking was not priced per participant, so no part of the payment belongs to one member.',
  COUPON_ALLOCATION_UNDEFINED: 'A coupon discount applies to this booking, and there is no rule for splitting a discount between members. Refund it through the booking instead.',
  FEE_ALLOCATION_UNDEFINED: 'The payment includes fees or taxes on top of the pass prices, and there is no rule for splitting those between members. Refund it through the booking instead.',
  NOT_PAID: 'This booking has no captured payment to refund.',
}

export type MemberRefundPlan =
  | { ok: true; amountPaise: number; unitPaise: number; quantity: number }
  | { ok: false; code: MemberRefundRefusal; error: string }

const refuse = (code: MemberRefundRefusal): MemberRefundPlan => ({ ok: false, code, error: MEMBER_REFUND_MESSAGES[code] })

/** PURE — the member's attributable amount from the booking and its payment intent (both read on the server). */
export function memberRefundPlan(reg: Raw | null, intent: Raw | null): MemberRefundPlan {
  if (!reg || reg.paymentStatus !== 'paid' || !intent) return refuse('NOT_PAID')
  const tp = (reg.teamPricing ?? null) as Raw | null
  const unit = int(tp?.unitPaise), qty = int(tp?.quantity), subtotal = int(tp?.subtotalPaise)
  if (!tp || unit <= 0 || qty < 2 || subtotal !== unit * qty) return refuse('NOT_PRICED_PER_PARTICIPANT')
  if (reg.couponCode || int(reg.discountAmount) > 0 || intent.couponCode || int(intent.discountAmount) > 0) return refuse('COUPON_ALLOCATION_UNDEFINED')
  const charged = int(intent.amount)
  const attendeeFees = int((intent.financials as Raw | undefined)?.attendeeFeeTotalPaise)
  if (charged !== subtotal || attendeeFees > 0) return refuse('FEE_ALLOCATION_UNDEFINED')
  return { ok: true, amountPaise: unit, unitPaise: unit, quantity: qty }
}
