// PL-A2 · P1-01 / P1-02 — the browser verification judges the gateway's own record before settling,
// and a captured retry on a failed order is recovered through the shared settlement.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { judgeVerifiedCapture } from '@/lib/payments/verifiedCapture'
import { classifyVerifyOutcome } from '@/lib/registrations/paymentVerification'
import type { NormalizedPayment } from '@/lib/payments/providers/types'

const pay = (o: Partial<NormalizedPayment> = {}): NormalizedPayment => ({
  provider: 'razorpay', providerPaymentId: 'pay_1', providerOrderId: 'order_1', status: 'captured',
  amountPaise: 50_000, currency: 'INR', capturedAtMs: 1, captured: true, ...o,
})
const judge = (p: NormalizedPayment | null) => judgeVerifiedCapture({ payment: p, orderId: 'order_1', paymentId: 'pay_1', intentAmountPaise: 50_000 })

describe('judgeVerifiedCapture', () => {
  it('settles only a captured payment that matches order, payment, amount and currency', () => {
    expect(judge(pay())).toEqual({ kind: 'settle' })
    expect(judge(pay({ captured: undefined }))).toEqual({ kind: 'settle' })
  })
  it('authorized / created / pending are NOT money yet → pending, never settle', () => {
    for (const status of ['authorized', 'created', 'pending'] as const) expect(judge(pay({ status }))).toEqual({ kind: 'pending', reason: 'not_captured' })
    expect(judge(pay({ captured: false }))).toEqual({ kind: 'pending', reason: 'not_captured' })
  })
  it('a payment not visible at the gateway is pending (never refused, never settled)', () => {
    expect(judge(null)).toEqual({ kind: 'pending', reason: 'not_found' })
  })
  it('mismatches are refused', () => {
    expect(judge(pay({ providerPaymentId: 'pay_other' }))).toEqual({ kind: 'refused', reason: 'payment_mismatch' })
    expect(judge(pay({ providerOrderId: 'order_other' }))).toEqual({ kind: 'refused', reason: 'order_mismatch' })
    expect(judge(pay({ providerOrderId: null }))).toEqual({ kind: 'refused', reason: 'order_mismatch' })
    expect(judge(pay({ currency: 'USD' }))).toEqual({ kind: 'refused', reason: 'currency_mismatch' })
    expect(judge(pay({ amountPaise: 49_999 }))).toEqual({ kind: 'refused', reason: 'amount_mismatch' })
    expect(judge(pay({ amountPaise: 50_001 }))).toEqual({ kind: 'refused', reason: 'amount_mismatch' })
    expect(judge(pay({ amountPaise: 50_000.5 }))).toEqual({ kind: 'refused', reason: 'amount_mismatch' })
  })
  it('a mismatch wins over a captured status (an authorized wrong-amount payment is still refused)', () => {
    expect(judge(pay({ status: 'authorized', amountPaise: 1 }))).toEqual({ kind: 'refused', reason: 'amount_mismatch' })
  })
  it('failed at the gateway is refused', () => {
    expect(judge(pay({ status: 'failed' }))).toEqual({ kind: 'refused', reason: 'payment_failed' })
  })
  it('refunded at the gateway is NEVER settled: parked (refunded) unless reported uncaptured (no money taken)', () => {
    expect(judge(pay({ status: 'refunded' }))).toEqual({ kind: 'refunded' })
    expect(judge(pay({ status: 'refunded', captured: undefined }))).toEqual({ kind: 'refunded' })
    expect(judge(pay({ status: 'refunded', captured: false }))).toEqual({ kind: 'refused', reason: 'payment_failed' })
    expect(judge(pay({ status: 'refunded', amountPaise: 1 }))).toEqual({ kind: 'refused', reason: 'amount_mismatch' })
  })
})

describe('client classification of the new verify answers', () => {
  it('503 not-captured is TRANSIENT (the payment stays parked; no second order)', () => {
    expect(classifyVerifyOutcome({ status: 503, body: { success: false, reason: 'PAYMENT_NOT_CAPTURED', error: 'x' } }).kind).toBe('transient')
  })
  it('PAYMENT_MISMATCH / PAYMENT_FAILED are FINAL decisions', () => {
    expect(classifyVerifyOutcome({ status: 409, body: { success: false, reason: 'PAYMENT_MISMATCH', error: 'x' } }).kind).toBe('final')
    expect(classifyVerifyOutcome({ status: 409, body: { success: false, reason: 'PAYMENT_FAILED', error: 'x' } }).kind).toBe('final')
  })
})

describe('verify-payment route contract', () => {
  const SRC = readFileSync(join(process.cwd(), 'app/api/registrations/verify-payment/route.ts'), 'utf8')
  const at = (s: string) => { const i = SRC.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i }

  it('the order is signature → intent → provider → terminal guard → gateway capture → settlement', () => {
    const sig = at("verifyCheckoutSignature('razorpay'")
    const intent = at('getPaymentIntent(razorpay_order_id)')
    const provider = at("intent.provider !== 'razorpay'")
    const guard = at('return terminalRefusal()')
    const fetch = at('fetchGatewayPayment(razorpay_payment_id)')
    const judgeAt = at('judgeVerifiedCapture(')
    const settle = at('settleCapturedRegistration({')
    expect(sig).toBeLessThan(intent)
    expect(intent).toBeLessThan(provider)
    expect(provider).toBeLessThan(guard)
    expect(guard).toBeLessThan(fetch)
    expect(fetch).toBeLessThan(judgeAt)
    expect(judgeAt).toBeLessThan(settle)
  })
  it('the gateway is reached only through the existing provider adapter, bounded by a timeout', () => {
    expect(SRC).toMatch(/resolvePaymentProvider\('razorpay'\)\.fetchPayment\(paymentId\)/)
    expect(SRC).toMatch(/CAPTURE_LOOKUP_TIMEOUT_MS/)
    expect(SRC).not.toMatch(/new Razorpay\(|razorpay\.payments\.fetch/)
  })
  it('the amount judged is the INTENT amount — never a client value', () => {
    expect(SRC).toMatch(/intentAmountPaise: intent\.amount/)
    expect(SRC).not.toMatch(/body\.amount|amount\s*\}\s*=\s*body/)
  })
  it('an unverifiable / not-captured payment answers 503 (transient), never settles', () => {
    const pending = SRC.slice(at("verdict.kind === 'pending'"), at("verdict.kind === 'refused'"))
    expect(pending).toMatch(/status: 503/)
    expect(pending).not.toMatch(/settleCapturedRegistration/)
  })
  it('a gateway-refunded payment is parked through the EXISTING S-02b function, never settled', () => {
    const block = SRC.slice(at("verdict.kind === 'refunded'"), at("verdict.kind === 'refused'"))
    expect(block).toContain("parkRefundedAtGateway({ orderId: razorpay_order_id, paymentId: razorpay_payment_id, intent, source: 'verify' })")
    expect(SRC).toContain('const outcome = refundedAtGateway ?? await settleCapturedRegistration({')
  })
  it('a refused verdict mutates nothing (no intent write, no refund)', () => {
    const refused = SRC.slice(at("verdict.kind === 'refused'"), at('settleCapturedRegistration({'))
    expect(refused).not.toMatch(/markPaymentIntentFailed|\.update\(|\.set\(|refund\(/i)
  })
  it('recovery is passed only for a terminal intent, with the verified payment id', () => {
    expect(SRC).toMatch(/recoverTerminal \? \{ recovery: \{ verifiedCapturedPaymentId: razorpay_payment_id \} \}/)
    expect(SRC).toMatch(/const recoverTerminal = terminalStatus/)
  })
  it('refund evidence or a terminal intent that already has a registration is still refused before the gateway', () => {
    const guard = SRC.slice(at('intent.refundId !== undefined'), at('fetchGatewayPayment(razorpay_payment_id)'))
    expect(guard).toMatch(/intent\.refundStatus !== undefined/)
    expect(guard).toMatch(/terminalStatus && intent\.registrationId/)
  })
})
