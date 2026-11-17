// M2-3 — the attendee payment summary + history: the pure rule (attendeePaymentSummary), the explicit response
// allow-list, and what the detail view renders. Refund HISTORY is M2-4; here the original payment is kept apart
// from what was refunded.

import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import { attendeePaymentSummary } from '@/lib/attendee/paymentSummary'
import { refundTotalsState, attendeeRefundLine } from '@/lib/attendee/refundConsistency'
import { toAttendeeRegistrationResponse, type AttendeeRegistrationDetailResponse } from '@/lib/attendee/registrationDetailResponse'
import type { AttendeeRegistrationDetail } from '@/lib/attendee/registrationDetail'
import { RegistrationDetailView } from '@/components/attendee/RegistrationDetailView'

const ONLINE = { paymentProvider: 'razorpay', paymentId: 'pay_SECRET', paymentOrderId: 'order_SECRET', razorpayOrderId: 'order_SECRET' }

describe('M2-3 · attendeePaymentSummary', () => {
  it('SUCCESSFUL online payment: original amount, INR, one completed payment, "Online payment"', () => {
    expect(attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, ...ONLINE })).toEqual({
      kind: 'online', amountPaise: 50_000, currency: 'INR', refundedPaise: 0, netPaise: null, refundLabel: null,
      methodLabel: 'Online payment', history: [{ type: 'payment', state: 'completed', amountPaise: 50_000 }],
    })
  })
  it('PENDING payment: an awaiting entry, nothing counted as paid', () => {
    const s = attendeePaymentSummary({ paymentStatus: 'pending', amount: 50_000, ...ONLINE })
    expect(s.history).toEqual([{ type: 'payment', state: 'pending', amountPaise: 50_000 }])
    expect(s.netPaise).toBeNull()
  })
  it('a FAILED attempt never becomes a registration; an unknown / missing status states NO payment event (never "paid")', () => {
    for (const paymentStatus of ['failed', 'Paid', '', undefined, null, 42]) {
      expect(attendeePaymentSummary({ paymentStatus: paymentStatus as never, amount: 50_000, ...ONLINE }).history, String(paymentStatus)).toEqual([])
    }
  })
  it('DUPLICATE payments are never summed: one registration has exactly ONE payment (a duplicate capture lives outside it)', () => {
    const s = attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, ...ONLINE, duplicateWarning: { orders: ['order_X'] } } as never)
    expect(s.history).toHaveLength(1)
    expect(s.amountPaise).toBe(50_000)
  })
  it('MISSING payment record: no status, no amount, no gateway trace → unknown, no amount, no currency, no history', () => {
    expect(attendeePaymentSummary({})).toEqual({ kind: 'unknown', amountPaise: null, currency: null, refundedPaise: 0, netPaise: null, refundLabel: null, methodLabel: null, history: [] })
    expect(attendeePaymentSummary(null).kind).toBe('unknown')
  })
  it('MISSING / INVALID amount → null amount and no currency (never invented); the event keeps a null amount', () => {
    for (const amount of [undefined, null, '50000', -1, 10.5, Number.NaN, Infinity]) {
      const s = attendeePaymentSummary({ paymentStatus: 'paid', amount: amount as never, ...ONLINE })
      expect(s.amountPaise, String(amount)).toBeNull()
      expect(s.currency).toBeNull()
      expect(s.history).toEqual([{ type: 'payment', state: 'completed', amountPaise: null }])
    }
  })
  it('PARTIAL refund: the original amount stays the original; refunded and net are separate (counted refunds only)', () => {
    const s = attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 20_000, ...ONLINE })
    expect(s).toMatchObject({ amountPaise: 50_000, refundedPaise: 20_000, netPaise: 30_000, refundLabel: 'Partially refunded' })
    expect(s.history).toEqual([{ type: 'payment', state: 'completed', amountPaise: 50_000 }])   // the payment itself is unchanged
  })
  it('FULL refund: refunded = original, net ₹0; the payment event is still the completed original payment', () => {
    const s = attendeePaymentSummary({ paymentStatus: 'refunded', amount: 50_000, refundAmount: 50_000, ...ONLINE })
    expect(s).toMatchObject({ amountPaise: 50_000, refundedPaise: 50_000, netPaise: 0, refundLabel: 'Refunded' })
    expect(s.history[0]).toMatchObject({ state: 'completed', amountPaise: 50_000 })
  })
  it('a refund IN FLIGHT is never counted: label only, refunded 0, no net', () => {
    expect(attendeePaymentSummary({ paymentStatus: 'refund_pending', amount: 50_000, ...ONLINE })).toMatchObject({ refundedPaise: 0, netPaise: null, refundLabel: 'Refund pending' })
  })
  it('manual refunds are counted by the SHARED rule; figures that disagree (refunds > amount) never produce a net', () => {
    expect(attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, manualRefunds: { refundedPaise: 10_000 } }).refundedPaise).toBe(10_000)
    expect(attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 60_000, ...ONLINE }).netPaise).toBeNull()
  })
  it('walk-in methods are labelled; free registrations have no payment block; complimentary is labelled', () => {
    expect(attendeePaymentSummary({ paymentStatus: 'paid', amount: 30_000, paymentMethod: 'cash' })).toMatchObject({ kind: 'walk_in', methodLabel: 'Paid at venue (cash)' })
    expect(attendeePaymentSummary({ paymentStatus: 'paid', amount: 30_000, paymentMethod: 'upi' }).methodLabel).toBe('Paid at venue (UPI)')
    expect(attendeePaymentSummary({ paymentStatus: 'paid', amount: 30_000, paymentMethod: 'bitcoin' })).toMatchObject({ kind: 'unknown', methodLabel: null })
    expect(attendeePaymentSummary({ paymentStatus: 'not_required', amount: 0 })).toEqual({ kind: 'free', amountPaise: null, currency: null, refundedPaise: 0, netPaise: null, refundLabel: null, methodLabel: null, history: [] })
    expect(attendeePaymentSummary({ paymentStatus: 'not_required', amount: 0, paymentMethod: 'complimentary' }).methodLabel).toBe('Complimentary')
  })
  it('NO identifier, gateway, fee or organizer value ever appears in the summary', () => {
    const json = JSON.stringify(attendeePaymentSummary({
      paymentStatus: 'paid', amount: 50_000, ...ONLINE, attendeeFeePaise: 1_234, organizerUid: 'ORG_SECRET', refundId: 'rfnd_SECRET',
      couponCode: 'COUPON_SECRET', razorpaySignature: 'SIG_SECRET', gatewayRefundedPaise: 0,
    } as never))
    for (const s of ['pay_', 'order_', 'rfnd_', 'razorpay', 'SECRET', '1234', 'Signature']) expect(json, s).not.toContain(s)
  })
})

// ─── response allow-list + view ──────────────────────────────────────────────

// M2-5 — `refunds` exactly as the service builds it: no refund records here, cross-checked by the SHARED rule
const withRefunds = (d: AttendeeRegistrationDetail): AttendeeRegistrationDetail => {
  const totals = refundTotalsState(d.payment.refundedPaise, [])
  return { ...d, refunds: { available: true, history: [], totals, line: attendeeRefundLine({ paymentStatus: d.paymentStatus, refundLabel: d.payment.refundLabel, refundedPaise: d.payment.refundedPaise, totals }) } }
}
const base = (payment: AttendeeRegistrationDetail['payment'], over: Partial<AttendeeRegistrationDetail> = {}): AttendeeRegistrationDetail => withRefunds({
  registrationId: 'r1', ticketCode: 'RD-ABCD2345', status: 'confirmed', paymentStatus: 'paid', paymentStatusLabel: 'Paid',
  registeredAt: '2026-11-12T04:30:00.000Z', updatedAt: null, paidAt: '2026-11-12T04:30:00.000Z', paidAtSource: 'settlement', payment,
  refunds: { available: true, history: [], totals: 'consistent', line: null },   // replaced by withRefunds
  pass: { id: 'p1', name: '10K' }, attendee: { name: 'Asha', email: 'asha@example.test', phone: null },
  ticket: { valid: true, voided: false, label: 'Confirmed', note: null, pageUrl: null },
  event: { slug: 's', name: 'City Run', publiclyVisible: false, schedule: null, timing: 'unknown', location: null, imageUrl: null, publicUrl: null },
  ...over,
})
const render = (d: AttendeeRegistrationDetailResponse) => renderToStaticMarkup(createElement(RegistrationDetailView, { detail: d }))
const tid = (html: string, id: string) => html.match(new RegExp(`data-testid="${id}"[^>]*>([\\s\\S]*?)</`))?.[1]?.replace(/<[^>]+>/g, '') ?? null

describe('M2-3 · response allow-list', () => {
  it('payment is copied field by field — extra summary / history fields never reach the browser', () => {
    const polluted = {
      ...attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, ...ONLINE }),
      paymentId: 'pay_LEAK', ledger: { netSettlementPaise: 1 },
      history: [{ type: 'payment', state: 'completed', amountPaise: 50_000, gatewayPaymentId: 'pay_LEAK2' }],
    } as unknown as AttendeeRegistrationDetail['payment']
    const r = toAttendeeRegistrationResponse(base(polluted))
    expect(Object.keys(r.payment).sort()).toEqual(['amountPaise', 'currency', 'history', 'kind', 'methodLabel', 'netPaise', 'refundLabel', 'refundedPaise'])
    expect(r.payment.history.map(e => Object.keys(e).sort())).toEqual([['amountPaise', 'state', 'type']])
    const json = JSON.stringify(r)
    for (const s of ['pay_', 'LEAK', 'ledger', 'netSettlement', 'paymentStatus"', 'order_']) expect(json, s).not.toContain(s)
  })
})

describe('M2-3 · the detail view', () => {
  const view = (reg: Parameters<typeof attendeePaymentSummary>[0], over: Partial<AttendeeRegistrationDetail> = {}) =>
    render(toAttendeeRegistrationResponse(base(attendeePaymentSummary(reg), over)))

  it('successful payment: amount + INR, method, the ticket code as reference, one payment in the history with its date rule', () => {
    const html = view({ paymentStatus: 'paid', amount: 50_000, ...ONLINE })
    expect(tid(html, 'payment-amount')).toBe('₹500INR')
    expect(tid(html, 'payment-method')).toBe('Online payment')
    expect(tid(html, 'payment-reference')).toBe('RD-ABCD2345')
    expect(html.match(/data-testid="payment-event"/g)).toHaveLength(1)
    expect(html).toContain('Payment confirmed 12 Nov 2026')                   // PAID_AT-2 wording + IST date
    expect(html).not.toContain('payment-refunds')
    expect(html).not.toContain('payment-net')
  })
  it('pending: "Awaiting payment / Not yet received"', () => {
    const html = view({ paymentStatus: 'pending', amount: 50_000, ...ONLINE }, { paymentStatus: 'pending', paymentStatusLabel: 'Payment pending', paidAt: null, paidAtSource: null })
    expect(html).toContain('data-state="pending"')
    expect(html).toContain('Awaiting payment')
    expect(html).toContain('Not yet received')
  })
  it('partial refund: original amount kept, refunded and net shown separately', () => {
    const html = view({ paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 20_000, ...ONLINE })
    expect(tid(html, 'payment-amount')).toBe('₹500INR')
    expect(tid(html, 'payment-refunds')).toBe('Partially refunded · ₹200')   // M2-5: the SAME line as the list
    expect(tid(html, 'payment-net')).toBe('₹300')
  })
  it('full refund: net ₹0; refund pending: no refund line (the status already says it, as on the list), no net', () => {
    const full = view({ paymentStatus: 'refunded', amount: 50_000, refundAmount: 50_000, ...ONLINE }, { paymentStatus: 'refunded', paymentStatusLabel: 'Refunded' })
    expect(tid(full, 'payment-refunds')).toBe('₹500 refunded')
    expect(tid(full, 'payment-net')).toBe('₹0')
    const pend = view({ paymentStatus: 'refund_pending', amount: 50_000, ...ONLINE }, { paymentStatus: 'refund_pending', paymentStatusLabel: 'Refund in progress' })
    expect(pend).not.toContain('data-testid="payment-refunds"')   // M2-5: the status already says "Refund in progress" (as the list)
    expect(pend).not.toContain('payment-net')
  })
  it('missing amount: "Amount unavailable", never ₹0 / NaN; missing record: an explicit empty history', () => {
    const noAmount = view({ paymentStatus: 'paid', ...ONLINE })
    expect(tid(noAmount, 'payment-amount')).toBe('Amount unavailable')
    const none = view({}, { paymentStatus: null, paymentStatusLabel: 'Payment status unavailable' })
    expect(none).toContain('data-testid="payment-history-empty"')
    for (const h of [noAmount, none]) { expect(h).not.toContain('NaN'); expect(h).not.toContain('Invalid Date'); expect(h).not.toContain('undefined') }
  })
  it('free registration: no payment rows or history at all', () => {
    const html = view({ paymentStatus: 'not_required', amount: 0 }, { paymentStatus: 'not_required', paymentStatusLabel: 'No payment needed' })
    for (const id of ['payment-amount', 'payment-history', 'payment-history-empty', 'payment-reference']) expect(html).not.toContain(`data-testid="${id}"`)
  })
  it('the view re-checks what it receives: a malformed amount / history entry is not rendered as money', () => {
    const r = toAttendeeRegistrationResponse(base(attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, ...ONLINE })))
    const bad = { ...r, payment: { ...r.payment, amountPaise: '50000' as unknown as number, refundedPaise: -5, history: [{ type: 'evil', state: 'completed', amountPaise: 1 }, { type: 'payment', state: 'weird', amountPaise: 1 }] as never } }
    const html = render(bad)
    expect(tid(html, 'payment-amount')).toBe('Amount unavailable')
    expect(html).not.toContain('payment-refunds')
    expect(html).toContain('data-testid="payment-history-empty"')
  })
})
