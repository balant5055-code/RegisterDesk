// P2.3 · WS4-B step 2 — `finalize_loss_summary`: input validation, every eligibility blocker, and SOURCE guards proving the
// action is metadata-only and cannot reach any financial helper. Real Firestore: tests/emulator/p23DisputeLossFinalize.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseFinalizeInput, finalizeBlockers, isLegacyUnderstated, recordedPtxId } from '@/lib/disputes/disputeLossFinalizeRules'
import { reconstructLossSummary } from '@/lib/disputes/disputeLossSummary'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const PTX = 'ptx_reg1'
const row = (o: Record<string, unknown> = {}) => ({ status: 'disputed', organizerUid: 'org1', sourceId: 'reg1', gatewayPaymentId: 'pay_1', netSettlementPaise: 9_000, ...o })
const disp = (o: Record<string, unknown> = {}) => ({ status: 'lost', lossApplied: false, ptxId: PTX, organizerUid: 'org1', registrationId: 'reg1', paymentId: 'pay_1', ...o })
const B = (d: Record<string, unknown> | null, r: Record<string, unknown> | null = row(), others = 0, clawback: Record<string, unknown> | null = null) =>
  finalizeBlockers({ disputeId: 'd1', dispute: d, ptxId: recordedPtxId(d), row: r, othersHoldingReversal: others, rebuilt: r ? reconstructLossSummary({ ptxId: PTX, row: r, clawback }) : null })

describe('input validation', () => {
  const ok = { action: 'finalize_loss_summary', reason: '  Webhook stopped retrying after the reversal.  ', requestId: 'req_12345678' }
  it('a valid request (reason trimmed)', () => {
    expect(parseFinalizeInput('disp_1', ok)).toEqual({ ok: true, disputeId: 'disp_1', reason: 'Webhook stopped retrying after the reversal.', requestId: 'req_12345678' })
  })
  it('every other action is refused (resume / confirm are not implemented)', () => {
    for (const action of ['resume_pending_loss', 'confirm_full_loss', 'acknowledge', undefined, ''])
      expect(parseFinalizeInput('disp_1', { ...ok, action }), String(action)).toMatchObject({ ok: false, field: 'action', code: 'INVALID_ACTION' })
  })
  it('client-supplied financial / identity fields are REFUSED, never used', () => {
    for (const extra of ['ptxId', 'organizerUid', 'amountPaise', 'debitedPaise', 'paymentId'])
      expect(parseFinalizeInput('disp_1', { ...ok, [extra]: 'x' }), extra).toMatchObject({ ok: false, field: extra, code: 'UNEXPECTED_FIELD' })
  })
  it('reason 3–500, requestId 8–80, a valid dispute id, a JSON object', () => {
    for (const reason of [undefined, '', '  ', 'ab', 'x'.repeat(501)]) expect(parseFinalizeInput('disp_1', { ...ok, reason }), String(reason)).toMatchObject({ ok: false, field: 'reason' })
    expect(parseFinalizeInput('disp_1', { ...ok, reason: 'x'.repeat(500) })).toMatchObject({ ok: true })
    for (const requestId of ['short', 'a/b/c/d/e/f', undefined, 'x'.repeat(81)]) expect(parseFinalizeInput('disp_1', { ...ok, requestId }), String(requestId)).toMatchObject({ ok: false, field: 'requestId' })
    for (const id of ['', 'a/b', 'x'.repeat(101), 5]) expect(parseFinalizeInput(id, ok)).toMatchObject({ ok: false, field: 'disputeId' })
    for (const body of [null, [], 'x']) expect(parseFinalizeInput('disp_1', body)).toMatchObject({ ok: false, field: 'body' })
  })
})

describe('eligibility (finalizeBlockers)', () => {
  it('eligible: lost, not applied, its own disputed row, unambiguous, reconstructible — with or without a provable debit', () => {
    expect(B(disp())).toEqual([])
    expect(B(disp(), row(), 0, { reason: 'dispute', transactionId: PTX, organizerUid: 'org1', reversalAmountPaise: 9_000, recoveredAmountPaise: 4_000, outstandingAmountPaise: 5_000, status: 'recovered', createdAt: { seconds: 1, nanoseconds: 0 }, updatedAt: { seconds: 2, nanoseconds: 0 } })).toEqual([])   // debit unknown is still finalizable (null)
  })
  it('eligible: a LEGACY understated summary; NOT eligible: an accurate / reconstructed applied one', () => {
    const legacy = disp({ lossApplied: true, loss: { reversed: false, debitedPaise: 0, insolvent: false, rowStatus: 'disputed' } })
    expect(isLegacyUnderstated(legacy, row())).toBe(true); expect(B(legacy)).toEqual([])
    expect(B(disp({ lossApplied: true, loss: { reversed: true, debitedPaise: 9_000 } }))).toEqual(['nothing_to_finalize'])
    expect(B(disp({ lossApplied: true, loss: { reversed: true, debitedPaise: null, source: 'reconstructed', debitKnown: false } }))).toEqual(['nothing_to_finalize'])
    expect(B(disp({ lossApplied: true, loss: { reversed: false, debitedPaise: 0 } }), row({ gatewayPartialRefund: { reversedNetPaise: 9_000 } }))).toEqual(['nothing_to_finalize'])   // net 0: accurate
  })
  it('4–11 · refused: not found, not lost, lossError, no / missing / non-disputed row, identity mismatch, ambiguous, unreconstructible, inconsistent clawback', () => {
    expect(B(null)).toEqual(['not_found'])
    for (const status of ['open', 'won', 'review']) expect(B(disp({ status })), status).toContain('status_not_lost')
    expect(B(disp({ lossError: 'REVERSAL_BUCKET_UNKNOWN:x' }))).toContain('loss_error_present')
    expect(B(disp({ ptxId: null }), null)).toContain('ptx_missing'); expect(B(disp({ ptxId: '../x' }), null)).toContain('ptx_missing')
    expect(B(disp(), null)).toContain('row_missing')
    for (const status of ['completed', 'refunded', 'pending']) expect(B(disp(), row({ status })), status).toContain('row_not_disputed')
    for (const r of [row({ organizerUid: 'org2' }), row({ sourceId: 'reg9' }), row({ gatewayPaymentId: 'pay_9' })]) expect(B(disp(), r)).toContain('row_identity_mismatch')
    expect(B(disp({ registrationId: 'reg9' }))).toContain('row_identity_mismatch')            // ptxId ≠ ptx_{registrationId}
    expect(B(disp({ organizerUid: null }))).toContain('row_identity_mismatch')
    expect(B(disp(), row(), 1)).toContain('attribution_ambiguous')
    expect(B(disp(), row({ netSettlementPaise: -1 }))).toContain('reversal_amount_unreconstructible')
    expect(B(disp(), row(), 0, { reason: 'refund', transactionId: PTX, organizerUid: 'org1', reversalAmountPaise: 9_000 })).toContain('clawback_evidence_inconsistent')
  })
})

describe('metadata only — SOURCE guards', () => {
  const svc = src('lib/disputes/disputeLossFinalize.ts')
  const strip = (t: string) => t.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')                    // whole-line and trailing comments
  const code = strip(svc)
  const route = src('app/api/admin/disputes/[disputeId]/loss/route.ts')
  it('cannot invoke any reversal, wallet, clawback, payout or refund helper', () => {
    for (const t of [code, strip(route), strip(src('lib/disputes/disputeLossFinalizeRules.ts'))])
      expect(t).not.toMatch(/applyDisputeLoss|reversePlatformTransactionAndDebit|computeReversalDebit|writeClawbackOnShortfall|logClawbackEvent|revenueWallets|clawbackService|payoutReview|releaseFunds|lib\/refunds|organizerRevenueWallets|organizerWallets|walletTransactions|settlementRequests|razorpay/i)
    expect(code).not.toMatch(/from '@\/lib\/(firebase\/firestore\/platformTransactions|clawbacks|settlements|refunds|wallet)/)
  })
  it('writes ONLY the dispute summary, THIS dispute\'s hold and one staged audit row — after every read', () => {
    expect([...code.matchAll(/tx\.(set|update|create|delete)\(([\w.]+)/g)].map(m => `${m[1]}(${m[2]})`)).toEqual(['update(ref)', 'update(rowSnap.ref)'])
    expect(code).toContain('tx.update(ref, { lossApplied: true, holdActive: false, loss, updatedAt: FieldValue.serverTimestamp() })')
    expect(code).toContain('tx.update(rowSnap.ref, { [`disputeHolds.${input.disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })')
    expect(code.match(/stageAdminAudit\(tx,/g)).toHaveLength(1)
    expect(code).not.toMatch(/\.(set|update|create|delete|add)\(\{|batch\(/)
    const lastRead = Math.max(code.lastIndexOf('tx.get('), code.lastIndexOf('tx.getAll('))
    expect(lastRead).toBeLessThan(code.indexOf('tx.update('))
  })
  it('the settlement row is the dispute\'s OWN recorded ptxId; the attribution query is bounded; the summary is the D3 reconstruction', () => {
    expect(code).toContain('const ptxId = recordedPtxId(d)')
    expect(code).toContain(".where('ptxId', '==', ptxId).where('lossApplied', '==', true).limit(2)")
    expect(code).toContain('reconstructLossSummary({ ptxId, row, clawback:')
    expect(code).toContain("finalizedVia: 'super_admin'")
  })
  it('the route: Super Admin, POST only, no-store; the audit action exists and is financial', () => {
    expect(route).toContain('const gate = await requireSuperAdmin(req)')
    expect(route).not.toMatch(/export (async )?function (PUT|PATCH|DELETE)/)
    // step 5 (D1): a READ-ONLY GET exists — Super Admin, no-store, the loss view only; never a write or a financial helper
    const get = route.slice(route.indexOf('export async function GET('), route.indexOf('export async function POST('))
    expect(get.length).toBeGreaterThan(100)
    expect(get).toContain('const gate = await requireSuperAdmin(req)'); expect(get).toContain('readDisputeLossView(disputeId)'); expect(get).toContain('headers: NO_STORE')
    expect(get).not.toMatch(/applyDisputeLoss|resumePendingLoss|confirmFullLoss|finalizeLossSummary|reversePlatformTransactionAndDebit|req\.json|\.(set|update|create|delete|add)\(/)
    expect(route).toContain("'Cache-Control': 'no-store'")
    expect(AUDIT_ACTIONS as readonly string[]).toContain('dispute.loss_summary_finalized')
    expect(isFinancialAuditEntry({ entityType: 'dispute', action: 'dispute.loss_summary_finalized' })).toBe(true)
  })
})
