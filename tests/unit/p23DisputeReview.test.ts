// P2.3 · WS4-A — dispute review acknowledgement: the PURE eligibility rules and input validation, and SOURCE pins
// (review metadata + audit only; Super Admin; no financial action in the drawer). Transactions, idempotency, atomicity
// and "nothing financial changed" on real Firestore: tests/emulator/p23DisputeReview.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { acknowledgementBlockers, parseAcknowledgeInput, clawbackIdForRow, ACKNOWLEDGEABLE_REASONS, blockerLabel } from '@/lib/disputes/disputeReviewRules'
import { QUEUES } from '@/lib/finance/exceptions/inboxRules'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const ID = 'disp_1'
const won = { status: 'won', outcome: 'won', reviewOpen: true, reviewReasons: ['closed_without_outcome'], holdActive: false, protection: 'hold', ptxId: 'ptx_r1' }
const row = { status: 'completed', releaseStatus: 'pending', disputeHolds: {} }
const lost = { status: 'lost', outcome: 'lost', reviewOpen: true, reviewReasons: ['closed_without_outcome'], holdActive: false, lossApplied: true, ptxId: 'ptx_r1' }

describe('eligibility (acknowledgementBlockers)', () => {
  it('a FINAL dispute with nothing protected or pending and only evidence-only reasons may be acknowledged', () => {
    expect(acknowledgementBlockers(ID, won, row)).toEqual([])
    expect(acknowledgementBlockers(ID, lost, { ...row, status: 'disputed' })).toEqual([])
    expect(ACKNOWLEDGEABLE_REASONS).toEqual(['closed_without_outcome'])
  })
  it('refused while protection is active — on the record OR on the settlement row', () => {
    expect(acknowledgementBlockers(ID, { ...won, holdActive: true }, row)).toContain('protection_active')
    expect(acknowledgementBlockers(ID, { ...won, holdActive: true, protection: 'reservation' }, { ...row, releaseStatus: 'released' })).toContain('protection_active')
    expect(acknowledgementBlockers(ID, won, { ...row, disputeHolds: { [ID]: { amountPaise: 1 } } })).toEqual(['hold_on_settlement_row'])
    expect(acknowledgementBlockers(ID, won, null)).toEqual(['settlement_row_unreadable'])
  })
  it('refused when a loss is pending, unapplied, refused, or not reversed by this dispute', () => {
    expect(acknowledgementBlockers(ID, { ...lost, lossApplied: false }, row)).toContain('loss_not_applied')
    expect(acknowledgementBlockers(ID, lost, row)).toEqual(['ledger_not_reversed_by_this_dispute'])
    expect(acknowledgementBlockers(ID, { ...lost, lossError: 'REVERSAL_BUCKET_UNKNOWN:x' }, { ...row, status: 'disputed' })).toContain('loss_reversal_refused')
  })
  it('refused when the outcome is not final, contradictory or otherwise unresolved', () => {
    for (const status of ['open', 'review']) expect(acknowledgementBlockers(ID, { ...won, status }, row), status).toContain('outcome_not_final')
    expect(acknowledgementBlockers(ID, { ...won, lossApplied: true }, row)).toContain('contradictory_won_with_loss_applied')
    for (const r of ['won_after_lost', 'lost_after_won', 'partial_or_mismatched_dispute_amount', 'loss_reversal_refused', 'payment_unknown', 'won_while_in_review', 'ledger_reversed_otherwise'])
      expect(acknowledgementBlockers(ID, { ...won, reviewReasons: ['closed_without_outcome', r] }, row), r).toContain(`unresolved_reason:${r}`)
    expect(acknowledgementBlockers(ID, { ...won, unkeyed: true }, row)).toContain('unkeyed_record')
    expect(acknowledgementBlockers(ID, { ...won, reviewOpen: false }, row)).toEqual(['not_in_review'])
    expect(acknowledgementBlockers(ID, null, null)).toEqual(['not_found'])
    expect(blockerLabel('unresolved_reason:won_after_lost')).toBe('Unresolved review reason: won_after_lost')
  })
})

describe('input validation', () => {
  it('reason 3–500 characters (trimmed), requestId 8–80, a valid dispute id', () => {
    const ok = { disputeId: 'disp_1', reason: '  closed after the win  ', requestId: 'req_12345678' }
    expect(parseAcknowledgeInput(ok)).toEqual({ ok: true, disputeId: 'disp_1', reason: 'closed after the win', requestId: 'req_12345678' })
    for (const reason of [undefined, '', '  ab  ', 'x'.repeat(501), 42]) expect(parseAcknowledgeInput({ ...ok, reason }), String(reason)).toMatchObject({ ok: false, field: 'reason' })
    expect(parseAcknowledgeInput({ ...ok, reason: 'x'.repeat(500) })).toMatchObject({ ok: true })
    for (const requestId of ['short', 'a/b/c/d/e/f', undefined]) expect(parseAcknowledgeInput({ ...ok, requestId }), String(requestId)).toMatchObject({ ok: false, field: 'requestId' })
    for (const disputeId of ['', 'a/b', 'x'.repeat(101)]) expect(parseAcknowledgeInput({ ...ok, disputeId })).toMatchObject({ ok: false, field: 'disputeId' })
  })
})

describe('safety (SOURCE TEXT)', () => {
  const svc = src('lib/disputes/disputeReview.ts')
  const code = svc.replace(/^\s*\/\/.*$/gm, '')
  it('the acknowledgement writes ONLY the dispute record (review metadata) and its staged audit row', () => {
    expect(code.match(/tx\.(set|update|create|delete)\(/g)).toEqual(['tx.update('])
    expect(code).toContain('tx.update(ref, { reviewOpen: false, reviewAcknowledgement: entry, reviewAcknowledgements: history, updatedAt: FieldValue.serverTimestamp() })')
    expect(code).toContain("stageAdminAudit(tx, {"); expect(code).toContain("action: 'dispute.review_acknowledged', entityType: 'dispute'")
    expect(code).not.toMatch(/\.doc\([^)]*\)\.(set|update|create|delete)\(|\.add\(|batch\(|FieldValue\.(increment|delete)/)
    expect(code).not.toMatch(/from '@\/lib\/(firebase\/firestore\/(platformTransactions|revenueWallets)|clawbacks|refunds|settlements\/(releaseFunds|payoutReview)|disputes\/paymentDisputes)'/)
    expect(code).not.toMatch(/razorpay/i)
  })
  it('the clawback id mirrors clawbackService.clawbackId', () => {
    expect(src('lib/clawbacks/clawbackService.ts')).toContain('export const clawbackId = (transactionId: string) => `clawback_${transactionId}`')
    expect(clawbackIdForRow('ptx_r1')).toBe('clawback_ptx_r1')
  })
  it('the route: Super Admin on both methods, one action, no-store, no other method; the webhook is not involved', () => {
    const r = src('app/api/admin/disputes/[disputeId]/route.ts')
    expect(r.match(/const gate = await requireSuperAdmin\(req\)/g)).toHaveLength(2)
    expect(r).toContain("if (body.action !== 'acknowledge')")
    expect(r).not.toMatch(/export (async )?function (PUT|PATCH|DELETE)/); expect(r).toContain("'Cache-Control': 'no-store'")
    expect(r).not.toMatch(/handleDisputeEvent|reversePlatformTransactionAndDebit|touchExposureOnWallet/)
  })
  it('the drawer offers investigation and the acknowledgement only — no financial action', () => {
    const ui = src('components/admin/finance-operations/ExceptionInbox.tsx')
    const drawer = ui.slice(ui.indexOf('function DisputeDrawer('), ui.indexOf('export function TrackButton('))
    expect(drawer).toContain('(gateway-reported, UNVERIFIED)')
    expect(drawer).toContain('Investigation — no money moves'); expect(drawer).toContain('Administrative acknowledgement — review metadata only'); expect(drawer).toContain('Financial actions')
    expect(drawer.match(/method: 'POST'/g)).toHaveLength(1)
    expect(drawer).toContain("{ action: 'acknowledge', reason, requestId: rid() }")
    // WS4-B step 5: financial actions live ONLY in DisputeLossPanel (its own file, POST …/loss — pinned in p23DisputeLossView.test.ts)
    expect(drawer).toContain('<DisputeLossPanel disputeId={disputeId} onRefreshDrawer={() => setTick(t => t + 1)} />')
    expect(drawer).not.toMatch(/\/loss[`'"]/)
    expect(drawer).not.toMatch(/attendee|payer|email|phone/i)
    expect(drawer).not.toMatch(/>(Apply loss|Release (hold|protection)|Reverse|Waive|Refund)/i)
  })
  it('workflow links, audit vocabulary', () => {
    for (const k of ['disputes_review', 'disputes_loss_pending', 'disputes_protected']) expect(QUEUES.find(q => q.key === k)!.workflow, k).toMatchObject({ inPage: true, href: '/admin/finance/reconciliation' })
    expect(AUDIT_ACTIONS as readonly string[]).toContain('dispute.review_acknowledged')
    expect(isFinancialAuditEntry({ entityType: 'dispute', action: 'dispute.review_acknowledged' })).toBe(true)
  })
})
