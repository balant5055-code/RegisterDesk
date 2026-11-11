// OP-A2 — pure rules behind PAY-4 / PAY-5 / PAY-6 / PAY-8 (the emulator suite drives the real routes).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import crypto from 'crypto'
import { readFileSync } from 'fs'
import path from 'path'

const h = vi.hoisted(() => ({ secret: 'unit_whsec' }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), get RAZORPAY_WEBHOOK_SECRET() { return h.secret } }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import { donationRefundPaymentMismatch } from '@/lib/donations/refundService'
import { donationIdFromPaymentNotes, summarizeDonationWebhookPayload } from '@/lib/donations/donationWebhookPayload'
import { suspiciousPaymentKey } from '@/lib/payments/flagSuspicious'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')

describe('PAY-4 · donationRefundPaymentMismatch', () => {
  it('binds only to the donation\'s own stored payment', () => {
    expect(donationRefundPaymentMismatch('pay_ABC123', 'pay_ABC123')).toBeNull()
    expect(donationRefundPaymentMismatch('pay_ABC123', 'pay_OTHER9')).toBe('donation_payment_mismatch')
    expect(donationRefundPaymentMismatch(undefined, 'pay_ABC123')).toBe('donation_payment_unrecorded')
    expect(donationRefundPaymentMismatch('', 'pay_ABC123')).toBe('donation_payment_unrecorded')
  })
  it('a missing or malformed refund payment id never binds', () => {
    for (const bad of [undefined, null, '', 'not a payment', 'pay_', 'pay_a b', 'pay_x/../y', 42, { id: 'pay_x' }]) {
      expect(donationRefundPaymentMismatch('pay_ABC123', bad)).toBe('refund_payment_id_invalid')
    }
  })
  it('routing notes are a hint only: the outcome transaction binds BEFORE any write, and accounting re-checks', () => {
    const s = src('lib/donations/refundService.ts')
    const txn = s.slice(s.indexOf('export async function recordDonationRefundGatewayOutcome'))
    expect(txn.indexOf('donationRefundPaymentMismatch(d.razorpayPaymentId, input.paymentId)')).toBeGreaterThan(0)
    expect(txn.indexOf('donationRefundPaymentMismatch(d.razorpayPaymentId, input.paymentId)')).toBeLessThan(txn.indexOf('tx.set(ref'))
    const apply = s.slice(s.indexOf('export async function applyDonationRefundAccounting'), s.indexOf('export async function applyDonationRefundAccounting') + 6000)
    expect(apply).toContain('REFUND_PAYMENT_MISMATCH')
    // before the reversal is even planned (every write follows the plan)
    expect(apply.indexOf('planDonationReversal(')).toBeGreaterThan(0)
    expect(apply.indexOf('REFUND_PAYMENT_MISMATCH')).toBeLessThan(apply.indexOf('planDonationReversal('))
  })
})

describe('PAY-8 · summarizeDonationWebhookPayload', () => {
  const body = {
    event: 'refund.processed', created_at: 1, account_id: 'acc_secretish',
    payload: {
      payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 500, currency: 'INR', status: 'captured', method: 'upi', captured: true,
        email: 'p@x.invalid', contact: '+919999999999', vpa: 'p@ok', card: { last4: '1111', name: 'N' }, bank: 'B', wallet: 'W', description: 'desc',
        acquirer_data: { rrn: 'R1', upi_transaction_id: 'U1', extra: 'x' }, notes: { donationId: 'don_1', attemptId: 'att_1', donorName: 'Secret Name' } } },
      refund: { entity: { id: 'rfnd_1', payment_id: 'pay_1', amount: 500, currency: 'INR', status: 'processed', notes: { reason: 'free text' }, acquirer_data: { arn: 'A1' } } },
    },
  }
  it('keeps ids, money facts and reconciliation references', () => {
    expect(summarizeDonationWebhookPayload(body)).toMatchObject({
      event: 'refund.processed',
      payment: { id: 'pay_1', order_id: 'order_1', amount: 500, currency: 'INR', status: 'captured', method: 'upi', captured: true,
        acquirer_data: { rrn: 'R1', upi_transaction_id: 'U1' }, notes: { donationId: 'don_1', attemptId: 'att_1' } },
      refund: { id: 'rfnd_1', payment_id: 'pay_1', amount: 500, acquirer_data: { arn: 'A1' } },
    })
  })
  it('drops payer personal data and every non-routing note', () => {
    const s = JSON.stringify(summarizeDonationWebhookPayload(body))
    for (const x of ['p@x.invalid', '+919999999999', 'p@ok', '1111', 'Secret Name', 'free text', 'desc', 'acc_secretish', '"extra"']) expect(s).not.toContain(x)
  })
  it('donationIdFromPaymentNotes tolerates Razorpay\'s empty-notes array and junk', () => {
    expect(donationIdFromPaymentNotes({ notes: { donationId: 'd1' } })).toBe('d1')
    for (const p of [undefined, null, {}, { notes: [] }, { notes: { donationId: 7 } }, { notes: { donationId: '' } }]) expect(donationIdFromPaymentNotes(p)).toBeNull()
  })
})

describe('PAY-5 · suspiciousPaymentKey', () => {
  it('is deterministic per (source, reason, payment) and Firestore-safe', () => {
    const a = suspiciousPaymentKey({ source: 'registration', reason: 'amount_mismatch', paymentId: 'pay_X1' })
    expect(a).toBe(suspiciousPaymentKey({ source: 'registration', reason: 'amount_mismatch', paymentId: 'pay_X1' }))
    expect(a).not.toBe(suspiciousPaymentKey({ source: 'registration', reason: 'credit_refused:x', paymentId: 'pay_X1' }))
    expect(suspiciousPaymentKey({ source: 'registration', reason: 'a/b:c', paymentId: 'pay/../x' })).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(suspiciousPaymentKey({ source: 'registration', reason: 'amount_mismatch' })).toBeNull()
  })
  it('the registration webhook acknowledges a mismatched capture only when the durable record exists', () => {
    const s = src('app/api/webhooks/razorpay/route.ts')
    const n = (s.match(/const flagged = await recordSuspiciousPayment\(/g) ?? []).length
    expect(n).toBe(2)
    expect((s.match(/flagged\s*\n?\s*\?\s*NextResponse\.json\(\{ received: true \}\)/g) ?? []).length + (s.match(/if \(!flagged\) return NextResponse\.json\(\{ error: 'Temporary processing failure — please retry\.' \}, \{ status: 500 \}\)/g) ?? []).length).toBe(2)
  })
})

describe('PAY-6 · webhook secret guard', () => {
  beforeEach(() => { h.secret = 'unit_whsec' })
  it('the shared adapter verifies a correct signature, and refuses everything with an empty secret', async () => {
    const { razorpayAdapter } = await import('@/lib/payments/providers/razorpayAdapter') as unknown as { razorpayAdapter: { verifyWebhookSignature: (b: string, s: string) => Promise<boolean> } }
    const body = '{"event":"payment.captured"}'
    expect(await razorpayAdapter.verifyWebhookSignature(body, crypto.createHmac('sha256', 'unit_whsec').update(body).digest('hex'))).toBe(true)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const secret of ['', undefined as unknown as string]) {
        h.secret = secret
        expect(await razorpayAdapter.verifyWebhookSignature(body, crypto.createHmac('sha256', '').update(body).digest('hex'))).toBe(false)
        expect(await razorpayAdapter.verifyWebhookSignature(body, crypto.createHmac('sha256', 'unit_whsec').update(body).digest('hex'))).toBe(false)
      }
      expect(JSON.stringify(err.mock.calls)).not.toContain('unit_whsec')
    } finally { err.mockRestore() }
  })
  it('the donation webhook refuses before reading the body when the secret is absent', () => {
    const s = src('app/api/razorpay/webhook/route.ts')
    const post = s.slice(s.indexOf('export async function POST'))
    expect(post.indexOf('if (!RAZORPAY_WEBHOOK_SECRET)')).toBeGreaterThan(0)
    expect(post.indexOf('if (!RAZORPAY_WEBHOOK_SECRET)')).toBeLessThan(post.indexOf('req.arrayBuffer()'))
    expect(s).toMatch(/function verifyWebhookSignature[\s\S]{0,200}if \(!RAZORPAY_WEBHOOK_SECRET\) return false/)
  })
})
