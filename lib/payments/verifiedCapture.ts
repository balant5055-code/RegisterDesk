// PL-A2 · P1-01 — the browser's payment verification judges the GATEWAY's own record of the payment before it settles.
// PURE (no SDK). The route (app/api/registrations/verify-payment) fetches the payment through the existing provider
// adapter (resolvePaymentProvider('razorpay').fetchPayment) and asks this module what that record proves.
//
// A checkout signature proves only that Razorpay issued `payment_id` for `order_id`. It does NOT prove the money was
// captured: orders are created without a capture instruction, so capture is Razorpay's ACCOUNT-LEVEL auto-capture, and a
// payment can still be `authorized` (money that may be released) when the browser reports success. The capture sweep
// (lib/payments/registrationReconciliation.ts, RD-FIN-02 · R2) already refuses to settle `authorized`; this applies the
// same rule to the browser path, so no path confirms a registration or credits an organizer for uncaptured money.
//
//   settle    — the record is THIS payment, on THIS order, for the intent's EXACT amount in INR, and Razorpay reports
//               it `captured` (and does not report `captured: false`)
//   pending   — not captured YET (created / pending / authorized): nothing is settled; the attendee's payment stays
//               parked in the browser and the 10-minute capture sweep settles it once Razorpay captures it
//   refunded  — captured (not reported uncaptured) and then fully refunded at the gateway, never settled: never a
//               registration; the route parks it for Super Admin review through the EXISTING parkRefundedAtGateway
//               (S-02b — the same hold the sweep writes). Never refunded again.
//   refused   — the gateway record contradicts the claim (another payment / order / amount / currency), or the payment
//               failed (or was an authorization released uncaptured): nothing is settled, and the case is left to the
//               webhook / sweep / review paths, which hold their own authoritative evidence. Never an automatic refund.

import type { NormalizedPayment } from '@/lib/payments/providers/types'

export type CaptureVerdict =
  | { kind: 'settle' }
  | { kind: 'pending'; reason: 'not_found' | 'not_captured' }
  | { kind: 'refunded' }
  | { kind: 'refused'; reason: 'payment_mismatch' | 'order_mismatch' | 'amount_mismatch' | 'currency_mismatch' | 'payment_failed' }

/** PURE — what the gateway's record of `paymentId` proves about settling `orderId` for `intentAmountPaise` (INR). */
export function judgeVerifiedCapture(input: {
  payment: NormalizedPayment | null
  orderId: string
  paymentId: string
  intentAmountPaise: number
}): CaptureVerdict {
  const p = input.payment
  // not visible at the gateway yet (eventual consistency right after checkout): never settled, never refused
  if (!p) return { kind: 'pending', reason: 'not_found' }
  if (p.providerPaymentId !== input.paymentId) return { kind: 'refused', reason: 'payment_mismatch' }
  if (p.providerOrderId !== input.orderId) return { kind: 'refused', reason: 'order_mismatch' }
  if (p.currency !== 'INR') return { kind: 'refused', reason: 'currency_mismatch' }
  if (!Number.isSafeInteger(p.amountPaise) || p.amountPaise !== input.intentAmountPaise) return { kind: 'refused', reason: 'amount_mismatch' }
  if (p.status === 'failed') return { kind: 'refused', reason: 'payment_failed' }
  // refunded: parked when it may have been captured; an authorization released UNCAPTURED (captured: false) took no money
  if (p.status === 'refunded') return p.captured === false ? { kind: 'refused', reason: 'payment_failed' } : { kind: 'refunded' }
  if (p.status === 'captured' && p.captured !== false) return { kind: 'settle' }
  // created / pending / authorized — AUTHORIZED IS NOT MONEY YET
  return { kind: 'pending', reason: 'not_captured' }
}

/** Bound on the gateway lookup: past it the payment is treated as not yet verifiable (pending), never as unpaid. */
export const CAPTURE_LOOKUP_TIMEOUT_MS = 8_000
