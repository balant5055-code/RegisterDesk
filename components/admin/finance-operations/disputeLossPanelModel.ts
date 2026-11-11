// P2.3 · WS4-B step 5 — the PURE model of DisputeLossPanel (no React, no fetch): the request lifecycle, the exact payload, the
// typed-amount confirmation, the processing copy and the reading of a POST response. Kept pure so the rules the UI follows are
// unit-tested directly (tests/unit/p23DisputeLossView.test.ts).
//
// The UI decides NOTHING financial: eligibility, blockers, the expected reversal net and the recovery parameters all come from
// GET /api/admin/disputes/[id]/loss; every POST is re-proven by the server. The browser does no amount arithmetic — the typed
// confirmation is a plain STRING comparison with the server figure as displayed.

import { fullINR } from '@/components/admin/finance-operations/MetricTile'

export type LossActionKey = 'finalize_loss_summary' | 'resume_pending_loss' | 'confirm_full_loss' | 'confirm_partial_loss'
export const FINANCIAL_ACTIONS: readonly LossActionKey[] = ['resume_pending_loss', 'confirm_full_loss', 'confirm_partial_loss']
export const isFinancialAction = (a: LossActionKey) => FINANCIAL_ACTIONS.includes(a)

/** PURE — WS4-C: the SERVER's expected organizer reversal for THIS action, as received (never computed here). A partial
 *  confirmation reverses the proportional share (amounts.partial), every other financial action the full remaining net. */
export function expectedFor(v: { amounts?: { expectedReversalNetPaise?: number | null; partial?: { expectedReversalNetPaise?: number | null } | null } | null } | null, action: LossActionKey): number | null {
  if (!v?.amounts) return null
  return action === 'confirm_partial_loss' ? v.amounts.partial?.expectedReversalNetPaise ?? null : v.amounts.expectedReversalNetPaise ?? null
}

export const ACTION_COPY: Record<LossActionKey, { title: string; effect: string; button: string }> = {
  finalize_loss_summary: { title: 'Finalize the loss summary', effect: 'Records the summary of a reversal that ALREADY committed, reconstructed from the ledger. Metadata only — no money moves, nothing is debited or reversed.', button: 'Finalize summary' },
  resume_pending_loss: { title: 'Resume the pending loss', effect: 'Runs the existing canonical reversal for a lost dispute whose reversal never committed: the organizer\'s revenue wallet is debited by the reversal amount (a shortfall becomes a clawback). Irreversible.', button: 'Resume the loss' },
  confirm_full_loss: { title: 'Confirm the full loss', effect: 'Confirms the signed LOST recorded while this dispute was in review, then runs the existing canonical reversal: the organizer\'s revenue wallet is debited by the reversal amount (a shortfall becomes a clawback). Irreversible. The dispute becomes lost only after the reversal is proven applied.', button: 'Confirm full loss' },
  confirm_partial_loss: { title: 'Confirm the partial loss', effect: 'Confirms a signed PARTIAL LOST (amount = amount deducted = recorded amount, below the charge left) on a released settlement: the organizer\'s revenue wallet is debited by their proportional share only (a shortfall becomes a clawback); the settlement row stays completed. The platform fee share is shown for information — it is never debited from the organizer. Irreversible. No further dispute loss can be applied to this settlement afterwards.', button: 'Confirm partial loss' },
}

export const REASON_MIN = 3
export const REASON_MAX = 500

export interface LossForm { action: LossActionKey; reason: string; dashboardVerified: boolean; evidenceUrl: string; typedAmount: string }
export const emptyForm = (action: LossActionKey): LossForm => ({ action, reason: '', dashboardVerified: false, evidenceUrl: '', typedAmount: '' })

/** one request: its id is fixed for its whole life; a retry re-sends exactly this */
export interface LossAttempt {
  requestId: string
  action: LossActionKey
  reason: string
  evidenceUrl: string | null
  /** the SERVER's figure, as received — never computed here (null for finalize) */
  expectedReversalNetPaise: number | null
  source: 'form' | 'recovery'
}

/** the exact text the Super Admin must type: the server figure exactly as it is displayed */
export const amountToType = (expectedReversalNetPaise: number) => fullINR(expectedReversalNetPaise)
/** PURE — a string comparison only (no parsing, no arithmetic) */
export const typedAmountMatches = (typed: string, expectedReversalNetPaise: number | null) =>
  expectedReversalNetPaise !== null && typed.trim() === amountToType(expectedReversalNetPaise)

const normUrl = (u: string) => (u.trim() ? u.trim() : null)

/** PURE — what is still missing before the review step may open (empty ⇒ ready) */
export function formMissing(form: LossForm, expectedReversalNetPaise: number | null): string[] {
  const m: string[] = []
  const len = form.reason.trim().length
  if (len < REASON_MIN || len > REASON_MAX) m.push(`A reason of ${REASON_MIN}–${REASON_MAX} characters.`)
  const url = normUrl(form.evidenceUrl)
  if (url && !/^https:\/\/\S+$/i.test(url)) m.push('The evidence link must be an https:// link (or left empty).')
  if (isFinancialAction(form.action)) {
    if (!form.dashboardVerified) m.push('The Razorpay Dashboard attestation.')
    if (expectedReversalNetPaise === null) m.push('The server could not state the reversal amount — the action is not available.')
    else if (!typedAmountMatches(form.typedAmount, expectedReversalNetPaise)) m.push(`The reversal amount typed exactly as shown (${amountToType(expectedReversalNetPaise)}).`)
  }
  return m
}

/** PURE — a new attempt from the form (a NEW request id: called only when the review step opens without a matching attempt) */
export function attemptFromForm(form: LossForm, expectedReversalNetPaise: number | null, requestId: string): LossAttempt {
  return { requestId, action: form.action, reason: form.reason.trim(), evidenceUrl: isFinancialAction(form.action) ? normUrl(form.evidenceUrl) : null, expectedReversalNetPaise: isFinancialAction(form.action) ? expectedReversalNetPaise : null, source: 'form' }
}

/** PURE — does an existing (failed / interrupted) attempt still describe EXACTLY this form? If not, it must not be reused. */
export function attemptMatchesForm(a: LossAttempt | null, form: LossForm, expectedReversalNetPaise: number | null): a is LossAttempt {
  if (!a || a.source !== 'form') return false
  const fresh = attemptFromForm(form, expectedReversalNetPaise, a.requestId)
  return a.action === fresh.action && a.reason === fresh.reason && a.evidenceUrl === fresh.evidenceUrl && a.expectedReversalNetPaise === fresh.expectedReversalNetPaise
}

/** PURE — the server-provided recovery parameters of an interrupted request, re-sent unchanged (same request id) */
export function attemptFromRecovery(r: { action: string; requestId: string; reason: string; expectedReversalNetPaise: number; evidenceUrl: string | null }): LossAttempt | null {
  if (r.action !== 'resume_pending_loss' && r.action !== 'confirm_full_loss' && r.action !== 'confirm_partial_loss') return null
  return { requestId: r.requestId, action: r.action, reason: r.reason, evidenceUrl: r.evidenceUrl, expectedReversalNetPaise: r.expectedReversalNetPaise, source: 'recovery' }
}

/** PURE — the EXACT POST body: only the fields the server contract allows; nothing authoritative is ever client-derived */
export function payloadOf(a: LossAttempt): Record<string, unknown> {
  if (!isFinancialAction(a.action)) return { action: a.action, reason: a.reason, requestId: a.requestId }
  return {
    action: a.action, reason: a.reason, requestId: a.requestId, dashboardVerified: true,
    expectedReversalNetPaise: a.expectedReversalNetPaise,
    ...(a.evidenceUrl ? { evidenceUrl: a.evidenceUrl } : {}),
  }
}

export type PostOutcome =
  | { kind: 'success'; text: string }
  | { kind: 'refused'; code: string | null; text: string; blockers: Array<{ code: string; label: string }> }
  /** the request may have partly run: re-send the SAME request (never a new one) */
  | { kind: 'interrupted'; text: string }
  | { kind: 'error'; text: string }

/** PURE — how a POST response is presented. 409 is final for that request id; 500 / network keeps the attempt for a safe retry. */
export function interpretPost(status: number, body: Record<string, unknown> | null): PostOutcome {
  const b = body ?? {}
  const blockers = Array.isArray(b.blockers) ? (b.blockers as Array<{ code: string; label: string }>) : []
  if (status === 200 && b.ok === true) {
    const debit = typeof b.debitedPaise === 'number' ? fullINR(b.debitedPaise) : null
    const mode = typeof b.mode === 'string' ? ` (${b.mode})` : ''
    const outcome = typeof b.outcome === 'string' ? b.outcome.replace(/_/g, ' ') : `finalized${mode}`
    return { kind: 'success', text: `${b.replayed === true ? 'Already recorded (replayed): ' : 'Done: '}${outcome}${debit ? ` · organizer debited ${debit}` : b.debitKnown === false ? ' · organizer debit unknown (not reconstructible)' : ''}.` }
  }
  if (status === 0 || status >= 500 || b.code === 'RESUME_INTERRUPTED') return { kind: 'interrupted', text: typeof b.error === 'string' ? b.error : 'The request did not finish (network or server). Retry the SAME request — it resumes safely and never reverses twice.' }
  if (status === 409 || status === 404) return { kind: 'refused', code: typeof b.code === 'string' ? b.code : null, text: typeof b.error === 'string' ? b.error : 'Refused.', blockers }
  return { kind: 'error', text: typeof b.error === 'string' ? b.error : `HTTP ${status}` }
}

export type PhaseTone = 'neutral' | 'info' | 'warning' | 'danger' | 'success'
/** the copy of each SERVER-derived processing phase (no state is invented here) */
export const PHASE_COPY: Record<string, { tone: PhaseTone; title: string; text: string }> = {
  idle: { tone: 'neutral', title: 'No request recorded', text: 'No resume or confirmation request has run for this dispute.' },
  authorized: { tone: 'info', title: 'A request is authorized', text: 'Another request holds this dispute (its lease is live). Only that request may continue; a new one is refused until the lease expires.' },
  executing: { tone: 'info', title: 'A request is executing', text: 'A request has claimed the reversal (its lease is live). Only that request may continue; a new one is refused until the lease expires.' },
  lease_expired: { tone: 'warning', title: 'Interrupted — lease expired', text: 'The request stopped before any reversal committed (the settlement row is unchanged). It may be continued, or a new request may take over.' },
  reversal_committed_completion_pending: { tone: 'warning', title: 'Reversal committed — completion pending', text: 'The reversal already committed but the dispute record was not completed. Recovery is BOOKKEEPING ONLY: it reconstructs the summary from the ledger and never reverses or debits again.' },
  loss_applied_completion_pending: { tone: 'warning', title: 'Loss applied — completion pending', text: 'The loss is applied; only the request\'s completion record is missing. Recovery completes the record only — no money moves.' },
  completed: { tone: 'success', title: 'Completed', text: 'The last request completed. No further reversal is possible on this dispute.' },
  not_completed: { tone: 'neutral', title: 'Last request not completed', text: 'The last request ended without applying the loss (see its blockers in the history). Nothing was reversed by it.' },
  refused: { tone: 'danger', title: 'Reversal refused', text: 'The canonical reversal refused this settlement (recorded for review). The underlying data must be fixed first.' },
  record_invalid: { tone: 'danger', title: 'Resume record invalid', text: 'The dispute\'s resume record is malformed. Every action is disabled until it is inspected.' },
}

// ─── WS4-H (H1) — resolving ONE chargeback refund reservation (server figures only; the server re-proves everything) ──────
export const RESOLUTION_BASIS_COPY: Record<'superseded_by_applied_loss' | 'chargeback_reversed' | 'evidence_recorded_in_error', { title: string; needs: string }> = {
  superseded_by_applied_loss: { title: 'Superseded by the applied loss', needs: 'The loss of this dispute is already applied — the reservation is redundant.' },
  chargeback_reversed: { title: 'Chargeback reversed (WON)', needs: 'A signed WON is recorded and an evidence link shows the chargeback was reversed.' },
  evidence_recorded_in_error: { title: 'LOST evidence recorded in error', needs: 'An evidence link and a written justification (40+ characters) show it was not a chargeback of this payment.' },
}
export interface ResolutionForm { basis: keyof typeof RESOLUTION_BASIS_COPY; reason: string; evidenceUrl: string; justification: string; dashboardVerified: boolean; typedDisputeId: string; typedAmount: string }
export const emptyResolutionForm = (): ResolutionForm => ({ basis: 'chargeback_reversed', reason: '', evidenceUrl: '', justification: '', dashboardVerified: false, typedDisputeId: '', typedAmount: '' })
/** what must be typed for the reserved amount: the server figure as displayed, or AMBIGUOUS for an entry that states none */
export const reservationAmountToType = (r: { state: string | null; amountPaise: number | null }) => (r.state === 'ambiguous' || r.amountPaise === null ? 'AMBIGUOUS' : fullINR(r.amountPaise))
/** PURE — what is still missing before the resolution may be sent (string comparisons only, no arithmetic) */
export function resolutionMissing(f: ResolutionForm, disputeId: string, r: { state: string | null; amountPaise: number | null }): string[] {
  const m: string[] = []
  const len = f.reason.trim().length
  if (len < REASON_MIN || len > REASON_MAX) m.push(`A reason of ${REASON_MIN}–${REASON_MAX} characters.`)
  if (!f.dashboardVerified) m.push('The Razorpay Dashboard attestation.')
  const url = f.evidenceUrl.trim(), just = f.justification.trim()
  if (url && !/^https:\/\/\S+$/i.test(url)) m.push('The evidence link must be an https:// link.')
  if (!url && just.length < 20) m.push('An evidence link or a written justification (20+ characters).')
  if (f.typedDisputeId.trim() !== disputeId) m.push('The dispute id typed exactly.')
  if (f.typedAmount.trim() !== reservationAmountToType(r)) m.push(`The reserved amount typed exactly as shown (${reservationAmountToType(r)}).`)
  return m
}
/** PURE — the EXACT POST body: the reservation's own state / amount / delivery as the server showed them (a stale-screen check) */
export function resolutionPayload(f: ResolutionForm, disputeId: string, requestId: string, r: { state: string | null; amountPaise: number | null; deliveryKey: string | null }): Record<string, unknown> {
  return {
    action: 'resolve_chargeback_reservation', reason: f.reason.trim(), requestId, basis: f.basis, dashboardVerified: true,
    ...(f.evidenceUrl.trim() ? { evidenceUrl: f.evidenceUrl.trim() } : {}), ...(f.justification.trim() ? { justification: f.justification.trim() } : {}),
    confirmDisputeId: f.typedDisputeId.trim(), expectedState: r.state, expectedAmountPaise: r.state === 'ambiguous' ? null : r.amountPaise, expectedDeliveryKey: r.deliveryKey,
  }
}
