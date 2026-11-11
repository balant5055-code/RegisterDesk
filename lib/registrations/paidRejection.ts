// RD-B4 Task 6 · rejecting a PAID registration — PURE.
//
// A paid registration can now be pending approval (settleCapturedRegistration honours manual
// approval). Rejecting it used to change only its status, leaving the captured payment with the
// organizer. Policy (no automatic refunds): a paid registration may be rejected only once its refund
// has COMPLETED — `paymentStatus: 'refunded'`, which only the evidence-checked refund finalizer
// (finalizePendingRegistrationRefund) writes. A refund still in flight ('refund_pending'), a failed
// refund (the registration returns to 'paid') or no refund at all refuses the rejection. Rejection
// never starts a refund.

export type PaidRejectionBlock = 'REFUND_REQUIRED' | 'REFUND_IN_PROGRESS'

/** Why this registration cannot be rejected yet, or null when nothing was paid / it is fully refunded. */
export function paidRejectionBlock(reg: { paymentStatus?: unknown; amount?: unknown }): PaidRejectionBlock | null {
  const ps = reg.paymentStatus
  if (ps === undefined || ps === null || ps === 'not_required' || ps === 'refunded') return null
  if (ps === 'refund_pending') return 'REFUND_IN_PROGRESS'
  // Any other recorded payment state on a registration that took money ('paid', 'captured', …).
  // A zero-amount record with a payment state (e.g. a complimentary walk-in) took nothing.
  return typeof reg.amount === 'number' && reg.amount <= 0 ? null : 'REFUND_REQUIRED'
}

export const PAID_REJECTION_MESSAGE: Record<PaidRejectionBlock, string> = {
  REFUND_REQUIRED:    'This registration was paid for. Refund the payment first; once the refund has completed, you can reject it.',
  REFUND_IN_PROGRESS: 'A refund for this registration is still being processed. You can reject it once the refund has completed.',
}

// ═══ RD-B11 D1 · approving / restoring a registration whose payment was returned ═══════════════
// The mirror of the rule above. A refund changes only `paymentStatus` — the registration keeps its
// status — so a refunded (or refunding) paid registration could still be approved, or a cancelled
// one restored, into a confirmed ticket for money that went back to the attendee. Refused.

export type PaidApprovalBlock = 'REFUNDED' | 'REFUND_IN_PROGRESS'

/** Why this registration cannot be approved / restored, or null when its payment stands (or none was taken). */
export function paidApprovalBlock(reg: { paymentStatus?: unknown }): PaidApprovalBlock | null {
  if (reg.paymentStatus === 'refunded')       return 'REFUNDED'
  if (reg.paymentStatus === 'refund_pending') return 'REFUND_IN_PROGRESS'
  return null
}

export const PAID_APPROVAL_MESSAGE: Record<PaidApprovalBlock, string> = {
  REFUNDED:           'This registration’s payment has been refunded, so it cannot be confirmed. Reject or cancel it instead.',
  REFUND_IN_PROGRESS: 'A refund for this registration is being processed, so it cannot be confirmed.',
}
