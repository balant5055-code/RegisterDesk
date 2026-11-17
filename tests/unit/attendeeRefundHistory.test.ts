// M2-4 — the attendee refund history: the pure mapping (gateway + manual records → attendee entries), ordering and
// de-duplication, the explicit response allow-list, the view, and that the M2-3 totals stay the authority.

import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/razorpay/client', () => ({ razorpay: {} }))

import { attendeeRefundHistory, gatewayRefundEntry, manualRefundEntry, type GatewayRefundInput } from '@/lib/attendee/refundHistory'
import { attendeePaymentSummary } from '@/lib/attendee/paymentSummary'
import { refundTotalsState, attendeeRefundLine } from '@/lib/attendee/refundConsistency'
import { toAttendeeRegistrationResponse, type AttendeeRegistrationDetailResponse } from '@/lib/attendee/registrationDetailResponse'
import { ATTENDEE_GATEWAY_REFUNDS_COLLECTION, ATTENDEE_MANUAL_REFUNDS_COLLECTION, type AttendeeRegistrationDetail } from '@/lib/attendee/registrationDetail'
import { RegistrationDetailView } from '@/components/attendee/RegistrationDetailView'

const ts = (iso: string) => ({ toMillis: () => Date.parse(iso) })
const T1 = '2026-11-01T10:00:00.000Z', T2 = '2026-11-03T10:00:00.000Z', T3 = '2026-11-05T10:00:00.000Z'
const gw = (over: Partial<GatewayRefundInput> & Record<string, unknown> = {}): GatewayRefundInput => ({
  id: 'rfnd_SECRET1', razorpayRefundId: 'rfnd_SECRET1', gatewayPaymentId: 'pay_SECRET', gatewayOrderId: 'order_SECRET', registrationId: 'r1',
  organizerUid: 'ORG_SECRET', amountPaise: 50_000, status: 'processed', origin: 'webhook', initiatedBy: 'webhook', reason: 'REASON_SECRET',
  createdAt: ts(T1), processedAt: ts(T2), ...over,
}) as GatewayRefundInput

describe('M2-4 · gateway refund → attendee state (never "completed" just because a refund was initiated)', () => {
  it('FULL gateway refund processed → completed, dated when it was processed', () => {
    expect(gatewayRefundEntry(gw())).toMatchObject({ type: 'gateway', state: 'completed', amountPaise: 50_000, currency: 'INR', date: T2, dateKind: 'completed' })
  })
  it('PARTIAL gateway refund (webhook record, linked, internal partial_refund review) → completed: the review is accounting, not the outcome', () => {
    expect(gatewayRefundEntry(gw({ status: 'linked', processedAt: undefined, amountPaise: 20_000, reviewRequired: 'partial_refund', reviewOpen: true })))
      .toMatchObject({ state: 'completed', amountPaise: 20_000, date: T1, dateKind: 'completed' })
  })
  it('organizer-route record: completed ONLY when Razorpay itself answered "processed"; otherwise processing (dated as requested)', () => {
    expect(gatewayRefundEntry(gw({ status: 'linked', origin: 'organizer', processedAt: undefined, metadata: { gatewayStatus: 'processed' } }))!.state).toBe('completed')
    expect(gatewayRefundEntry(gw({ status: 'linked', origin: 'organizer', processedAt: undefined, metadata: { gatewayStatus: 'pending' } })))
      .toMatchObject({ state: 'processing', date: T1, dateKind: 'requested' })
    expect(gatewayRefundEntry(gw({ status: 'linked', origin: 'organizer', processedAt: undefined }))!.state).toBe('processing')       // no gateway answer
    expect(gatewayRefundEntry(gw({ status: 'linked', origin: 'admin', processedAt: undefined }))!.state).toBe('processing')           // admin retry
  })
  it('FAILED → failed, dated by failedAt only (no failedAt → no date, never invented)', () => {
    expect(gatewayRefundEntry(gw({ status: 'failed', failedAt: ts(T3), failureReason: 'BANK_SECRET' }))).toMatchObject({ state: 'failed', date: T3, dateKind: 'failed' })
    expect(gatewayRefundEntry(gw({ status: 'failed' }))).toMatchObject({ state: 'failed', date: null, dateKind: null })
  })
  it('UNDER REVIEW when a review puts the OUTCOME in doubt; a closed review returns to the real state', () => {
    for (const reason of ['failed_after_processed', 'processed_after_failed', 'payment_mismatch', 'currency_mismatch', 'refund_exceeds_charge', 'refund_after_full', 'failed_after_side_effects']) {
      expect(gatewayRefundEntry(gw({ reviewRequired: 'partial_refund', reviewReasons: ['partial_refund', reason], reviewOpen: true }))!.state, reason).toBe('under_review')
    }
    expect(gatewayRefundEntry(gw({ reviewRequired: 'failed_after_processed', reviewOpen: false }))!.state).toBe('completed')
    expect(gatewayRefundEntry(gw({ reviewRequired: 'manual_refund_conflict' }))!.state).toBe('completed')   // internal accounting review
    expect(gatewayRefundEntry(gw({ status: 'failed', reviewRequired: 'failed_after_counted' }))!.state).toBe('failed')
  })
  it('unlinked / unknown statuses are not this registration\'s refund; a projected MANUAL record is skipped here', () => {
    expect(gatewayRefundEntry(gw({ status: 'unlinked' }))).toBeNull()
    expect(gatewayRefundEntry(gw({ status: 'weird' }))).toBeNull()
    expect(gatewayRefundEntry(gw({ origin: 'manual' }))).toBeNull()
  })
  it('MISSING / INVALID timestamps and amounts → null (never "Invalid Date", never an invented amount)', () => {
    for (const bad of [undefined, null, 'garbage', { toMillis: () => Number.NaN }, {}]) {
      const e = gatewayRefundEntry(gw({ processedAt: bad, createdAt: bad }))!
      expect([e.date, e.dateKind], JSON.stringify(bad)).toEqual([null, null])
    }
    for (const amountPaise of [undefined, 0, -1, 10.5, '500']) expect(gatewayRefundEntry(gw({ amountPaise }))).toMatchObject({ amountPaise: null, currency: null })
  })
})

describe('M2-4 · manual refunds', () => {
  const man = (over: Record<string, unknown> = {}) => ({ id: 'mr_SECRET', status: 'pending', amountPaise: 30_000, requestedAt: ts(T1), recipient: { name: 'RECIPIENT_SECRET', detail: 'ACCT_SECRET' }, reference: 'UTR_SECRET', reason: 'REASON_SECRET', ...over })
  it('pending → requested (dated when requested); completed → completed (dated when completed); cancelled → not shown', () => {
    expect(manualRefundEntry(man())).toMatchObject({ type: 'manual', state: 'requested', amountPaise: 30_000, currency: 'INR', date: T1, dateKind: 'requested' })
    expect(manualRefundEntry(man({ status: 'completed', completedAt: ts(T2) }))).toMatchObject({ state: 'completed', date: T2, dateKind: 'completed' })
    expect(manualRefundEntry(man({ status: 'completed' }))).toMatchObject({ state: 'completed', date: null, dateKind: null })   // no completedAt: no date
    expect(manualRefundEntry(man({ status: 'cancelled' }))).toBeNull()
  })
})

describe('M2-4 · the history: chronological, each refund once, no identifiers', () => {
  it('MULTIPLE refunds, gateway + manual, oldest first by when requested; undated last', () => {
    const h = attendeeRefundHistory(
      [gw({ id: 'g2', createdAt: ts(T3), processedAt: ts(T3) }), gw({ id: 'g1', createdAt: ts(T1) }), gw({ id: 'g0', createdAt: undefined, processedAt: undefined })],
      [{ id: 'm1', status: 'completed', amountPaise: 1_000, requestedAt: ts(T2), completedAt: ts(T2) }],
    )
    expect(h.map(e => [e.type, e.date])).toEqual([['gateway', T2], ['manual', T2], ['gateway', T3], ['gateway', null]])
  })
  it('DUPLICATE records (the same id twice) appear once; a manual refund also projected as a gateway record appears once', () => {
    const h = attendeeRefundHistory([gw(), gw(), gw({ id: 'mr_1', origin: 'manual' })], [{ id: 'mr_1', status: 'completed', amountPaise: 1_000, requestedAt: ts(T1), completedAt: ts(T2) }])
    expect(h.map(e => e.type)).toEqual(['gateway', 'manual'])
  })
  it('NO refund / payment / order id, recipient, reference, reason, review note or gateway text in the output', () => {
    const json = JSON.stringify(attendeeRefundHistory(
      [gw({ status: 'failed', failureReason: 'BANK_SECRET', reviewDetails: { x: 'NOTE_SECRET' }, metadata: { gatewayStatus: 'processed', refundId: 'rfnd_META' } })],
      [{ id: 'mr_SECRET', status: 'pending', amountPaise: 1, requestedAt: ts(T1), recipient: 'RECIPIENT_SECRET', reference: 'UTR_SECRET' } as never],
    ))
    for (const s of ['rfnd_', 'pay_', 'order_', 'mr_', 'SECRET', 'META', 'gatewayStatus', 'reason', 'recipient', 'reference']) expect(json, s).not.toContain(s)
  })
  it('the service reads the SAME collections the refund accounting writes', async () => {
    const { REGISTRATION_REFUNDS_COLLECTION } = await import('@/lib/refunds/registrationRefunds')
    const { MANUAL_REFUNDS_COLLECTION } = await import('@/lib/refunds/manualRefundRules')
    expect(ATTENDEE_GATEWAY_REFUNDS_COLLECTION).toBe(REGISTRATION_REFUNDS_COLLECTION)
    expect(ATTENDEE_MANUAL_REFUNDS_COLLECTION).toBe(MANUAL_REFUNDS_COLLECTION)
  })
})

describe('M2-4 · accounting stays with the M2-3 totals (the history never recomputes them)', () => {
  it('pending / failed refunds never reduce the completed total; original and net are the registration\'s', () => {
    const reg = { paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 20_000, paymentProvider: 'razorpay' }
    const h = attendeeRefundHistory([gw({ id: 'a', amountPaise: 20_000 }), gw({ id: 'b', status: 'failed', amountPaise: 10_000 }), gw({ id: 'c', status: 'linked', origin: 'organizer', processedAt: undefined, amountPaise: 5_000, metadata: { gatewayStatus: 'pending' } })], [])
    expect(h.map(e => e.state)).toEqual(['completed', 'failed', 'processing'])
    expect(attendeePaymentSummary(reg)).toMatchObject({ amountPaise: 50_000, refundedPaise: 20_000, netPaise: 30_000 })   // unchanged by the failed / pending entries
  })
})

// ─── response + view ─────────────────────────────────────────────────────────

// M2-5 — totals + line exactly as the service builds them (the SHARED rule), unless a test supplies them
type RefundsIn = Pick<AttendeeRegistrationDetail['refunds'], 'available' | 'history'> & Partial<AttendeeRegistrationDetail['refunds']>
const detail = (refundsIn: RefundsIn, payReg: Record<string, unknown> = { paymentStatus: 'paid', amount: 50_000, paymentProvider: 'razorpay' }): AttendeeRegistrationDetail => {
  const payment = attendeePaymentSummary(payReg as never)
  const totals = refundsIn.totals ?? refundTotalsState(payment.refundedPaise, refundsIn.available ? refundsIn.history : null)
  const refunds = { ...refundsIn, totals, line: refundsIn.line !== undefined ? refundsIn.line : attendeeRefundLine({ paymentStatus: payReg.paymentStatus, refundLabel: payment.refundLabel, refundedPaise: payment.refundedPaise, totals }) }
  return {
  registrationId: 'r1', ticketCode: 'RD-ABCD2345', status: 'confirmed', paymentStatus: 'paid', paymentStatusLabel: 'Paid',
  registeredAt: T1, updatedAt: null, paidAt: T1, paidAtSource: 'settlement', payment, refunds,
  pass: { id: 'p1', name: '10K' }, attendee: { name: 'Asha', email: 'asha@example.test', phone: null },
  ticket: { valid: true, voided: false, label: 'Confirmed', note: null, pageUrl: null },
  event: { slug: 's', name: 'City Run', publiclyVisible: false, schedule: null, timing: 'unknown', location: null, imageUrl: null, publicUrl: null },
  }
}
const render = (d: AttendeeRegistrationDetailResponse) => renderToStaticMarkup(createElement(RegistrationDetailView, { detail: d }))
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

describe('M2-4 · response allow-list', () => {
  it('refunds copied field by field: extra entry fields never reach the browser', () => {
    const polluted = { available: true, history: [{ type: 'gateway', state: 'completed', amountPaise: 1, currency: 'INR', date: T1, dateKind: 'completed', razorpayRefundId: 'rfnd_LEAK', failureReason: 'LEAK' }] } as never
    const r = toAttendeeRegistrationResponse(detail(polluted))
    expect(Object.keys(r.refunds).sort()).toEqual(['available', 'history', 'line', 'totals'])   // + M2-5
    expect(r.refunds.history.map(e => Object.keys(e).sort())).toEqual([['amountPaise', 'currency', 'date', 'dateKind', 'state', 'type']])
    expect(JSON.stringify(r)).not.toContain('LEAK')
  })
})

describe('M2-4 · the Refund history section', () => {
  const view = (refunds: RefundsIn, payReg?: Record<string, unknown>) => render(toAttendeeRegistrationResponse(detail(refunds, payReg)))

  it('a separate section beside the Payment history; empty state; unavailable state', () => {
    const empty = view({ available: true, history: [] })
    expect(empty).toContain('aria-labelledby="sec-Refund history"')
    expect(empty).toContain('data-testid="payment-history"')                       // M2-3 history still there, separate
    expect(empty).toContain('data-testid="refund-history-empty"')
    expect(view({ available: false, history: [] })).toContain('data-testid="refund-history-unavailable"')
  })
  it('every state in clear wording, gateway vs manual distinguished, dated in IST, amounts as rupees', () => {
    const html = view({ available: true, history: attendeeRefundHistory(
      [gw({ id: 'a', amountPaise: 20_000 }), gw({ id: 'b', status: 'failed', failedAt: ts(T3), createdAt: ts(T2) }), gw({ id: 'c', status: 'linked', origin: 'organizer', processedAt: undefined, createdAt: ts(T3), metadata: { gatewayStatus: 'pending' } }), gw({ id: 'd', createdAt: ts(T3), reviewRequired: 'failed_after_processed', reviewOpen: true })],
      [{ id: 'm', status: 'pending', amountPaise: 5_000, requestedAt: ts(T3) }],
    ) })
    const t = text(html)
    for (const s of ['Refund completed', 'Refund failed', 'Refund processing', 'Under review', 'Refund requested', 'Online refund', 'Manual refund', '₹200', '₹50',
      'Completed 3 Nov 2026', 'Failed 5 Nov 2026', 'Requested 5 Nov 2026', 'No money was returned by this attempt', 'It has not been paid yet']) expect(t, s).toContain(s)
    expect(html.match(/data-testid="refund-entry"/g)).toHaveLength(5)
    for (const bad of ['Invalid Date', 'undefined', 'NaN', 'rfnd_', 'pay_', 'SECRET']) expect(html, bad).not.toContain(bad)
  })
  it('the view re-checks entries: unknown type / state dropped; a malformed date or date kind is not shown', () => {
    const html = view({ available: true, history: [
      { type: 'evil', state: 'completed', amountPaise: 1, currency: 'INR', date: T1, dateKind: 'completed' },
      { type: 'gateway', state: 'hacked', amountPaise: 1, currency: 'INR', date: T1, dateKind: 'completed' },
      { type: 'gateway', state: 'completed', amountPaise: 1_000, currency: 'INR', date: 'garbage', dateKind: 'completed' },
      { type: 'manual', state: 'completed', amountPaise: 1_000, currency: 'INR', date: T1, dateKind: 'weird' },
    ] as never })
    expect(html.match(/data-testid="refund-entry"/g)).toHaveLength(2)
    expect(html).not.toContain('data-testid="refund-date"')
    for (const bad of ['Invalid Date', 'undefined', 'hacked', 'evil']) expect(html, bad).not.toContain(bad)
  })
  it('original amount and net stay the M2-3 figures, whatever the history holds', () => {
    const html = view({ available: true, history: attendeeRefundHistory([gw({ amountPaise: 20_000 }), gw({ id: 'f', status: 'failed', amountPaise: 30_000 })], []) },
      { paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 20_000, paymentProvider: 'razorpay' })
    expect(text(html)).toContain('Partially refunded · ₹200')   // M2-5: the list wording
    expect(html).toMatch(/data-testid="payment-net"[^>]*>₹300</)
  })
})
