// RD-E360-P5 — a payment on hold for review is never shown as failed, and never offers payment.
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
import { heldPaymentPhase } from '@/lib/payments/heldPayment'
import { refusalMayHoldPayment } from '@/lib/registrations/paymentVerification'
import { HeldPaymentCard, RefundedPaymentNotice } from '@/app/events/[slug]/register/HeldPaymentCard'

const intent = { status: 'registration_failed', amount: 50_000, capturedHold: { holdId: 'settlement_hold_o', kind: 'settlement_hold', paymentId: 'pay_1' } }
const refund = (o: object) => ({ ...intent, preSettlementRefunds: { rfnd_1: { paymentId: 'pay_1', amountPaise: 50_000, currency: 'INR', status: 'processed', ...o } } })

describe('heldPaymentPhase', () => {
  it('a declined payment and a settled one have no hold', () => {
    expect(heldPaymentPhase({ status: 'registration_failed', amount: 50_000, failureReason: 'declined' }, null)).toBeNull()
    expect(heldPaymentPhase({ ...intent, status: 'paid' }, { status: 'review' })).toBeNull()
  })
  it('follows the hold record; anything unknown stays on hold', () => {
    expect(heldPaymentPhase(intent, { status: 'review' })).toBe('awaiting_review')
    for (const s of ['open', 'pending', 'retrying', 'retried']) expect(heldPaymentPhase(intent, { status: s })).toBe('refund_in_progress')
    expect(heldPaymentPhase(intent, null)).toBe('awaiting_review')
    expect(heldPaymentPhase(intent, { status: 'something_new' })).toBe('awaiting_review')
    expect(heldPaymentPhase({ status: 'registration_failed', amount: 1 }, { status: 'review' })).toBe('awaiting_review')
  })
  it('refunded only when the WHOLE payment is confirmed back', () => {
    const h = { status: 'retried' }
    expect(heldPaymentPhase({ ...intent, refundStatus: 'processed', refundAmount: 50_000 }, h)).toBe('refunded')
    expect(heldPaymentPhase(refund({}), h)).toBe('refunded')
    expect(heldPaymentPhase(intent, { status: 'resolved', reviewEvidence: { kind: 'refunded_at_gateway' } })).toBe('refunded')
    expect(heldPaymentPhase({ ...intent, refundStatus: 'processed', refundAmount: 10_000 }, h)).toBe('refund_in_progress')
    expect(heldPaymentPhase({ ...intent, refundStatus: 'pending', refundAmount: 50_000 }, h)).toBe('refund_in_progress')
    for (const bad of [{ status: 'pending' }, { status: 'failed' }, { conflict: true }, { paymentId: 'pay_2' }, { amountPaise: 100 }]) {
      expect(heldPaymentPhase(refund(bad), h)).toBe('refund_in_progress')
    }
  })
})

it('asks about a hold after a refusal, except where nothing was taken', () => {
  for (const r of ['REGISTRATIONS_RESTRICTED', 'PAYMENT_REFUNDED', 'DUPLICATE_EMAIL', 'EVENT_CAPACITY_FULL']) expect(refusalMayHoldPayment(r)).toBe(true)
  for (const r of ['PAYMENT_FAILED', 'INVALID_SIGNATURE', 'INTENT_NOT_FOUND', undefined]) expect(refusalMayHoldPayment(r)).toBe(false)
})

describe('what the attendee sees', () => {
  const card = (phase: 'awaiting_review' | 'refund_in_progress') => renderToStaticMarkup(createElement(HeldPaymentCard, { phase, reason: "REGISTRATIONS_RESTRICTED", checking: false, onCheck: () => undefined }))
  it('on hold: the exact title, the review, and no way to pay', () => {
    const html = card('awaiting_review')
    expect(html).toContain('Payment on hold – awaiting admin review')
    expect(html).toContain('An administrator needs to review the payment')
    expect(html.match(/<button/g)).toHaveLength(1)
    expect(html).toContain('Check for an update')
    for (const h of [html, card('refund_in_progress')]) { expect(h).toContain('Please do not pay again'); expect(h).not.toMatch(/retry|failed|try again/i) }
  })
  it('after the refund: the next step', () => {
    expect(renderToStaticMarkup(createElement(RefundedPaymentNotice))).toContain('You can register again when registrations are available')
  })
  it('the form and the "Registration Unavailable" screen both use it; a held payment is never sent for settlement again', () => {
    const src = readFileSync('app/events/[slug]/register/RegisterClient.tsx', 'utf8')
    expect(src).toContain('unresolvedPayment?.hold ? (')
    expect(src).toContain('if (p.payment && !p.hold)')
    expect(src).toContain('if (p.hold) void checkPaymentStatus(p)')
    expect(readFileSync('app/events/[slug]/register/page.tsx', 'utf8')).toContain('<HeldPaymentNotice eventSlug={eventSlug} />')
  })
})
