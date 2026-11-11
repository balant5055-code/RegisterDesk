// F-02 — a registration's organizer credit is refund-aware, BY AMOUNTS: the pure decision and the source
// contracts (the evidence is read INSIDE the credit transaction, before any write; the replay callers do
// not count a skipped credit). Behaviour on real Firestore: tests/emulator/financialF02RefundBeforeCredit.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { decideRegistrationCredit, type RegistrationCreditEvidence } from '@/lib/payments/registrationCreditGuard'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const PAY = 'pay_1'
const CHARGE = 50_000   // paise (₹500)
type Rec = RegistrationCreditEvidence['refundRecords'][number]
const rec = (id: string, amountPaise: number, status = 'linked', gatewayPaymentId: string | null = PAY): Rec => ({ id, status, amountPaise, gatewayPaymentId })
function ev(o: {
  reg?: Record<string, unknown> | null; intent?: Record<string, unknown> | null; records?: Rec[]; complete?: boolean; paymentId?: string | null
} = {}): RegistrationCreditEvidence {
  return {
    paymentId: o.paymentId === undefined ? PAY : o.paymentId,
    registration: o.reg === null ? null : { exists: true, paymentStatus: 'paid', ...(o.reg ?? {}) },
    intent: o.intent === null ? null : { exists: true, amount: CHARGE, paymentId: PAY, ...(o.intent ?? {}) },
    refundRecords: o.records ?? [],
    refundRecordsComplete: o.complete ?? true,
  }
}
const decide = (o: Parameters<typeof ev>[0]) => decideRegistrationCredit(ev(o))
const refunded = (refundId: string, refundAmount = CHARGE) => ({ paymentStatus: 'refunded', refundId, refundAmount })

describe('no refund evidence ⇒ credit as before', () => {
  it('a plain paid registration, a missing registration / intent, and a FAILED refund are not evidence', () => {
    expect(decide({})).toEqual({ action: 'credit' })
    expect(decide({ reg: null, intent: null })).toEqual({ action: 'credit' })
    expect(decide({ records: [rec('rfnd_x', CHARGE, 'failed')], intent: { refundId: 'rfnd_x', refundStatus: 'failed', refundAmount: CHARGE } })).toEqual({ action: 'credit' })
  })
})

describe('skip ONLY when a full refund of this payment is conclusively established by amounts', () => {
  it('genuine full refund — Super Admin route path (record stays linked; intent + registration carry the amount)', () => {
    expect(decide({ reg: refunded('rfnd_r'), records: [rec('rfnd_r', CHARGE, 'linked')], intent: { refundId: 'rfnd_r', refundStatus: 'processed', refundAmount: CHARGE } }))
      .toEqual({ action: 'skip', reason: 'registration_refunded' })
    // the intent update is fire-and-forget after the route's transaction: the record + registration suffice
    expect(decide({ reg: refunded('rfnd_r'), records: [rec('rfnd_r', CHARGE, 'linked')] })).toEqual({ action: 'skip', reason: 'registration_refunded' })
  })
  it('genuine full refund — webhook path (record processed; intent accounting + fullBy)', () => {
    expect(decide({ reg: refunded('rfnd_w'), records: [rec('rfnd_w', CHARGE, 'processed')], intent: { gatewayRefundsPaise: { rfnd_w: CHARGE }, gatewayRefundFullBy: 'rfnd_w' } }))
      .toEqual({ action: 'skip', reason: 'registration_refunded' })
  })
  it('multiple partial refunds whose sum equals the charge ⇒ skip; each refund counted ONCE across sources', () => {
    // exactly what the webhook leaves: per-refund records + map, and the CUMULATIVE refundAmount on the intent
    expect(decide({
      reg: refunded('rfnd_b'),
      records: [rec('rfnd_a', 25_000, 'linked'), rec('rfnd_b', 25_000, 'processed')],
      intent: { gatewayRefundsPaise: { rfnd_a: 25_000, rfnd_b: 25_000 }, gatewayRefundFullBy: 'rfnd_b', refundId: 'rfnd_b', refundStatus: 'processed', refundAmount: CHARGE },
    })).toEqual({ action: 'skip', reason: 'registration_refunded' })
  })
  it('the intent refundAmount is CUMULATIVE — it is checked against the charge, never added as a refund', () => {
    expect(decide({ reg: refunded('rfnd_b'), records: [rec('rfnd_a', 25_000), rec('rfnd_b', 25_000)], intent: { refundId: 'rfnd_b', refundStatus: 'processed', refundAmount: CHARGE } }))
      .toEqual({ action: 'skip', reason: 'registration_refunded' })
    expect(decide({ reg: refunded('rfnd_b'), records: [rec('rfnd_a', 25_000), rec('rfnd_b', 25_000)], intent: { refundId: 'rfnd_b', refundStatus: 'processed', refundAmount: 25_000 } }))
      .toMatchObject({ action: 'hold', reason: 'refund_partial_or_unproven' })
  })
})

describe('everything else with evidence ⇒ hold (never a plain credit, never a skip)', () => {
  const cases: Array<[string, Parameters<typeof ev>[0], string]> = [
    ['a PROCESSED PARTIAL refund on a registration marked refunded', { reg: refunded('rfnd_p', 10_000), records: [rec('rfnd_p', 10_000, 'processed')] }, 'refund_partial_or_unproven'],
    ['refunded, cumulative refundAmount says full, but only a partial refund is evidenced', { reg: refunded('rfnd_p'), records: [rec('rfnd_p', 10_000, 'processed')] }, 'refund_partial_or_unproven'],
    ['multiple partials whose sum is LESS than the charge (registration still paid)', { records: [rec('rfnd_a', 10_000), rec('rfnd_b', 10_000)], intent: { gatewayRefundsPaise: { rfnd_a: 10_000, rfnd_b: 10_000 } } }, 'partial_refund'],
    ['refunds exceeding the charge', { reg: refunded('rfnd_b'), records: [rec('rfnd_a', 30_000), rec('rfnd_b', 30_000)] }, 'refund_exceeds_charge'],
    ['one refund id with two different amounts across sources', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE)], intent: { gatewayRefundsPaise: { rfnd_a: 40_000 } } }, 'refund_amount_conflict'],
    ['a refund counted on the intent but recorded FAILED', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE, 'failed')], intent: { gatewayRefundsPaise: { rfnd_a: CHARGE } } }, 'refund_amount_conflict'],
    ['a refund record for ANOTHER payment', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE, 'processed', 'pay_other')] }, 'refund_payment_unverified'],
    ['a refund record with NO payment id', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE, 'processed', null)] }, 'refund_payment_unverified'],
    ['the ledger row names no payment id', { paymentId: null, reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE)] }, 'refund_payment_unverified'],
    ['the intent belongs to another payment', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE)], intent: { paymentId: 'pay_other' } }, 'refund_payment_unverified'],
    ['the record set is not complete (cap reached)', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE)], complete: false }, 'refund_payment_unverified'],
    ['a refund in flight', { reg: { paymentStatus: 'refund_pending' }, records: [rec('rfnd_q', CHARGE)] }, 'refund_in_progress'],
    ['the original charge is unknown (no intent)', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE)], intent: null }, 'refund_charge_unknown'],
    ['refunded with no refund amount evidenced at all', { reg: { paymentStatus: 'refunded' } }, 'refund_partial_or_unproven'],
    ['refunded but the registration refund id is not among the evidenced refunds', { reg: refunded('rfnd_z'), records: [rec('rfnd_a', CHARGE)] }, 'refund_partial_or_unproven'],
    ['an unreadable refund amount', { reg: refunded('rfnd_a'), records: [{ id: 'rfnd_a', status: 'linked', amountPaise: '50000', gatewayPaymentId: PAY }] }, 'refund_partial_or_unproven'],
    ['contradictory: a full refund evidenced while the registration is still paid', { records: [rec('rfnd_f', CHARGE, 'processed')], intent: { gatewayRefundsPaise: { rfnd_f: CHARGE }, gatewayRefundFullBy: 'rfnd_f' } }, 'refund_state_contradictory'],
    ['manual refund on the INTENT', { reg: refunded('rfnd_a'), records: [rec('rfnd_a', CHARGE)], intent: { manualRefundsPaise: { mrr_1: CHARGE } } }, 'manual_refund_present'],
    ['manual refund on the REGISTRATION', { reg: { ...refunded('mrr_1'), refundMethod: 'manual', manualRefunds: { refundedPaise: CHARGE, count: 1 } } }, 'manual_refund_present'],
    ['a refund recorded but not yet counted anywhere', { records: [{ id: 'rfnd_r', status: 'recorded', amountPaise: undefined, gatewayPaymentId: PAY }] }, 'refund_recorded'],
    ['an intent refund still pending at the gateway', { intent: { refundId: 'rfnd_q', refundStatus: 'pending', refundAmount: CHARGE } }, 'refund_evidence'],
  ]
  for (const [name, input, reason] of cases) {
    it(name, () => expect(decide(input)).toMatchObject({ action: 'hold', reason }))
  }
  it('the hold lists every refund id seen (sorted, de-duplicated, other-payment ids included)', () => {
    expect(decide({ reg: { paymentStatus: 'refund_pending' }, records: [rec('rfnd_b', 1), rec('rfnd_c', 1, 'linked', 'pay_other')], intent: { gatewayRefundsPaise: { rfnd_a: 1, rfnd_b: 1 } } }))
      .toEqual({ action: 'hold', reason: 'refund_payment_unverified', refundIds: ['rfnd_a', 'rfnd_b', 'rfnd_c'] })
  })
})

describe('F-02 rev. 2 correction · payment identity and intent.refundId consistency', () => {
  // Evidence that WOULD conclusively prove a full refund if the identities were verified.
  const fullRoute = { reg: refunded('rfnd_r'), records: [rec('rfnd_r', CHARGE, 'linked')] }
  it('1 · full refund evidence, intent exists but has NO paymentId ⇒ hold', () => {
    expect(decide({ ...fullRoute, intent: { paymentId: undefined } })).toMatchObject({ action: 'hold', reason: 'refund_payment_unverified' })
  })
  it('2 · full refund evidence, the ledger row has NO gatewayPaymentId ⇒ hold', () => {
    expect(decide({ ...fullRoute, paymentId: null })).toMatchObject({ action: 'hold', reason: 'refund_payment_unverified' })
  })
  it('3 · full refund evidence, the intent names ANOTHER payment ⇒ hold', () => {
    expect(decide({ ...fullRoute, intent: { paymentId: 'pay_other' } })).toMatchObject({ action: 'hold', reason: 'refund_payment_unverified' })
  })
  it('4 · full refund evidence, intent.refundId absent from the counted refunds ⇒ hold, whatever its status', () => {
    for (const refundStatus of ['processed', 'pending', 'failed', undefined]) {
      expect(decide({ ...fullRoute, intent: { refundId: 'rfnd_unknown', refundStatus, refundAmount: CHARGE } }), String(refundStatus))
        .toMatchObject({ action: 'hold', reason: 'refund_partial_or_unproven' })
    }
    // a refund status with no refund id at all is not verifiable either
    expect(decide({ ...fullRoute, intent: { refundStatus: 'processed', refundAmount: CHARGE } })).toMatchObject({ action: 'hold' })
  })
  it('5 · full refund evidence, intent.refundId points to ANOTHER payment\'s refund ⇒ hold', () => {
    expect(decide({ reg: refunded('rfnd_r'), records: [rec('rfnd_r', CHARGE, 'linked'), rec('rfnd_o', CHARGE, 'processed', 'pay_other')], intent: { refundId: 'rfnd_o', refundStatus: 'processed', refundAmount: CHARGE } }))
      .toMatchObject({ action: 'hold', reason: 'refund_payment_unverified' })
  })
  it('6 · a legitimate full refund through the Super Admin route still skips', () => {
    expect(decide({ ...fullRoute, intent: { refundId: 'rfnd_r', refundStatus: 'processed', refundAmount: CHARGE } })).toEqual({ action: 'skip', reason: 'registration_refunded' })
    expect(decide(fullRoute)).toEqual({ action: 'skip', reason: 'registration_refunded' })   // intent refund fields not yet written
  })
  it('7 · a legitimate full refund through the webhook still skips', () => {
    expect(decide({ reg: refunded('rfnd_w'), records: [rec('rfnd_w', CHARGE, 'processed')],
      intent: { gatewayRefundsPaise: { rfnd_w: CHARGE }, gatewayRefundFullBy: 'rfnd_w', refundId: 'rfnd_w', refundStatus: 'processed', refundAmount: CHARGE } }))
      .toEqual({ action: 'skip', reason: 'registration_refunded' })
  })
  it('8 · multiple partial refunds adding up to the charge still skip when all evidence is consistent', () => {
    expect(decide({ reg: refunded('rfnd_b'), records: [rec('rfnd_a', 25_000, 'linked'), rec('rfnd_b', 25_000, 'processed')],
      intent: { gatewayRefundsPaise: { rfnd_a: 25_000, rfnd_b: 25_000 }, gatewayRefundFullBy: 'rfnd_b', refundId: 'rfnd_b', refundStatus: 'processed', refundAmount: CHARGE } }))
      .toEqual({ action: 'skip', reason: 'registration_refunded' })
  })
  it('9 · an ordinary paid registration with no refund evidence still credits — even when an identity is missing', () => {
    expect(decide({})).toEqual({ action: 'credit' })
    expect(decide({ paymentId: null })).toEqual({ action: 'credit' })
    expect(decide({ intent: { paymentId: undefined } })).toEqual({ action: 'credit' })
  })
})

describe('source contracts', () => {
  const ptx = code('lib/firebase/firestore/platformTransactions.ts')
  const fn = ptx.slice(ptx.indexOf('export async function recordPlatformTransactionAndCredit('), ptx.indexOf('export async function createPlatformTransaction('))
  it('every evidence read happens inside the credit transaction, after the idempotency check and before the first write', () => {
    const txStart = fn.indexOf('adminDb.runTransaction(async tx =>')
    const idem = fn.indexOf('if (existing.exists) return { created: false }')
    const firstWrite = fn.indexOf('tx.set(')
    expect(txStart).toBeGreaterThan(0)
    for (const read of [
      "tx.get(adminDb.collection('registrations').doc(data.sourceId))",
      "tx.get(adminDb.collection('paymentIntents').doc(orderId))",
      "tx.get(adminDb.collection('registrationRefunds').where('registrationId', '==', data.sourceId).limit(REFUND_EVIDENCE_CAP + 1))",
    ]) {
      const at = fn.indexOf(read)
      expect(at, read).toBeGreaterThan(idem)
      expect(at, read).toBeLessThan(firstWrite)
    }
    expect(idem).toBeGreaterThan(txStart)
    expect(fn.slice(firstWrite)).not.toMatch(/tx\.get\(/)
    expect(fn).toContain("const isRegistration = data.sourceType === 'registration' && !!data.sourceId")
    expect(fn).toContain('refundRecordsComplete: refundSnap.size <= REFUND_EVIDENCE_CAP')
    expect(fn).toContain("paymentId: typeof data.gatewayPaymentId === 'string' ? data.gatewayPaymentId : null")
    expect(fn).toContain("if (decision.action === 'skip') return { created: false, skipped: decision.reason }")
    expect(fn).toContain("releaseHold: { reason: 'refund_review', refundIds: hold.refundIds")
  })
  it('the replay callers record a skip and never count it as a recovery', () => {
    const rec = code('lib/payments/registrationReconciliation.ts')
    expect(rec).toContain('...(r.skipped ? { resolution: r.skipped } : r.held ?')
    expect(rec).toContain('if (r.skipped) continue\n        recovered++')
  })
})
