// M2-5 — ONE rule for what the attendee is told about refunds, shared by the registration LIST and the DETAIL page,
// so the two (and the payment summary vs the refund history) never contradict each other. Pure.
//
// Two authorities, never merged into a new calculation:
//   • the registration's counted refund total — M2-3 (lib/registrations/paymentDisplay.totalRefundedPaise);
//   • the attendee-visible refund records — M2-4 (lib/attendee/refundHistory).
// They are CROSS-CHECKED, never added together:
//   consistent  — the history's completed refunds sum to exactly the counted total (or there are no refunds at all);
//   legacy      — a counted total but no refund record (refunds recorded before records existed): the total stands;
//   unverified  — the refund records could not be read: the registration's own total is shown, unchecked;
//   mismatch    — the two disagree (e.g. a partial gateway refund this data model does not count yet), or a refund is
//                 UNDER REVIEW, or a completed refund has no readable amount: no total and no net is stated —
//                 "Refund total unavailable" — rather than either figure being guessed.
// The refund LINE is the M1-5 list wording (registrationPaymentView) for every state except mismatch, so the list and
// the detail say exactly the same thing.

import { registrationPaymentView } from '@/lib/attendee/registrationDisplay'
import type { AttendeeRefundEntry } from '@/lib/attendee/refundHistory'

export type RefundTotalsState = 'consistent' | 'legacy' | 'unverified' | 'mismatch'
export const REFUND_TOTAL_UNAVAILABLE = 'Refund total unavailable'

/** PURE — does the counted total agree with the refund records? */
export function refundTotalsState(refundedPaise: number, history: AttendeeRefundEntry[] | null): RefundTotalsState {
  if (history === null) return 'unverified'
  if (history.some(e => e.state === 'under_review')) return 'mismatch'
  const completed = history.filter(e => e.state === 'completed')
  if (completed.some(e => e.amountPaise === null)) return 'mismatch'
  const completedSum = completed.reduce((t, e) => t + (e.amountPaise as number), 0)
  if (completedSum === refundedPaise) return 'consistent'
  if (history.length === 0 && refundedPaise > 0) return 'legacy'
  return 'mismatch'
}

/** M2-6A · F3 — the refund records could not be read: the registration's own refund figures are NOT stated as fact. */
export const REFUND_DETAILS_UNAVAILABLE = 'Refund details unavailable'

/** M2-7 · #3 — the refund claim is still open, but its only attempts so far FAILED (none requested / processing / in review). */
export const REFUND_LINE_ATTEMPT_FAILED = 'Last refund attempt failed · request still open'

/**
 * PURE — M2-7 · #3: the registration is still `refund_pending` (the claim is OPEN — authoritative, unresolved) and the
 * refund records hold at least one FAILED attempt and nothing else still moving. Neither "completed" nor "failed" is
 * claimed for the overall refund — only that the last attempt failed and the request remains open.
 */
export function refundOpenAfterFailedAttempt(paymentStatus: unknown, history: AttendeeRefundEntry[] | null | undefined): boolean {
  if (paymentStatus !== 'refund_pending' || !Array.isArray(history)) return false
  if (history.some(e => e.state === 'requested' || e.state === 'processing' || e.state === 'under_review')) return false
  return history.some(e => e.state === 'failed')
}

/** PURE — the one refund line both views show (null = nothing refund-related to say). */
export function attendeeRefundLine(input: { paymentStatus: unknown; refundLabel: string | null; refundedPaise: number; totals: RefundTotalsState; history?: AttendeeRefundEntry[] | null }): string | null {
  if (input.totals === 'mismatch') return REFUND_TOTAL_UNAVAILABLE
  // M2-6A · F3 — unverified: before, the registration's own line (with its unchecked amount) was shown as if confirmed
  if (input.totals === 'unverified') return input.refundLabel !== null || input.refundedPaise > 0 ? REFUND_DETAILS_UNAVAILABLE : null
  // M2-7 · #3 — before, the list said nothing and the detail said only "Refund in progress" while the history showed a failure
  if (refundOpenAfterFailedAttempt(input.paymentStatus, input.history)) return REFUND_LINE_ATTEMPT_FAILED
  return registrationPaymentView({ amountPaid: 0, paymentStatus: typeof input.paymentStatus === 'string' ? input.paymentStatus : null, refundLabel: input.refundLabel, refundedPaise: input.refundedPaise }).refund
}

/**
 * M2-7 · #3 / #5 — the fixed, amount-free explanation shown under a refund line that needs one. Keyed ONLY by the
 * approved line text (so the browser never derives anything from money, and arbitrary server text never matches).
 */
export const REFUND_EXPLANATION: Readonly<Record<string, string>> = {
  [REFUND_TOTAL_UNAVAILABLE]:   'The refund amounts we have on record for this registration do not yet agree, or a refund is still being reviewed, so no total is shown until they are reconciled. Each refund we hold a record of is listed in the refund history.',
  [REFUND_DETAILS_UNAVAILABLE]: 'Refund records could not be loaded just now, so refund amounts are not shown. Please try again later.',
  [REFUND_LINE_ATTEMPT_FAILED]: 'The last refund attempt did not go through, so no money was returned by it. Your refund request is still open and has not been completed.',
}

/** PURE — the explanation for a received refund line, or null (unknown / no line ⇒ nothing extra is said). */
export function refundExplanation(line: unknown): string | null {
  return typeof line === 'string' && Object.prototype.hasOwnProperty.call(REFUND_EXPLANATION, line) ? REFUND_EXPLANATION[line] : null
}

/**
 * PURE — may the refunded total, its label and the original-minus-refunds net be stated? Only when the counted total is
 * trustworthy. M2-6A · F3: also the gate for what the APIs SEND — an untrusted figure is withheld (null), not just hidden.
 */
export const netIsStatable = (totals: RefundTotalsState): boolean => totals === 'consistent' || totals === 'legacy'
export const refundFiguresTrusted = netIsStatable
