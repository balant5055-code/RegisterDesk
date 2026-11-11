// P2.3 · WS4-B step 4 — `confirm_full_loss` (S5): the PURE confirm-mode rules (D1 strict allowlist, the S5 signature, WON
// evidence), the action-separated request fingerprint (resume's unchanged), the fence's action check, and SOURCE guards proving
// the confirmation runs the ONE fenced pipeline and becomes the dispute's outcome only after the reversal is proven applied.
// Real Firestore: tests/emulator/p23DisputeConfirmLoss.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  parseResumeInput, resumeBlockers, resumeRequestFingerprint, executionFenceVerdict, lossActionMode,
  CONFIRM_LOSS_ACTION, RESUME_LOSS_ACTION, CONFIRM_RESOLVABLE_REASONS, resumeBlockerLabel,
} from '@/lib/disputes/disputeLossResumeRules'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const strip = (t: string) => t.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
const NOW = Date.UTC(2026, 10, 7, 12)
const PTX = 'ptx_reg1'
// S5 exactly as the webhook leaves it: created by a CLOSED event (review), then a clean signed LOST recorded while in review
const s5 = (o: Record<string, unknown> = {}) => ({ status: 'review', reviewOpen: true, lossApplied: undefined, ptxId: PTX, orderId: 'order_1', paymentId: 'pay_1', registrationId: 'reg1', organizerUid: 'org1', amountPaise: 9_000, reviewReasons: ['closed_without_outcome', 'lost_while_in_review'], events: { payment_dispute_closed: { entityStatus: 'closed', amountPaise: 9_000 }, payment_dispute_lost: { entityStatus: 'lost', amountPaise: 9_000, phase: 'chargeback' } }, ...o })
const row = (o: Record<string, unknown> = {}) => ({ status: 'completed', organizerUid: 'org1', sourceId: 'reg1', gatewayPaymentId: 'pay_1', netSettlementPaise: 8_000, releaseStatus: 'released', ...o })
const intent = (o: Record<string, unknown> = {}) => ({ amount: 9_000, paymentId: 'pay_1', registrationId: 'reg1', gatewayRefundsPaise: {}, ...o })
const B = (o: { d?: Record<string, unknown> | null; r?: Record<string, unknown> | null; i?: Record<string, unknown> | null; others?: Array<{ id: string; status: unknown; lossApplied: unknown }>; deliveries?: Array<{ amountPaise: unknown }>; expected?: number; mode?: 'resume' | 'confirm' } = {}) => {
  const d = o.d === undefined ? s5() : o.d
  return resumeBlockers({ disputeId: 'd1', requestId: 'req_aaaaaaaa', nowMs: NOW, expectedReversalNetPaise: o.expected ?? 8_000, dispute: d, ptxId: d && typeof d.ptxId === 'string' && /^ptx_/.test(d.ptxId) ? d.ptxId : null, row: o.r === undefined ? row() : o.r, intent: o.i === undefined ? intent() : o.i, intentId: 'order_1', others: o.others ?? [], othersCapped: false, lostDeliveries: o.deliveries ?? [], mode: o.mode ?? 'confirm' }).blockers
}
const ok = { reason: 'Dashboard shows the chargeback lost; the LOST arrived while in review.', requestId: 'req_12345678', dashboardVerified: true, expectedReversalNetPaise: 8_000 }

describe('input: confirm_full_loss is its own action; resume_pending_loss is unchanged', () => {
  it('the confirm parser accepts only confirm_full_loss and tags the request; the resume parser is exactly as before', () => {
    expect(parseResumeInput('d1', { ...ok, action: CONFIRM_LOSS_ACTION }, CONFIRM_LOSS_ACTION)).toEqual({ ok: true, req: { disputeId: 'd1', reason: ok.reason, requestId: ok.requestId, dashboardVerified: true, expectedReversalNetPaise: 8_000, evidenceUrl: null, action: CONFIRM_LOSS_ACTION } })
    expect(parseResumeInput('d1', { ...ok, action: RESUME_LOSS_ACTION })).toEqual({ ok: true, req: { disputeId: 'd1', reason: ok.reason, requestId: ok.requestId, dashboardVerified: true, expectedReversalNetPaise: 8_000, evidenceUrl: null } })   // no action field
    expect(parseResumeInput('d1', { ...ok, action: RESUME_LOSS_ACTION }, CONFIRM_LOSS_ACTION)).toMatchObject({ ok: false, field: 'action', code: 'INVALID_ACTION' })
    expect(parseResumeInput('d1', { ...ok, action: CONFIRM_LOSS_ACTION })).toMatchObject({ ok: false, field: 'action', code: 'INVALID_ACTION' })
    expect(lossActionMode({ action: CONFIRM_LOSS_ACTION })).toBe('confirm'); expect(lossActionMode({})).toBe('resume'); expect(lossActionMode({ action: 'x' })).toBe('resume')
  })
  it('the same validation applies: attestation, reason, requestId, amount, https evidence, and NO client identity / amounts', () => {
    const c = (b: Record<string, unknown>) => parseResumeInput('d1', { ...ok, action: CONFIRM_LOSS_ACTION, ...b }, CONFIRM_LOSS_ACTION)
    for (const v of [undefined, false, 'true']) expect(c({ dashboardVerified: v }), String(v)).toMatchObject({ ok: false, code: 'DASHBOARD_VERIFICATION_REQUIRED' })
    expect(c({ reason: 'ab' })).toMatchObject({ ok: false, field: 'reason' })
    expect(c({ requestId: 'short' })).toMatchObject({ ok: false, field: 'requestId' })
    for (const v of [0, -1, 1.5, '8000']) expect(c({ expectedReversalNetPaise: v }), String(v)).toMatchObject({ ok: false, field: 'expectedReversalNetPaise' })
    expect(c({ evidenceUrl: 'http://x.test/' })).toMatchObject({ ok: false, field: 'evidenceUrl' })
    for (const k of ['ptxId', 'organizerUid', 'paymentId', 'amountPaise', 'status', 'reviewOpen', 'lossApplied']) expect(c({ [k]: 1 }), k).toMatchObject({ ok: false, field: k, code: 'UNEXPECTED_FIELD' })
  })
  it('fingerprint: resume\'s is byte-identical to the pre-step-4 formula; confirm\'s differs for the same input', () => {
    const r = (parseResumeInput('d1', { ...ok, action: RESUME_LOSS_ACTION }) as { req: Parameters<typeof resumeRequestFingerprint>[0] }).req
    const legacy = createHash('sha256').update(JSON.stringify([RESUME_LOSS_ACTION, r.disputeId, r.reason, r.expectedReversalNetPaise, r.evidenceUrl, r.dashboardVerified])).digest('hex')
    expect(resumeRequestFingerprint(r)).toBe(legacy)
    const c = (parseResumeInput('d1', { ...ok, action: CONFIRM_LOSS_ACTION }, CONFIRM_LOSS_ACTION) as { req: Parameters<typeof resumeRequestFingerprint>[0] }).req
    expect(resumeRequestFingerprint(c)).not.toBe(legacy)
    expect(resumeRequestFingerprint(c)).toBe(createHash('sha256').update(JSON.stringify([CONFIRM_LOSS_ACTION, c.disputeId, c.reason, c.expectedReversalNetPaise, c.evidenceUrl, c.dashboardVerified])).digest('hex'))
  })
})

describe('eligibility in confirm mode — D1 strict: only lost_while_in_review + closed_without_outcome are non-blocking', () => {
  it('eligible: an S5 dispute (review, LOST recorded while in review), every financial condition clean now', () => {
    expect(CONFIRM_RESOLVABLE_REASONS).toEqual(['lost_while_in_review', 'closed_without_outcome'])
    expect(B()).toEqual([])
    expect(B({ d: s5({ reviewReasons: ['lost_while_in_review'] }) })).toEqual([])
    expect(B({ deliveries: [{ amountPaise: 9_000 }, { amountPaise: 9_000 }] })).toEqual([])
  })
  it('the S5 signature and status are required; WON evidence is a contradiction', () => {
    for (const status of ['lost', 'open', 'won']) expect(B({ d: s5({ status }) }), status).toContain('status_not_review')
    expect(B({ d: s5({ reviewReasons: ['closed_without_outcome'] }) })).toContain('lost_while_in_review_missing')
    expect(B({ d: s5({ reviewReasons: [] }) })).toContain('lost_while_in_review_missing')
    expect(B({ d: s5({ events: { ...s5().events, payment_dispute_won: { entityStatus: 'won', amountPaise: 9_000 } } }) })).toContain('contradictory_won_evidence')
    expect(resumeBlockerLabel('contradictory_won_evidence')).toMatch(/WON/)
  })
  it('every other review reason — a lookalike S5 with ANY non-allowlisted reason — stays blocking', () => {
    for (const r of ['settlement_state_unknown', 'settlement_row_missing', 'payment_intent_missing', 'intent_payment_mismatch', 'identity_unverified', 'partial_or_mismatched_dispute_amount',
      'manual_refund_present', 'ledger_already_reversed', 'lost_amount_changed', 'lost_amount_ambiguous', 'lost_after_won', 'won_after_lost', 'won_while_in_review', 'delivery_identity_conflict',
      'loss_attribution_ambiguous', 'loss_reversal_refused', 'ledger_reversed_otherwise', 'payment_entity_mismatch', 'anything_new'])
      expect(B({ d: s5({ reviewReasons: ['closed_without_outcome', 'lost_while_in_review', r] }) }), r).toContain(`unresolved_reason:${r}`)
  })
  it('the shared financial rules are applied unchanged (identity, evidence, amounts, refunds, attribution, expected net, lossError)', () => {
    expect(B({ d: null })).toEqual(['not_found'])
    expect(B({ d: s5({ lossApplied: true }) })).toContain('loss_already_applied')
    expect(B({ d: s5({ lossError: 'REVERSAL_BUCKET_UNKNOWN:x' }) })).toContain('loss_error_present')
    expect(B({ r: row({ status: 'disputed' }) })).toContain('row_not_completed')
    expect(B({ r: null })).toContain('row_missing')
    expect(B({ i: intent({ paymentId: 'pay_9' }) })).toContain('identity_mismatch')
    expect(B({ r: row({ organizerUid: 'org9' }) })).toContain('identity_mismatch')
    expect(B({ d: s5({ events: { payment_dispute_closed: {} } }) })).toContain('lost_evidence_missing')
    expect(B({ d: s5({ amountPaise: 8_000 }) })).toContain('lost_amount_differs_from_dispute')
    expect(B({ deliveries: [{ amountPaise: 9_000 }, { amountPaise: 4_000 }] })).toContain('lost_delivery_amount_conflict')
    expect(B({ i: intent({ gatewayRefundsPaise: { r1: 1_000 } }) })).toContain('partial_or_mismatched_dispute_amount')   // WS4-C stays blocked
    expect(B({ r: row({ manualRefund: { reversedNetPaise: 1 } }) })).toContain('manual_refund_present')
    expect(B({ others: [{ id: 'd2', status: 'lost', lossApplied: true }] })).toContain('attribution_ambiguous')
    expect(B({ others: [{ id: 'd2', status: 'lost', lossApplied: false }] })).toContain('competing_pending_loss')
    expect(B({ expected: 7_999 })).toContain('expected_amount_mismatch')
  })
  it('resume mode is unchanged on the same records: an S5 dispute is NOT resumable (status, review reasons)', () => {
    const r = B({ mode: 'resume' })
    expect(r).toContain('status_not_lost'); expect(r).toContain('unresolved_reason:lost_while_in_review')
    expect(r).not.toContain('status_not_review')
    const lost = s5({ status: 'lost', reviewReasons: [] })
    expect(B({ d: lost, mode: 'resume' })).toEqual([])                                                    // an S4 dispute: resumable…
    expect(B({ d: lost })).toEqual(expect.arrayContaining(['status_not_review', 'lost_while_in_review_missing']))   // …never confirmable
  })
})

describe('the execution fence checks the authorized ACTION', () => {
  const lr = (o: Record<string, unknown> = {}) => ({ generation: 2, requestId: 'req_owner_1', state: 'executing', claimGeneration: 2, fingerprint: 'fp', ptxId: PTX, ...o })
  const V = (o: Record<string, unknown>, action?: string) => executionFenceVerdict({ lossResume: lr(o), requestId: 'req_owner_1', generation: 2, fingerprint: 'fp', ptxId: PTX, authorizationValid: true, action })
  it('a confirm ticket runs only a confirm record; a resume ticket only a resume record (absent action = resume)', () => {
    expect(V({ action: CONFIRM_LOSS_ACTION }, CONFIRM_LOSS_ACTION)).toBeNull()
    expect(V({ action: RESUME_LOSS_ACTION }, RESUME_LOSS_ACTION)).toBeNull()
    expect(V({}, undefined)).toBeNull(); expect(V({}, RESUME_LOSS_ACTION)).toBeNull()
    expect(V({ action: RESUME_LOSS_ACTION }, CONFIRM_LOSS_ACTION)).toBe('state_invalid')
    expect(V({}, CONFIRM_LOSS_ACTION)).toBe('state_invalid')
    expect(V({ action: CONFIRM_LOSS_ACTION }, RESUME_LOSS_ACTION)).toBe('state_invalid')
    expect(V({ action: CONFIRM_LOSS_ACTION }, undefined)).toBe('state_invalid')
  })
})

describe('SOURCE guards — one fenced pipeline; the outcome is written only after the money', () => {
  const code = strip(src('lib/disputes/disputeLossResume.ts'))
  it('confirmFullLoss is the same pipeline: still ONE applyDisputeLoss call, always with the fence', () => {
    expect(code.match(/applyDisputeLoss\(/g)).toHaveLength(1)
    expect(code).toContain('refused = (await applyDisputeLoss(input.disputeId, a.ticket.ptxId, { fence: resumeExecutionFence(input, a.ticket) })).refused')
    const fn = code.slice(code.indexOf('export async function confirmFullLoss('), code.indexOf('export async function resumePendingLoss('))
    expect(fn).toContain('return resumePendingLoss(input)')
    expect(fn).not.toMatch(/runTransaction|\.update\(|applyDisputeLoss/)
  })
  it("status 'lost' / outcome / review closure / adminConfirmation are written ONLY by the owner's completion, ONLY when the loss is proven applied", () => {
    expect(code.match(/status: 'lost'/g)).toHaveLength(2)                                                     // the write + the recovery VIEW below
    expect(code.match(/status: 'lost', outcome: 'lost'/g)).toHaveLength(1)                                    // the only write
    expect(code.match(/reviewOpen: false/g)).toHaveLength(1)
    expect(code.match(/adminConfirmation: \{/g)).toHaveLength(1)
    const comp = code.slice(code.indexOf('export async function completeResume('), code.indexOf('export async function confirmFullLoss('))
    expect(comp).toContain("const succeeded = lossApplied && (outcome === 'reversal_completed' || outcome === 'recovered_committed_reversal' || outcome === 'already_applied')")
    // WS4-C — confirm AND partial turn the review into a recorded loss, through the same single write
    expect(comp).toContain("const confirmation = confirmsReview(mode) && succeeded ? {")
    expect(code).toContain("const confirmsReview = (mode: LossActionMode) => mode === 'confirm' || mode === 'partial'")
    const fence = comp.indexOf("if (own !== 'owner' || !RESUME_LIVE_STATES.includes(String(lr.state)) || !claimHeld) {")
    expect(fence).toBeGreaterThan(0); expect(fence).toBeLessThan(comp.indexOf("status: 'lost', outcome: 'lost'"))   // the ownership fence precedes it
    for (const stage of ['export async function authorizeResume(', 'export async function claimResume(', 'export function resumeExecutionFence(']) {
      const s = code.slice(code.indexOf(stage), code.indexOf('\n}\n', code.indexOf(stage)))
      expect(s, stage).not.toMatch(/status: 'lost'|reviewOpen: false|adminConfirmation|reviewResolution|outcome: 'lost'/)
    }
    expect(comp).toContain("blockers = finalizeBlockers({ disputeId, dispute: mode === 'confirm' ? { ...dd, status: 'lost' } : dd, ptxId, row, othersHoldingReversal: others.length, rebuilt })")
  })
  it('D4 audit: separate authorization and success facts; the success fact only when succeeded', () => {
    expect(code).toContain("export const CONFIRM_AUTHORIZED_ACTION = 'dispute.full_loss_confirm_authorized' as const")
    expect(code).toContain("export const CONFIRM_CONFIRMED_ACTION = 'dispute.full_loss_confirmed' as const")
    expect(code).toContain("action: succeeded && mode === 'confirm' ? CONFIRM_CONFIRMED_ACTION : succeeded && mode === 'partial' ? PARTIAL_CONFIRMED_ACTION : RESUME_COMPLETED_ACTION")
    for (const a of ['dispute.full_loss_confirm_authorized', 'dispute.full_loss_confirmed']) {
      expect(AUDIT_ACTIONS as readonly string[]).toContain(a)
      expect(isFinancialAuditEntry({ entityType: 'dispute', action: a })).toBe(true)
    }
  })
  it('the route dispatches the three actions; finalize and resume unchanged; the webhook\'s loss call is unfenced and untouched', () => {
    const r = strip(src('app/api/admin/disputes/[disputeId]/loss/route.ts'))
    expect(r).toContain('const r = await resumePendingLoss({ ...p.req, adminUid: gate.uid })')
    expect(r).toContain('const p = parseResumeInput(disputeId, body, CONFIRM_LOSS_ACTION)')
    expect(r).toContain('const r = await confirmFullLoss({ ...p.req, action: CONFIRM_LOSS_ACTION, adminUid: gate.uid })')
    expect(r).toContain('const p = parseFinalizeInput(disputeId, body)')
    expect(r).toContain('const gate = await requireSuperAdmin(req)')
    expect(r).not.toMatch(/export (async )?function (PUT|PATCH|DELETE)/)
    // step 5 (D1): a READ-ONLY GET exists — Super Admin, no-store, the loss view only; never a write or a financial helper
    const get = r.slice(r.indexOf('export async function GET('), r.indexOf('export async function POST('))
    expect(get.length).toBeGreaterThan(100)
    expect(get).toContain('const gate = await requireSuperAdmin(req)'); expect(get).toContain('readDisputeLossView(disputeId)'); expect(get).toContain('headers: NO_STORE')
    expect(get).not.toMatch(/applyDisputeLoss|resumePendingLoss|confirmFullLoss|finalizeLossSummary|reversePlatformTransactionAndDebit|req\.json|\.(set|update|create|delete|add)\(/)
    expect(r).not.toMatch(/applyDisputeLoss|reversePlatformTransactionAndDebit/)
    const w = strip(src('lib/disputes/paymentDisputes.ts'))
    expect(w).toContain('const applied = await applyDisputeLoss(ev.disputeId, run.reverse)')
    expect(w).not.toMatch(/confirm_full_loss|CONFIRM_LOSS_ACTION/)
  })
})
