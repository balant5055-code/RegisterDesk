// RD-TICKET-PAYMENT — what the ticket PDF may state about a payment. Pure rules, every branch; the rendered result is
// covered at the route boundary in ticketPdfDesign.test.ts.

import { describe, it, expect } from 'vitest'
import { ticketPaymentDetails, type TicketPaymentInput } from '@/lib/tickets/ticketPayment'

const PAID: TicketPaymentInput = { paymentStatus: 'paid', amount: 79_900, paymentId: 'pay_PqR7sT2uVw9XyZ', paymentProvider: 'razorpay' }
const rows = (d: ReturnType<typeof ticketPaymentDetails>) => Object.fromEntries((d?.rows ?? []).map(r => [r.label, r.value]))
const all = (d: ReturnType<typeof ticketPaymentDetails>) => JSON.stringify(d)

describe('ticketPaymentDetails — no section unless there is a payment to state', () => {
  it.each([
    ['not_required',               { paymentStatus: 'not_required', amount: 0 }],
    ['free with a stray amount',   { paymentStatus: 'not_required', amount: 500 }],
    ['₹0 and no gateway payment',  { paymentStatus: 'paid', amount: 0 }],
    ['unknown status',             { paymentStatus: 'mystery', amount: 79_900, paymentId: 'pay_X1234' }],
    ['failed (not a stored state)', { paymentStatus: 'failed', amount: 79_900, paymentId: 'pay_X1234' }],
    ['no status at all',           { amount: 79_900 }],
    ['nothing',                    null],
  ] as const)('%s → null', (_n, reg) => {
    expect(ticketPaymentDetails(reg as TicketPaymentInput)).toBeNull()
  })
})

describe('captured payments', () => {
  it('paid: PAID, amount, the date — in that order, and no gateway id', () => {
    const d = ticketPaymentDetails(PAID, '23 Dec 2026')!
    expect(d.status).toEqual({ label: 'PAID', tone: 'ok' })
    expect(d.rows).toEqual([
      { label: 'Amount Paid', value: '₹799' },
      { label: 'Payment Date', value: '23 Dec 2026' },
    ])
  })

  it('paise are kept: ₹799.50', () => {
    expect(rows(ticketPaymentDetails({ ...PAID, amount: 79_950 }))['Amount Paid']).toBe('₹799.50')
  })

  it('no stored payment date → no date row (never the registration date instead)', () => {
    expect(rows(ticketPaymentDetails(PAID))).not.toHaveProperty('Payment Date')
    expect(rows(ticketPaymentDetails(PAID, '  '))).not.toHaveProperty('Payment Date')
  })

  it('a gateway checkout has no recorded method → no method row', () => {
    expect(rows(ticketPaymentDetails(PAID, '23 Dec 2026'))).not.toHaveProperty('Payment Method')
  })

  // M2-10 — a ticket never carries a gateway identifier, in any payment state
  it.each(['paid', 'pending', 'refund_pending', 'refunded'])('%s: no payment, order or refund id anywhere in the details', status => {
    const d = ticketPaymentDetails({ ...PAID, paymentStatus: status, razorpayOrderId: 'order_AbC1234567', paymentOrderId: 'order_AbC1234567', refundId: 'rfnd_Zz9876543', refundAmount: 79_900 }, '23 Dec 2026')!
    expect(all(d)).not.toMatch(/pay_|order_|rfnd_|Payment ID|Order/)
  })

  it('a walk-in shows its RECORDED method and no gateway id', () => {
    const cash = ticketPaymentDetails({ paymentStatus: 'paid', amount: 50_000, paymentMethod: 'cash', paymentId: 'pay_ShouldNotShow1' }, '2 Jun 2026')!
    expect(cash.status.label).toBe('PAID')
    expect(rows(cash)).toEqual({ 'Amount Paid': '₹500', 'Payment Date': '2 Jun 2026', 'Payment Method': 'Cash (at venue)' })
    expect(rows(ticketPaymentDetails({ paymentStatus: 'paid', amount: 50_000, paymentMethod: 'upi' }))['Payment Method']).toBe('UPI (at venue)')
  })

  it('an invalid stored amount leaves the amount row out (never ₹0)', () => {
    expect(rows(ticketPaymentDetails({ ...PAID, amount: -5 }))).not.toHaveProperty('Amount Paid')
  })
})

describe('never a false PAID', () => {
  it('pending: PAYMENT PENDING, the amount due, and nothing that implies a capture', () => {
    const d = ticketPaymentDetails({ ...PAID, paymentStatus: 'pending' }, '23 Dec 2026')!
    expect(d.status).toEqual({ label: 'PAYMENT PENDING', tone: 'pending' })
    expect(d.rows).toEqual([{ label: 'Amount Due', value: '₹799' }])
    expect(all(d)).not.toMatch(/"PAID"|Amount Paid|pay_|Payment Date/)
  })

  it('refund in progress: REFUND IN PROGRESS, not PAID', () => {
    const d = ticketPaymentDetails({ ...PAID, paymentStatus: 'refund_pending' }, '23 Dec 2026')!
    expect(d.status).toEqual({ label: 'REFUND IN PROGRESS', tone: 'pending' })
    expect(rows(d)).not.toHaveProperty('Refunded')                       // an in-flight refund is never counted
  })

  it('refunded: REFUNDED with the cumulative refunded total', () => {
    const d = ticketPaymentDetails({ ...PAID, paymentStatus: 'refunded', refundAmount: 79_900 }, '23 Dec 2026')!
    expect(d.status).toEqual({ label: 'REFUNDED', tone: 'refund' })
    expect(rows(d)).toEqual({ 'Amount Paid': '₹799', Refunded: '₹799', 'Payment Date': '23 Dec 2026' })
  })

  it('partially refunded (still paid): PARTIALLY REFUNDED with counted gateway + manual refunds', () => {
    const d = ticketPaymentDetails({ ...PAID, gatewayRefundedPaise: 20_000, manualRefunds: { refundedPaise: 5_000 } })!
    expect(d.status).toEqual({ label: 'PARTIALLY REFUNDED', tone: 'pending' })
    expect(rows(d).Refunded).toBe('₹250')
  })
})
