// P2.3 · WS4-B step 3 — `resume_pending_loss`: input validation, the recorded-LOST evidence rules, identity, the canonical
// amounts, every eligibility blocker, the request fingerprint, and SOURCE guards proving the ONLY money path is the existing
// applyDisputeLoss (and never on the recovery path). Real Firestore: tests/emulator/p23DisputeLossResume.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseResumeInput, resumeBlockers, resumeCanonical, resumeRequestFingerprint, RESUME_LOCK_MS, resumeGenerationOf, resumeLockState, resumeOwnership, resumeTakeoverRecoverable, timestampMillis, executionFenceVerdict, executionFenceOf, ExecutionFenceError } from '@/lib/disputes/disputeLossResumeRules'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const strip = (t: string) => t.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
const NOW = Date.UTC(2026, 10, 6, 12)
const ts = (ms: number) => ({ toMillis: () => ms })                                     // a Firestore Timestamp's shape
const PTX = 'ptx_reg1'
const disp = (o: Record<string, unknown> = {}) => ({ status: 'lost', lossApplied: false, ptxId: PTX, orderId: 'order_1', paymentId: 'pay_1', registrationId: 'reg1', organizerUid: 'org1', amountPaise: 9_000, reviewReasons: [], events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 9_000, phase: 'chargeback' } }, ...o })
const row = (o: Record<string, unknown> = {}) => ({ status: 'completed', organizerUid: 'org1', sourceId: 'reg1', gatewayPaymentId: 'pay_1', netSettlementPaise: 8_000, releaseStatus: 'released', ...o })
const intent = (o: Record<string, unknown> = {}) => ({ amount: 9_000, paymentId: 'pay_1', registrationId: 'reg1', gatewayRefundsPaise: {}, ...o })
const B = (o: { d?: Record<string, unknown> | null; r?: Record<string, unknown> | null; i?: Record<string, unknown> | null; others?: Array<{ id: string; status: unknown; lossApplied: unknown }>; capped?: boolean; deliveries?: Array<{ amountPaise: unknown }>; expected?: number; requestId?: string } = {}) => {
  const d = o.d === undefined ? disp() : o.d
  return resumeBlockers({ disputeId: 'd1', requestId: o.requestId ?? 'req_aaaaaaaa', nowMs: NOW, expectedReversalNetPaise: o.expected ?? 8_000, dispute: d, ptxId: d && typeof d.ptxId === 'string' && /^ptx_/.test(d.ptxId) ? d.ptxId : null, row: o.r === undefined ? row() : o.r, intent: o.i === undefined ? intent() : o.i, intentId: 'order_1', others: o.others ?? [], othersCapped: o.capped ?? false, lostDeliveries: o.deliveries ?? [] }).blockers
}

describe('input validation', () => {
  const ok = { action: 'resume_pending_loss', reason: 'Webhook retries exhausted; Dashboard shows the loss.', requestId: 'req_12345678', dashboardVerified: true, expectedReversalNetPaise: 8_000 }
  it('a valid request; an https evidence link is accepted and normalised', () => {
    expect(parseResumeInput('d1', ok)).toEqual({ ok: true, req: { disputeId: 'd1', reason: ok.reason, requestId: ok.requestId, dashboardVerified: true, expectedReversalNetPaise: 8_000, evidenceUrl: null } })
    expect(parseResumeInput('d1', { ...ok, evidenceUrl: 'https://dashboard.razorpay.com/app/disputes/disp_1' })).toMatchObject({ ok: true, req: { evidenceUrl: 'https://dashboard.razorpay.com/app/disputes/disp_1' } })
  })
  it('client-supplied identity / amounts / bucket / clawback are REFUSED, never used', () => {
    for (const k of ['ptxId', 'organizerUid', 'paymentId', 'disputedPaise', 'amountPaise', 'bucket', 'debitedPaise', 'clawbackPaise']) expect(parseResumeInput('d1', { ...ok, [k]: 1 }), k).toMatchObject({ ok: false, field: k, code: 'UNEXPECTED_FIELD' })
  })
  it('attestation required; expected amount a positive integer; https only; reason / requestId validated', () => {
    for (const v of [undefined, false, 'true', 1]) expect(parseResumeInput('d1', { ...ok, dashboardVerified: v }), String(v)).toMatchObject({ ok: false, field: 'dashboardVerified', code: 'DASHBOARD_VERIFICATION_REQUIRED' })
    for (const v of [0, -1, 1.5, '8000', null]) expect(parseResumeInput('d1', { ...ok, expectedReversalNetPaise: v }), String(v)).toMatchObject({ ok: false, field: 'expectedReversalNetPaise' })
    for (const u of ['http://x.test/a', 'javascript:alert(1)', 'ftp://x.test', 'https://user:pw@x.test/', 'not a url', 'https://x.test/' + 'a'.repeat(500)]) expect(parseResumeInput('d1', { ...ok, evidenceUrl: u }), u).toMatchObject({ ok: false, field: 'evidenceUrl' })
    expect(parseResumeInput('d1', { ...ok, reason: 'ab' })).toMatchObject({ ok: false, field: 'reason' })
    expect(parseResumeInput('d1', { ...ok, requestId: 'short' })).toMatchObject({ ok: false, field: 'requestId' })
    expect(parseResumeInput('d1', { ...ok, action: 'confirm_full_loss' })).toMatchObject({ ok: false, field: 'action' })
  })
  it('the request fingerprint changes with ANY input (so a reused requestId with other input is detected)', () => {
    const base = (parseResumeInput('d1', ok) as { req: Parameters<typeof resumeRequestFingerprint>[0] }).req
    const fp = resumeRequestFingerprint(base)
    expect(resumeRequestFingerprint({ ...base })).toBe(fp)
    for (const change of [{ reason: 'Another reason here.' }, { expectedReversalNetPaise: 7_999 }, { evidenceUrl: 'https://x.test/' }, { disputeId: 'd2' }]) expect(resumeRequestFingerprint({ ...base, ...change }), JSON.stringify(change)).not.toBe(fp)
  })
})

describe('eligibility (resumeBlockers) — no broader than the webhook\'s full-loss rule', () => {
  it('eligible: lost, pending, own completed row, matching identity, recorded LOST = dispute amount = remaining charge, expected = server figure', () => {
    expect(B()).toEqual([])
    expect(B({ deliveries: [{ amountPaise: 9_000 }, { amountPaise: 9_000 }] })).toEqual([])
    expect(B({ d: disp({ reviewReasons: ['closed_without_outcome'] }) })).toEqual([])
  })
  it('the canonical figures come from the records (partial refunds respected)', () => {
    expect(resumeCanonical(disp(), intent(), row())).toEqual({ lostAmountPaise: 9_000, chargedPaise: 9_000, remainingChargePaise: 9_000, reversedNetPaise: 8_000 })
    expect(resumeCanonical(disp(), intent({ gatewayRefundsPaise: { r1: 1_000 }, manualRefundsPaise: { m: 500 } }), row({ gatewayPartialRefund: { reversedNetPaise: 900 } }))).toEqual({ lostAmountPaise: 9_000, chargedPaise: 9_000, remainingChargePaise: 7_500, reversedNetPaise: 7_100 })
  })
  it('refused, by name: state, row, identity, evidence, amounts, reasons, attribution, lock, expected amount', () => {
    expect(B({ d: null })).toEqual(['not_found'])
    for (const status of ['open', 'won', 'review']) expect(B({ d: disp({ status }) }), status).toContain('status_not_lost')    // LOST-after-WON keeps status 'won'
    expect(B({ d: disp({ lossApplied: true }) })).toContain('loss_already_applied')
    expect(B({ d: disp({ lossError: 'REVERSAL_BUCKET_UNKNOWN:x' }) })).toContain('loss_error_present')
    expect(B({ d: disp({ ptxId: null }), r: null })).toContain('ptx_missing')
    expect(B({ r: null })).toContain('row_missing')
    for (const status of ['disputed', 'refunded', 'pending']) expect(B({ r: row({ status }) }), status).toContain('row_not_completed')
    expect(B({ i: null })).toContain('intent_missing')
    for (const o of [{ i: intent({ paymentId: 'pay_9' }) }, { i: intent({ registrationId: 'reg9' }) }, { r: row({ organizerUid: 'org9' }) }, { r: row({ gatewayPaymentId: 'pay_9' }) }, { r: row({ sourceId: 'reg9' }) }, { d: disp({ registrationId: 'reg9' }) }])
      expect(B(o), JSON.stringify(o)).toContain('identity_mismatch')
    expect(B({ d: disp({ events: {} }) })).toContain('lost_evidence_missing')
    expect(B({ d: disp({ events: { payment_dispute_lost: { entityStatus: 'closed', amountPaise: 9_000 } } }) })).toContain('lost_evidence_status_invalid')
    expect(B({ d: disp({ events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 0 } } }) })).toContain('lost_amount_invalid')
    expect(B({ d: disp({ amountPaise: 8_000 }) })).toContain('lost_amount_differs_from_dispute')
    expect(B({ deliveries: [{ amountPaise: 9_000 }, { amountPaise: 6_000 }] })).toContain('lost_delivery_amount_conflict')
    // a PARTIAL loss (the recorded LOST is less than the charge left) and a manual refund — the webhook's own blockers
    expect(B({ d: disp({ amountPaise: 5_000, events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: 5_000 } } }) })).toContain('partial_or_mismatched_dispute_amount')
    expect(B({ r: row({ manualRefund: { reversedNetPaise: 1 } }) })).toContain('manual_refund_present')
    for (const r of ['lost_amount_changed', 'lost_amount_ambiguous', 'lost_after_won', 'won_after_lost', 'delivery_identity_conflict', 'loss_attribution_ambiguous', 'loss_reversal_refused', 'ledger_reversed_otherwise', 'payment_entity_mismatch'])
      expect(B({ d: disp({ reviewReasons: [r] }) }), r).toContain(`unresolved_reason:${r}`)
    expect(B({ others: [{ id: 'd2', status: 'lost', lossApplied: true }] })).toContain('attribution_ambiguous')
    expect(B({ others: [{ id: 'd2', status: 'lost', lossApplied: false }] })).toContain('competing_pending_loss')
    expect(B({ others: [{ id: 'd2', status: 'open', lossApplied: undefined }] })).toEqual([])                             // an open dispute does not block (webhook parity)
    expect(B({ capped: true })).toContain('attribution_unverifiable')
    expect(B({ d: disp({ lossResume: { generation: 1, state: 'authorized', requestId: 'req_other_1', authorizedAt: ts(NOW - 60_000) } }) })).toContain('another_resume_in_progress')
    expect(B({ d: disp({ lossResume: { generation: 1, state: 'executing', requestId: 'req_other_1', authorizedAt: ts(NOW - RESUME_LOCK_MS * 2), executingAt: ts(NOW - 60_000) } }) })).toContain('another_resume_in_progress')   // the claim renews the lease
    expect(B({ d: disp({ lossResume: { generation: 1, state: 'authorized', requestId: 'req_other_1', authorizedAt: ts(NOW - RESUME_LOCK_MS - 1) } }) })).toEqual([])   // a stale lock may be taken over
    expect(B({ d: disp({ lossResume: { generation: 'x', state: 'authorized', requestId: 'req_other_1', authorizedAt: ts(NOW - 60_000) } }) })).toContain('resume_state_invalid')
    expect(B({ expected: 7_999 })).toContain('expected_amount_mismatch')
    expect(B({ r: row({ netSettlementPaise: -5 }) })).toContain('reversed_net_unknown')
  })
})

describe('the ONLY money path is the existing applyDisputeLoss — SOURCE guards', () => {
  const code = strip(src('lib/disputes/disputeLossResume.ts'))
  it('one call to applyDisputeLoss, with the dispute\'s RECORDED ptxId, only on the "reversal" path; no other financial helper', () => {
    expect(code.match(/applyDisputeLoss\(/g)).toHaveLength(1)
    expect(code).toContain("refused = (await applyDisputeLoss(input.disputeId, a.ticket.ptxId, { fence: resumeExecutionFence(input, a.ticket) })).refused")
    expect(code.indexOf("if (c.claim.path === 'reversal') {")).toBeLessThan(code.indexOf('refused = (await applyDisputeLoss('))
    expect(code).toContain('const ptxId = recordedResumePtxId(d)')
    expect(code).not.toMatch(/reversePlatformTransactionAndDebit|computeReversalDebit|writeClawbackOnShortfall|logClawbackEvent|revenueWallets|clawbackService|payoutReview|releaseFunds|lib\/refunds|organizerRevenueWallets|organizerWallets|walletTransactions|settlementRequests|razorpay/i)
  })
  it('the recovery path (row already disputed) never calls the reversal — only the D3 reconstruction with the step-2 rules', () => {
    const fin = code.slice(code.indexOf("if (path === 'finalize_only' && !lossApplied) {"), code.indexOf("} else if (path === 'reversal') {"))
    expect(fin.length).toBeGreaterThan(100)
    expect(fin).toContain('reconstructLossSummary({ ptxId, row, clawback:')
    expect(fin).toContain('blockers = finalizeBlockers({')
    expect(fin).not.toMatch(/applyDisputeLoss|reversePlatformTransactionAndDebit/)
  })
  it('A writes only the authorization; the CLAIM only state executing; C only the outcome (+ the D3 summary on recovery); a superseded request only its own audit', () => {
    expect([...code.matchAll(/tx\.(set|update|create|delete)\(([\w.]+)/g)].map(m => `${m[1]}(${m[2]})`)).toEqual(['update(ref)', 'update(ref)', 'update(ref)', 'update(rowSnap.ref)', 'update(ref)', 'update(rowSnap.ref)', 'update(intentRef)', 'update(ref)'])   // WS4-C: + the partial recovery's own summary / hold writes; WS4-H: + the full recovery's own reservation conversion
    expect(code).toContain("if (intentRef && ownEntry.state === 'full_pending') tx.update(intentRef, { [`${DISPUTE_CHARGEBACKS_FIELD}.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })")
    expect(code.match(/stageAdminAudit\(tx,/g)).toHaveLength(3)
    // step 4: the authorization / success facts are chosen by the request's mode (resume keeps its own names)
    expect(code).toContain('action: authorizedActionFor(mode)'); expect(code).toContain("const authorizedActionFor = (mode: LossActionMode) => (mode === 'confirm' ? CONFIRM_AUTHORIZED_ACTION : mode === 'partial' ? PARTIAL_AUTHORIZED_ACTION : RESUME_AUTHORIZED_ACTION)")
    expect(code).toContain("action: succeeded && mode === 'confirm' ? CONFIRM_CONFIRMED_ACTION : succeeded && mode === 'partial' ? PARTIAL_CONFIRMED_ACTION : RESUME_COMPLETED_ACTION"); expect(code).toContain('action: RESUME_SUPERSEDED_ACTION')
    const sup = code.slice(code.indexOf('function stageSuperseded('), code.indexOf('export async function authorizeResume('))
    expect(sup.length).toBeGreaterThan(200); expect(sup).not.toMatch(/tx\.(set|update|delete)\(/)                    // never touches lossResume / money
    const comp = code.slice(code.indexOf('export async function completeResume('), code.indexOf('export async function resumePendingLoss('))
    const fence = comp.indexOf("if (own !== 'owner' || !RESUME_LIVE_STATES.includes(String(lr.state)) || !claimHeld) {")
    expect(fence).toBeGreaterThan(0); expect(fence).toBeLessThan(comp.indexOf('finalizeWrite?.()'))                   // the fence precedes every authoritative write
    expect(code).not.toContain('initiatedReversal: a.path')                                                              // attribution is never inferred from the path
    expect(code).not.toMatch(/Date\.now\(\)/)                                                                                   // leases on server time only
    expect(code).not.toMatch(/\.(set|update|create|delete|add)\(\{|batch\(/)
  })
  it('the route dispatches resume to its own parser; finalize stays the step-2 path; Super Admin; no-store; POST only', () => {
    const r = strip(src('app/api/admin/disputes/[disputeId]/loss/route.ts'))
    expect(r).toContain('const gate = await requireSuperAdmin(req)')
    expect(r).toContain('const r = await resumePendingLoss({ ...p.req, adminUid: gate.uid })')
    expect(r).toContain('const p = parseFinalizeInput(disputeId, body)')
    expect(r).not.toMatch(/export (async )?function (PUT|PATCH|DELETE)/)
    // step 5 (D1): a READ-ONLY GET exists — Super Admin, no-store, the loss view only; never a write or a financial helper
    const get = r.slice(r.indexOf('export async function GET('), r.indexOf('export async function POST('))
    expect(get.length).toBeGreaterThan(100)
    expect(get).toContain('const gate = await requireSuperAdmin(req)'); expect(get).toContain('readDisputeLossView(disputeId)'); expect(get).toContain('headers: NO_STORE')
    expect(get).not.toMatch(/applyDisputeLoss|resumePendingLoss|confirmFullLoss|finalizeLossSummary|reversePlatformTransactionAndDebit|req\.json|\.(set|update|create|delete|add)\(/)
    expect(r).not.toMatch(/applyDisputeLoss|reversePlatformTransactionAndDebit/)
    for (const a of ['dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded']) {
      expect(AUDIT_ACTIONS as readonly string[]).toContain(a)
      expect(isFinancialAuditEntry({ entityType: 'dispute', action: a })).toBe(true)
    }
  })
})

describe('the FENCE — generation, server-time lease, ownership, takeover recovery (pure)', () => {
  const live = (o: Record<string, unknown> = {}) => ({ generation: 3, requestId: 'req_owner_1', state: 'authorized', authorizedAt: ts(NOW - 60_000), ...o })
  it('generation: absent = 0; a positive integer; malformed / missing on a live record = invalid (fail closed); a pre-fence TERMINAL record = 0', () => {
    expect(resumeGenerationOf(undefined)).toBe(0); expect(resumeGenerationOf(null)).toBe(0)
    expect(resumeGenerationOf(live())).toBe(3)
    for (const g of [0, -1, 1.5, '2', null, NaN, Number.MAX_SAFE_INTEGER + 1, {}]) expect(resumeGenerationOf(live({ generation: g })), String(g)).toBeNull()
    expect(resumeGenerationOf({ requestId: 'r', state: 'authorized' })).toBeNull()
    expect(resumeGenerationOf({ requestId: 'r', state: 'executing' })).toBeNull()
    for (const st of ['completed', 'refused', 'not_completed']) expect(resumeGenerationOf({ requestId: 'r', state: st }), st).toBe(0)
    expect(resumeGenerationOf('x')).toBeNull(); expect(resumeGenerationOf([])).toBeNull()
  })
  it('lease: held strictly below RESUME_LOCK_MS of SERVER time; takeover at exactly the boundary; executing leases from executingAt', () => {
    expect(resumeLockState(undefined, 'req_new_1', NOW)).toBe('free')
    expect(resumeLockState(live({ authorizedAt: ts(NOW - RESUME_LOCK_MS + 1) }), 'req_new_1', NOW)).toBe('held')
    expect(resumeLockState(live({ authorizedAt: ts(NOW - RESUME_LOCK_MS) }), 'req_new_1', NOW)).toBe('expired')
    expect(resumeLockState(live({ authorizedAt: ts(NOW - RESUME_LOCK_MS - 1) }), 'req_new_1', NOW)).toBe('expired')
    expect(resumeLockState(live({ state: 'executing', authorizedAt: ts(NOW - 3 * RESUME_LOCK_MS), executingAt: ts(NOW - 1_000) }), 'req_new_1', NOW)).toBe('held')
    expect(resumeLockState(live({ state: 'executing', executingAt: ts(NOW - RESUME_LOCK_MS) }), 'req_new_1', NOW)).toBe('expired')
    expect(resumeLockState(live(), 'req_owner_1', NOW)).toBe('own')
    for (const st of ['completed', 'refused', 'not_completed']) expect(resumeLockState(live({ state: st }), 'req_new_1', NOW), st).toBe('free')
    expect(resumeLockState(live({ authorizedAt: NOW - 10 * RESUME_LOCK_MS }), 'req_new_1', NOW)).toBe('invalid')     // a client-clock number never proves expiry
    expect(resumeLockState(live({ authorizedAt: undefined }), 'req_new_1', NOW)).toBe('invalid')
    expect(resumeLockState(live({ state: 'executing', executingAt: null }), 'req_new_1', NOW)).toBe('invalid')
    expect(resumeLockState(live({ state: 'paused' }), 'req_new_1', NOW)).toBe('invalid')
    expect(resumeLockState(live({ generation: 'x' }), 'req_new_1', NOW)).toBe('invalid')
    expect(resumeLockState(live(), 'req_new_1', NaN)).toBe('invalid')
    expect(timestampMillis(ts(5))).toBe(5); expect(timestampMillis(5)).toBeNull(); expect(timestampMillis({ toMillis: () => 'x' })).toBeNull()
  })
  it('ownership: requestId AND generation; a takeover supersedes; a malformed record or ticket is invalid, never owner', () => {
    expect(resumeOwnership(live(), 'req_owner_1', 3)).toBe('owner')
    expect(resumeOwnership(live(), 'req_owner_1', 2)).toBe('superseded')
    expect(resumeOwnership(live({ requestId: 'req_new_1', generation: 4 }), 'req_owner_1', 3)).toBe('superseded')
    expect(resumeOwnership(live({ generation: 'x' }), 'req_owner_1', 3)).toBe('invalid')
    expect(resumeOwnership(undefined, 'req_owner_1', 3)).toBe('invalid')
    for (const g of [null, undefined, 0, 1.5, '3']) expect(resumeOwnership(live(), 'req_owner_1', g), String(g)).toBe('invalid')
  })
  it('takeover recovery: only an EXPIRED lease, only a reversal already committed, only the "already reversed" blockers', () => {
    const rec3 = ['loss_already_applied', 'row_not_completed', 'ledger_already_reversed']
    expect(resumeTakeoverRecoverable(rec3, 'expired', 'disputed')).toBe(true)
    expect(resumeTakeoverRecoverable(['row_not_completed', 'ledger_already_reversed'], 'expired', 'disputed')).toBe(true)
    expect(resumeTakeoverRecoverable(rec3, 'held', 'disputed')).toBe(false)
    expect(resumeTakeoverRecoverable(rec3, 'free', 'disputed')).toBe(false)
    expect(resumeTakeoverRecoverable(rec3, 'expired', 'refunded')).toBe(false)
    expect(resumeTakeoverRecoverable([...rec3, 'unresolved_reason:won_after_lost'], 'expired', 'disputed')).toBe(false)
    expect(resumeTakeoverRecoverable([...rec3, 'expected_amount_mismatch'], 'expired', 'disputed')).toBe(false)
    expect(resumeTakeoverRecoverable([], 'expired', 'disputed')).toBe(false)
  })
})

describe('the EXECUTION fence inside the canonical reversal transaction', () => {
  const lr = (o: Record<string, unknown> = {}) => ({ generation: 2, requestId: 'req_owner_1', state: 'executing', claimGeneration: 2, fingerprint: 'fp', ptxId: 'ptx_reg1', ...o })
  const V = (o: Record<string, unknown> = {}, t: Partial<{ requestId: string; generation: number; fingerprint: string; ptxId: string; authorizationValid: boolean }> = {}) =>
    executionFenceVerdict({ lossResume: lr(o), requestId: 'req_owner_1', generation: 2, fingerprint: 'fp', ptxId: 'ptx_reg1', authorizationValid: true, ...t })
  it('ownership verdict: only the holder of THIS generation\'s execution claim passes; everything else fails closed', () => {
    expect(V()).toBeNull()
    expect(V({ generation: 3, requestId: 'req_new_1' })).toBe('superseded')                                     // taken over
    expect(V({}, { generation: 1 })).toBe('superseded')                                                          // an older generation of the same request
    expect(V({}, { requestId: 'req_other_1' })).toBe('superseded')
    for (const g of ['x', -1, 1.5, 0, null]) expect(V({ generation: g }), String(g)).toBe('state_invalid')
    expect(V({ generation: undefined })).toBe('state_invalid')                                                   // live record without a generation
    expect(executionFenceVerdict({ lossResume: undefined, requestId: 'req_owner_1', generation: 2, fingerprint: 'fp', ptxId: 'ptx_reg1', authorizationValid: true })).toBe('state_invalid')
    expect(V({ fingerprint: 'other' })).toBe('state_invalid'); expect(V({ fingerprint: undefined })).toBe('state_invalid')
    expect(V({ ptxId: 'ptx_other' })).toBe('state_invalid')
    expect(V({}, { authorizationValid: false })).toBe('state_invalid')
    expect(V({ state: 'authorized' })).toBe('claim_not_held'); expect(V({ state: 'completed' })).toBe('claim_not_held')
    expect(V({ claimGeneration: 1 })).toBe('claim_not_held'); expect(V({ claimGeneration: undefined })).toBe('claim_not_held')
  })
  it('the rejection is distinguishable and never matches the reversal-refusal pattern (so it never writes lossError)', () => {
    const e = new ExecutionFenceError('ineligible', ['status_not_lost', 'unresolved_reason:won_after_lost'])
    expect(e.message).toBe('EXECUTION_FENCED:ineligible:status_not_lost,unresolved_reason:won_after_lost')
    expect(/^(MANUAL_REFUND_PRESENT|REVERSAL_BUCKET_UNKNOWN)/.test(e.message)).toBe(false)
    expect(executionFenceOf(e)).toEqual({ kind: 'ineligible', blockers: ['status_not_lost', 'unresolved_reason:won_after_lost'] })
    expect(executionFenceOf(new Error(new ExecutionFenceError('superseded').message))).toEqual({ kind: 'superseded', blockers: [] })   // re-wrapped
    for (const x of [new Error('UNAVAILABLE: x'), new Error('MANUAL_REFUND_PRESENT:ptx'), new Error('EXECUTION_FENCED:bogus'), 'EXECUTION_FENCED:superseded', null]) expect(executionFenceOf(x), String(x)).toBeNull()
  })
  it('platformTransactions: the fence is OPTIONAL, runs right after the row read and before every other read and write, through a read-only reader', () => {
    const p = strip(src('lib/firebase/firestore/platformTransactions.ts'))
    const start = p.indexOf('export async function reversePlatformTransactionAndDebit(')
    const fn = p.slice(start, p.indexOf('\n  return result\n}', start))
    expect(fn.length).toBeGreaterThan(1000)
    expect(fn).toContain('opts?:     ReverseAndDebitOptions,')
    expect(fn).toContain("newStatus: Extract<PlatformTransactionStatus, 'refunded' | 'disputed'> = 'refunded',")      // default unchanged
    const rowRead = fn.indexOf('const snap = await tx.get(txRef)'), fence = fn.indexOf('await opts.fence(reader)')
    expect(rowRead).toBeGreaterThan(0); expect(fence).toBeGreaterThan(rowRead)
    expect(fn.indexOf('if (opts?.fence) {')).toBeGreaterThan(rowRead)
    for (const later of ['if (!snap.exists) {', "if (data.status === 'refunded' || data.status === 'disputed') {", 'MANUAL_REFUND_PRESENT', 'const walletSnap = await tx.get(walletRef)', 'readOpenPayoutRequests(tx', 'stagePayoutReviews(', 'tx.update(walletRef', 'writeClawbackOnShortfall(tx', 'tx.update(txRef']) expect(fn.indexOf(later), later).toBeGreaterThan(fence)
    expect(fn).toContain("const reader: ReversalFenceReader = { get: tx.get.bind(tx) as ReversalFenceReader['get'], getAll: tx.getAll.bind(tx) as ReversalFenceReader['getAll'] }")
    expect(p).toContain("export type ReversalFenceReader = Pick<FirebaseFirestore.Transaction, 'get' | 'getAll'>")
    expect(fn.match(/opts\b/g)).toHaveLength(3)                                                                    // the parameter + the two fence references, nothing else
  })
  it('every OTHER reversal caller is unchanged (no options); the webhook\'s dispute call passes no fence', () => {
    for (const [f, call] of [
      ['app/api/webhooks/razorpay/route.ts', 'await reversePlatformTransactionAndDebit(`ptx_${registrationId}`)'],
      ['app/api/organizer/registrations/[registrationId]/refund/route.ts', 'await reversePlatformTransactionAndDebit(`ptx_${registrationId}`)'],
      ['app/api/admin/failed-refunds/[id]/retry/route.ts', 'await reversePlatformTransactionAndDebit(`ptx_${registrationId}`)'],
      ['lib/payments/registrationReconciliation.ts', 'await reversePlatformTransactionAndDebit(d.ptxId)'],
    ] as const) {
      const t = src(f)
      expect(t, f).toContain(call)
      expect([...t.matchAll(/reversePlatformTransactionAndDebit\(([^)]*)\)/g)].map(m => m[1]).filter(a => a.split(',').length > 1), f).toEqual([])
    }
    expect(strip(src('lib/disputes/paymentDisputes.ts'))).toContain('const applied = await applyDisputeLoss(ev.disputeId, run.reverse)')
    const code = strip(src('lib/disputes/disputeLossResume.ts'))
    const fence = code.slice(code.indexOf('export function resumeExecutionFence('), code.indexOf('export async function completeResume('))
    expect(fence).toContain('executionFenceVerdict({'); expect(fence).toContain('resumeBlockers({ ...e,'); expect(fence).toContain('skipLock: true')
    expect(fence).not.toMatch(/\.(set|update|create|delete|add)\(|stageAdminAudit|tx\./)                         // reads only, through the reader
  })
})
