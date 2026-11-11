// P2.3 · WS4-B step 2 — `finalize_loss_summary`: the PURE rules (no Admin SDK). The server module is
// lib/disputes/disputeLossFinalize.ts; the route is app/api/admin/disputes/[disputeId]/loss.
//
// The action repairs the dispute's administrative LOSS SUMMARY when the financial reversal ALREADY COMMITTED (the settlement
// row is 'disputed'). It is metadata-only: the summary comes from the WS4-D3 reconstruction (lib/disputes/disputeLossSummary.ts)
// — never a reversal, debit, credit, clawback, payout or refund. Every condition below is evaluated INSIDE the transaction
// against freshly read records; nothing the client sends (ptxId, organizer, amounts) is trusted.

import { parseFinancialReason } from '@/lib/admin/financialReason'
import { reversedNetOf, type LossReconstruction } from '@/lib/disputes/disputeLossSummary'

export const FINALIZE_LOSS_ACTION = 'finalize_loss_summary' as const
const DISPUTE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
const PTX_ID_RE = /^ptx_[A-Za-z0-9_-]{1,150}$/
/** fields the request may carry; anything else (a ptxId, an organizer, an amount…) is refused, never used */
const ALLOWED_FIELDS = new Set(['action', 'reason', 'requestId'])

type Doc = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})

export type FinalizeInput = { ok: true; disputeId: string; reason: string; requestId: string } | { ok: false; field: string; code: string; error: string }

/** PURE — validate the request (dispute id from the path; action, reason 3–500, requestId 8–80; no other field). */
export function parseFinalizeInput(disputeId: unknown, body: unknown): FinalizeInput {
  if (typeof disputeId !== 'string' || !DISPUTE_ID_RE.test(disputeId)) return { ok: false, field: 'disputeId', code: 'INVALID_INPUT', error: 'The dispute id is not valid.' }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, field: 'body', code: 'INVALID_INPUT', error: 'The body must be a JSON object.' }
  const b = body as Doc
  const extra = Object.keys(b).filter(k => !ALLOWED_FIELDS.has(k))
  if (extra.length) return { ok: false, field: extra[0], code: 'UNEXPECTED_FIELD', error: `Unexpected field "${extra[0]}" — the settlement row, organizer and amounts are read from RegisterDesk's records, never from the request.` }
  if (b.action !== FINALIZE_LOSS_ACTION) return { ok: false, field: 'action', code: 'INVALID_ACTION', error: `action must be ${FINALIZE_LOSS_ACTION}.` }
  const r = parseFinancialReason(b.reason)
  if (!r.ok) return { ok: false, field: 'reason', code: r.code, error: r.error }
  if (typeof b.requestId !== 'string' || !REQUEST_ID_RE.test(b.requestId)) return { ok: false, field: 'requestId', code: 'INVALID_INPUT', error: 'requestId must be 8–80 letters, digits, _ or -.' }
  return { ok: true, disputeId, reason: r.reason, requestId: b.requestId }
}

/** The dispute's ptxId when it is a well-formed settlement-row id (never client-supplied). */
export const recordedPtxId = (dispute: Doc | null): string | null => { const p = str(dispute?.ptxId); return p && PTX_ID_RE.test(p) ? p : null }

/** PURE — is this a LEGACY understated summary (WS4-D3 Case B: applied, reversed false + debit 0, not reconstructed, net > 0)? */
export function isLegacyUnderstated(dispute: Doc, row: Doc | null): boolean {
  const loss = rec(dispute.loss)
  return dispute.lossApplied === true && loss.reversed === false && loss.debitedPaise === 0 && loss.source !== 'reconstructed'
    && row?.status === 'disputed' && (reversedNetOf(row) ?? 0) > 0
}

export type FinalizeMode = 'unfinalized' | 'legacy_understated'

export const FINALIZE_BLOCKER_LABEL: Record<string, string> = {
  not_found: 'No such dispute.',
  status_not_lost: 'The dispute is not lost.',
  loss_error_present: 'The reversal was refused (lossError) — the underlying data must be fixed first.',
  ptx_missing: 'The dispute names no valid settlement row.',
  row_missing: 'The settlement row does not exist.',
  row_not_disputed: 'The settlement row is not reversed by a dispute — there is no committed reversal to record.',
  row_identity_mismatch: 'The settlement row does not belong to this dispute (organizer / payment / registration).',
  nothing_to_finalize: 'The loss summary is already final.',
  attribution_ambiguous: 'Another dispute already holds this reversal — attribution is ambiguous.',
  reversal_amount_unreconstructible: 'The reversed amount cannot be reconstructed from the settlement row.',
  clawback_evidence_inconsistent: 'The row\'s clawback does not match this reversal — the evidence is inconsistent.',
}
export const finalizeBlockerLabel = (b: string) => FINALIZE_BLOCKER_LABEL[b] ?? b

/**
 * PURE — why the summary may NOT be finalized now (empty ⇒ it may), from records read in the transaction.
 * `othersHoldingReversal` = other disputes with lossApplied on the same row; `rebuilt` = reconstructLossSummary(row, clawback).
 */
export function finalizeBlockers(input: { disputeId: string; dispute: Doc | null; ptxId: string | null; row: Doc | null; othersHoldingReversal: number; rebuilt: LossReconstruction | null }): string[] {
  const { dispute: d, row } = input
  if (!d) return ['not_found']
  const b: string[] = []
  if (d.status !== 'lost') b.push('status_not_lost')
  if (str(d.lossError)) b.push('loss_error_present')
  if (!input.ptxId) b.push('ptx_missing')
  else if (!row) b.push('row_missing')
  else {
    if (row.status !== 'disputed') b.push('row_not_disputed')
    const org = str(d.organizerUid), regId = str(d.registrationId), pay = str(d.paymentId)
    const identityOk = !!org && row.organizerUid === org
      && (!regId || input.ptxId === `ptx_${regId}`)
      && (row.sourceId === undefined || row.sourceId === null || !regId || row.sourceId === regId)
      && (!str(row.gatewayPaymentId) || !pay || row.gatewayPaymentId === pay)
    if (!identityOk) b.push('row_identity_mismatch')
  }
  if (d.lossApplied === true && !isLegacyUnderstated(d, row)) b.push('nothing_to_finalize')
  if (input.othersHoldingReversal > 0) b.push('attribution_ambiguous')
  if (input.rebuilt?.ok) {
    if (input.rebuilt.summary.evidence === 'row_amounts_invalid') b.push('reversal_amount_unreconstructible')
    if (input.rebuilt.summary.evidence === 'clawback_not_this_reversal') b.push('clawback_evidence_inconsistent')
  }
  return [...new Set(b)]
}
