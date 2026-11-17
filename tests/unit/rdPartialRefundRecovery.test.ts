// R-D — the PURE rules of the partial-refund recovery (lib/refunds/pendingRefundFinalizer.ts):
//   partialRecoveryDue     — which refund operations are due (partial, in flight, ≥ 30 min since the gateway call)
//   decidePartialRecovery  — what the gateway evidence (classified by WS3's REAL classifyRecoveryEvidence) allows
// plus source contracts for the wiring (the cron runs it; the route closes a full refund's settlement hold).

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/razorpay/client', () => ({ razorpay: { payments: {} }, RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: 's' }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_test' }))

import { partialRecoveryDue, decidePartialRecovery, FINALIZER_GRACE_MS } from '@/lib/refunds/pendingRefundFinalizer'
import { classifyRecoveryEvidence, type GatewayRead } from '@/lib/refunds/refundRecoveryRules'
import type { RefundOperation } from '@/lib/refunds/refundOperations'

const NOW = 1_800_000_000_000
const OLD = NOW - FINALIZER_GRACE_MS - 1
const op = (over: Partial<RefundOperation> = {}): RefundOperation => ({
  operationId: 'op_A1b2c3d4', kind: 'partial', amountPaise: 1000, status: 'initiated', refundId: 'rfnd_A', by: 'admin',
  createdAtMs: OLD, leaseUntilMs: OLD, gatewayAttemptedAtMs: OLD, ...over,
})

describe('partialRecoveryDue', () => {
  it('an accepted (linked) partial, uncounted, 30 min after the gateway call: due, since the attempt', () => {
    expect(partialRecoveryDue(op(), new Set(), NOW)).toEqual({ due: true, sinceMs: OLD })
    expect(partialRecoveryDue(op({ gatewayAttemptedAtMs: null }), new Set(), NOW)).toEqual({ due: true, sinceMs: OLD })   // falls back to createdAtMs
  })
  it('not yet: inside the 30-minute grace', () => {
    expect(partialRecoveryDue(op({ gatewayAttemptedAtMs: NOW - 60_000 }), new Set(), NOW)).toEqual({ due: false })
  })
  it('never: already counted, terminal, a FINAL operation (finalizeStalledRefunds\' job), never sent to the gateway', () => {
    expect(partialRecoveryDue(op(), new Set(['rfnd_A']), NOW)).toEqual({ due: false })
    expect(partialRecoveryDue(op({ status: 'processed' }), new Set(), NOW)).toEqual({ due: false })
    expect(partialRecoveryDue(op({ status: 'failed' }), new Set(), NOW)).toEqual({ due: false })
    expect(partialRecoveryDue(op({ kind: 'final' }), new Set(), NOW)).toEqual({ due: false })
    expect(partialRecoveryDue(op({ status: 'initiating', refundId: null, gatewayAttemptedAtMs: null }), new Set(), NOW)).toEqual({ due: false })
  })
  it('an attempted-but-unlinked call: due only after 30 min AND its lease expired', () => {
    expect(partialRecoveryDue(op({ status: 'initiating', refundId: null }), new Set(), NOW)).toEqual({ due: true, sinceMs: OLD })
    expect(partialRecoveryDue(op({ status: 'initiating', refundId: null, leaseUntilMs: NOW + 1 }), new Set(), NOW)).toEqual({ due: false })
  })
})

// ── the gateway as Razorpay returns it ──
const refund = (over: Record<string, unknown> = {}) => ({ id: 'rfnd_A', entity: 'refund', amount: 1000, currency: 'INR', payment_id: 'pay_X', status: 'processed', notes: { refundOperationId: 'op_A1b2c3d4' }, ...over })
const payment = (over: Record<string, unknown> = {}) => ({ id: 'pay_X', entity: 'payment', order_id: 'order_X', currency: 'INR', amount: 3000, ...over })
function decide(items: Array<Record<string, unknown>> | null, opts: { pay?: Record<string, unknown> | null; operation?: RefundOperation; localCountedPaise?: number; amountRefunded?: number } = {}) {
  const operation = opts.operation ?? op()
  const live = (items ?? []).filter(r => r.status !== 'failed').reduce((s, r) => s + (r.amount as number), 0)
  const pay = opts.pay === undefined ? payment({ amount_refunded: opts.amountRefunded ?? live }) : opts.pay
  const listing: GatewayRead = items ? { state: 'ok', value: { items } } : { state: 'failed' }
  const paymentRead: GatewayRead = pay ? { state: 'ok', value: pay } : { state: 'failed' }
  const evidence = classifyRecoveryEvidence({ op: operation, listing, payment: paymentRead, localCountedPaise: opts.localCountedPaise ?? 0 })
  return decidePartialRecovery({ evidence, items, payment: pay, orderId: 'order_X', paymentId: 'pay_X', currency: 'INR', op: operation })
}

describe('decidePartialRecovery', () => {
  it('a PROCESSED refund matching the operation (by id, amount, payment, currency, order): apply processed', () => {
    expect(decide([refund()])).toMatchObject({ action: 'apply', status: 'processed', refund: { id: 'rfnd_A' } })
  })
  it('matched by notes.refundOperationId when the operation never linked a refund id', () => {
    expect(decide([refund()], { operation: op({ status: 'initiating', refundId: null }) })).toMatchObject({ action: 'apply', status: 'processed' })
  })
  it('a FAILED refund: apply failed (the reservation is released by recordRefundFailure; the hold is kept there)', () => {
    expect(decide([refund({ status: 'failed' })])).toMatchObject({ action: 'apply', status: 'failed' })
  })
  it('created / pending at the gateway: WAIT — a refund request is never counted as a completed refund', () => {
    expect(decide([refund({ status: 'pending' })])).toEqual({ action: 'wait', why: 'gateway_status_pending' })
    expect(decide([refund({ status: 'created' })])).toEqual({ action: 'wait', why: 'gateway_status_created' })
  })
  it('a gateway read that failed / timed out: WAIT (inconclusive, re-checked later)', () => {
    expect(decide(null)).toMatchObject({ action: 'wait' })
    expect(decide([refund()], { pay: null })).toMatchObject({ action: 'wait' })
  })
  it('nothing names the operation: REVIEW for an accepted refund; WAIT for an unlinked attempt (never "no refund")', () => {
    expect(decide([refund({ id: 'rfnd_OTHER', notes: {} })])).toEqual({ action: 'review', why: 'accepted_refund_not_listed' })
    expect(decide([], { operation: op({ status: 'initiating', refundId: null }) })).toEqual({ action: 'wait', why: 'no_refund_names_operation' })
  })
  it('REVIEW on every contradiction — nothing is applied', () => {
    // two gateway refunds name the operation
    expect(decide([refund(), refund({ id: 'rfnd_B' })])).toMatchObject({ action: 'review' })
    // the matched refund belongs to ANOTHER payment
    expect(decide([refund({ payment_id: 'pay_OTHER' })])).toEqual({ action: 'review', why: 'payment_mismatch' })
    // a different amount than the operation reserved
    expect(decide([refund({ amount: 999 })])).toMatchObject({ action: 'review' })
    // another currency, or none at all (fail closed)
    expect(decide([refund({ currency: 'USD' })])).toEqual({ action: 'review', why: 'currency_mismatch' })
    expect(decide([refund({ currency: undefined })])).toEqual({ action: 'review', why: 'currency_mismatch' })
    // the payment entity is not this order's
    expect(decide([refund()], { pay: payment({ order_id: 'order_OTHER', amount_refunded: 1000 }) })).toEqual({ action: 'review', why: 'payment_entity_mismatch' })
    // the payment's amount_refunded disagrees with the listed refunds
    expect(decide([refund()], { amountRefunded: 1500 })).toMatchObject({ action: 'review' })
    // a full page may be truncated
    const many = Array.from({ length: 100 }, (_, i) => refund({ id: `rfnd_${i}`, notes: {}, amount: 1 }))
    expect(decide(many)).toMatchObject({ action: 'review' })
    // locally counted refunds the gateway does not show as processed
    expect(decide([refund()], { localCountedPaise: 5000 })).toMatchObject({ action: 'review' })
  })
})

describe('wiring (source contracts)', () => {
  const src = (p: string) => readFileSync(resolve(__dirname, '../..', p), 'utf8').replace(/\r\n/g, '\n')
  it('the reconciliation cron runs the partial recovery after the full-refund finalizer, isolated, within its budget', () => {
    const cron = src('app/api/cron/registration-reconciliation/route.ts')
    const full = cron.indexOf('m.finalizeStalledRefunds({ budgetMs })')
    expect(full).toBeGreaterThan(0)
    expect(cron.indexOf('m.finalizeStalledPartialRefunds({ budgetMs })')).toBeGreaterThan(full)
    // its own step: a failure of the full-refund finalizer never skips it (no `requires`), and it gets only what is left
    expect(cron).toMatch(/runStep\(steps, budget, 'partialRefundFinalizer', \{ minMs: 2_000, maxMs: 12_000 \}/)
    expect(cron).toContain("fail('partial_refund_finalizer')")
  })
  it('both finalizers replay through the SAME webhook helper; the partial pass never calls the refund API', () => {
    const f = src('lib/refunds/pendingRefundFinalizer.ts')
    expect(f.match(/replayGatewayOutcome\(/g)!.length).toBe(3)   // definition + two callers
    expect(f).not.toMatch(/payments\.refund\(/)
  })
  it('the Super Admin route closes a full refund\'s settlement hold after its reversal (and queues it when deferred)', () => {
    const r = src('app/api/organizer/registrations/[registrationId]/refund/route.ts')
    const rev = r.indexOf('await reversePlatformTransactionAndDebit(`ptx_${registrationId}`)')
    expect(r.indexOf('await closeRefundHoldOrQueue(orderId, registrationId, refundId)')).toBeGreaterThan(rev)
    expect(r).toContain("recordRefundHoldClosureRetry({ registrationId, orderId, refundId, error: 'ledger reversal deferred' })")
  })
  it('the webhook uses the SAME shared closure (no second copy)', () => {
    const w = src('app/api/webhooks/razorpay/route.ts')
    expect(w).not.toMatch(/async function closeRefundHoldOrQueue/)
    expect(w).toMatch(/closeRefundHoldOrQueue \} from '@\/lib\/payments\/registrationReconciliation'/)
  })
})
