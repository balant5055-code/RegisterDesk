// P2.3 · WS3 — REPORT-ONLY refund recovery: the PURE rules (no Admin SDK, no gateway).
//
// Which registration refund OPERATIONS (paymentIntents/{orderId}.refundOperations — P1-B, lib/refunds/refundOperations.ts)
// may never have received their final gateway result, and how the gateway's READ-ONLY evidence for one of them is
// classified. Everything here is EVIDENCE for a Super Admin's investigation:
//   • a matching gateway refund does NOT complete the refund locally — only the existing webhook confirmation
//     (refund.processed / refund.failed) or the existing P1-B Super Admin workflows change an operation;
//   • a failed, timed-out or possibly truncated read, a counter mismatch, or no match at all is INCONCLUSIVE —
//     "no refund exists" is never concluded here (that stays the explicit, Dashboard-verified P1-B conclusion,
//     concludeOperationWithGatewayEvidence).
//
// Matching uses the P1-B identifiers only (findOperation's rule): the operation's linked refund id, else the operation id
// the refund carries in its notes (`notes.refundOperationId`) — never an amount match.

import { isInFlight, REFUND_LIST_COUNT, UNRESOLVED_MIN_AGE_MS, OPERATION_ID_RE, type RefundOperation } from '@/lib/refunds/refundOperations'

/** An attempted, unlinked operation is looked up only after this (= UNRESOLVED_MIN_AGE_MS, 30 min) AND its lease expired. */
export const RECOVERY_ATTEMPT_MIN_AGE_MS = UNRESOLVED_MIN_AGE_MS
/** An initiated (refund id known) operation is looked up when still unconfirmed after this (= P2.1G REFUND_COUNT_GRACE_MS). */
export const RECOVERY_INITIATED_GRACE_MS = 24 * 3_600_000
/** At most this many operations are checked at the gateway per run. */
export const RECOVERY_MAX_CANDIDATES = 25
/** A per-operation claim: another run / check leaves the operation alone while this is live. */
export const RECOVERY_CHECK_LEASE_MS = 60_000
/** A Super Admin manual check of one operation may run again only after this (bounds the gateway calls). */
export const RECOVERY_MANUAL_MIN_INTERVAL_MS = 2 * 60_000
/** Evidence history kept on a check record. */
export const RECOVERY_HISTORY_CAP = 20
export const RECOVERY_COLLECTION = 'refundRecoveryChecks'

export type CandidateType = 'attempt_unlinked' | 'initiated_unconfirmed'
export const CANDIDATE_TYPE_LABEL: Record<CandidateType, string> = {
  attempt_unlinked: 'Gateway call attempted, no refund id recorded',
  initiated_unconfirmed: 'Refund accepted by the gateway, not confirmed after 24 h',
}

export type Eligibility =
  | { eligible: true; type: CandidateType; sinceMs: number }
  | { eligible: false; reason: 'not_in_flight' | 'never_sent' | 'already_counted'; eligibleAtMs: null }
  | { eligible: false; reason: 'lease_active' | 'too_recent'; eligibleAtMs: number }

/**
 * PURE — is this operation a recovery candidate NOW?
 *   attempt_unlinked       initiating, gatewayAttemptedAtMs set, no refund id, its lease expired, attempted ≥ 30 min ago
 *   initiated_unconfirmed  initiated with a refund id the payment does not count yet, ≥ 24 h since the attempt (or claim)
 * An initiating operation with no attempt marker never reached the gateway (nothing to look up); a terminal one is done.
 */
export function recoveryEligibility(op: RefundOperation, ctx: { countedRefundIds: ReadonlySet<string>; nowMs: number }): Eligibility {
  if (!isInFlight(op)) return { eligible: false, reason: 'not_in_flight', eligibleAtMs: null }
  if (op.refundId) {
    if (ctx.countedRefundIds.has(op.refundId)) return { eligible: false, reason: 'already_counted', eligibleAtMs: null }
    const since = op.gatewayAttemptedAtMs ?? op.createdAtMs
    const at = since + RECOVERY_INITIATED_GRACE_MS
    return ctx.nowMs < at ? { eligible: false, reason: 'too_recent', eligibleAtMs: at } : { eligible: true, type: 'initiated_unconfirmed', sinceMs: since }
  }
  const attempted = op.gatewayAttemptedAtMs ?? null
  if (attempted === null) return { eligible: false, reason: 'never_sent', eligibleAtMs: null }
  const at = Math.max(attempted + RECOVERY_ATTEMPT_MIN_AGE_MS, op.leaseUntilMs)
  if (ctx.nowMs < at) return { eligible: false, reason: op.leaseUntilMs > ctx.nowMs ? 'lease_active' : 'too_recent', eligibleAtMs: at }
  return { eligible: true, type: 'attempt_unlinked', sinceMs: attempted }
}

export const RECOVERY_CLASSES = ['match_found', 'no_match', 'gateway_read_failed', 'possibly_truncated', 'counter_mismatch', 'conflicting_match'] as const
export type RecoveryClass = (typeof RECOVERY_CLASSES)[number]
export const RECOVERY_CLASS_LABEL: Record<RecoveryClass, string> = {
  match_found: 'Matching refund found — awaiting normal confirmation',
  no_match: 'No match found — still unknown',
  gateway_read_failed: 'Gateway read failed — inconclusive',
  possibly_truncated: 'Response potentially truncated — inconclusive',
  counter_mismatch: 'Payment / refund counter mismatch — inconclusive',
  conflicting_match: 'More than one gateway refund could be this operation — inconclusive',
}
/** "Candidate not yet eligible — deferred" is a RUN outcome (nothing is looked up or recorded for it). */
export const DEFERRED_LABEL = 'Candidate not yet eligible — deferred'

/** A gateway read as the server performed it (raw payloads never leave the server — only the classified evidence). */
export type GatewayRead = { state: 'ok'; value: unknown } | { state: 'timeout' } | { state: 'failed' } | { state: 'skipped' }

export interface RecoveryEvidence {
  classification: RecoveryClass
  /** true ONLY for a single matching refund whose amount and the payment's counters agree — still not a local completion */
  conclusive: boolean
  detail: string
  matched: { refundId: string; amountPaise: number | null; gatewayStatus: string } | null
  listedCount: number | null
  possiblyTruncated: boolean
  listedLiveRefundsPaise: number | null
  listedProcessedPaise: number | null
  gatewayAmountRefundedPaise: number | null
  localCountedPaise: number
}

const safeInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)

/**
 * PURE — classify the gateway's evidence for ONE operation. Order: an unreadable list → the operation's matches (two
 * candidates → conflicting) → a FULL page (possibly truncated) → an unreadable payment → the counters (payment
 * amount_refunded = Σ live listed refunds; the matched refund's amount = the operation's; Σ refunds the payment counts
 * locally ≤ Σ refunds the gateway lists as processed) → match_found / no_match.
 */
export function classifyRecoveryEvidence(input: {
  op: { operationId: string; refundId: string | null; amountPaise: number }
  listing: GatewayRead; payment: GatewayRead
  localCountedPaise: number
  listingLimit?: number
}): RecoveryEvidence {
  const limit = input.listingLimit ?? REFUND_LIST_COUNT
  const out: RecoveryEvidence = {
    classification: 'no_match', conclusive: false, detail: '', matched: null, listedCount: null, possiblyTruncated: false,
    listedLiveRefundsPaise: null, listedProcessedPaise: null, gatewayAmountRefundedPaise: null, localCountedPaise: input.localCountedPaise,
  }
  const fin = (classification: RecoveryClass, detail: string, conclusive = false): RecoveryEvidence => ({ ...out, classification, detail, conclusive })
  if (input.listing.state !== 'ok') return fin('gateway_read_failed', input.listing.state === 'timeout' ? 'refund_list_timeout' : 'refund_list_unreadable')
  const items = (input.listing.value as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return fin('gateway_read_failed', 'refund_list_unreadable')
  out.listedCount = items.length
  let live = 0, processed = 0
  const matches: Array<{ refundId: string; amountPaise: number | null; gatewayStatus: string }> = []
  for (const raw of items as Array<Record<string, unknown>>) {
    const amount = safeInt(raw?.amount)
    if (amount === null || typeof raw?.id !== 'string') return fin('gateway_read_failed', 'refund_list_malformed')
    const status = typeof raw.status === 'string' ? raw.status.slice(0, 20) : 'unknown'
    if (status !== 'failed') live += amount
    if (status === 'processed') processed += amount
    const note = (raw.notes as { refundOperationId?: unknown } | undefined)?.refundOperationId
    const byId = !!input.op.refundId && raw.id === input.op.refundId
    const byNote = note === input.op.operationId
    if (byId || byNote) matches.push({ refundId: raw.id.slice(0, 60), amountPaise: amount, gatewayStatus: status })
  }
  out.listedLiveRefundsPaise = live; out.listedProcessedPaise = processed
  if (matches.length > 1) return fin('conflicting_match', 'several_refunds_name_this_operation')
  // a refund naming the operation that is NOT the refund the operation already links (findOperation never re-points)
  if (matches.length === 1 && input.op.refundId && matches[0].refundId !== input.op.refundId) { out.matched = matches[0]; return fin('conflicting_match', 'refund_names_operation_but_differs_from_linked_refund') }
  out.matched = matches[0] ?? null
  if (items.length >= limit) { out.possiblyTruncated = true; return fin('possibly_truncated', `full_page_of_${limit}`) }
  if (input.payment.state !== 'ok') return fin('gateway_read_failed', input.payment.state === 'timeout' ? 'payment_timeout' : input.payment.state === 'skipped' ? 'payment_not_read' : 'payment_unreadable')
  const counter = safeInt((input.payment.value as { amount_refunded?: unknown } | null)?.amount_refunded)
  if (counter === null) return fin('gateway_read_failed', 'payment_unreadable')
  out.gatewayAmountRefundedPaise = counter
  if (counter !== live) return fin('counter_mismatch', 'payment_amount_refunded_differs_from_listed_refunds')
  if (out.matched && out.matched.amountPaise !== input.op.amountPaise) return fin('counter_mismatch', 'matched_refund_amount_differs_from_operation')
  if (input.localCountedPaise > processed) return fin('counter_mismatch', 'local_confirmed_refunds_exceed_gateway_processed')
  return out.matched ? fin('match_found', `gateway_status_${out.matched.gatewayStatus}`, true) : fin('no_match', 'no_listed_refund_names_this_operation')
}

/** Where a check record is listed in the Exception Inbox. 'closed' = the operation is no longer in flight locally. */
export type RecoveryQueue = 'match' | 'inconclusive' | 'closed'
export const recoveryQueue = (c: RecoveryClass, stillInFlight: boolean): RecoveryQueue => (!stillInFlight ? 'closed' : c === 'match_found' ? 'match' : 'inconclusive')

const ORDER_ID_RE = /^[A-Za-z0-9_-]{1,120}$/
/** Deterministic record id: one record per refund operation (repeated runs update it, never duplicate it). */
export function recoveryCheckId(orderId: string, operationId: string): string | null {
  return ORDER_ID_RE.test(orderId) && OPERATION_ID_RE.test(operationId) ? `${orderId}:${operationId}` : null
}
export function splitRecoveryCheckId(id: string): { orderId: string; operationId: string } | null {
  const i = id.indexOf(':')
  if (i <= 0) return null
  const orderId = id.slice(0, i), operationId = id.slice(i + 1)
  return recoveryCheckId(orderId, operationId) === id ? { orderId, operationId } : null
}

// ─── run bounds: the EXISTING sweep conventions (kept identical — pinned by tests/unit/p23RefundRecovery.test.ts) ──────
// They are mirrored, not imported: their homes (lib/licensing/serviceOrderSweep.ts, lib/donations/refundService.ts) import
// settlement / wallet writers, which a report-only evidence path must not load.

/** = serviceOrderSweep LOOKUP_TIMEOUT_MS: one gateway read may take at most this long (then: inconclusive). */
export const RECOVERY_LOOKUP_TIMEOUT_MS = 8_000
/** = serviceOrderSweep MAX_CONSECUTIVE_LOOKUP_TIMEOUTS: after this many timeouts IN A ROW the run makes no more reads. */
export const RECOVERY_MAX_CONSECUTIVE_TIMEOUTS = 2
/** = serviceOrderSweep SWEEP_BUDGET_MS: a run's execution budget. */
export const RECOVERY_BUDGET_MS = 40_000
/** = donation attemptCheckBackoffMs: re-check delay after the n-th check — 2 min, 4, 8 … capped at 1 h. */
export function recoveryBackoffMs(checks: number): number {
  return Math.min(2 * 60_000 * 2 ** Math.max(0, checks - 1), 60 * 60_000)
}
