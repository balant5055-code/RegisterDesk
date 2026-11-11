// P2.3 · WS4-H — the chargeback reservation LIFECYCLE, as PURE rules: H3 full-pending reservations, H1 Super Admin resolution
// (input, fingerprint, eligibility), H2 historical classification, the shared gross rule's new states and the reconciliation
// checks. Real Firestore transactions: tests/emulator/p23DisputePartialLoss.emu.test.ts (H1a–H1d, H2, H3a–H3c).

import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import { classifyLostChargeback, nextChargebackEntry, DISPUTE_CHARGEBACKS_FIELD } from '@/lib/disputes/disputeChargebackReservation'
import { disputeChargebackGross, refundBalance, planRefund } from '@/lib/refunds/refundOperations'
import { parseResolveInput, resolveBlockers, resolveFingerprint, type ResolveRequest } from '@/lib/disputes/chargebackReservationResolveRules'
import { classifyHistoricalChargeback } from '@/lib/disputes/chargebackReservationBackfillRules'
import { chargebackReservationChecks, chargebackReservationMissingCheck } from '@/lib/finance/reconciliation/reconRules'
import { resolutionMissing, resolutionPayload, reservationAmountToType, emptyResolutionForm } from '@/components/admin/finance-operations/disputeLossPanelModel'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const kinds = (xs: Array<{ kind: string }>) => xs.map(x => x.kind)

describe('H3 — a verified full-amount LOST reserves the whole remaining gross', () => {
  const C = (o: Partial<Parameters<typeof classifyLostChargeback>[0]> = {}) => classifyLostChargeback({ identityOk: true, status: 'open', applied: false, lostCmp: 'same', lost: { amountPaise: 10_000, amountDeductedPaise: 10_000 }, disputeAmountPaise: 10_000, remainingRefundablePaise: 10_000, ...o })
  it('full_pending, distinct from pending; changed evidence becomes ambiguous; never downgraded', () => {
    expect(C()).toEqual({ kind: 'full_pending', amountPaise: 10_000 })
    const meta = { recordedAt: 't', deliveryKey: 'k', eventType: 'payment.dispute.lost' }
    expect(nextChargebackEntry(undefined, C(), meta)).toMatchObject({ state: 'full_pending', amountPaise: 10_000 })
    expect(nextChargebackEntry({ state: 'full_pending', amountPaise: 10_000 }, C(), meta)).toBeNull()
    expect(nextChargebackEntry({ state: 'full_pending', amountPaise: 10_000 }, { kind: 'full_pending', amountPaise: 9_000 }, meta)).toMatchObject({ state: 'ambiguous', reason: 'lost_amount_changed' })
    expect(nextChargebackEntry({ state: 'ambiguous' }, C(), meta)).toBeNull()
  })
  it('a RESOLVED entry is history: genuinely new evidence reserves again (fail closed) and keeps the resolution', () => {
    const resolved = { state: 'resolved', resolution: { basis: 'chargeback_reversed' } }
    expect(nextChargebackEntry(resolved, { kind: 'pending', amountPaise: 3_333 }, {})).toMatchObject({ state: 'pending', amountPaise: 3_333, previousResolution: resolved })
    expect(nextChargebackEntry(resolved, { kind: 'none', why: 'already_applied' }, {})).toBeNull()
  })
  it('the gross rule: full_pending reserves everything; resolved holds nothing; a confirmed FULL loss supersedes every pending entry (no double count)', () => {
    const e = { d1: { state: 'full_pending', amountPaise: 8_000 }, d2: { state: 'pending', amountPaise: 2_000 }, d3: { state: 'resolved', amountPaise: null } }
    const g = disputeChargebackGross({ row: { status: 'completed' }, chargedPaise: 10_000, entries: e })
    expect(g).toMatchObject({ pendingPaise: 10_000, fullPending: true, fullPendingIds: ['d1'], blocked: false })
    const b = refundBalance({ chargedPaise: 10_000, gatewayRefundsPaise: {}, manualRefundedPaise: 0, operations: {}, disputePendingPaise: g.pendingPaise, disputeFullPending: g.fullPending })
    expect(b.remainingPaise).toBe(0)
    expect(planRefund(b, 1)).toMatchObject({ ok: false, status: 409, code: 'FULL_CHARGEBACK_PENDING' })
    expect(disputeChargebackGross({ row: { status: 'disputed' }, chargedPaise: 10_000, entries: e })).toMatchObject({ confirmedPaise: 10_000, pendingPaise: 0, fullPending: false })
    expect(disputeChargebackGross({ row: null, chargedPaise: 10_000, entries: { d3: { state: 'resolved' } } })).toMatchObject({ pendingPaise: 0, blocked: false })
    expect(DISPUTE_CHARGEBACKS_FIELD).toBe('disputeChargebacks')
  })
})

describe('H1 — resolution input: reason, evidence, typed dispute and reservation; nothing client-financial', () => {
  const ok = { action: 'resolve_chargeback_reservation', reason: 'Dashboard shows the chargeback reversed.', requestId: 'req_12345678', basis: 'chargeback_reversed', dashboardVerified: true, evidenceUrl: 'https://dashboard.razorpay.com/x', confirmDisputeId: 'd1', expectedState: 'pending', expectedAmountPaise: 3_333, expectedDeliveryKey: 'k1' }
  const P = (o: Record<string, unknown> = {}) => parseResolveInput('d1', { ...ok, ...o })
  it('a complete request parses', () => {
    expect(P()).toMatchObject({ ok: true, req: { disputeId: 'd1', basis: 'chargeback_reversed', evidenceUrl: 'https://dashboard.razorpay.com/x', justification: null, expectedAmountPaise: 3_333, expectedDeliveryKey: 'k1' } })
    expect(P({ evidenceUrl: undefined, justification: 'A documented justification of sufficient length.' })).toMatchObject({ ok: true })
  })
  it('missing reason / evidence / attestation, wrong typed dispute, bad state or amount, extra fields ⇒ refused', () => {
    expect(P({ reason: '' })).toMatchObject({ ok: false, field: 'reason' })
    expect(P({ evidenceUrl: undefined })).toMatchObject({ ok: false, code: 'EVIDENCE_REQUIRED' })
    expect(P({ evidenceUrl: 'http://x.test/' })).toMatchObject({ ok: false, field: 'evidenceUrl' })
    expect(P({ evidenceUrl: undefined, justification: 'too short' })).toMatchObject({ ok: false, field: 'justification' })
    expect(P({ dashboardVerified: false })).toMatchObject({ ok: false, code: 'DASHBOARD_VERIFICATION_REQUIRED' })
    expect(P({ confirmDisputeId: 'd2' })).toMatchObject({ ok: false, code: 'CONFIRMATION_MISMATCH' })
    expect(P({ basis: 'organizer_asked' })).toMatchObject({ ok: false, field: 'basis' })
    expect(P({ expectedState: 'resolved' })).toMatchObject({ ok: false, field: 'expectedState' })
    expect(P({ expectedAmountPaise: 0 })).toMatchObject({ ok: false, field: 'expectedAmountPaise' })
    expect(P({ expectedState: 'ambiguous' })).toMatchObject({ ok: false, field: 'expectedAmountPaise' })   // ambiguous states no amount
    expect(P({ amountPaise: 1 })).toMatchObject({ ok: false, code: 'UNEXPECTED_FIELD' })
  })
  it('the fingerprint changes with any decision field', () => {
    const r = (P() as { req: ResolveRequest }).req
    expect(resolveFingerprint(r)).not.toBe(resolveFingerprint({ ...r, basis: 'evidence_recorded_in_error' }))
    expect(resolveFingerprint(r)).not.toBe(resolveFingerprint({ ...r, expectedAmountPaise: 3_334 }))
  })
})

describe('H1 — eligibility: only a basis the records support releases a reservation', () => {
  const req = (o: Partial<ResolveRequest> = {}): ResolveRequest => ({ disputeId: 'd1', reason: 'r', requestId: 'req_12345678', basis: 'chargeback_reversed', dashboardVerified: true, evidenceUrl: 'https://x.test/e', justification: null, expectedState: 'pending', expectedAmountPaise: 3_333, expectedDeliveryKey: 'k1', ...o })
  const entry = { state: 'pending', amountPaise: 3_333, deliveryKey: 'k1' }
  const won = { events: { payment_dispute_won: { entityStatus: 'won' } } }
  const B = (d: Record<string, unknown> | null, o: Partial<ResolveRequest> = {}, e: unknown = entry, row: Record<string, unknown> | null = { status: 'completed' }) => resolveBlockers({ disputeId: 'd1', dispute: d, entry: e, row, req: req(o) })
  it('chargeback_reversed needs a SIGNED WON and a link (a CLOSED or an old reservation is no basis)', () => {
    expect(B({ status: 'won', ...won })).toEqual([])
    expect(B({ status: 'closed' })).toEqual(['no_signed_won_evidence'])
    expect(B({ status: 'won', ...won }, { evidenceUrl: null, justification: 'x'.repeat(30) })).toEqual(['evidence_link_required'])
  })
  it('evidence_recorded_in_error needs a link AND a 40+ character justification', () => {
    expect(B({ status: 'open' }, { basis: 'evidence_recorded_in_error', justification: 'x'.repeat(40) })).toEqual([])
    expect(B({ status: 'open' }, { basis: 'evidence_recorded_in_error', justification: 'x'.repeat(39) })).toEqual(['justification_required'])
    expect(B({ status: 'open' }, { basis: 'evidence_recorded_in_error', evidenceUrl: null, justification: 'x'.repeat(40) })).toEqual(['evidence_link_required'])
  })
  it('superseded_by_applied_loss needs the loss APPLIED on the records; an applied loss can be resolved only that way', () => {
    expect(B({ status: 'lost', lossApplied: true, loss: { kind: 'partial' } }, { basis: 'superseded_by_applied_loss' }, entry, { status: 'completed', disputePartialLoss: { disputeIds: ['d1'] } })).toEqual([])
    expect(B({ status: 'lost', lossApplied: true }, { basis: 'superseded_by_applied_loss' }, entry, { status: 'disputed' })).toEqual([])
    expect(B({ status: 'open' }, { basis: 'superseded_by_applied_loss' })).toEqual(['loss_not_applied'])
    expect(B({ status: 'lost', lossApplied: true, ...won }, {}, entry, { status: 'disputed' })).toContain('loss_applied_use_superseded_basis')
  })
  it('stale screen, running confirmation, no / resolved / unreadable entry', () => {
    expect(B({ status: 'won', ...won }, { expectedAmountPaise: 3_000 })).toContain('stale_reservation')
    expect(B({ status: 'won', ...won }, { expectedDeliveryKey: 'k2' })).toContain('stale_reservation')
    expect(B({ status: 'won', ...won }, { expectedState: 'ambiguous', expectedAmountPaise: null })).toContain('stale_reservation')
    expect(B({ status: 'won', ...won, lossResume: { state: 'executing' } })).toContain('confirmation_in_progress')
    expect(B({ status: 'won' }, {}, null)).toEqual(['no_reservation'])
    expect(B({ status: 'won' }, {}, { state: 'resolved' })).toEqual(['already_resolved'])
    expect(B({ status: 'won', ...won }, { expectedState: 'ambiguous', expectedAmountPaise: null }, { state: 'ambiguous', amountPaise: null, deliveryKey: 'k1' })).toEqual([])
    expect(B(null)).toEqual(['not_found'])
  })
  it('the audit fact is registered as a financial audit entry', () => {
    expect(AUDIT_ACTIONS as readonly string[]).toContain('dispute.chargeback_reservation_resolved')
    expect(isFinancialAuditEntry({ entityType: 'dispute', action: 'dispute.chargeback_reservation_resolved' })).toBe(true)
  })
})

describe('H2 — historical classification from IMMUTABLE deliveries (never guessed)', () => {
  const del = (o: Record<string, unknown> = {}) => ({ id: 'k1', eventType: 'payment.dispute.lost', amountPaise: 3_333, amountDeductedPaise: 3_333, entityStatus: 'lost', ...o })
  const d = (o: Record<string, unknown> = {}) => ({ status: 'open', registrationId: 'r1', paymentId: 'p1', amountPaise: 3_333, reviewReasons: ['partial_or_mismatched_dispute_amount'], events: { payment_dispute_lost: { amountPaise: 3_333 } }, ...o })
  const intent = (o: Record<string, unknown> = {}) => ({ amount: 10_000, registrationId: 'r1', paymentId: 'p1', gatewayRefundsPaise: {}, ...o })
  const K = (o: { d?: Record<string, unknown>; dels?: Array<Record<string, unknown>>; intent?: Record<string, unknown> | null; row?: Record<string, unknown> | null } = {}) =>
    classifyHistoricalChargeback({ disputeId: 'd1', dispute: d(o.d), deliveries: (o.dels ?? [del()]) as never, intent: o.intent === undefined ? intent() : o.intent, row: o.row === undefined ? { status: 'completed' } : o.row })
  it('the five classes', () => {
    expect(K()).toMatchObject({ class: 'safe_to_backfill', entry: { state: 'pending', amountPaise: 3_333, deliveryKey: 'k1' } })
    expect(K({ d: { lossApplied: true } })).toMatchObject({ class: 'already_confirmed', entry: null })
    expect(K({ row: { status: 'completed', disputePartialLoss: { disputeIds: ['d1'] } } })).toMatchObject({ class: 'already_confirmed' })
    expect(K({ intent: intent({ disputeChargebacks: { d1: { state: 'resolved' } } }) })).toMatchObject({ class: 'already_reserved', entry: null })
    expect(K({ dels: [del(), del({ id: 'k2', amountPaise: 3_500, amountDeductedPaise: 3_500 })] })).toMatchObject({ class: 'ambiguous', entry: { state: 'ambiguous', reason: 'lost_amount_changed' } })
    expect(K({ dels: [] })).toMatchObject({ class: 'insufficient_evidence', why: 'no_immutable_lost_delivery', entry: null })
  })
  it('ambiguous: LOST after WON, a changed amount, deduction / summary disagreement, above what is refundable', () => {
    expect(K({ d: { status: 'won' } })).toMatchObject({ class: 'ambiguous', why: 'lost_after_won' })
    expect(K({ d: { reviewReasons: ['lost_amount_changed'] } })).toMatchObject({ class: 'ambiguous', why: 'lost_amount_changed' })
    expect(K({ dels: [del({ amountDeductedPaise: 3_000 })] })).toMatchObject({ class: 'ambiguous', why: 'partial_amount_disagrees' })
    expect(K({ d: { events: { payment_dispute_lost: { amountPaise: 3_000 } } } })).toMatchObject({ class: 'ambiguous', why: 'partial_amount_disagrees' })
    expect(K({ intent: intent({ gatewayRefundsPaise: { r: 7_000 } }) })).toMatchObject({ class: 'ambiguous', why: 'loss_exceeds_refundable_charge' })
  })
  it('insufficient: unknown deduction, identity mismatch, missing intent, full-amount LOST (review)', () => {
    expect(K({ dels: [del({ amountDeductedPaise: null })] })).toMatchObject({ class: 'insufficient_evidence', why: 'deduction_not_reported' })
    expect(K({ intent: intent({ registrationId: 'r9' }) })).toMatchObject({ class: 'insufficient_evidence', why: 'payment_identity_mismatch' })
    expect(K({ intent: null })).toMatchObject({ class: 'insufficient_evidence', why: 'payment_record_missing' })
    expect(K({ intent: intent({ gatewayRefundsPaise: { r: 6_667 } }) })).toMatchObject({ class: 'insufficient_evidence', why: 'full_amount_lost_needs_review' })
    expect(K({ dels: [], d: { events: {} } })).toMatchObject({ class: 'no_lost_evidence' })
  })
})

describe('reconciliation — the lifecycle states', () => {
  const intent = (entries: unknown) => ({ amount: 10_000, disputeChargebacks: entries })
  const disputes = (m: Record<string, unknown>) => new Map(Object.entries(m)) as Map<string, Record<string, unknown> | null>
  it('evidence mismatch / missing dispute, a full-pending outstanding after the applied loss, an invalid resolution', () => {
    const lost = (a: number) => ({ events: { payment_dispute_lost: { amountPaise: a } } })
    expect(chargebackReservationChecks('o1', intent({ d1: { state: 'pending', amountPaise: 3_333 } }), null, { disputes: disputes({ d1: lost(3_333) }) })).toEqual([])
    expect(kinds(chargebackReservationChecks('o1', intent({ d1: { state: 'pending', amountPaise: 3_333 } }), null, { disputes: disputes({ d1: lost(3_000) }) }))).toEqual(['chargeback_reservation_evidence_mismatch'])
    expect(kinds(chargebackReservationChecks('o1', intent({ d1: { state: 'pending', amountPaise: 3_333 } }), null, { disputes: disputes({ d1: null }) }))).toEqual(['chargeback_reservation_evidence_mismatch'])
    expect(kinds(chargebackReservationChecks('o1', intent({ d1: { state: 'full_pending', amountPaise: 10_000 } }), { status: 'disputed' }, { disputes: disputes({ d1: { ...lost(10_000), lossApplied: true } }) }))).toEqual(['full_loss_reservation_outstanding'])
    const goodRes = { state: 'resolved', resolution: { basis: 'chargeback_reversed', by: 'a', requestId: 'r', auditId: 'aud', at: 1, evidenceUrl: 'https://x' } }
    expect(chargebackReservationChecks('o1', intent({ d1: goodRes }), null, { audits: new Map([['aud', { action: 'dispute.chargeback_reservation_resolved', entityId: 'd1' }]]) })).toEqual([])
    expect(kinds(chargebackReservationChecks('o1', intent({ d1: goodRes }), null, { audits: new Map([['aud', null]]) }))).toEqual(['chargeback_resolution_invalid'])
    expect(kinds(chargebackReservationChecks('o1', intent({ d1: { state: 'resolved', resolution: { basis: 'organizer_asked' } } }), null))).toEqual(['chargeback_resolution_invalid'])
  })
  it('missing reservations: partial (unchanged) and full awaiting application; any entry state counts as the decision record', () => {
    const lostEv = { events: { payment_dispute_lost: { amountPaise: 10_000 } } }
    expect(kinds(chargebackReservationMissingCheck('d1', { ...lostEv, status: 'lost', lossApplied: false }, { amount: 10_000 }))).toEqual(['full_loss_reservation_missing'])
    expect(kinds(chargebackReservationMissingCheck('d1', { ...lostEv, status: 'review', reviewReasons: ['lost_while_in_review'] }, { amount: 10_000 }))).toEqual(['full_loss_reservation_missing'])
    expect(chargebackReservationMissingCheck('d1', { ...lostEv, status: 'lost', lossApplied: false }, { amount: 10_000, disputeChargebacks: { d1: { state: 'resolved' } } })).toEqual([])
    expect(chargebackReservationMissingCheck('d1', { ...lostEv, status: 'lost', lossApplied: true }, { amount: 10_000 })).toEqual([])
  })
})

describe('the panel model — typed confirmation and the exact payload (server figures only)', () => {
  it('typed dispute id and amount must match exactly; ambiguous types AMBIGUOUS; the payload carries the server\'s own state', () => {
    const r = { state: 'pending', amountPaise: 3_333, deliveryKey: 'k1' }
    const f = { ...emptyResolutionForm(), reason: 'Reversed per the dashboard.', evidenceUrl: 'https://x.test/e', dashboardVerified: true, typedDisputeId: 'd1', typedAmount: reservationAmountToType(r) }
    expect(resolutionMissing(f, 'd1', r)).toEqual([])
    expect(resolutionMissing({ ...f, typedDisputeId: 'd2' }, 'd1', r)).toHaveLength(1)
    expect(resolutionMissing({ ...f, typedAmount: '₹33' }, 'd1', r)).toHaveLength(1)
    expect(reservationAmountToType({ state: 'ambiguous', amountPaise: null })).toBe('AMBIGUOUS')
    expect(resolutionPayload(f, 'd1', 'req_1', r)).toEqual({ action: 'resolve_chargeback_reservation', reason: 'Reversed per the dashboard.', requestId: 'req_1', basis: 'chargeback_reversed', dashboardVerified: true, evidenceUrl: 'https://x.test/e', confirmDisputeId: 'd1', expectedState: 'pending', expectedAmountPaise: 3_333, expectedDeliveryKey: 'k1' })
    expect(resolutionPayload(f, 'd1', 'req_1', { state: 'ambiguous', amountPaise: null, deliveryKey: null })).toMatchObject({ expectedState: 'ambiguous', expectedAmountPaise: null, expectedDeliveryKey: null })
  })
})
