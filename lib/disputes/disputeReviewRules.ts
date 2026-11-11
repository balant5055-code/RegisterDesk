// P2.3 · WS4-A — dispute review acknowledgement: the PURE rules (no Admin SDK). The server module is
// lib/disputes/disputeReview.ts; the rules live here so they can be unit-tested and read by the UI.

// WS4-F (F1) — each confirmation's own resolvable-reason allowlist (server-only rules; this module is imported only by the
// server module lib/disputes/disputeReview.ts)
import { CONFIRM_PARTIAL_LOSS_ACTION, PARTIAL_RESOLVABLE_REASONS } from '@/lib/disputes/disputePartialLossRules'
import { CONFIRM_LOSS_ACTION, CONFIRM_RESOLVABLE_REASONS } from '@/lib/disputes/disputeLossResumeRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

/** Review reasons that record evidence only — nothing financial follows from them once the outcome is final. */
export const ACKNOWLEDGEABLE_REASONS: readonly string[] = ['closed_without_outcome']
export const ACK_REASON_MIN = 3
export const ACK_REASON_MAX = 500
export const ACK_HISTORY_CAP = 50
export const DISPUTE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
/** = clawbackService.clawbackId — the clawback a reversal of this row records (pinned by the WS4-A unit test). */
export const clawbackIdForRow = (ptxId: string) => `clawback_${ptxId}`

/**
 * PURE — why this dispute's review may NOT be acknowledged now (empty ⇒ it may). `ptx` is its settlement row as read now
 * (null when the record names none or it does not exist).
 */
export function acknowledgementBlockers(disputeId: string, d: Doc | null, ptx: Doc | null, partialRow?: Doc | null): string[] {
  if (!d) return ['not_found']
  const b: string[] = []
  if (d.unkeyed === true) b.push('unkeyed_record')
  if (d.reviewOpen !== true) b.push('not_in_review')
  if (d.status !== 'won' && d.status !== 'lost') b.push('outcome_not_final')
  if (d.holdActive === true) b.push('protection_active')
  if (ptx && Object.prototype.hasOwnProperty.call(rec(ptx.disputeHolds), disputeId)) b.push('hold_on_settlement_row')
  if (str(d.ptxId) && !ptx) b.push('settlement_row_unreadable')
  if (d.status === 'lost') {
    if (d.lossApplied !== true) b.push('loss_not_applied')
    // WS4-F (F1) — a PARTIAL loss leaves the row 'completed': proven by its own evidence instead (never by the full rule)
    else if (rec(d.loss).kind === 'partial') for (const x of partialLossAckBlockers(disputeId, d, ptx, partialRow)) b.push(x)
    else if (ptx && ptx.status !== 'disputed') b.push('ledger_not_reversed_by_this_dispute')
  }
  if (d.status === 'won' && d.lossApplied === true) b.push('contradictory_won_with_loss_applied')
  if (str(d.lossError)) b.push('loss_reversal_refused')
  const reasons = Array.isArray(d.reviewReasons) ? d.reviewReasons.map(String) : []
  const resolved = confirmationResolved(d)
  for (const r of reasons) if (!ACKNOWLEDGEABLE_REASONS.includes(r) && !resolved.includes(r)) b.push(`unresolved_reason:${r}`)
  return [...new Set(b)]
}

/**
 * PURE — WS4-F (F1): the review reasons a recorded Super Admin loss CONFIRMATION already resolved. They stay in reviewReasons
 * as history, so without this a review opened LATER (e.g. a CLOSED delivery) could never be acknowledged. Only the server's
 * own completion record counts, and only for its OWN kind of loss:
 *   confirm_partial_loss — reviewResolution.via AND adminConfirmation.action 'confirm_partial_loss', loss.kind 'partial';
 *   confirm_full_loss    — reviewResolution.via AND adminConfirmation.action 'confirm_full_loss', a NON-partial loss
 *                          (its settlement evidence — the row 'disputed' — is still required by acknowledgementBlockers).
 * Both need lossApplied true, and a reason counts only if it is in that action's own resolvable allowlist (a tampered
 * resolvedReasons can never release anything else). Anything else ⇒ none.
 */
export function confirmationResolved(d: Doc): string[] {
  const rr = rec(d.reviewResolution), ac = rec(d.adminConfirmation)
  if (d.lossApplied !== true || rr.via !== ac.action) return []
  const partial = rec(d.loss).kind === 'partial'
  const allow = rr.via === CONFIRM_PARTIAL_LOSS_ACTION && partial ? PARTIAL_RESOLVABLE_REASONS
    : rr.via === CONFIRM_LOSS_ACTION && !partial ? CONFIRM_RESOLVABLE_REASONS
      : null
  if (!allow || !Array.isArray(rr.resolvedReasons)) return []
  return rr.resolvedReasons.filter((x): x is string => typeof x === 'string' && allow.includes(x))
}
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)

/**
 * PURE — WS4-F (F1): is a lost dispute's applied PARTIAL loss proven by the settlement evidence? (empty ⇒ it is)
 *   • the settlement row is readable, still 'completed' (a partial loss never flips it; 'disputed' is a partial/full conflict);
 *   • its disputePartialLoss.disputeIds names THIS dispute and no other (C7: one per row — another id is ambiguous);
 *   • the dispute's summary states a positive organizer share (loss.partial.reversalNetPaise, or reversedNetPaise of a
 *     reconstructed summary) equal to the row's cumulative disputePartialLoss.reversedNetPaise;
 *   • its own negative row (ptx_{reg}_dsppartial_{disputeId}) exists, names this dispute and the row, and carries −share.
 * `partialRow` undefined = not read ⇒ unverified (never assumed).
 */
export function partialLossAckBlockers(disputeId: string, d: Doc, ptx: Doc | null, partialRow: Doc | null | undefined): string[] {
  if (!ptx) return ['partial_loss_unverified']
  const b: string[] = []
  const dp = rec(ptx.disputePartialLoss)
  const ids = Array.isArray(dp.disputeIds) ? dp.disputeIds : []
  if (!ids.includes(disputeId)) b.push('partial_loss_not_on_row')
  else if (ids.length !== 1) b.push('partial_loss_ambiguous')
  if (ptx.status !== 'completed') b.push('partial_loss_row_state_conflict')
  const loss = rec(d.loss)
  const share = posInt(rec(loss.partial).reversalNetPaise) ?? posInt(loss.reversedNetPaise)
  if (share === null) b.push('partial_loss_summary_invalid')
  else if (dp.reversedNetPaise !== share) b.push('partial_loss_summary_mismatch')
  if (partialRow === undefined) b.push('partial_loss_unverified')
  else if (partialRow === null) b.push('partial_loss_row_missing')
  else if (share !== null && (partialRow.netSettlementPaise !== -share || partialRow.disputeId !== disputeId || partialRow.parentTransactionId !== str(d.ptxId))) b.push('partial_loss_summary_mismatch')
  return [...new Set(b)]
}

export const BLOCKER_LABEL: Record<string, string> = {
  partial_loss_unverified: 'The partial loss could not be verified against its settlement records.',
  partial_loss_not_on_row: 'The settlement row records no partial loss for this dispute.',
  partial_loss_ambiguous: 'The settlement row records partial losses for more than one dispute.',
  partial_loss_row_state_conflict: 'The settlement row is no longer completed — a partial and a full reversal conflict.',
  partial_loss_summary_invalid: 'The dispute’s partial-loss summary is missing or invalid.',
  partial_loss_summary_mismatch: 'The dispute’s partial-loss summary disagrees with the settlement row or its partial-loss ledger row.',
  partial_loss_row_missing: 'The partial loss’s own ledger row does not exist.',
  not_found: 'No such dispute.',
  unkeyed_record: 'The gateway payload could not be keyed to a dispute — its financial state is unknown.',
  not_in_review: 'The dispute is not in review.',
  outcome_not_final: 'The outcome is not final (still open or in review).',
  protection_active: 'A hold or reservation is still active for this dispute.',
  hold_on_settlement_row: 'The settlement row still carries this dispute’s hold.',
  settlement_row_unreadable: 'The settlement row named by the dispute could not be read.',
  loss_not_applied: 'The loss is pending or was not applied.',
  ledger_not_reversed_by_this_dispute: 'The settlement row was not reversed by this dispute.',
  contradictory_won_with_loss_applied: 'Won, but a loss was applied — contradictory.',
  loss_reversal_refused: 'The loss reversal was refused.',
}
export const blockerLabel = (b: string) => BLOCKER_LABEL[b] ?? (b.startsWith('unresolved_reason:') ? `Unresolved review reason: ${b.slice('unresolved_reason:'.length)}` : b)

/** PURE — input validation (reason 3–500 characters, trimmed; requestId 8–80 [A-Za-z0-9_-]). */
export function parseAcknowledgeInput(i: { disputeId: unknown; reason: unknown; requestId: unknown }): { ok: true; disputeId: string; reason: string; requestId: string } | { ok: false; field: string; error: string } {
  if (typeof i.disputeId !== 'string' || !DISPUTE_ID_RE.test(i.disputeId)) return { ok: false, field: 'disputeId', error: 'The dispute id is not valid.' }
  const reason = typeof i.reason === 'string' ? i.reason.trim() : ''
  if (reason.length < ACK_REASON_MIN || reason.length > ACK_REASON_MAX) return { ok: false, field: 'reason', error: `A reason of ${ACK_REASON_MIN}–${ACK_REASON_MAX} characters is required.` }
  if (typeof i.requestId !== 'string' || !REQUEST_ID_RE.test(i.requestId)) return { ok: false, field: 'requestId', error: 'requestId must be 8–80 letters, digits, _ or -.' }
  return { ok: true, disputeId: i.disputeId, reason, requestId: i.requestId }
}

