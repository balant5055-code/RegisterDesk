// P2.3 · WS3 — REPORT-ONLY refund recovery: the PURE rules (eligibility, evidence classification), the run bounds kept
// identical to the existing sweep conventions, and SOURCE pins (gateway READS only, writes only the evidence record and
// its audit row, Super Admin, report-only on the server). Persistence, backoff, leases, concurrency, audit and "no
// financial state changes" on real Firestore: tests/emulator/p23RefundRecovery.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  recoveryEligibility, classifyRecoveryEvidence, recoveryQueue, recoveryCheckId, splitRecoveryCheckId, recoveryBackoffMs,
  RECOVERY_LOOKUP_TIMEOUT_MS, RECOVERY_MAX_CONSECUTIVE_TIMEOUTS, RECOVERY_BUDGET_MS, RECOVERY_MAX_CANDIDATES, RECOVERY_CLASS_LABEL,
  type GatewayRead,
} from '@/lib/refunds/refundRecoveryRules'
import type { RefundOperation } from '@/lib/refunds/refundOperations'
import { QUEUES, LISTINGS } from '@/lib/finance/exceptions/inboxRules'
import { caseIdFor } from '@/lib/finance/exceptions/caseRules'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const H = 3_600_000, NOW = Date.UTC(2026, 10, 6, 12)
const op = (o: Partial<RefundOperation>): RefundOperation => ({ operationId: 'rop_abcdefgh1', kind: 'partial', amountPaise: 500, status: 'initiating', refundId: null, by: 'u', createdAtMs: NOW - 3 * H, leaseUntilMs: NOW - 2 * H, gatewayAttemptedAtMs: NOW - 2 * H, ...o })
const none = new Set<string>()
const ok = (value: unknown): GatewayRead => ({ state: 'ok', value })
const list = (...items: unknown[]) => ok({ entity: 'collection', count: items.length, items })
const rf = (id: string, amount: number, status = 'processed', opId?: string) => ({ id, amount, status, ...(opId ? { notes: { refundOperationId: opId } } : {}) })
const pay = (amount_refunded: number) => ok({ id: 'pay_1', amount_refunded })
const cls = (o: Partial<Parameters<typeof classifyRecoveryEvidence>[0]>) => classifyRecoveryEvidence({ op: { operationId: 'rop_abcdefgh1', refundId: null, amountPaise: 500 }, listing: list(), payment: pay(0), localCountedPaise: 0, ...o })

describe('candidate discovery: eligibility', () => {
  it('attempted, no refund id: only after the lease expired AND ≥ 30 min since the attempt', () => {
    expect(recoveryEligibility(op({}), { countedRefundIds: none, nowMs: NOW })).toEqual({ eligible: true, type: 'attempt_unlinked', sinceMs: NOW - 2 * H })
    expect(recoveryEligibility(op({ gatewayAttemptedAtMs: NOW - 10 * 60_000, leaseUntilMs: NOW - 60_000 }), { countedRefundIds: none, nowMs: NOW })).toEqual({ eligible: false, reason: 'too_recent', eligibleAtMs: NOW + 20 * 60_000 })
    expect(recoveryEligibility(op({ leaseUntilMs: NOW + 60_000 }), { countedRefundIds: none, nowMs: NOW })).toEqual({ eligible: false, reason: 'lease_active', eligibleAtMs: NOW + 60_000 })
    expect(recoveryEligibility(op({ gatewayAttemptedAtMs: null }), { countedRefundIds: none, nowMs: NOW })).toMatchObject({ eligible: false, reason: 'never_sent' })
  })
  it('initiated (refund id known): unconfirmed after 24 h; a refund the payment already counts is not a candidate; terminal operations never are', () => {
    const ini = op({ status: 'initiated', refundId: 'rfnd_1', gatewayAttemptedAtMs: NOW - 25 * H })
    expect(recoveryEligibility(ini, { countedRefundIds: none, nowMs: NOW })).toEqual({ eligible: true, type: 'initiated_unconfirmed', sinceMs: NOW - 25 * H })
    expect(recoveryEligibility({ ...ini, gatewayAttemptedAtMs: NOW - 23 * H }, { countedRefundIds: none, nowMs: NOW })).toMatchObject({ eligible: false, reason: 'too_recent', eligibleAtMs: NOW + H })
    expect(recoveryEligibility({ ...ini, gatewayAttemptedAtMs: null, createdAtMs: NOW - 30 * H }, { countedRefundIds: none, nowMs: NOW })).toMatchObject({ eligible: true, sinceMs: NOW - 30 * H })
    expect(recoveryEligibility(ini, { countedRefundIds: new Set(['rfnd_1']), nowMs: NOW })).toMatchObject({ eligible: false, reason: 'already_counted' })
    for (const status of ['processed', 'failed'] as const) expect(recoveryEligibility(op({ status }), { countedRefundIds: none, nowMs: NOW })).toMatchObject({ eligible: false, reason: 'not_in_flight' })
  })
  it('deterministic record ids (one per operation)', () => {
    expect(recoveryCheckId('order_ABC', 'rop_abcdefgh1')).toBe('order_ABC:rop_abcdefgh1')
    expect(splitRecoveryCheckId('order_ABC:rop_abcdefgh1')).toEqual({ orderId: 'order_ABC', operationId: 'rop_abcdefgh1' })
    for (const [o, i] of [['a/b', 'rop_abcdefgh1'], ['order', 'short'], ['', 'rop_abcdefgh1']]) expect(recoveryCheckId(o, i)).toBeNull()
    expect(caseIdFor('domain', 'refund_recovery:order_ABC:rop_abcdefgh1')).toBe('domain~refund_recovery:order_ABC:rop_abcdefgh1')
  })
})

describe('gateway evidence: matching and classification', () => {
  it('matches ONLY by the operation identifiers (linked refund id, else notes.refundOperationId) — never by amount', () => {
    expect(cls({ listing: list(rf('rfnd_x', 500)), payment: pay(500) })).toMatchObject({ classification: 'no_match', conclusive: false, matched: null })
    expect(cls({ listing: list(rf('rfnd_n', 500, 'processed', 'rop_abcdefgh1')), payment: pay(500), localCountedPaise: 0 })).toMatchObject({ classification: 'match_found', conclusive: true, matched: { refundId: 'rfnd_n', amountPaise: 500, gatewayStatus: 'processed' } })
    expect(cls({ op: { operationId: 'rop_abcdefgh1', refundId: 'rfnd_l', amountPaise: 500 }, listing: list(rf('rfnd_l', 500, 'pending')), payment: pay(500) })).toMatchObject({ classification: 'match_found', detail: 'gateway_status_pending', matched: { refundId: 'rfnd_l' } })
  })
  it('PARTIAL refund evidence (other refunds on the payment) and FULL refund evidence', () => {
    const partial = cls({ listing: list(rf('rfnd_old', 700), rf('rfnd_n', 500, 'pending', 'rop_abcdefgh1')), payment: pay(1200), localCountedPaise: 700 })
    expect(partial).toMatchObject({ classification: 'match_found', listedLiveRefundsPaise: 1200, listedProcessedPaise: 700, gatewayAmountRefundedPaise: 1200, localCountedPaise: 700 })
    const full = cls({ op: { operationId: 'rop_abcdefgh1', refundId: null, amountPaise: 2000 }, listing: list(rf('rfnd_f', 2000, 'processed', 'rop_abcdefgh1')), payment: pay(2000) })
    expect(full).toMatchObject({ classification: 'match_found', matched: { amountPaise: 2000 } })
    expect(cls({ listing: list(rf('rfnd_f', 2000, 'failed', 'rop_abcdefgh1')), payment: pay(0) })).toMatchObject({ classification: 'counter_mismatch', detail: 'matched_refund_amount_differs_from_operation' })
  })
  it('a FULL page (100) is possibly truncated → inconclusive, even when a match is on it', () => {
    const items = Array.from({ length: 100 }, (_, i) => rf(`rfnd_${i}`, 1))
    expect(cls({ listing: list(...items), payment: pay(100) })).toMatchObject({ classification: 'possibly_truncated', conclusive: false, possiblyTruncated: true, listedCount: 100 })
    items[5] = rf('rfnd_m', 500, 'processed', 'rop_abcdefgh1')
    expect(cls({ listing: list(...items), payment: pay(599) })).toMatchObject({ classification: 'possibly_truncated', conclusive: false, matched: { refundId: 'rfnd_m' } })
    expect(cls({ listing: list(...items.slice(0, 99)), payment: pay(98 + 500) })).toMatchObject({ classification: 'match_found' })
  })
  it('failed and timed-out reads are inconclusive (never "no refund")', () => {
    for (const [listing, payment, detail] of [
      [{ state: 'failed' }, pay(0), 'refund_list_unreadable'], [{ state: 'timeout' }, pay(0), 'refund_list_timeout'],
      [ok({ items: 'x' }), pay(0), 'refund_list_unreadable'], [ok({ items: [{ id: 'r', amount: -1 }] }), pay(0), 'refund_list_malformed'],
      [list(), { state: 'failed' }, 'payment_unreadable'], [list(), { state: 'timeout' }, 'payment_timeout'], [list(), { state: 'skipped' }, 'payment_not_read'], [list(), ok({}), 'payment_unreadable'],
    ] as Array<[GatewayRead, GatewayRead, string]>) expect(cls({ listing, payment }), detail).toMatchObject({ classification: 'gateway_read_failed', conclusive: false, detail })
  })
  it('counter mismatches are inconclusive', () => {
    expect(cls({ listing: list(rf('rfnd_n', 500, 'processed', 'rop_abcdefgh1')), payment: pay(900) })).toMatchObject({ classification: 'counter_mismatch', detail: 'payment_amount_refunded_differs_from_listed_refunds', matched: { refundId: 'rfnd_n' } })
    expect(cls({ listing: list(), payment: pay(300) })).toMatchObject({ classification: 'counter_mismatch' })
    expect(cls({ listing: list(rf('rfnd_a', 300)), payment: pay(300), localCountedPaise: 800 })).toMatchObject({ classification: 'counter_mismatch', detail: 'local_confirmed_refunds_exceed_gateway_processed' })
  })
  it('two candidate refunds, or a note naming the operation but not its linked refund → conflicting (inconclusive)', () => {
    expect(cls({ listing: list(rf('r1', 500, 'processed', 'rop_abcdefgh1'), rf('r2', 500, 'processed', 'rop_abcdefgh1')), payment: pay(1000) })).toMatchObject({ classification: 'conflicting_match', conclusive: false })
    expect(cls({ op: { operationId: 'rop_abcdefgh1', refundId: 'r_linked', amountPaise: 500 }, listing: list(rf('r_other', 500, 'processed', 'rop_abcdefgh1')), payment: pay(500) })).toMatchObject({ classification: 'conflicting_match', detail: 'refund_names_operation_but_differs_from_linked_refund' })
  })
  it('queues: match → D (awaiting confirmation), everything else → B; the local operation leaving flight closes it', () => {
    expect(recoveryQueue('match_found', true)).toBe('match')
    for (const c of ['no_match', 'gateway_read_failed', 'possibly_truncated', 'counter_mismatch', 'conflicting_match'] as const) expect(recoveryQueue(c, true)).toBe('inconclusive')
    expect(recoveryQueue('match_found', false)).toBe('closed')
    expect(RECOVERY_CLASS_LABEL.no_match).toBe('No match found — still unknown')
    expect(RECOVERY_CLASS_LABEL.match_found).toBe('Matching refund found — awaiting normal confirmation')
  })
})

describe('run bounds = the existing sweep conventions (mirrored, not imported — pinned here)', () => {
  it('8 s per read, halt after 2 timeouts in a row, 40 s budget, ≤ 25 operations, backoff 2 min → 1 h', () => {
    const sweep = src('lib/licensing/serviceOrderSweep.ts')
    expect(sweep).toContain(`export const LOOKUP_TIMEOUT_MS = ${RECOVERY_LOOKUP_TIMEOUT_MS.toLocaleString('en').replace(',', '_')}`)
    expect(sweep).toContain(`export const MAX_CONSECUTIVE_LOOKUP_TIMEOUTS = ${RECOVERY_MAX_CONSECUTIVE_TIMEOUTS}`)
    expect(sweep).toContain(`export const SWEEP_BUDGET_MS = ${RECOVERY_BUDGET_MS.toLocaleString('en').replace(',', '_')}`)
    expect(RECOVERY_MAX_CANDIDATES).toBe(25)
    expect(src('lib/donations/refundService.ts')).toContain('  return Math.min(2 * 60_000 * 2 ** Math.max(0, checks - 1), 60 * 60_000)')
    expect([1, 2, 3, 4, 5, 6, 7, 10].map(recoveryBackoffMs)).toEqual([2, 4, 8, 16, 32, 60, 60, 60].map(m => m * 60_000))
  })
})

describe('safety (SOURCE TEXT): read-only gateway, evidence-only writes, Super Admin, report-only', () => {
  const svc = src('lib/refunds/refundRecoveryChecks.ts')
  const code = svc.replace(/^\s*\/\/.*$/gm, '')
  it('the gateway is only READ: fetchMultipleRefund(paymentId, { count: 100 }) and payments.fetch', () => {
    expect(code.match(/razorpay\.payments\.\w+/g)).toEqual(['razorpay.payments.fetchMultipleRefund', 'razorpay.payments.fetch'])
    expect(code).toContain('fetchMultipleRefund(paymentId, { count: REFUND_LIST_COUNT })')
    for (const f of ['lib/refunds/refundRecoveryChecks.ts', 'lib/refunds/refundRecoveryRules.ts', 'app/api/admin/finance/refund-recovery/route.ts', 'components/admin/finance-operations/ExceptionInbox.tsx'])
      expect(src(f), f).not.toMatch(/\.refund\s*\(|\/refunds['"`]\s*,\s*\{\s*method|transfers?\.|payouts?\.|\.capture\(/)
  })
  it('writes ONLY its evidence record (refundRecoveryChecks) and the audit row — never an intent, registration, ledger, refund record, hold or wallet', () => {
    expect(code.match(/tx\.(set|update|create|delete)\(\w+/g)).toEqual(['tx.set(ref', 'tx.set(ref', 'tx.update(ref'])
    expect(code).toMatch(/const ref = adminDb\.collection\(RECOVERY_COLLECTION\)\.doc\(/)
    expect(code).not.toMatch(/intentRef\s*,\s*\{|\.update\(\{|batch\(|FieldValue\.increment|\.collection\([^)]*\)\.add\(|\.doc\([^)]*\)\.(set|update|create|delete)\(/)
    expect(code).toContain("stageAdminAudit(tx, {"); expect(code).toContain("action: 'finance.refund_recovery_checked'")
    // no money-moving or state-changing module is even imported
    expect(code).not.toMatch(/from '@\/lib\/(refunds\/(refundOperationStore|refundOperationRecovery|registrationRefunds|manualRefunds|refundRequestGateway)|settlements|wallet|clawbacks|donations|payments\/(providers|preSettlementRefund|gatewayRefunds)|licensing|firebase\/firestore\/(revenueWallets|platformTransactions))/)
  })
  it('the route: Super Admin on both methods, report-only enforced on the SERVER, no-store, no other method', () => {
    const r = src('app/api/admin/finance/refund-recovery/route.ts')
    expect(r.match(/const gate = await requireSuperAdmin\(req\)/g)).toHaveLength(2)
    expect(r).toContain("if (body.mode !== undefined && body.mode !== 'report') return bad('mode'")
    expect(r).not.toMatch(/export (async )?function (PUT|PATCH|DELETE)/); expect(r).toContain("'Cache-Control': 'no-store'")
    // no operation-changing P1-B function is reachable from the route or the service
    for (const t of [r, code]) expect(t).not.toMatch(/concludeOperationWithGatewayEvidence|concludeUnresolvedOperation|markOperationInitiated|failOperationAtInitiation|linkOperationFromGateway|claimRefundOperation/)
  })
  it('no "retry refund", "complete refund", "mark successful" or "conclude no refund" action in the UI; the notice is shown', () => {
    const ui = src('components/admin/finance-operations/ExceptionInbox.tsx')
    expect(ui).toContain('This is an evidence check, not a refund retry.')
    expect(ui).toContain('A matching gateway refund does not complete the refund here — only the normal webhook confirmation does.')
    expect(ui).toContain('Inconclusive results need further investigation'); expect(ui).toContain('No money is moved')
    expect(ui).not.toMatch(/Retry refund|Complete refund|Mark (as )?successful|Conclude no refund|Mark failed/i)
  })
  it('Exception Inbox: two queues, one allowlisted listing, deny-all rules, audit vocabulary', () => {
    expect(QUEUES.find(q => q.key === 'refund_recovery_inconclusive')).toMatchObject({ cls: 'B', listing: { key: 'refund_recovery', filter: 'inconclusive' } })
    expect(QUEUES.find(q => q.key === 'refund_recovery_match')).toMatchObject({ cls: 'D', listing: { key: 'refund_recovery', filter: 'match' } })
    expect(LISTINGS.refund_recovery.collection).toBe('refundRecoveryChecks')
    for (const f of LISTINGS.refund_recovery.fields) expect(f).not.toMatch(/name|email|phone|notes|payload|raw|history/i)
    expect(LISTINGS.refund_recovery.open({ queue: 'inconclusive' })).toBe(true); expect(LISTINGS.refund_recovery.open({ queue: 'closed' })).toBe(false)
    expect(src('lib/finance/exceptions/inboxReads.ts')).toContain("refund_recovery_inconclusive: () => col('refundRecoveryChecks').where('queue', '==', 'inconclusive')")
    expect(src('firestore.rules')).toContain('match /refundRecoveryChecks/{docId}                 { allow read, write: if false; }')
    for (const a of ['finance.refund_recovery_checked', 'finance.refund_recovery_run']) expect(AUDIT_ACTIONS as readonly string[]).toContain(a)
    expect(isFinancialAuditEntry({ entityType: 'refund_recovery', action: 'finance.refund_recovery_run' })).toBe(true)
  })
})
