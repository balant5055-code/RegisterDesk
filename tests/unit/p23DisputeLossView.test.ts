// P2.3 · WS4-B step 5 — the Super Admin dispute LOSS VIEW and DisputeLossPanel: the pure processing / recommendation /
// fail-closed rules, the pure UI model (exact payload, request-id lifecycle, typed-amount string match, response reading), and
// SOURCE guards: the GET is read-only (one read-only transaction, bounded queries, no write, no financial helper, no PII), and
// the panel is the ONLY financial UI, posting only to …/loss with only the allowed fields, with no polling and no arithmetic.
// Real Firestore: tests/emulator/p23DisputeLossView.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { deriveLossProcessing, recommendLossAction, failClosedActions, LOSS_ACTION_KEYS, EVALUATION_UNAVAILABLE, requestIdTail } from '@/lib/disputes/disputeLossViewRules'
import { RESUME_LOCK_MS } from '@/lib/disputes/disputeLossResumeRules'
import {
  typedAmountMatches, amountToType, payloadOf, attemptFromForm, attemptMatchesForm, attemptFromRecovery, emptyForm, formMissing, interpretPost, PHASE_COPY,
  type LossForm,
} from '@/components/admin/finance-operations/disputeLossPanelModel'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const strip = (t: string) => t.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '').replace(/\{\/\*[^]*?\*\/\}/g, '')
const NOW = Date.UTC(2026, 10, 7, 12)
const ts = (ms: number) => ({ toMillis: () => ms })
const P = (lossResume: unknown, o: { rowStatus?: unknown; lossApplied?: unknown; nowMs?: number } = {}) => deriveLossProcessing({ lossResume, nowMs: o.nowMs ?? NOW, rowStatus: o.rowStatus ?? 'completed', lossApplied: o.lossApplied ?? false })
const live = (o: Record<string, unknown> = {}) => ({ generation: 2, requestId: 'req_owner_abcdef', state: 'executing', authorizedAt: ts(NOW - 120_000), executingAt: ts(NOW - 60_000), action: 'confirm_full_loss', ...o })

describe('processing phase — derived from the persisted record only', () => {
  it('idle / terminal / invalid', () => {
    expect(P(undefined).phase).toBe('idle'); expect(P(null).phase).toBe('idle')
    for (const s of ['completed', 'not_completed', 'refused']) expect(P(live({ state: s })).phase, s).toBe(s)
    expect(P({ requestId: 'legacy_req_1', state: 'not_completed' }).phase).toBe('not_completed')          // pre-fence terminal record
    for (const g of ['x', -1, 1.5, 0]) expect(P(live({ generation: g })).phase, String(g)).toBe('record_invalid')
    expect(P(live({ generation: undefined })).phase).toBe('record_invalid')
    expect(P(live({ state: 'paused' })).phase).toBe('record_invalid')
    expect(P(live({ executingAt: null })).phase).toBe('record_invalid')
    expect(P('x').phase).toBe('record_invalid')
  })
  it('live: authorized / executing / lease_expired at EXACTLY the lock boundary; committed / applied pending take precedence', () => {
    expect(P(live({ state: 'authorized' })).phase).toBe('authorized')
    expect(P(live())).toMatchObject({ phase: 'executing', generation: 2, requestIdTail: 'abcdef', action: 'confirm_full_loss', leaseExpired: false, leaseStartedAtMs: NOW - 60_000, leaseExpiresAtMs: NOW - 60_000 + RESUME_LOCK_MS })
    expect(P(live({ executingAt: ts(NOW - RESUME_LOCK_MS + 1) })).phase).toBe('executing')
    expect(P(live({ executingAt: ts(NOW - RESUME_LOCK_MS) })).phase).toBe('lease_expired')
    expect(P(live(), { rowStatus: 'disputed' })).toMatchObject({ phase: 'reversal_committed_completion_pending', leaseExpired: false })
    expect(P(live({ executingAt: ts(NOW - 2 * RESUME_LOCK_MS) }), { rowStatus: 'disputed' }).phase).toBe('reversal_committed_completion_pending')
    expect(P(live(), { rowStatus: 'disputed', lossApplied: true }).phase).toBe('loss_applied_completion_pending')
    expect(P(live({ action: undefined })).action).toBe('resume_pending_loss')                             // a pre-step-4 record is a resume
    for (const k of Object.keys(PHASE_COPY)) expect(['idle', 'authorized', 'executing', 'lease_expired', 'reversal_committed_completion_pending', 'loss_applied_completion_pending', 'completed', 'not_completed', 'refused', 'record_invalid']).toContain(k)
  })
  it('only the request-id TAIL is exposed by the processing view', () => {
    expect(requestIdTail('b5req_12345_abcdef')).toBe('abcdef'); expect(requestIdTail(null)).toBeNull()
    expect(JSON.stringify(P(live()))).not.toContain('req_owner_abcdef')
  })
})

describe('recommendation and fail-closed', () => {
  const e = (eligible: boolean) => ({ eligible })
  it('a recommendation ONLY when exactly one action is eligible', () => {
    expect(recommendLossAction({ finalize_loss_summary: e(false), resume_pending_loss: e(false), confirm_full_loss: e(true) })).toBe('confirm_full_loss')
    expect(recommendLossAction({ finalize_loss_summary: e(true), resume_pending_loss: e(false), confirm_full_loss: e(false) })).toBe('finalize_loss_summary')
    expect(recommendLossAction({ finalize_loss_summary: e(false), resume_pending_loss: e(false), confirm_full_loss: e(false) })).toBeNull()
    expect(recommendLossAction({ finalize_loss_summary: e(true), resume_pending_loss: e(true), confirm_full_loss: e(false) })).toBeNull()   // ambiguous
    expect(recommendLossAction({ finalize_loss_summary: e(true), resume_pending_loss: e(true), confirm_full_loss: e(true) })).toBeNull()
  })
  it('an unavailable evaluation blocks EVERY action with the stable blocker', () => {
    const a = failClosedActions()
    for (const k of LOSS_ACTION_KEYS) expect(a[k], k).toMatchObject({ eligible: false, blockers: [{ code: EVALUATION_UNAVAILABLE }], takeover: false, bookkeepingOnly: false })
    expect(recommendLossAction(a)).toBeNull()
  })
})

describe('UI model — exact payload, one request id per attempt, string-only amount confirmation', () => {
  const form = (o: Partial<LossForm> = {}): LossForm => ({ ...emptyForm('confirm_full_loss'), reason: 'Dashboard shows the loss.', dashboardVerified: true, typedAmount: '₹10,000.00', ...o })
  it('the typed amount must equal the server figure AS DISPLAYED (no parsing, no arithmetic)', () => {
    expect(amountToType(1_000_000)).toBe('₹10,000.00')
    expect(typedAmountMatches('₹10,000.00', 1_000_000)).toBe(true); expect(typedAmountMatches('  ₹10,000.00 ', 1_000_000)).toBe(true)
    for (const t of ['10000', '10,000.00', '₹10000.00', '₹10,000.0', '₹10,000.01', 'Rs 10,000.00', '']) expect(typedAmountMatches(t, 1_000_000), t).toBe(false)
    expect(typedAmountMatches('₹0.00', null)).toBe(false)
  })
  it('the review opens only when everything required is present', () => {
    expect(formMissing(form(), 1_000_000)).toEqual([])
    expect(formMissing(form({ reason: 'ab' }), 1_000_000)).toHaveLength(1)
    expect(formMissing(form({ dashboardVerified: false }), 1_000_000)).toHaveLength(1)
    expect(formMissing(form({ typedAmount: '10000' }), 1_000_000)).toHaveLength(1)
    expect(formMissing(form({ evidenceUrl: 'http://x.test' }), 1_000_000)).toHaveLength(1)
    expect(formMissing(form(), null)).toHaveLength(1)                                                       // no server figure → not available
    expect(formMissing({ ...emptyForm('finalize_loss_summary'), reason: 'Finalize it.' }, null)).toEqual([])   // metadata only: no attestation, no amount
  })
  it('the payload carries ONLY the allowed fields, with the server figure as received', () => {
    const a = attemptFromForm(form({ evidenceUrl: ' https://dashboard.razorpay.com/x ' }), 1_000_000, 'rq_1234567890')
    expect(payloadOf(a)).toEqual({ action: 'confirm_full_loss', reason: 'Dashboard shows the loss.', requestId: 'rq_1234567890', dashboardVerified: true, expectedReversalNetPaise: 1_000_000, evidenceUrl: 'https://dashboard.razorpay.com/x' })
    expect(payloadOf(attemptFromForm(form(), 1_000_000, 'rq_1234567890'))).toEqual({ action: 'confirm_full_loss', reason: 'Dashboard shows the loss.', requestId: 'rq_1234567890', dashboardVerified: true, expectedReversalNetPaise: 1_000_000 })
    expect(payloadOf(attemptFromForm({ ...emptyForm('finalize_loss_summary'), reason: ' Finalize it. ', evidenceUrl: 'https://x.test', typedAmount: 'x' }, 5, 'rq_1234567890'))).toEqual({ action: 'finalize_loss_summary', reason: 'Finalize it.', requestId: 'rq_1234567890' })
    for (const p of [payloadOf(a)]) for (const k of Object.keys(p)) expect(['action', 'reason', 'requestId', 'dashboardVerified', 'expectedReversalNetPaise', 'evidenceUrl']).toContain(k)
  })
  it('the SAME attempt (same id) while the form is unchanged; ANY change — action, reason, link, server figure — needs a new one', () => {
    const f = form(), a = attemptFromForm(f, 1_000_000, 'rq_1234567890')
    expect(attemptMatchesForm(a, { ...f }, 1_000_000)).toBe(true)
    expect(attemptMatchesForm(a, { ...f, reason: 'Another reason.' }, 1_000_000)).toBe(false)
    expect(attemptMatchesForm(a, { ...f, evidenceUrl: 'https://x.test' }, 1_000_000)).toBe(false)
    expect(attemptMatchesForm(a, { ...f, action: 'resume_pending_loss' }, 1_000_000)).toBe(false)
    expect(attemptMatchesForm(a, f, 999_999)).toBe(false)                                                    // the server figure changed
    expect(attemptMatchesForm(null, f, 1_000_000)).toBe(false)
    expect(attemptMatchesForm(a, { ...f, typedAmount: '₹10,000.00 ' }, 1_000_000)).toBe(true)               // typing is not part of the request
  })
  it('recovery re-sends the server-provided request unchanged (same id); an unknown action is refused', () => {
    const r = attemptFromRecovery({ action: 'resume_pending_loss', requestId: 'rq_recover_1', reason: 'Original reason.', expectedReversalNetPaise: 7_000, evidenceUrl: null })!
    expect(payloadOf(r)).toEqual({ action: 'resume_pending_loss', reason: 'Original reason.', requestId: 'rq_recover_1', dashboardVerified: true, expectedReversalNetPaise: 7_000 })
    expect(attemptFromRecovery({ action: 'finalize_loss_summary', requestId: 'x', reason: 'y', expectedReversalNetPaise: 1, evidenceUrl: null })).toBeNull()
    expect(attemptMatchesForm(r, form(), 7_000)).toBe(false)                                                // a recovery attempt is never reused for a form
  })
  it('responses: 200 success, 409 final refusal with blockers, 500 / network = interrupted (retry the SAME request), 400 error', () => {
    expect(interpretPost(200, { ok: true, replayed: false, outcome: 'reversal_completed', debitedPaise: 1_000_000 })).toEqual({ kind: 'success', text: 'Done: reversal completed · organizer debited ₹10,000.00.' })
    expect(interpretPost(200, { ok: true, replayed: true, mode: 'unfinalized', debitKnown: false, debitedPaise: null }).kind).toBe('success')
    expect(interpretPost(409, { code: 'NOT_CONFIRMABLE', error: 'x', blockers: [{ code: 'status_not_review', label: 'L' }] })).toEqual({ kind: 'refused', code: 'NOT_CONFIRMABLE', text: 'x', blockers: [{ code: 'status_not_review', label: 'L' }] })
    expect(interpretPost(409, { code: 'SUPERSEDED', error: 's' }).kind).toBe('refused')
    expect(interpretPost(500, { code: 'RESUME_INTERRUPTED', error: 'retry' })).toEqual({ kind: 'interrupted', text: 'retry' })
    expect(interpretPost(0, null).kind).toBe('interrupted')
    expect(interpretPost(400, { error: 'bad', field: 'reason' })).toEqual({ kind: 'error', text: 'bad' })
    expect(interpretPost(403, { error: 'no' }).kind).toBe('error')
  })
})

describe('SOURCE guards — the GET is read-only; the panel is the only financial UI', () => {
  const view = strip(src('lib/disputes/disputeLossView.ts'))
  const rules = strip(src('lib/disputes/disputeLossViewRules.ts'))
  const panel = strip(src('components/admin/finance-operations/DisputeLossPanel.tsx'))
  const model = strip(src('components/admin/finance-operations/disputeLossPanelModel.ts'))
  it('the view: ONE read-only transaction, no write, no audit, no financial helper, the existing rules reused', () => {
    expect(view.match(/adminDb\.runTransaction</g)).toHaveLength(1)
    expect(view).toContain('}, { readOnly: true })')
    expect(view).not.toMatch(/tx\.(set|update|create|delete)\(|\.(set|update|create|delete|add)\(\{|batch\(|stageAdminAudit|FieldValue|logAdminAction/)
    // (WS4-C: the view READS the organizer's revenue-wallet document for the partial action's exposure — one get, never a write
    //  (the no-write pin above) — so the guard names the wallet MODULE, not the collection)
    // (WS4-H: the view computes the payment's refundable gross with the PURE refund arithmetic — refundOperations has no Admin SDK
    //  and no write; every other refund module stays out)
    expect(view).not.toMatch(/applyDisputeLoss|applyDisputePartialLoss|resumePendingLoss|confirmFullLoss|confirmPartialLoss|finalizeLossSummary|reversePlatformTransactionAndDebit|clawbackService|firestore\/revenueWallets|payoutReview|releaseFunds|lib\/refunds\/(?!refundOperations')|organizerWallets|walletTransactions|razorpay|resolveChargebackReservation/i)
    expect(view).toContain("import { disputeChargebackGross, refundBalance } from '@/lib/refunds/refundOperations'")
    expect(src('lib/refunds/refundOperations.ts').match(/^(import|export) .* from .*$/gm)).toEqual(["import { disputePartialLostGross } from '@/lib/finance/ledgerReversal'", "export { DISPUTE_CHARGEBACKS_FIELD } from '@/lib/disputes/disputeChargebackReservation'"])
    expect(view.match(/organizerRevenueWallets/g)).toHaveLength(1)
    for (const f of ["readEligibility(tx, disputeId, d, ptxId, 'partial')", 'resumeBlockers({', 'resumeLockState(', 'resumeTakeoverRecoverable(', 'reconstructLossSummary({', 'finalizeBlockers({', 'deriveLossProcessing(', 'recommendLossAction(']) expect(view, f).toContain(f)
    expect(rules).not.toMatch(/adminDb|firebase-admin/)
  })
  it('the view: every query is bounded; the bounds are the approved ones', () => {
    expect(view).toContain('export const LOSS_VIEW_BOUNDS = { otherDisputes: 10, lostDeliveries: 20, deliveries: 25, audit: 30, attribution: 2 } as const')
    // every line that builds a query (where / orderBy) also bounds it, with the approved bound
    const queryLines = view.split('\n').filter(l => /\.(where|orderBy)\(/.test(l))
    expect(queryLines.length).toBe(3)                                                                         // attribution, deliveries, audit
    for (const l of queryLines) expect(l.trim(), l).toMatch(/\.limit\(LOSS_VIEW_BOUNDS\.(attribution|deliveries|audit)( \+ 1)?\)/)
    expect(view).not.toMatch(/\.listDocuments\(|\.listCollections\(|collectionGroup\(/)
    const resume = strip(src('lib/disputes/disputeLossResume.ts'))
    const re = resume.slice(resume.indexOf('export async function readEligibility('), resume.indexOf('async function observe('))
    expect(re).toContain(".where('ptxId', '==', ptxId).limit(10)"); expect(re).toContain(".where('eventType', '==', 'payment.dispute.lost').limit(20)")
  })
  it('the view: no payer PII, no payload, no secret is ever read into the response', () => {
    const code = view.replace(/\/\*[^]*?\*\//g, '')                                                          // doc comments out: code only
    // ('authorization_record_missing' is the recovery reason code naming the AUDIT record, not a header)
    expect(code).not.toMatch(/payerName|payerEmail|\bemail\b|phone|address|attendee|signature|authorization(?!_record_missing)|bearer|token|rawBody|bodySha256|payload/i)
  })
  it('the panel: the ONLY financial POST, to …/loss, with payloadOf(attempt) only; no polling, no timers, no automatic retry, no arithmetic', () => {
    expect(panel).toContain('const url = `/api/admin/disputes/${encodeURIComponent(disputeId)}/loss`')
    expect(panel.match(/(void|await) request</g)).toHaveLength(3)                                           // one GET site, the loss POST, (WS4-H) the reservation resolution POST
    expect(panel).toContain('const res = await request<Record<string, unknown>>(url, resolutionPayload(form, disputeId, id, r))')
    expect(panel).toContain("void request<{ view: DisputeLossView }>(url).then(")                            // the GET (no body)
    expect(panel).toContain('const r = await request<Record<string, unknown>>(url, payloadOf(attempt))')
    expect(panel).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|refetchInterval/)
    expect(panel).not.toMatch(/organizerUid:|ptxId:|paymentId:|amountPaise:/)                               // never sent
    for (const t of [panel, model]) expect(t).not.toMatch(/parseFloat|parseInt|Number\(|\*\s*100|\/\s*100|Math\.(?!random\(\))/)   // Math.random: the request-id fallback only
    expect(panel).toContain("if (o.kind === 'interrupted') { setInterruptedId(attempt.requestId); return }")   // keeps the SAME attempt
    expect(panel).toContain("attempt.requestId === interruptedId ? 'Retry the same request'")               // only THAT request is a retry
    expect(panel).toContain("if (o.kind === 'success') { setForm(null); setTypedRecovery(''); load() }")     // ONE read after success
  })
  it('only DisputeLossPanel posts to …/loss in the whole UI; the drawer mounts it; the acknowledgement stays the drawer\'s only POST', () => {
    const files: string[] = []
    const walk = (d: string) => { for (const e of readdirSync(join(process.cwd(), d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (/\.tsx?$/.test(e.name)) files.push(p) } }
    walk('components'); walk('app/(admin)')
    const posting = files.filter(f => /\/loss[`'"]/.test(src(f)))
    expect(posting).toEqual(['components/admin/finance-operations/DisputeLossPanel.tsx'])
    const inbox = strip(src('components/admin/finance-operations/ExceptionInbox.tsx'))
    expect(inbox).toContain("import DisputeLossPanel from '@/components/admin/finance-operations/DisputeLossPanel'")
    expect(inbox).toContain('<section aria-label="Financial actions" className="rounded-xl border border-border p-3">')
    expect([...inbox.matchAll(/\/api\/admin\/disputes\/[^`'"]*[`'"], \{ method: 'POST', body: \{ action: '(\w+)'/g)].map(m => m[1])).toEqual(['acknowledge'])
    for (const s of ['aria-label="Gateway evidence"', 'aria-label="RegisterDesk records"', 'aria-label="Review"', 'aria-label="Investigation"', 'aria-label="Acknowledge review"']) expect(inbox, s).toContain(s)
    expect(strip(src('app/(admin)/admin/clawbacks/PageClient.tsx'))).not.toMatch(/DisputeLossPanel|\/loss[`'"]/)   // that drawer is unchanged
  })
})
