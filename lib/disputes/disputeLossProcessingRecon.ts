// P2.3 · WS4-B step 6 — RECONCILIATION VISIBILITY of interrupted dispute-loss processing (resume_pending_loss /
// confirm_full_loss). PURE (no Admin SDK) and SERVER-ONLY (its rule imports use node:crypto): called by
// lib/finance/reconciliation/reconReads.ts inside the existing 'dispute_holds' category — never by a client component, and
// never from reconRules.ts (the reconciliation page bundles reconRules for the browser).
//
// ONE finding per dispute — dispute_loss_processing_incomplete:paymentDisputes/{id} — from the PERSISTED lossResume record,
// the dispute's own settlement row and (for a live record) its own authorization / superseded audit rows. The processing
// phase is the panel's own deriveLossProcessing (one definition of the states). Severity:
//   live, lease valid, nothing committed                  → info    (pending — a request is running)
//   live, lease expired, nothing committed                → medium  (recoverable: continue it, or take over)
//   reversal committed, completion pending — CONFIRM      → high    (money moved; the dispute still reads 'review')
//   reversal committed, completion pending — RESUME       → NOT emitted: WS4-D3 Case A already reports exactly this
//   loss applied, completion pending — CONFIRM / RESUME   → medium / low
//   invalid or inconsistent record                        → high    (every admin action stays blocked until inspected)
//   another dispute already holds this row's reversal     → high    (attribution ambiguous)
// It never says WHICH request made a reversal (that is not provable — WS4-B records it as unknown), never states a debit
// (WS4-D3 is authoritative for debits), never suppresses / lowers / clears another finding, and repairs nothing.

import { createHash } from 'node:crypto'
import { deriveLossProcessing, type LossProcessing } from '@/lib/disputes/disputeLossViewRules'
import { resumeGenerationOf, RESUME_LIVE_STATES, RESUME_TERMINAL_STATES, CONFIRM_LOSS_ACTION, CONFIRM_PARTIAL_LOSS_ACTION } from '@/lib/disputes/disputeLossResumeRules'
import type { ExceptionInput } from '@/lib/finance/reconciliation/reconRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

export const LOSS_PROCESSING_KIND = 'dispute_loss_processing_incomplete' as const
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/

/** the deterministic audit ids of one request — the SAME formula as disputeLossResume.resumeAuditIds (pinned by a test);
 *  repeated here so this read-only path never imports the module that can move money */
export function lossProcessingAuditIds(disputeId: string, requestId: string) {
  const h = createHash('sha256').update(disputeId).digest('hex').slice(0, 24)
  return { authorized: `dsprsm_${h}_${requestId}`, completed: `dsprsmd_${h}_${requestId}`, superseded: `dsprsms_${h}_${requestId}` }
}

/** PURE — does this dispute carry a LIVE request whose own audit rows should be read? (the reader reads only these) */
export function liveProcessingOwner(d: Doc): { requestId: string } | null {
  const raw = d.lossResume
  if (raw === undefined || raw === null || resumeGenerationOf(raw) === null) return null
  const lr = rec(raw)
  return RESUME_LIVE_STATES.includes(String(lr.state)) && typeof lr.requestId === 'string' && REQUEST_ID_RE.test(lr.requestId) ? { requestId: lr.requestId } : null
}

export interface LossProcessingContext {
  /** the reconciliation's own "now" (report-only — never used to authorize anything) */
  nowMs: number
  /** OTHER disputes (not this one) holding this row's reversal (lossApplied), over the bounded scan */
  otherDisputesApplied: number
  /** the live owner's audit rows, when read (null = not read: those checks are skipped, never guessed) */
  audits: { authorized: Doc | null; supersededExists: boolean } | null
}

/** PURE — what is structurally wrong with the record itself (nothing ⇒ []) */
function recordProblems(d: Doc, ledger: Doc | null, proc: LossProcessing, ctx: LossProcessingContext, id = ''): string[] {
  const raw = d.lossResume
  const lr = rec(raw)
  const p: string[] = []
  const generation = resumeGenerationOf(raw)
  const state = String(lr.state)
  if (proc.phase === 'record_invalid') {
    if (generation === null) p.push('the processing record\'s generation is malformed or missing')
    else if (!RESUME_LIVE_STATES.includes(state) && !RESUME_TERMINAL_STATES.includes(state)) p.push(`the processing state "${state}" is unknown`)
    else p.push('the processing lease timestamp is missing or malformed')
  }
  // a terminal record must agree with what it completed (a pre-fence record without a generation is not checked)
  if (generation !== null && generation > 0 && RESUME_TERMINAL_STATES.includes(state)) {
    if (lr.completedGeneration !== undefined && lr.completedGeneration !== lr.generation) p.push('the completion was recorded for another generation')
    if (state === 'completed') {
      if (d.lossApplied !== true) p.push('the request is recorded completed but the loss is not applied')
      // WS4-C — a completed PARTIAL confirmation leaves the row 'completed': its evidence is the row naming THIS dispute
      if (lr.action === CONFIRM_PARTIAL_LOSS_ACTION) {
        const ids = rec(ledger?.disputePartialLoss).disputeIds
        if (!Array.isArray(ids) || !ids.includes(id)) p.push('the partial-loss request is recorded completed but the settlement row records no partial loss for this dispute')
      } else if (ledger?.status !== 'disputed') p.push(`the request is recorded completed but the settlement row is "${String(ledger?.status ?? 'missing')}", not disputed`)
    }
  }
  if (d.adminConfirmation && d.status !== 'lost') p.push(`a full-loss confirmation is recorded but the dispute is "${String(d.status ?? 'missing')}", not lost`)
  // a LIVE owner must be backed by its own authorization, for the same generation / fingerprint / row, and never superseded
  if (generation !== null && RESUME_LIVE_STATES.includes(state) && ctx.audits) {
    const a = ctx.audits.authorized
    if (!a) p.push('the live request has no authorization audit record')
    else {
      const m = rec(a.metadata)
      if (m.generation !== lr.generation) p.push('the authorization audit names another generation')
      if (m.fingerprint !== lr.fingerprint) p.push('the authorization audit has another request fingerprint')
      if (m.ptxId !== lr.ptxId || (str(d.ptxId) !== null && lr.ptxId !== d.ptxId)) p.push('the authorization audit, the processing record and the dispute name different settlement rows')
    }
    if (ctx.audits.supersededExists) p.push('the current owner also has a superseded record')
  }
  return p
}

/** PURE — the Step-6 finding of one dispute (at most one), or none. */
export function lossProcessingCheck(id: string, d: Doc, ledger: Doc | null, ctx: LossProcessingContext): ExceptionInput[] {
  const raw = d.lossResume
  if (raw === undefined || raw === null) return []                                  // never processed by WS4-B: WS4-D3 covers it
  const lr = rec(raw)
  const proc = deriveLossProcessing({ lossResume: raw, nowMs: ctx.nowMs, rowStatus: ledger?.status, lossApplied: d.lossApplied })
  const confirm = proc.action === CONFIRM_LOSS_ACTION
  const live = RESUME_LIVE_STATES.includes(String(lr.state))
  const ptx = str(d.ptxId)
  const sources = [...(ptx ? [`platformTransactions/${ptx}`] : []), ...(live && typeof lr.requestId === 'string' && REQUEST_ID_RE.test(lr.requestId) ? [`adminAuditLogs/${lossProcessingAuditIds(id, lr.requestId).authorized}`] : [])]
  const leaseIso = proc.leaseExpiresAtMs !== null ? new Date(proc.leaseExpiresAtMs).toISOString() : null
  const context = `${proc.action ?? 'unknown action'} · generation ${proc.generation ?? '—'} · request …${proc.requestIdTail ?? '—'} · state ${proc.state ?? '—'}`
    + `${leaseIso ? ` · lease ${proc.leaseExpired ? 'expired' : 'until'} ${leaseIso}` : ''} · settlement row ${String(ledger?.status ?? 'missing')} · loss applied ${d.lossApplied === true ? 'yes' : 'no'}`
  const finding = (severity: ExceptionInput['severity'], state: ExceptionInput['state'], what: string): ExceptionInput[] => [{
    organizerUid: d.organizerUid, eventSlug: null, kind: LOSS_PROCESSING_KIND, severity, state, record: { collection: 'paymentDisputes', id },
    sources, reason: `${what} (${context}).`,
  }]

  const problems = recordProblems(d, ledger, proc, ctx, id)
  if (problems.length) return finding('high', 'mismatch', `Dispute-loss processing record is invalid or inconsistent: ${problems.join('; ')}. Every admin action stays blocked until it is inspected`)
  if (live && ledger?.status === 'disputed' && d.lossApplied !== true && ctx.otherDisputesApplied > 0) {
    return finding('high', 'mismatch', `The settlement row is reversed and ANOTHER dispute already holds its reversal: attribution is ambiguous — this request did not make that reversal and no debit is attributed here`)
  }
  switch (proc.phase) {
    case 'authorized': case 'executing':
      return finding('info', 'pending', `A dispute-loss request is running (its lease is valid; nothing has committed yet)${ledger?.status && ledger.status !== 'completed' ? ` — note: the settlement row is "${String(ledger.status)}", so the request cannot reverse it` : ''}`)
    case 'lease_expired':
      return finding('medium', 'incomplete', `A dispute-loss request stopped before any reversal committed and its lease expired — recoverable from the dispute (continue the request, or take over)${ledger?.status && ledger.status !== 'completed' ? `; the settlement row is "${String(ledger.status)}" (reversed by another workflow, not by this request)` : ''}`)
    case 'reversal_committed_completion_pending':
      // RESUME: the dispute is 'lost' with lossApplied false on a 'disputed' row — WS4-D3 Case A reports exactly this
      if (d.status === 'lost' && d.lossApplied === false && ledger?.status === 'disputed') return []
      return finding('high', 'mismatch', confirm
        ? 'The settlement row is reversed but the full-loss confirmation never completed: the dispute still reads "in review". Who made the reversal is not provable here; recover it from the dispute (bookkeeping only — never a second reversal)'
        : 'The settlement row is reversed but the dispute-loss request never completed. Who made the reversal is not provable here; recover it from the dispute (bookkeeping only)')
    case 'loss_applied_completion_pending':
      // WS4-C — partial: the ledger transaction already recorded the loss (status 'lost'); only the confirmation / review
      // resolution is missing
      if (proc.action === CONFIRM_PARTIAL_LOSS_ACTION) return finding('medium', 'incomplete', 'The partial loss is applied but its confirmation never completed (the review is not resolved). Complete it from the dispute (no money moves)')
      return confirm
        ? finding('medium', 'incomplete', 'The loss is applied but the full-loss confirmation never completed: the dispute still reads "in review". Complete it from the dispute (no money moves)')
        : finding('low', 'incomplete', 'The loss is applied but the resume request\'s completion record is missing. Complete it from the dispute (no money moves)')
    default:
      return []                                                                     // terminal and consistent (or idle): nothing to report
  }
}

