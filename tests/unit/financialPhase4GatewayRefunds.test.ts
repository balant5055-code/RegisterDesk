// Financial remediation · Phase 4 (P2-2) — external Razorpay refund records: the status rules (out-of-order
// safe), per-payment totals (partial / multiple refunds), the parser's additive fields, and the source
// contracts (recording never changes an entitlement; no refund call; review offers no entitlement action).
// Behaviour on real Firestore: tests/emulator/financialPhase4GatewayRefunds.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_p4', RAZORPAY_KEY_SECRET: 'p4', razorpay: {} }))

import { gatewayStatusFor, mergeStatus, paymentRefundTotals, STATUS_RANK, isReviewOutcome } from '@/lib/payments/gatewayRefunds'
import { parseRazorpayRefundEvent } from '@/lib/refunds/refundPolicy'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('gateway refund status', () => {
  it('the event type decides; a contradicting entity status (or anything unknown) is "unknown", never a success', () => {
    expect(gatewayStatusFor('refund.processed', 'processed')).toBe('processed')
    expect(gatewayStatusFor('refund.processed', null)).toBe('processed')
    expect(gatewayStatusFor('refund.processed', 'failed')).toBe('unknown')
    expect(gatewayStatusFor('refund.failed', 'failed')).toBe('failed')
    expect(gatewayStatusFor('refund.failed', 'processed')).toBe('unknown')
    expect(gatewayStatusFor('refund.created', 'pending')).toBe('pending')
    expect(gatewayStatusFor('refund.created', 'processed')).toBe('processed')
    expect(gatewayStatusFor('refund.created', 'weird')).toBe('unknown')
    expect(gatewayStatusFor('refund.created', undefined)).toBe('unknown')
    expect(gatewayStatusFor('reconciliation', 'pending')).toBe('pending')
  })
  it('out of order: the status only moves up (unknown < pending < failed < processed); processed is never overwritten', () => {
    expect(STATUS_RANK).toEqual({ unknown: 0, pending: 1, failed: 2, processed: 3 })
    expect(mergeStatus(null, 'pending')).toBe('pending')
    expect(mergeStatus('processed', 'pending')).toBe('processed')
    expect(mergeStatus('processed', 'failed')).toBe('processed')
    expect(mergeStatus('processed', 'unknown')).toBe('processed')
    expect(mergeStatus('pending', 'failed')).toBe('failed')
    expect(mergeStatus('failed', 'processed')).toBe('processed')
    expect(mergeStatus('pending', 'pending')).toBe('pending')
    expect(mergeStatus('unknown', 'pending')).toBe('pending')
  })
})

describe('per-payment totals (partial and multiple refunds)', () => {
  it('only processed counts as money returned; partial, full and exceeding are distinguished', () => {
    expect(paymentRefundTotals({ a: { amountPaise: 10_000, status: 'processed' } }, 23_600))
      .toMatchObject({ count: 1, processedPaise: 10_000, fullyRefunded: false, exceedsCharged: false })
    expect(paymentRefundTotals({ a: { amountPaise: 10_000, status: 'processed' }, b: { amountPaise: 13_600, status: 'processed' } }, 23_600))
      .toMatchObject({ count: 2, processedPaise: 23_600, fullyRefunded: true, exceedsCharged: false })
    expect(paymentRefundTotals({ a: { amountPaise: 23_600, status: 'processed' }, b: { amountPaise: 500, status: 'processed' } }, 23_600))
      .toMatchObject({ processedPaise: 24_100, fullyRefunded: true, exceedsCharged: true })
    expect(paymentRefundTotals({ a: { amountPaise: 5_000, status: 'pending' }, b: { amountPaise: 6_000, status: 'failed' }, c: { amountPaise: 7_000, status: 'unknown' } }, 23_600))
      .toMatchObject({ processedPaise: 0, pendingPaise: 5_000, failedPaise: 6_000, unknownPaise: 7_000, fullyRefunded: false })
  })
  it('an unknown charge never claims "fully refunded"; malformed amounts count as nothing', () => {
    expect(paymentRefundTotals({ a: { amountPaise: 100, status: 'processed' } }, null)).toMatchObject({ chargedPaise: null, fullyRefunded: null, exceedsCharged: false })
    expect(paymentRefundTotals({ a: { amountPaise: -5, status: 'processed' }, b: { amountPaise: 'x', status: 'processed' } }, 100)).toMatchObject({ processedPaise: 0 })
  })
})

describe('the refund event parser carries the gateway status and time (additive)', () => {
  it('reads refund.entity.status and created_at; absent ⇒ null', () => {
    const ok = parseRazorpayRefundEvent({ refund: { entity: { id: 'rfnd_1', amount: 100, payment_id: 'pay_1', currency: 'INR', status: 'pending', created_at: 1_700_000_000 } } })
    expect(ok).toMatchObject({ ok: true, event: { gatewayStatus: 'pending', gatewayCreatedAtMs: 1_700_000_000_000 } })
    const bare = parseRazorpayRefundEvent({ refund: { entity: { id: 'rfnd_1', amount: 100, payment_id: 'pay_1' } } })
    expect(bare).toMatchObject({ ok: true, event: { gatewayStatus: null, gatewayCreatedAtMs: null, currency: null } })
  })
})

describe('recording never changes an entitlement (source contracts)', () => {
  const mod = stripComments(code('lib/payments/gatewayRefunds.ts'))
  it('the module writes ONLY its two records and an audit row — no order, licence, event, ledger, wallet or hold write', () => {
    const writes = [...mod.matchAll(/txn\.(set|update|create|delete)\((\w+)/g)].map(m => m[2])
    expect([...new Set(writes)].sort()).toEqual(['pRef', 'rRef', 'ref'])
    expect(mod).toContain('const refundRef  = (id: string) => adminDb.collection(GATEWAY_REFUNDS).doc(id)')
    expect(mod).toContain('const paymentRef = (id: string) => adminDb.collection(GATEWAY_REFUND_PAYMENTS).doc(id)')
    expect(mod).not.toMatch(/\.(update|set|delete)\(\s*\{[^}]*(totalCapacity|purchased|balancePaise|refundedAt)/)
    expect(mod).not.toMatch(/payments\.refund\(|\.refund\(paymentId/)
    expect(mod).toContain("entitlementAction: 'none_recording_only'")
  })
  it('reconciliation is a READ of the gateway (fetchMultipleRefund) through the same recorder', () => {
    expect(mod).toContain('await razorpay.payments.fetchMultipleRefund(paymentId)')
    expect(mod.match(/razorpay\.\w+\.\w+\(/g)).toEqual(['razorpay.payments.fetchMultipleRefund('])
  })
  it('the review offers no entitlement action; the API accepts only acknowledge / reconcile, with a reason and confirmation', () => {
    expect(isReviewOutcome('no_entitlement_change')).toBe(true)
    expect(isReviewOutcome('entitlement_review_required')).toBe(true)
    for (const v of ['retire_entitlement', 'refund', 'reduce_capacity', '', null]) expect(isReviewOutcome(v)).toBe(false)
    const api = stripComments(code('app/api/admin/finance/gateway-refunds/route.ts'))
    expect(api).toContain("if (body.action !== 'acknowledge' && body.action !== 'reconcile') {")
    expect(api.indexOf('const guard = await requireSuperAdmin(req)')).toBeLessThan(api.indexOf('req.json()'))
    expect(api).toContain('if (!reason.ok) return reasonErrorResponse(reason)')
    expect(api).toContain("if (body.confirm !== true) return NextResponse.json({ error: 'Confirmation is required.'")
  })
  it('the webhook records non-registration and unknown-payment refunds for processed, failed and created events', () => {
    const wh = stripComments(code('app/api/webhooks/razorpay/route.ts'))
    expect(wh).toContain("if (eventType === 'refund.processed' || eventType === 'refund.failed' || eventType === 'refund.created') {")
    expect(wh).toContain("await recordExternalRefund(ev, 'refund.processed', at.orderId, { internalEcho: true })")
    expect(wh).toContain("await recordExternalRefund(ev, 'refund.processed', at.orderId)")
    expect(wh).toContain("if (at.purpose !== 'donation') await recordExternalRefund(ev, 'refund.failed', at.orderId)")
    // Before every review exit of the registration path (a payment-entity mismatch included).
    const recordAt = wh.indexOf("if (!intent) await recordExternalRefund(ev, 'refund.processed', orderId)")
    expect(recordAt).toBeGreaterThan(-1)
    expect(recordAt).toBeLessThan(wh.indexOf("if (ev.paymentMismatch) return review('payment_mismatch'"))

  // W1 — the reasons/)
    expect(wh).toContain("if (!intent) await recordExternalRefund(ev, 'refund.failed', orderId)")
  })
})
