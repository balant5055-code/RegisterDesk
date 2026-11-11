// P2.3 · WS4-B step 3 — `resume_pending_loss`: the PURE rules (no Admin SDK; node:crypto for the request fingerprint).
// The server module is lib/disputes/disputeLossResume.ts; the route is app/api/admin/disputes/[disputeId]/loss.
//
// The action resumes a VERIFIED full loss whose reversal never committed (lost, lossApplied false, the settlement row still
// 'completed' — e.g. Razorpay stopped retrying after a transient failure). It moves money ONLY through the existing
// applyDisputeLoss, and only after every condition below is proven against freshly read records. Eligibility is NOT broader
// than the webhook's own full-loss rule: fullLossBlockers is re-evaluated as is, on the RECORDED signed LOST amount.
//
// Gateway evidence: events.payment_dispute_lost on the dispute is written ONLY by the signature-verified webhook (the first
// LOST it processed); it must exist, state 'lost', carry a valid amount equal to the dispute's recorded amount and to the
// charge left now. LOST delivery records (WS4-D2+, when present) must all state that same amount. Nothing the client sends
// (ptxId, organizer, payment, amounts) is trusted — only the expected reversed net, which must EQUAL the server's figure.

import { createHash } from 'node:crypto'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { fullLossBlockers } from '@/lib/disputes/disputeLossEligibility'
import { reversedNetOf } from '@/lib/disputes/disputeLossSummary'
import { disputePartialLostGross } from '@/lib/finance/ledgerReversal'
import { refundBalance, disputeChargebackGross, DISPUTE_CHARGEBACKS_FIELD } from '@/lib/refunds/refundOperations'
import {
  CONFIRM_PARTIAL_LOSS_ACTION, PARTIAL_RESOLVABLE_REASONS, PARTIAL_BLOCKER_LABEL, planPartialLoss, partialLossEvidence, partialLossDisputeIds, rowHasPartialLoss,
  type PartialLossPlan,
} from '@/lib/disputes/disputePartialLossRules'
export { CONFIRM_PARTIAL_LOSS_ACTION }

export const RESUME_LOSS_ACTION = 'resume_pending_loss' as const
/** P2.3 · WS4-B step 4 — S5: a clean signed LOST recorded while the dispute was already in review; the Super Admin confirms it */
export const CONFIRM_LOSS_ACTION = 'confirm_full_loss' as const
/** WS4-C — 'partial': the Super Admin confirms a recorded PARTIAL loss (the same fenced pipeline, its own ledger transaction) */
export type LossActionMode = 'resume' | 'confirm' | 'partial'
/** D1 (strict) — the ONLY review reasons a confirmation may resolve; every other reason keeps blocking */
export const CONFIRM_RESOLVABLE_REASONS: readonly string[] = ['lost_while_in_review', 'closed_without_outcome']
/** the S5 signature: the LOST was recorded while the dispute was in review */
export const CONFIRM_REQUIRED_REASON = 'lost_while_in_review'
export const lossActionMode = (r: { action?: string }): LossActionMode => (r.action === CONFIRM_LOSS_ACTION ? 'confirm' : r.action === CONFIRM_PARTIAL_LOSS_ACTION ? 'partial' : 'resume')
/** a different request's authorization older than this may be taken over (a crashed request must not block forever) */
export const RESUME_LOCK_MS = 15 * 60_000
/** review reasons that record evidence only; every other reason blocks the resume */
export const RESUME_EVIDENCE_ONLY_REASONS: readonly string[] = ['closed_without_outcome']
const DISPUTE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
const PTX_ID_RE = /^ptx_[A-Za-z0-9_-]{1,150}$/
const ALLOWED_FIELDS = new Set(['action', 'reason', 'requestId', 'dashboardVerified', 'expectedReversalNetPaise', 'evidenceUrl'])
const EVIDENCE_URL_MAX = 500

type Doc = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const posInt = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)
const sumMap = (m: unknown): number => Object.values(rec(m)).reduce<number>((t, v) => t + posInt(v), 0)

/** `action` is present only on a confirm_full_loss / confirm_partial_loss request (a resume request is exactly what it was before step 4) */
export interface ResumeRequest { disputeId: string; reason: string; requestId: string; dashboardVerified: true; expectedReversalNetPaise: number; evidenceUrl: string | null; action?: typeof CONFIRM_LOSS_ACTION | typeof CONFIRM_PARTIAL_LOSS_ACTION }
export type ResumeInput = { ok: true; req: ResumeRequest } | { ok: false; field: string; code: string; error: string }

/** PURE — validate the request; every unexpected field (ptxId, organizer, payment, amounts, bucket…) is refused.
 *  `action` selects resume_pending_loss (default, unchanged), confirm_full_loss or confirm_partial_loss (the same fields and rules). */
export function parseResumeInput(disputeId: unknown, body: unknown, action: typeof RESUME_LOSS_ACTION | typeof CONFIRM_LOSS_ACTION | typeof CONFIRM_PARTIAL_LOSS_ACTION = RESUME_LOSS_ACTION): ResumeInput {
  const fail = (field: string, code: string, error: string): ResumeInput => ({ ok: false, field, code, error })
  if (typeof disputeId !== 'string' || !DISPUTE_ID_RE.test(disputeId)) return fail('disputeId', 'INVALID_INPUT', 'The dispute id is not valid.')
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('body', 'INVALID_INPUT', 'The body must be a JSON object.')
  const b = body as Doc
  const extra = Object.keys(b).filter(k => !ALLOWED_FIELDS.has(k))
  if (extra.length) return fail(extra[0], 'UNEXPECTED_FIELD', `Unexpected field "${extra[0]}" — the settlement row, organizer, payment and amounts are read from RegisterDesk's records, never from the request.`)
  if (b.action !== action) return fail('action', 'INVALID_ACTION', `action must be ${action}.`)
  const r = parseFinancialReason(b.reason)
  if (!r.ok) return fail('reason', r.code, r.error)
  if (typeof b.requestId !== 'string' || !REQUEST_ID_RE.test(b.requestId)) return fail('requestId', 'INVALID_INPUT', 'requestId must be 8–80 letters, digits, _ or -.')
  if (b.dashboardVerified !== true) return fail('dashboardVerified', 'DASHBOARD_VERIFICATION_REQUIRED', 'Check the dispute in the Razorpay Dashboard first and confirm it shows this loss.')
  const exp = b.expectedReversalNetPaise
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= 0) return fail('expectedReversalNetPaise', 'INVALID_INPUT', 'expectedReversalNetPaise must be a positive whole number of paise.')
  let evidenceUrl: string | null = null
  if (b.evidenceUrl !== undefined && b.evidenceUrl !== null) {
    if (typeof b.evidenceUrl !== 'string' || b.evidenceUrl.length > EVIDENCE_URL_MAX) return fail('evidenceUrl', 'INVALID_INPUT', `evidenceUrl must be an https link of at most ${EVIDENCE_URL_MAX} characters.`)
    let u: URL
    try { u = new URL(b.evidenceUrl) } catch { return fail('evidenceUrl', 'INVALID_INPUT', 'evidenceUrl is not a valid URL.') }
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return fail('evidenceUrl', 'INVALID_INPUT', 'evidenceUrl must be an https link.')
    evidenceUrl = u.toString()
  }
  return { ok: true, req: { disputeId, reason: r.reason, requestId: b.requestId, dashboardVerified: true, expectedReversalNetPaise: exp, evidenceUrl, ...(action === CONFIRM_LOSS_ACTION || action === CONFIRM_PARTIAL_LOSS_ACTION ? { action } : {}) } }
}

/** PURE — the request's identity fingerprint: a reused requestId must carry exactly this (else REQUEST_ID_REUSED). The action is
 *  its first element: a resume request's fingerprint is byte-identical to before step 4; a confirm / partial request's always differs. */
export function resumeRequestFingerprint(r: ResumeRequest): string {
  const action = r.action === CONFIRM_LOSS_ACTION || r.action === CONFIRM_PARTIAL_LOSS_ACTION ? r.action : RESUME_LOSS_ACTION
  return createHash('sha256').update(JSON.stringify([action, r.disputeId, r.reason, r.expectedReversalNetPaise, r.evidenceUrl, r.dashboardVerified])).digest('hex')
}

export const recordedResumePtxId = (d: Doc | null): string | null => { const p = str(d?.ptxId); return p && PTX_ID_RE.test(p) ? p : null }

export interface ResumeCanonical {
  lostAmountPaise: number | null; chargedPaise: number; remainingChargePaise: number; reversedNetPaise: number | null; partial?: PartialLossPlan | null
  /** WS4-G (partial mode) — ambiguous / malformed verified LOST evidence on the payment (any dispute): the confirmation is refused */
  chargebackBlocked?: boolean
  /** WS4-G (partial mode) — this dispute's own PENDING reservation amount (null when none) */
  ownReservedPaise?: number | null
}

/** PURE — the canonical figures from the records (the webhook's own charge / remaining-charge arithmetic; D3's reversed net).
 *  WS4-C: the charge left also excludes the gross dispute partial losses took (row.disputePartialLoss.lostGrossPaise — 0 on
 *  every row without one, so unchanged there); in mode 'partial' the reversed net is the PARTIAL plan's share (one cap). */
export function resumeCanonical(dispute: Doc, intent: Doc | null, row: Doc | null, mode?: LossActionMode, disputeId?: string): ResumeCanonical {
  const lost = rec(rec(dispute.events).payment_dispute_lost)
  const chargedPaise = posInt(intent?.amount)
  const refunded = sumMap(intent?.gatewayRefundsPaise) + sumMap(intent?.manualRefundsPaise) + disputePartialLostGross(row?.disputePartialLoss)
  const lostAmountPaise = typeof lost.amountPaise === 'number' && Number.isSafeInteger(lost.amountPaise) && lost.amountPaise > 0 ? lost.amountPaise : null
  const base = { lostAmountPaise, chargedPaise, remainingChargePaise: Math.max(0, chargedPaise - refunded), reversedNetPaise: row ? reversedNetOf(row) : null }
  if (mode !== 'partial') return base
  const plan = row && lostAmountPaise !== null ? planPartialLoss({ chargedPaise, row, lossGrossPaise: lostAmountPaise }) : null
  // WS4-F (F2) — partial mode only: refunds already RESERVED (in flight, not yet counted) are part of the charge no longer
  // left, so C1 ("strictly below the charge left") never lets refunds + chargeback exceed the charge (refundBalance's own rule)
  const inFlight = refundBalance({ chargedPaise, gatewayRefundsPaise: intent?.gatewayRefundsPaise, manualRefundedPaise: 0, operations: intent?.refundOperations }).inFlightPaise
  // WS4-G — OTHER disputes' pending partial chargebacks also took gross back (never this dispute's own entry: its own amount is
  // the loss being judged); any ambiguous entry — this dispute's included — refuses the confirmation (fail closed)
  const entries = intent?.[DISPUTE_CHARGEBACKS_FIELD]
  const others = disputeChargebackGross({ row, chargedPaise, entries, excludeDisputeId: disputeId ?? str(dispute.disputeId) ?? undefined })
  const chargebackBlocked = disputeChargebackGross({ row, chargedPaise, entries }).blocked
  const ownId = disputeId ?? str(dispute.disputeId)
  const own = ownId ? rec(rec(entries)[ownId]) : {}
  const ownReservedPaise = own.state === 'pending' && posInt(own.amountPaise) > 0 ? posInt(own.amountPaise) : null
  return { ...base, remainingChargePaise: Math.max(0, base.remainingChargePaise - inFlight - others.pendingPaise), reversedNetPaise: plan ? plan.reversalNetPaise : null, partial: plan, chargebackBlocked, ownReservedPaise }
}

export const RESUME_BLOCKER_LABEL: Record<string, string> = {
  not_found: 'No such dispute.',
  status_not_lost: 'The dispute is not lost (a won / lost-after-won / in-review dispute is not resumed).',
  loss_already_applied: 'The loss is already applied.',
  loss_error_present: 'The reversal was refused (lossError) — the underlying data must be fixed first.',
  ptx_missing: 'The dispute names no valid settlement row.',
  row_missing: 'The settlement row does not exist.',
  row_not_completed: 'The settlement row is not \'completed\' (already reversed, refunded or in an unknown state).',
  intent_missing: 'The payment record of the dispute does not exist.',
  identity_mismatch: 'The payment / registration / organizer of the dispute, its payment record and its settlement row do not agree.',
  lost_evidence_missing: 'No signed LOST event is recorded for this dispute.',
  lost_evidence_status_invalid: 'The recorded LOST event does not state the status \'lost\'.',
  lost_amount_invalid: 'The recorded LOST event carries no valid amount.',
  lost_amount_differs_from_dispute: 'The recorded LOST amount differs from the dispute\'s recorded amount.',
  lost_delivery_amount_conflict: 'The recorded LOST deliveries state different amounts.',
  attribution_ambiguous: 'Another dispute already holds a loss on this settlement row.',
  competing_pending_loss: 'Another dispute on this settlement row is also lost and pending.',
  attribution_unverifiable: 'Too many disputes reference this settlement row to verify attribution.',
  another_resume_in_progress: 'Another resume request for this dispute is in progress.',
  resume_state_invalid: 'The dispute\'s resume record is malformed (generation / lease) — it must be inspected before any resume.',
  ...PARTIAL_BLOCKER_LABEL,
  status_not_review: 'The dispute is not in review (only a LOST recorded while in review can be confirmed; a lost dispute is resumed instead).',
  lost_while_in_review_missing: 'No LOST was recorded while this dispute was in review — there is nothing to confirm.',
  contradictory_won_evidence: 'A WON is also recorded for this dispute — the outcome is contradictory.',
  expected_amount_mismatch: 'The expected reversed net does not match RegisterDesk\'s current figure — reload and check again.',
  reversed_net_unknown: 'The reversed net cannot be computed from the settlement row.',
  dispute_chargeback_ambiguous: 'A chargeback on this payment has ambiguous or conflicting LOST evidence — refunds and partial-loss confirmation stay blocked until it is resolved.',
}
// ── the FENCE (WS4-B step 3 correction) ─────────────────────────────────────────────────────────────────────────────────
// dispute.lossResume = { generation, requestId, state, authorizedAt, executingAt?, claimGeneration?, … }. generation is
// monotonic: every authorization (a takeover included) writes previous + 1 in the same transaction that read previous, so it
// is never reused, decremented or reset. A request owns the dispute's resume only while lossResume.requestId AND generation
// are its own; every later stage proves that, and a request that lost it writes nothing authoritative. Lease ages use
// Firestore server time only (authorizedAt / executingAt are server timestamps; "now" is the transaction's read time).

export const RESUME_LIVE_STATES: readonly string[] = ['authorized', 'executing']
export const RESUME_TERMINAL_STATES: readonly string[] = ['completed', 'refused', 'not_completed']
/** blockers a takeover of an EXPIRED lease may set aside: the reversal already committed (row 'disputed') — recovery only */
export const RESUME_TAKEOVER_RECOVERY_BLOCKERS: readonly string[] = ['loss_already_applied', 'row_not_completed', 'ledger_already_reversed']

/** PURE — a Firestore Timestamp's millis (anything else ⇒ null; client clocks / plain numbers are never a lease time) */
export const timestampMillis = (v: unknown): number | null => {
  const f = v && typeof v === 'object' ? (v as { toMillis?: unknown }).toMillis : undefined
  if (typeof f !== 'function') return null
  const ms = (f as () => unknown).call(v)
  return typeof ms === 'number' && Number.isFinite(ms) ? ms : null
}

/** PURE — the generation recorded on lossResume: 0 = never authorized; null = MALFORMED (fail closed) */
export function resumeGenerationOf(lossResume: unknown): number | null {
  if (lossResume === undefined || lossResume === null) return 0
  if (typeof lossResume !== 'object' || Array.isArray(lossResume)) return null
  const lr = lossResume as Doc, g = lr.generation
  // a pre-fence record (no generation) is acceptable only once it is terminal — a live one has no provable owner
  if (g === undefined) return RESUME_TERMINAL_STATES.includes(String(lr.state)) ? 0 : null
  return typeof g === 'number' && Number.isSafeInteger(g) && g >= 1 ? g : null
}

export type ResumeLockState = 'free' | 'own' | 'held' | 'expired' | 'invalid'
/** PURE — the lease as seen by a NEW request. Takeover is allowed at exactly RESUME_LOCK_MS of server time. */
export function resumeLockState(lossResume: unknown, requestId: string, nowMs: number): ResumeLockState {
  if (lossResume === undefined || lossResume === null) return 'free'
  if (resumeGenerationOf(lossResume) === null) return 'invalid'
  const lr = lossResume as Doc
  if (!RESUME_LIVE_STATES.includes(String(lr.state))) return RESUME_TERMINAL_STATES.includes(String(lr.state)) ? 'free' : 'invalid'
  if (lr.requestId === requestId) return 'own'
  const lease = timestampMillis(lr.state === 'executing' ? lr.executingAt : lr.authorizedAt)
  if (lease === null || !Number.isFinite(nowMs)) return 'invalid'
  return nowMs - lease < RESUME_LOCK_MS ? 'held' : 'expired'
}

export type ResumeOwnership = 'owner' | 'superseded' | 'invalid'
/** PURE — does (requestId, generation) still own the dispute's resume? */
export function resumeOwnership(lossResume: unknown, requestId: string, generation: unknown): ResumeOwnership {
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) return 'invalid'
  if (lossResume === undefined || lossResume === null) return 'invalid'
  const g = resumeGenerationOf(lossResume)
  if (g === null) return 'invalid'
  const lr = lossResume as Doc
  return lr.requestId === requestId && g === generation ? 'owner' : 'superseded'
}

/** PURE — may an authorization taking over an EXPIRED lease proceed although the reversal already committed? (recovery only:
 *  it completes the abandoned request's bookkeeping; it can never reach the reversal, which needs a 'completed' row) */
export function resumeTakeoverRecoverable(blockers: readonly string[], lock: ResumeLockState, rowStatus: unknown): boolean {
  return lock === 'expired' && rowStatus === 'disputed' && blockers.length > 0 && blockers.every(b => RESUME_TAKEOVER_RECOVERY_BLOCKERS.includes(b))
}

// ── the EXECUTION fence (inside the canonical reversal transaction) ─────────────────────────────────────────────────────
export const EXECUTION_FENCE_PREFIX = 'EXECUTION_FENCED'
/** superseded: a newer generation owns the resume · state_invalid: malformed record / authorization · claim_not_held: owner,
 *  but not executing this generation's claim (e.g. already completed) · ineligible: the full-loss conditions no longer hold */
export type ExecutionFenceKind = 'superseded' | 'state_invalid' | 'claim_not_held' | 'ineligible'
export class ExecutionFenceError extends Error {
  readonly kind: ExecutionFenceKind
  readonly blockers: string[]
  constructor(kind: ExecutionFenceKind, blockers: string[] = []) {
    super(`${EXECUTION_FENCE_PREFIX}:${kind}${blockers.length ? `:${blockers.join(',')}` : ''}`)
    this.name = 'ExecutionFenceError'
    this.kind = kind
    this.blockers = blockers
  }
}
const FENCE_KINDS: readonly string[] = ['superseded', 'state_invalid', 'claim_not_held', 'ineligible']
/** PURE — the fence rejection carried by an error (by class, or by its message after any re-wrapping), else null */
export function executionFenceOf(err: unknown): { kind: ExecutionFenceKind; blockers: string[] } | null {
  if (err instanceof ExecutionFenceError) return { kind: err.kind, blockers: [...err.blockers] }
  const msg = err instanceof Error ? err.message : ''
  const m = /^EXECUTION_FENCED:([a-z_]+)(?::(.*))?$/.exec(msg)
  return m && FENCE_KINDS.includes(m[1]) ? { kind: m[1] as ExecutionFenceKind, blockers: m[2] ? m[2].split(',') : [] } : null
}

/**
 * PURE — does THIS request still hold THIS generation's execution claim? (null ⇒ it does). Every field must match what the
 * request was authorized and claimed with: requestId, generation, claimGeneration, fingerprint, the settlement row, and the
 * state 'executing'; the authorization audit must be this request's, for this generation.
 */
export function executionFenceVerdict(input: {
  lossResume: unknown; requestId: string; generation: number; fingerprint: string; ptxId: string; authorizationValid: boolean
  /** step 4 — the action this request was authorized for; lossResume.action must match (absent ⇒ resume_pending_loss) */
  action?: string
}): ExecutionFenceKind | null {
  if (!input.authorizationValid) return 'state_invalid'
  const own = resumeOwnership(input.lossResume, input.requestId, input.generation)
  if (own !== 'owner') return own === 'superseded' ? 'superseded' : 'state_invalid'
  const lr = input.lossResume as Doc
  if (lr.fingerprint !== input.fingerprint || lr.ptxId !== input.ptxId) return 'state_invalid'
  if ((lr.action ?? RESUME_LOSS_ACTION) !== (input.action ?? RESUME_LOSS_ACTION)) return 'state_invalid'
  if (lr.state !== 'executing' || lr.claimGeneration !== input.generation) return 'claim_not_held'
  return null
}

export const resumeBlockerLabel = (b: string) => RESUME_BLOCKER_LABEL[b] ?? (b.startsWith('unresolved_reason:') ? `Unresolved review reason: ${b.slice(18)}` : b)

/**
 * PURE — why the pending loss may NOT be resumed now (empty ⇒ it may), from records read in the authorization transaction.
 * fullLossBlockers (the webhook's own rule) is applied unchanged with the RECORDED LOST amount.
 */
export function resumeBlockers(input: {
  disputeId: string; requestId: string; nowMs: number; expectedReversalNetPaise: number
  dispute: Doc | null; ptxId: string | null; row: Doc | null; intent: Doc | null; intentId: string | null
  others: Array<{ id: string; status: unknown; lossApplied: unknown }>; othersCapped: boolean
  lostDeliveries: Array<{ amountPaise: unknown; amountDeductedPaise?: unknown }>
  /** WS4-C — THIS dispute's partial-loss negative row (ptx_{reg}_dsppartial_{disputeId}) when it exists; read for partial mode only */
  partialRow?: Doc | null
  /** the execution claim proves ownership by generation instead of the lease rule */
  skipLock?: boolean
  /** step 4 — 'confirm' (S5): the dispute is IN REVIEW with a LOST recorded while in review; only the status rule and the
   *  review-reason allowlist differ — every other rule below is the same, applied to the same records.
   *  WS4-C — 'partial': an open / in-review dispute with a recorded PARTIAL LOST (C1); the webhook's full-loss rule is
   *  replaced by the partial-loss conditions (C1 / C6 / C7 / released only); identity, evidence, attribution, lease and
   *  the stale-screen guard are the same rules on the same records */
  mode?: LossActionMode
}): { blockers: string[]; canonical: ResumeCanonical | null } {
  const d = input.dispute
  if (!d) return { blockers: ['not_found'], canonical: null }
  const confirm = input.mode === 'confirm', partial = input.mode === 'partial'
  // WS4-C — THIS dispute's partial loss is already recorded on the row (its ledger transaction also set lossApplied and the
  // status 'lost'): the only finding is loss_already_applied — what an expired-lease takeover may complete (bookkeeping only)
  if (partial && input.row && partialLossDisputeIds(input.row).includes(input.disputeId)) return partialAppliedBlockers(input, d)
  const b: string[] = []
  if (partial) { if (d.status !== 'open' && d.status !== 'review') b.push('status_not_open_or_review') }
  else if (confirm) { if (d.status !== 'review') b.push('status_not_review') }
  else if (d.status !== 'lost') b.push('status_not_lost')
  if (d.lossApplied === true) b.push('loss_already_applied')
  if (str(d.lossError)) b.push('loss_error_present')
  const row = input.row, intent = input.intent
  if (!input.ptxId) b.push('ptx_missing')
  else if (!row) b.push('row_missing')
  else if (row.status !== 'completed') b.push('row_not_completed')
  if (!intent) b.push('intent_missing')
  // identity: the dispute's payment / registration / organizer, its payment record and its settlement row must agree
  const pay = str(d.paymentId), reg = str(d.registrationId), org = str(d.organizerUid)
  const identityProblems: string[] = []
  if (intent) {
    if (!str(intent.paymentId)) identityProblems.push('intent_payment_unknown')
    else if (intent.paymentId !== pay) identityProblems.push('intent_payment_mismatch')
    if (!str(intent.registrationId)) identityProblems.push('not_a_registration_payment')
    else if (intent.registrationId !== reg) identityProblems.push('registration_mismatch')
    if (str(d.orderId) && input.intentId !== d.orderId) identityProblems.push('order_mismatch')
  }
  if (row && input.ptxId) {
    if (!reg || input.ptxId !== `ptx_${reg}`) identityProblems.push('settlement_row_mismatch')
    if (!org || row.organizerUid !== org) identityProblems.push('organizer_mismatch')
    if (str(row.gatewayPaymentId) && row.gatewayPaymentId !== pay) identityProblems.push('settlement_payment_mismatch')
    if (row.sourceId !== undefined && row.sourceId !== null && row.sourceId !== reg) identityProblems.push('settlement_source_mismatch')
  }
  if (identityProblems.length) b.push('identity_mismatch')
  // the recorded signed LOST evidence
  const lost = rec(rec(d.events).payment_dispute_lost)
  const canonical = resumeCanonical(d, intent, row, input.mode, input.disputeId)
  if (!Object.keys(lost).length) b.push('lost_evidence_missing')
  else {
    if (lost.entityStatus !== 'lost') b.push('lost_evidence_status_invalid')
    if (canonical.lostAmountPaise === null) b.push('lost_amount_invalid')
    else if (canonical.lostAmountPaise !== d.amountPaise) b.push('lost_amount_differs_from_dispute')
  }
  if (canonical.lostAmountPaise !== null && input.lostDeliveries.some(x => x.amountPaise !== canonical.lostAmountPaise)) b.push('lost_delivery_amount_conflict')
  // every review reason but evidence-only ones blocks (contradictions, changed amounts, refusals, conflicts…)
  const reasons = Array.isArray(d.reviewReasons) ? d.reviewReasons.map(String) : []
  const nonBlocking = partial ? PARTIAL_RESOLVABLE_REASONS : confirm ? CONFIRM_RESOLVABLE_REASONS : RESUME_EVIDENCE_ONLY_REASONS
  for (const r of reasons) if (!nonBlocking.includes(r)) b.push(`unresolved_reason:${r}`)
  if (confirm) {
    if (!reasons.includes(CONFIRM_REQUIRED_REASON)) b.push('lost_while_in_review_missing')
  }
  if ((confirm || partial) && Object.keys(rec(rec(d.events).payment_dispute_won)).length) b.push('contradictory_won_evidence')
  if (partial) {
    // WS4-C — the partial-loss conditions (C1 / C6 / C7, released settlements only), on the records read now
    if (row && intent) {
      if (row.releaseStatus !== 'released') b.push('settlement_not_released')
      // C6 — a manual refund blocks: one COMPLETED (row.manualRefund) or one REQUESTED and not yet completed (WS4-F · F3: the
      // request records its amount on the intent's manualRefundsPaise in its own transaction; the row field comes later)
      if (row.manualRefund || sumMap(intent.manualRefundsPaise) > 0) b.push('manual_refund_present')
      if (canonical.chargedPaise <= 0) b.push('charge_unknown')
      if (canonical.chargebackBlocked) b.push('dispute_chargeback_ambiguous')     // WS4-G
      for (const x of partialLossEvidence({ dispute: d, remainingChargePaise: canonical.remainingChargePaise, lostDeliveries: input.lostDeliveries, ownReservedPaise: canonical.ownReservedPaise }).problems) b.push(x)
      const ids = partialLossDisputeIds(row)
      if (ids.some(x => x !== input.disputeId) || (rowHasPartialLoss(row) && !ids.includes(input.disputeId))) b.push('dispute_partial_loss_present')
      if (ids.includes(input.disputeId)) b.push('loss_already_applied')
      if (canonical.partial && canonical.partial.reversalNetPaise <= 0) b.push('nothing_left_to_reverse')
    }
  } else if (row && intent) {
    // the webhook's OWN full-loss rule, on the recorded LOST amount and the current records
    for (const x of fullLossBlockers({
      identityOk: identityProblems.length === 0, problems: identityProblems, settlementStatus: row.status, manualRefund: row.manualRefund,
      chargedPaise: canonical.chargedPaise, disputedPaise: canonical.lostAmountPaise ?? -1, remainingChargePaise: canonical.remainingChargePaise,
    })) b.push(x)
  }
  // WS4-C · C7 — a row already carrying a dispute partial loss takes no FULL loss either (first release)
  if (!partial && rowHasPartialLoss(row)) b.push('dispute_partial_loss_present')
  // attribution: no other dispute holds or is pending a loss on this row
  const others = input.others.filter(o => o.id !== input.disputeId)
  if (others.some(o => o.lossApplied === true)) b.push('attribution_ambiguous')
  if (others.some(o => o.status === 'lost' && o.lossApplied !== true)) b.push('competing_pending_loss')
  if (input.othersCapped) b.push('attribution_unverifiable')
  // a different request's live (authorized / executing) lease — skipped by the execution claim, which proves OWNERSHIP instead
  if (!input.skipLock) {
    const lock = resumeLockState(d.lossResume, input.requestId, input.nowMs)
    if (lock === 'held') b.push('another_resume_in_progress')
    else if (lock === 'invalid') b.push('resume_state_invalid')
  }
  // the stale-screen guard: the administrator's figure must equal the server's
  if (canonical.reversedNetPaise === null) b.push('reversed_net_unknown')
  else if (canonical.reversedNetPaise !== input.expectedReversalNetPaise) b.push('expected_amount_mismatch')
  return { blockers: [...new Set(b)], canonical }
}

/** PURE — WS4-C: the blockers of a partial request whose dispute's partial loss is ALREADY on the row. Everything that decided
 *  the money is history now (the plan would be computed on the post-loss row); what still holds is the identity of the row, the
 *  status (open / review / lost — the ledger transaction wrote 'lost'), the lease, and the stale-screen guard on THIS dispute's
 *  recorded share (−partialRow.netSettlementPaise; unreadable ⇒ reversed_net_unknown). */
function partialAppliedBlockers(input: Parameters<typeof resumeBlockers>[0], d: Doc): { blockers: string[]; canonical: ResumeCanonical } {
  const b: string[] = ['loss_already_applied']
  if (d.status !== 'open' && d.status !== 'review' && d.status !== 'lost') b.push('status_not_open_or_review')
  const reg = str(d.registrationId)
  if (!reg || input.ptxId !== `ptx_${reg}`) b.push('identity_mismatch')
  if (!input.skipLock) {
    const lock = resumeLockState(d.lossResume, input.requestId, input.nowMs)
    if (lock === 'held') b.push('another_resume_in_progress')
    else if (lock === 'invalid') b.push('resume_state_invalid')
  }
  const n = input.partialRow?.netSettlementPaise
  const share = typeof n === 'number' && Number.isSafeInteger(n) && n < 0 ? -n : null
  if (share === null) b.push('reversed_net_unknown')
  else if (share !== input.expectedReversalNetPaise) b.push('expected_amount_mismatch')
  const base = resumeCanonical(d, input.intent, input.row)
  return { blockers: [...new Set(b)], canonical: { ...base, reversedNetPaise: share, partial: null } }
}
