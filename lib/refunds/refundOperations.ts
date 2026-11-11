// P1-B · registration GATEWAY refund OPERATIONS — the authoritative in-flight ledger of refunds RegisterDesk itself
// initiates through the protected route (app/api/organizer/registrations/[registrationId]/refund). PURE — no Admin SDK.
//
// Stored on the payment's own intent (paymentIntents/{orderId}.refundOperations.{operationId}) — the trusted server
// record of the charge, already the document every refund transaction serializes on (accumulatePaymentRefund,
// recordRefundFailure). One map entry per refund operation (a payment carries a handful at most, so the read is
// bounded by construction):
//
//   claimed/initiating → the amount is RESERVED (counts against what is left) and the gateway call may be running
//   initiated          → the gateway accepted the refund (refundId known); still reserved until the gateway confirms
//   processed          → confirmed (refund.processed / a processed answer) — now counted in gatewayRefundsPaise
//   failed             → no money left (gateway refused / refund.failed) — no longer reserved
//
// What is still refundable is NEVER taken from a client:
//   remaining = charged − Σ gatewayRefundsPaise (counted, confirmed) − manual refunds − Σ in-flight operations
// An operation that is processed is counted by its refund id in gatewayRefundsPaise and no longer in flight (both are
// written in the same transaction), so nothing is counted twice.
//
// WS4-F (F2) — the gross a DISPUTE already took back from the charge is not refundable again:
//   remaining = charged − counted − manual − in-flight − disputeRecovered
//   disputeRecovered (disputeRecoveredGross, from the settlement row read in the SAME transaction):
//     • a FULL dispute loss (the row reversed in place as 'disputed'): the whole charge left was charged back ⇒ the charge
//       (remaining clamps to 0 — nothing is refundable);
//     • a recorded dispute PARTIAL loss: disputePartialLoss.lostGrossPaise (never in gatewayRefundsPaise / manual refunds,
//       so it is counted once).
// It never changes refundedPaise (the attendee refunds themselves) and never touches the organizer net.

import { disputePartialLostGross } from '@/lib/finance/ledgerReversal'

/** PURE — WS4-F: the gross a dispute already recovered from this payment, from its ORIGINAL settlement row (0 when none). */
export function disputeRecoveredGross(row: unknown, chargedPaise: unknown): number {
  const r = (row && typeof row === 'object' ? row : {}) as { status?: unknown; parentTransactionId?: unknown; disputePartialLoss?: unknown }
  if (r.status === 'disputed' && !(typeof r.parentTransactionId === 'string' && r.parentTransactionId)) return int(chargedPaise)
  return disputePartialLostGross(r.disputePartialLoss)
}

// ─── WS4-G — PENDING partial chargebacks: a gross RESERVATION from verified LOST evidence (never an organizer debit) ─────
// paymentIntents/{orderId}.disputeChargebacks.{disputeId}, written ONLY by the signature-verified webhook's own transaction
// (lib/disputes/paymentDisputes.ts — it reads and writes the intent, as every refund transaction does, so they serialize):
//   { state: 'pending',   amountPaise }  — validated partial LOST evidence (WS4-C C1): its gross is not refundable
//   { state: 'ambiguous', reason }       — verified LOST evidence whose amount / outcome cannot be trusted: NO refund of
//                                          this payment until it is resolved (fail closed; an amount is never guessed)
//   { state: 'full_pending', amountPaise } — WS4-H (H3): a verified FULL-amount LOST not yet applied: nothing is refundable
//   { state: 'resolved', … }             — WS4-H (H1): a Super Admin resolution (evidence, reason, audit) — holds nothing back
// The Super Admin partial-loss confirmation deletes its own entry in the transaction that records the CONFIRMED gross on the
// settlement row; a pending entry whose dispute the row already records is never counted (pending ⟂ confirmed).

export { DISPUTE_CHARGEBACKS_FIELD } from '@/lib/disputes/disputeChargebackReservation'

export interface DisputeChargebackGross {
  /** confirmed: disputeRecoveredGross of the settlement row (partial lost gross; the whole charge after a full loss) */
  confirmedPaise: number
  /** validated pending partial LOST gross, excluding any dispute the row already records as confirmed */
  pendingPaise: number
  /** an ambiguous or malformed entry exists: no refund of this payment may proceed */
  blocked: boolean
  /** WS4-H (H3) — a verified full-amount LOST awaits application: nothing is refundable (its amount is in pendingPaise) */
  fullPending: boolean
  pendingIds: string[]
  blockingIds: string[]
  fullPendingIds: string[]
}

/**
 * PURE — WS4-G: the ONE definition of the gross a dispute holds back from refunds, from the settlement row (confirmed) and the
 * intent's disputeChargebacks (pending / ambiguous). `excludeDisputeId` leaves out ONE dispute's own entry (its own
 * confirmation judges its own amount separately). Malformed entries fail closed (blocked).
 */
export function disputeChargebackGross(input: { row: unknown; chargedPaise: unknown; entries: unknown; excludeDisputeId?: string }): DisputeChargebackGross {
  const confirmedPaise = disputeRecoveredGross(input.row, input.chargedPaise)
  const r = (input.row && typeof input.row === 'object' ? input.row : {}) as { disputePartialLoss?: { disputeIds?: unknown } }
  const confirmedIds = Array.isArray(r.disputePartialLoss?.disputeIds) ? r.disputePartialLoss!.disputeIds as unknown[] : []
  const out: DisputeChargebackGross = { confirmedPaise, pendingPaise: 0, blocked: false, fullPending: false, pendingIds: [], blockingIds: [], fullPendingIds: [] }
  const entries = input.entries
  if (entries === undefined || entries === null) return out
  if (typeof entries !== 'object' || Array.isArray(entries)) return { ...out, blocked: true, blockingIds: ['(malformed)'] }
  // WS4-H — a CONFIRMED full loss (the row reversed in place) already holds the whole charge: no pending entry adds to it
  const fullConfirmed = (input.row as { status?: unknown } | null)?.status === 'disputed' && confirmedPaise > 0
  for (const [id, raw] of Object.entries(entries as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y))) {
    if (id === input.excludeDisputeId) continue
    const e = (raw && typeof raw === 'object' ? raw : {}) as { state?: unknown; amountPaise?: unknown }
    if (e.state === 'resolved') continue                                      // H1 — a Super Admin resolution holds nothing back
    if ((e.state === 'pending' || e.state === 'full_pending') && int(e.amountPaise) > 0) {
      if (fullConfirmed || confirmedIds.includes(id)) continue                // already confirmed: counted once, on the row
      out.pendingPaise += int(e.amountPaise); out.pendingIds.push(id)
      if (e.state === 'full_pending') { out.fullPending = true; out.fullPendingIds.push(id) }
    } else { out.blocked = true; out.blockingIds.push(id) }                  // ambiguous, or unreadable: fail closed
  }
  return out
}

export type RefundOperationStatus = 'initiating' | 'initiated' | 'processed' | 'failed'
export type RefundOperationKind = 'partial' | 'final'

export interface RefundOperation {
  operationId: string
  kind: RefundOperationKind
  amountPaise: number
  status: RefundOperationStatus
  refundId: string | null
  by: string
  createdAtMs: number
  /** while 'initiating': another attempt may resume only after this (a concurrent duplicate is refused) */
  leaseUntilMs: number
  failureReason?: string | null
  /**
   * P1-B review — set (durably, BEFORE the gateway is called) when a refund call may have reached the gateway. From
   * then on the operation is never sent again: only gateway EVIDENCE of its own refund (its operation id in the
   * refund notes, a refund.created / processed / failed event) can link it, and only an explicit Super Admin
   * conclusion on strong evidence can release it. Absent ⇒ no call was ever made, so a resume may create.
   */
  gatewayAttemptedAtMs?: number | null
}

/** How long an 'initiating' operation is protected from a concurrent resume (a gateway call takes seconds). */
export const OPERATION_LEASE_MS = 2 * 60 * 1000
export const OPERATION_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
/** A Super Admin may conclude that an attempted operation created NO gateway refund only after this long. */
export const UNRESOLVED_MIN_AGE_MS = 30 * 60 * 1000
/**
 * P1 final review — Razorpay's "fetch refunds of a payment" returns only the LAST 10 refunds by default; `count` raises
 * it to at most 100 (docs: razorpay.com/docs/api/refunds/fetch-multiple-refund-payment). Every lookup asks for the
 * maximum, and a page that comes back FULL may be truncated — treated as inconclusive, never as complete.
 */
export const REFUND_LIST_COUNT = 100

export type NoRefundEvidence =
  | { ok: true; listedLiveRefundsPaise: number; paymentAmountRefundedPaise: number; dashboardVerifiedBy?: string }
  | { ok: false; why: string }

/**
 * PURE — the gateway checks that must ALL pass before a Super Admin may conclude that the operation created NO refund.
 * NECESSARY, NOT SUFFICIENT: Razorpay offers no lookup by receipt / notes, and its documentation does NOT state whether
 * a payment's amount_refunded includes refunds still pending, when it is updated, or how quickly the refund list
 * reflects a new refund (razorpay.com/docs/api/payments/entity — "The amount refunded"; the refunds list documents
 * no ordering or consistency guarantee). So agreement between the two reads can REFUTE "no refund" (a disagreement,
 * a refund naming the operation, a truncated or unreadable read) but cannot PROVE it — the conclusion additionally
 * requires the Super Admin's explicit Dashboard verification (concludeUnresolvedOperation), and is never automatic.
 */
export function evaluateNoRefundEvidence(input: {
  operationId: string; attemptedAtMs: number | null; nowMs: number
  listing: unknown; payment: unknown
  /** the page size the list was requested with (a full page may be truncated) */
  listingLimit?: number
}): NoRefundEvidence {
  if (input.attemptedAtMs !== null && input.nowMs - input.attemptedAtMs < UNRESOLVED_MIN_AGE_MS) return { ok: false, why: 'attempt_too_recent' }
  const items = (input.listing as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return { ok: false, why: 'listing_unreadable' }
  if (items.length >= (input.listingLimit ?? REFUND_LIST_COUNT)) return { ok: false, why: 'listing_possibly_truncated' }
  let live = 0
  for (const r of items as Array<Record<string, unknown>>) {
    const note = (r?.notes as { refundOperationId?: unknown } | undefined)?.refundOperationId
    if (note === input.operationId) return { ok: false, why: 'refund_found_for_operation' }
    if (typeof r?.amount !== 'number' || !Number.isSafeInteger(r.amount) || r.amount < 0) return { ok: false, why: 'listing_unreadable' }
    if (r.status !== 'failed') live += r.amount
  }
  const counter = (input.payment as { amount_refunded?: unknown } | null)?.amount_refunded
  if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter < 0) return { ok: false, why: 'payment_unreadable' }
  if (counter !== live) return { ok: false, why: 'listing_disagrees_with_payment' }
  return { ok: true, listedLiveRefundsPaise: live, paymentAmountRefundedPaise: counter }
}

const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)

export function readOperations(raw: unknown): RefundOperation[] {
  if (!raw || typeof raw !== 'object') return []
  return Object.entries(raw as Record<string, unknown>).flatMap(([id, v]) => {
    if (!v || typeof v !== 'object') return []
    const o = v as Record<string, unknown>
    const status = o.status
    if (status !== 'initiating' && status !== 'initiated' && status !== 'processed' && status !== 'failed') return []
    return [{
      operationId: id, kind: o.kind === 'final' ? 'final' : 'partial', amountPaise: int(o.amountPaise), status,
      refundId: typeof o.refundId === 'string' && o.refundId ? o.refundId : null, by: String(o.by ?? ''),
      createdAtMs: typeof o.createdAtMs === 'number' ? o.createdAtMs : 0, leaseUntilMs: typeof o.leaseUntilMs === 'number' ? o.leaseUntilMs : 0,
      failureReason: typeof o.failureReason === 'string' ? o.failureReason : null,
      gatewayAttemptedAtMs: typeof o.gatewayAttemptedAtMs === 'number' ? o.gatewayAttemptedAtMs : null,
    } satisfies RefundOperation]
  })
}

export const isInFlight = (o: RefundOperation) => o.status === 'initiating' || o.status === 'initiated'

export function sumCounted(gatewayRefundsPaise: unknown): number {
  return Object.values((gatewayRefundsPaise ?? {}) as Record<string, unknown>).reduce<number>((t, v) => t + int(v), 0)
}

export interface RefundBalance {
  chargedPaise: number
  /** confirmed gateway refunds (counted) + completed manual refunds */
  refundedPaise: number
  inFlightPaise: number
  /** WS4-F — the gross a dispute already took back (disputeRecoveredGross); 0 when none or not supplied */
  disputeRecoveredPaise: number
  /** WS4-G — validated PENDING partial chargebacks (disputeChargebackGross.pendingPaise); 0 when none or not supplied */
  disputePendingPaise: number
  /** WS4-G — ambiguous / malformed verified LOST evidence: no refund may proceed (remaining is reported as 0) */
  disputeBlocked: boolean
  /** WS4-H (H3) — a verified full-amount LOST awaits application: nothing is refundable (remaining is reported as 0) */
  disputeFullPending: boolean
  remainingPaise: number
}

/** PURE — the authoritative balance of one payment. An in-flight operation whose refund is already counted is not reserved twice.
 *  WS4-F — `disputeRecoveredPaise` (disputeRecoveredGross of the settlement row) is subtracted too; omitted ⇒ 0 (unchanged). */
export function refundBalance(input: { chargedPaise: unknown; gatewayRefundsPaise: unknown; manualRefundedPaise: unknown; operations: unknown; disputeRecoveredPaise?: unknown; disputePendingPaise?: unknown; disputeBlocked?: unknown; disputeFullPending?: unknown }): RefundBalance {
  const charged = int(input.chargedPaise)
  const countedMap = (input.gatewayRefundsPaise ?? {}) as Record<string, unknown>
  const refunded = sumCounted(countedMap) + int(input.manualRefundedPaise)
  const inFlight = readOperations(input.operations)
    .filter(o => isInFlight(o) && !(o.refundId && Object.prototype.hasOwnProperty.call(countedMap, o.refundId)))
    .reduce((t, o) => t + o.amountPaise, 0)
  const recovered = int(input.disputeRecoveredPaise), pending = int(input.disputePendingPaise), blocked = input.disputeBlocked === true, fullPending = input.disputeFullPending === true
  return {
    chargedPaise: charged, refundedPaise: refunded, inFlightPaise: inFlight, disputeRecoveredPaise: recovered, disputePendingPaise: pending, disputeBlocked: blocked, disputeFullPending: fullPending,
    remainingPaise: blocked || fullPending ? 0 : Math.max(0, charged - refunded - inFlight - recovered - pending),
  }
}

export type PlanRefundResult =
  | { ok: true; kind: RefundOperationKind; amountPaise: number }
  | { ok: false; status: number; code: string; error: string }

/**
 * PURE — validate a requested refund against the authoritative balance.
 *   • amount absent ⇒ the LEGACY full refund: the whole charge, only when nothing was refunded or is in flight
 *     (an earlier caller never asked for less — it is never silently turned into "whatever is left");
 *   • a positive integer of paise, never above what is left;
 *   • the amount that completes the charge is the FINAL refund (the registration's full-refund path); it may not run
 *     while another refund of the payment is in flight (its completion must be the one that finishes the charge).
 */
export function planRefund(balance: RefundBalance, requested: unknown): PlanRefundResult {
  const fail = (status: number, code: string, error: string) => ({ ok: false as const, status, code, error })
  if (balance.chargedPaise <= 0) return fail(422, 'CHARGE_UNKNOWN', 'The original charge of this payment is unknown — no refund was issued.')
  // WS4-G — verified LOST evidence of this payment cannot be trusted (amounts disagree / changed / contradict an outcome): fail closed
  if (balance.disputeBlocked) return fail(409, 'DISPUTE_CHARGEBACK_UNDER_REVIEW', 'A chargeback on this payment is under review and its amount is not established — no refund can be issued until it is resolved.')
  // WS4-H (H3) — a verified full-amount chargeback awaits application: the whole remaining charge is reserved
  if (balance.disputeFullPending) return fail(409, 'FULL_CHARGEBACK_PENDING', 'A full chargeback of this payment is awaiting resolution — nothing is refundable until it is resolved.')
  let amount: number
  if (requested === undefined || requested === null) {
    // (WS4-F — after a dispute took part of the charge back, the whole charge is no longer refundable: state the amount)
    if (balance.refundedPaise > 0 || balance.inFlightPaise > 0 || balance.disputeRecoveredPaise > 0 || balance.disputePendingPaise > 0) {
      return fail(409, 'AMOUNT_REQUIRED', 'Part of this payment was already refunded or is being refunded. State the amount to refund.')
    }
    amount = balance.chargedPaise
  } else {
    if (typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested <= 0) return fail(400, 'INVALID_AMOUNT', 'The refund amount must be a positive whole number of paise.')
    amount = requested
  }
  if (balance.remainingPaise <= 0) return fail(409, 'NOTHING_LEFT_TO_REFUND', 'Nothing is left to refund on this payment.')
  if (amount > balance.remainingPaise) return fail(422, 'AMOUNT_EXCEEDS_REFUNDABLE', 'The amount is more than what is left to refund on this payment.')
  const final = amount === balance.remainingPaise && balance.refundedPaise + amount === balance.chargedPaise
  // WS4-F — with a dispute recovery, refunding what is left never completes the charge by refunds alone: it is a PARTIAL
  // refund (the organizer's share is then the exact remainder through the shared cap). Only an in-flight refund makes the
  // remainder wait (unchanged: without a dispute recovery, amount = remaining and not final ⇔ something is in flight).
  if (amount === balance.remainingPaise && !final && balance.inFlightPaise > 0) {
    // what is left is reserved by an in-flight refund: completing the charge must wait for it
    return fail(409, 'REFUND_IN_PROGRESS', 'Another refund of this payment is still in progress. Try again once it completes.')
  }
  return { ok: true, kind: final ? 'final' : 'partial', amountPaise: amount }
}

/** PURE — the operation a gateway refund belongs to: by its refund id, else by the operation id it carried in its notes. */
export function findOperation(operations: unknown, refundId: string, noteOperationId?: string | null): RefundOperation | null {
  const ops = readOperations(operations)
  return ops.find(o => o.refundId === refundId)
    ?? (noteOperationId ? ops.find(o => o.operationId === noteOperationId && (!o.refundId || o.refundId === refundId)) ?? null : null)
}

/**
 * PURE — F-09 platform-fee share of a partial refund, tracked SEPARATELY from the organizer's net (informational: it is
 * not a wallet entry and changes no GMV / platform revenue figure). Same proportional rule as the net, capped at the
 * fee, and the refund that completes the charge takes exactly what is left.
 */
export function planFeeShare(input: { chargedPaise: number; feePaise: number; alreadyRefundedGrossPaise: number; refundGrossPaise: number; alreadyReversedFeePaise: number }): number {
  const { chargedPaise: c, feePaise: f, alreadyRefundedGrossPaise: g0, refundGrossPaise: g, alreadyReversedFeePaise: r0 } = input
  if (c <= 0 || f <= 0 || g <= 0) return 0
  const left = Math.max(0, f - r0)
  if (g0 + g >= c) return left
  return Math.min(left, Math.round((f * g) / c))
}
