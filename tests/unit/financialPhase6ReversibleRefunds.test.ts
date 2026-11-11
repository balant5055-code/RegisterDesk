// Financial remediation · Phase 6 (P2-4 / S-D5) — the refund / payout state machine, the restoration safety
// rule, the ₹0 rule, and the source contracts. Behaviour on real Firestore:
// tests/emulator/financialPhase6ReversibleRefunds.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  decisionTransition, targetStatus, reversalProblem, refundedAmountProblem, unitsRetiredStatus, REFUND_UNITS_RETIRED_STATUSES,
  SERVICE_REQUEST_STATUSES, REQUEST_STATUS_LABEL, isPayoutMethod, RAZORPAY_REFUND_ID, type ReversalFacts, type ServiceRequestStatus,
} from '@/lib/wallet/serviceRequestRules'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')

describe('the refund / payout state machine', () => {
  const t = (s: ServiceRequestStatus, a: Parameters<typeof decisionTransition>[2]) => decisionTransition('refund', s, a)
  it('approval is not payment: processed only from approved / payout_initiated / payout_failed', () => {
    expect(['approved', 'payout_initiated', 'payout_failed'].map(s => t(s as ServiceRequestStatus, 'mark_processed'))).toEqual(['apply', 'apply', 'apply'])
    expect(['submitted', 'review_required', 'reversed', 'rejected'].map(s => t(s as ServiceRequestStatus, 'mark_processed'))).toEqual(['refuse', 'refuse', 'refuse', 'refuse'])
    expect(t('processed', 'mark_processed')).toBe('already')
  })
  it('a reversal never runs while money may be in flight, or after it moved', () => {
    expect(t('approved', 'reverse_approval')).toBe('apply')
    expect(t('payout_failed', 'reverse_approval')).toBe('apply')
    expect(t('review_required', 'reverse_approval')).toBe('apply')
    expect(t('payout_initiated', 'reverse_approval')).toBe('refuse')
    expect(t('processed', 'reverse_approval')).toBe('refuse')
    expect(t('reversed', 'reverse_approval')).toBe('already')
  })
  it('payout start / failure / retry', () => {
    expect([t('approved', 'mark_payout_initiated'), t('payout_failed', 'mark_payout_initiated'), t('payout_initiated', 'mark_payout_initiated')]).toEqual(['apply', 'apply', 'already'])
    expect([t('approved', 'mark_payout_failed'), t('payout_initiated', 'mark_payout_failed'), t('payout_failed', 'mark_payout_failed')]).toEqual(['apply', 'apply', 'already'])
    expect([t('processed', 'mark_payout_failed'), t('reversed', 'mark_payout_initiated')]).toEqual(['refuse', 'refuse'])
  })
  it('the new actions are refunds only; approve / reject unchanged', () => {
    for (const a of ['mark_payout_initiated', 'mark_payout_failed', 'reverse_approval', 'mark_processed'] as const) expect(decisionTransition('carry_forward', 'approved', a)).toBe('refuse')
    expect(decisionTransition('carry_forward', 'submitted', 'approve')).toBe('apply')
    expect(t('submitted', 'reject')).toBe('apply')
    expect(targetStatus('reverse_approval')).toBe('reversed')
  })
  it('every status has a label; "units retired" excludes only rejected / reversed / submitted', () => {
    for (const s of SERVICE_REQUEST_STATUSES) expect(REQUEST_STATUS_LABEL[s]).toBeTruthy()
    expect([...REFUND_UNITS_RETIRED_STATUSES].sort()).toEqual(['approved', 'payout_failed', 'payout_initiated', 'processed', 'review_required'])
    for (const s of ['reversed', 'rejected', 'submitted']) expect(unitsRetiredStatus(s)).toBe(false)
  })
  it('payout methods are explicit; a Razorpay payout is identified by its refund id', () => {
    expect([isPayoutMethod('manual_bank'), isPayoutMethod('razorpay_refund'), isPayoutMethod('cash'), isPayoutMethod(null)]).toEqual([true, true, false, false])
    expect(RAZORPAY_REFUND_ID.test('rfnd_ABC123xyz')).toBe(true)
    expect(RAZORPAY_REFUND_ID.test('UTR123456')).toBe(false)
  })
  it('₹0 is never a completed payout (S-D5 / D-7)', () => {
    expect(refundedAmountProblem(0, 10_000)).toMatch(/more than ₹0/)
    expect(refundedAmountProblem(1, 10_000)).toBeNull()
  })
})

describe('restoration safety (pure)', () => {
  const ok: ReversalFacts = {
    approvedQuantity: 10, ledger: { purchased: 10, consumed: 0, carriedIn: 0, carriedOut: 0, refunded: 10 }, capacity: null,
    licenceActive: true, licenceRefundInFlight: false, eventEligible: true, otherRequestOpen: false, backingOrdersPaid: true, moneyRecorded: false,
  }
  it('restores only when every fact holds', () => { expect(reversalProblem(ok)).toBeNull() })
  it.each([
    [{ moneyRecorded: true }, 'payout_recorded'],
    [{ approvedQuantity: 0 }, 'approved_quantity_unknown'],
    [{ licenceRefundInFlight: true }, 'licence_refund_in_progress'],
    [{ licenceActive: false }, 'licence_inactive'],
    [{ eventEligible: false }, 'event_not_eligible'],
    [{ otherRequestOpen: true }, 'other_request_in_progress'],
    [{ backingOrdersPaid: false }, 'backing_order_not_paid'],
    [{ ledger: null }, 'ledger_missing'],
    [{ ledger: { ...ok.ledger!, refunded: 5 } }, 'units_already_restored_or_changed'],
    [{ ledger: { ...ok.ledger!, consumed: 1 } }, 'units_consumed_or_changed'],
  ] as Array<[Partial<ReversalFacts>, string]>)('%o ⇒ %s', (patch, problem) => {
    expect(reversalProblem({ ...ok, ...patch })).toBe(problem)
  })
  it('capacity: the exact recorded seats, only if nothing moved since the approval and no seat is over-taken', () => {
    const cap = (c: Partial<NonNullable<ReversalFacts['capacity']>>) => reversalProblem({ ...ok, ledger: null, approvedQuantity: 180, capacity: { recordedBefore: 300, recordedAfter: 120, now: 120, sold: 120, ...c } })
    expect(cap({})).toBeNull()
    expect(cap({ now: 150 })).toBe('capacity_changed_since_approval')
    expect(cap({ sold: 125 })).toBe('registrations_exceed_capacity')
    expect(cap({ recordedBefore: null })).toBe('capacity_record_missing')
    expect(cap({ recordedBefore: 290 })).toBe('capacity_record_missing')
  })
})

describe('source contracts', () => {
  it('a licence refund stays blocked by every refund status that holds units or money (Phase 1 guard)', () => {
    const s = code('lib/admin/licenseAdminService.ts')
    expect(s).toContain("const BLOCKING_SERVICE_REFUND_STATUSES = ['submitted', ...REFUND_UNITS_RETIRED_STATUSES]")
    expect(s).not.toContain("where('status', 'in', ['submitted', 'approved', 'processed'])")
  })
  it('reconciliation and refund caps count every units-retired status', () => {
    const s = code('lib/wallet/serviceRequests.ts')
    expect(s).toContain("where('status', 'in', [...REFUND_UNITS_RETIRED_STATUSES])")
    expect(s.match(/unitsRetiredStatus\(/g)!.length).toBeGreaterThanOrEqual(2)
  })
  it('a reversal restores the exact retired amount in one transaction and removes the request from the guard; refusal restores nothing', () => {
    const s = code('lib/wallet/serviceRequests.ts')
    const body = s.slice(s.indexOf('async function stageApprovalReversal('), s.indexOf('async function txnGatewayPayoutProblem('))
    expect(body).toContain('{ [r.service]: { refunded: FieldValue.increment(-r.quantity) }')
    expect(body).toContain('const restored = r.capacity!.before')
    expect(body).toContain('refundRequestIds: FieldValue.arrayRemove(id)')
    expect(body.indexOf("status: 'review_required'")).toBeLessThan(body.indexOf('return\n  }'))
    expect(body.slice(0, body.indexOf("status: 'review_required'"))).not.toMatch(/increment\(-|totalCapacity:/)
  })
  it('the gateway refund.failed webhook marks a Razorpay payout failed (and only that)', () => {
    const wh = code('app/api/webhooks/razorpay/route.ts')
    expect(wh).toContain("if (at.purpose !== 'donation') await recordGatewayPayoutFailure({ gatewayRefundId: razorpayRefundId, failureReason: ev.failureReason })")
    const s = code('lib/wallet/serviceRequests.ts')
    const cb = s.slice(s.indexOf('export async function recordGatewayPayoutFailure('))
    expect(cb).toContain("r.status !== 'payout_initiated' || r.payout?.method !== 'razorpay_refund'")
    expect(cb.slice(0, cb.indexOf('\n}\n'))).not.toMatch(/refunded:|totalCapacity|increment\(/)
  })
})
