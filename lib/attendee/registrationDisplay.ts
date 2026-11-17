// M1-5 — how one attendee registration's payment and refund read on the Registrations page.
// PURE and browser-safe. It decides WORDING only; every fact comes from the server, which
// computed it with the shared rules (lib/registrations/paymentDisplay: refundLabel,
// totalRefundedPaise; lib/attendee/data: amountPaid = the registration's charged `amount` —
// the same figure the receipt prints as "Amount paid" and the organizer views show).
// No new payment or refund rule is introduced here.

export type Tone = 'ok' | 'pending' | 'refund' | 'muted' | 'unknown'

/** Attendee wording for the stored paymentStatus. Missing or unknown is NEVER shown as paid. */
const PAYMENT_STATUS: Record<string, { label: string; tone: Tone }> = {
  paid:           { label: 'Paid',                  tone: 'ok' },
  not_required:   { label: 'No payment needed',     tone: 'muted' },
  pending:        { label: 'Payment pending',       tone: 'pending' },
  refund_pending: { label: 'Refund in progress',    tone: 'pending' },
  refunded:       { label: 'Refunded',              tone: 'refund' },
}
export const UNKNOWN_PAYMENT_STATUS = { label: 'Payment status unavailable', tone: 'unknown' as Tone }

export function paymentStatusView(status: unknown): { label: string; tone: Tone } {
  return typeof status === 'string' && Object.prototype.hasOwnProperty.call(PAYMENT_STATUS, status)
    ? PAYMENT_STATUS[status]
    : UNKNOWN_PAYMENT_STATUS
}

/** ₹ from paise, up to two decimals, Indian grouping (₹1,500 · ₹1,500.50). */
export function formatRupees(paise: number): string {
  const safe = Number.isFinite(paise) ? paise : 0
  return `₹${(safe / 100).toLocaleString('en-IN', { minimumFractionDigits: safe % 100 ? 2 : 0, maximumFractionDigits: 2 })}`
}

export interface RegistrationPaymentInput {
  /** M2-5: null = the stored amount is missing / invalid → "Amount unavailable" (never guessed as ₹0) */
  amountPaid:    number | null
  paymentStatus: string | null | undefined
  refundLabel:   string | null
  /** M2-6A · F3: null when withheld (untrusted) — never stated */
  refundedPaise: number | null
}

export interface RegistrationPaymentView {
  /** what was charged ("Free" only when no payment was needed and nothing was charged) */
  amount:      string
  status:      { label: string; tone: Tone }
  /** the refund line, or null when there is nothing refund-related to say */
  refund:      string | null
}

/**
 * The payment block for one registration.
 *   • amount: the charged amount (₹0 is shown as "Free" only when no payment was needed);
 *   • status: the paymentStatus in attendee words (unknown ⇒ "Payment status unavailable");
 *   • refund: refundLabel + the refunded total when one was counted — "Refunded · ₹500",
 *     "Partially refunded · ₹200"; "Refund pending" / "Refund issued" without an amount
 *     (in-flight refunds are never counted). Null when refundLabel is null.
 *     When the status already says the same thing ("Refund in progress"), the line adds
 *     only the amount, never a repeat of the words.
 */
export function registrationPaymentView(r: RegistrationPaymentInput): RegistrationPaymentView {
  const charged = typeof r.amountPaid === 'number' && Number.isFinite(r.amountPaid) && r.amountPaid > 0 ? r.amountPaid : 0
  const amount = r.paymentStatus === 'not_required' && charged === 0 ? 'Free'
    : r.amountPaid === null ? 'Amount unavailable'
    : charged > 0 ? formatRupees(charged) : formatRupees(0)
  const status = paymentStatusView(r.paymentStatus)

  let refund: string | null = null
  if (r.refundLabel) {
    const refunded = typeof r.refundedPaise === 'number' && r.refundedPaise > 0 ? formatRupees(r.refundedPaise) : null
    const repeatsStatus = r.paymentStatus === 'refund_pending' || r.paymentStatus === 'refunded'
    refund = repeatsStatus
      ? (refunded ? `${refunded} refunded` : null)
      : (refunded ? `${r.refundLabel} · ${refunded}` : r.refundLabel)
  }
  return { amount, status, refund }
}
