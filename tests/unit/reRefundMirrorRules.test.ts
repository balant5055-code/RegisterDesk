// R-E — the PURE refund-mirror rules: the intent's gateway tally is the authority; the registration mirror is raised only
// with complete evidence, never lowered, never guessed.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/razorpay/client', () => ({ razorpay: {} }))

const { decideRefundMirror, MIRROR_MAX_REFUNDS } = await import('@/lib/refunds/refundMirrorReconciliation')
type Input = Parameters<typeof decideRefundMirror>[0]
type Rec = NonNullable<ReturnType<Input['records']['get']>>

const ORDER = 'order_re1', PAY = 'pay_re1', REG = 'reg_re1'
const rec = (amountPaise: number, over: Partial<Rec> = {}): Rec => ({ status: 'processed', origin: 'webhook', gatewayPaymentId: PAY, gatewayOrderId: ORDER, registrationId: REG, amountPaise, ...over })
function input(o: { map?: unknown; mirror?: unknown; records?: Record<string, Rec | null>; intent?: Partial<NonNullable<Input['intent']>> | null; reg?: Partial<NonNullable<Input['registration']>> | null } = {}): Input {
  const map = o.map === undefined ? { rfnd_a: 1000 } : o.map
  const records = o.records ?? Object.fromEntries(Object.entries((map ?? {}) as Record<string, number>).map(([id, v]) => [id, rec(v)]))
  return {
    orderId: ORDER,
    intent: o.intent === null ? null : { amount: 3000, paymentId: PAY, registrationId: REG, gatewayRefundsPaise: map, ...(o.intent ?? {}) },
    registration: o.reg === null ? null : { paymentStatus: 'paid', paymentOrderId: ORDER, ...(o.mirror === undefined ? {} : { gatewayRefundedPaise: o.mirror }), ...(o.reg ?? {}) },
    records: new Map(Object.entries(records)),
  }
}

describe('R-E · decideRefundMirror — repairs (raise only, recomputed, complete evidence)', () => {
  it('1 · MISSING mirror → repaired to the authoritative sum', () => {
    expect(decideRefundMirror(input())).toEqual({ action: 'repair', totalPaise: 1000, fromPaise: null })
  })
  it('2 · UNDER-counted mirror → repaired to the sum (recomputed, not incremented)', () => {
    expect(decideRefundMirror(input({ map: { rfnd_a: 1000, rfnd_b: 500 }, mirror: 1000 }))).toEqual({ action: 'repair', totalPaise: 1500, fromPaise: 1000 })
  })
  it('6 · partial then FULL (the whole charge across two refunds) → 3000', () => {
    expect(decideRefundMirror(input({ map: { rfnd_p: 1000, rfnd_f: 2000 }, mirror: 1000, reg: { paymentStatus: 'refunded' } }))).toMatchObject({ action: 'repair', totalPaise: 3000 })
  })
  it('legacy record statuses (recorded / linked: counted by the route, webhook lost) are accepted evidence', () => {
    for (const status of ['recorded', 'linked', 'processed']) expect(decideRefundMirror(input({ records: { rfnd_a: rec(1000, { status }) } })).action).toBe('repair')
  })
  it('a legacy record without order / registration attribution is accepted when its PAYMENT matches', () => {
    expect(decideRefundMirror(input({ records: { rfnd_a: rec(1000, { gatewayOrderId: undefined, registrationId: undefined }) } })).action).toBe('repair')
  })
  it('9 · a PENDING refund is not in the tally, so never in the mirror (only counted ids are summed)', () => {
    const i = input()
    ;(i.records as Map<string, Rec>).set('rfnd_pending', rec(700, { status: 'linked' }))
    expect(decideRefundMirror(i)).toMatchObject({ action: 'repair', totalPaise: 1000 })
  })
})

describe('R-E · decideRefundMirror — consistent / skipped', () => {
  it('4 · already consistent → nothing to do', () => {
    expect(decideRefundMirror(input({ mirror: 1000 }))).toEqual({ action: 'consistent', totalPaise: 1000 })
  })
  it('no refunds and no mirror (or 0) → consistent', () => {
    expect(decideRefundMirror(input({ map: null, records: {} }))).toEqual({ action: 'consistent', totalPaise: 0 })
    expect(decideRefundMirror(input({ map: {}, mirror: 0, records: {} }))).toEqual({ action: 'consistent', totalPaise: 0 })
  })
  it('7 · MANUAL-only refund: never in the gateway tally nor the mirror → consistent, nothing written', () => {
    expect(decideRefundMirror(input({ map: {}, records: {}, intent: { manualRefundsPaise: { mr_1: 3000 } }, reg: { paymentStatus: 'refunded' } }))).toEqual({ action: 'consistent', totalPaise: 0 })
  })
  it('10 · MISSING payment intent → skipped (report only), whatever the mirror', () => {
    expect(decideRefundMirror(input({ intent: null, mirror: 900 }))).toEqual({ action: 'skip', reason: 'no_payment_intent' })
  })
})

describe('R-E · decideRefundMirror — review, never guessed, never lowered', () => {
  const review = (i: Input) => { const d = decideRefundMirror(i); expect(d.action).toBe('review'); return (d as { reason: string }).reason }
  it('3 · OVER-counted mirror → review (never lowered: it may hold a refund whose count was lost)', () => {
    expect(review(input({ mirror: 1500 }))).toBe('mirror_exceeds_tally')
    expect(review(input({ map: {}, records: {}, mirror: 500 }))).toBe('mirror_exceeds_tally')
  })
  it('5 · a DUPLICATED refund in the mirror (2× the counted id) → review; the tally itself keys by refund id', () => {
    expect(review(input({ mirror: 2000 }))).toBe('mirror_exceeds_tally')
  })
  it('8 · a counted refund whose record FAILED → review (never summed as money back)', () => {
    expect(review(input({ records: { rfnd_a: rec(1000, { status: 'failed' }) } }))).toBe('counted_refund_failed')
  })
  it('7 · a MANUAL refund record counted as a gateway refund → review (no double counting)', () => {
    expect(review(input({ records: { rfnd_a: rec(1000, { origin: 'manual' }) } }))).toBe('counted_refund_manual')
  })
  it('incomplete or contradictory evidence → review', () => {
    expect(review(input({ records: { rfnd_a: null } }))).toBe('counted_refund_unrecorded')
    expect(review(input({ records: { rfnd_a: rec(1000, { status: 'unlinked' }) } }))).toBe('counted_refund_not_processed')
    expect(review(input({ records: { rfnd_a: rec(999) } }))).toBe('refund_amount_mismatch')
    expect(review(input({ records: { rfnd_a: rec(1000, { gatewayPaymentId: 'pay_other' }) } }))).toBe('refund_payment_mismatch')
    expect(review(input({ records: { rfnd_a: rec(1000, { gatewayOrderId: 'order_other' }) } }))).toBe('refund_payment_mismatch')
    expect(review(input({ records: { rfnd_a: rec(1000, { registrationId: 'reg_other' }) } }))).toBe('refund_registration_mismatch')
    expect(review(input({ intent: { paymentId: undefined } }))).toBe('refund_payment_mismatch')
  })
  it('linkage: the registration must be the intent\'s and resolve to THIS order', () => {
    expect(review(input({ reg: { paymentOrderId: 'order_other' } }))).toBe('linkage_mismatch')
    expect(review(input({ intent: { registrationId: undefined } }))).toBe('intent_without_registration')
    expect(review(input({ reg: null }))).toBe('registration_missing')
    expect(decideRefundMirror(input({ map: {}, records: {}, reg: null }))).toEqual({ action: 'skip', reason: 'no_refunds' })
  })
  it('a malformed tally or mirror, a tally above the charge, an unknown charge → review', () => {
    expect(review(input({ map: { rfnd_a: -5 } }))).toBe('malformed_tally')
    expect(review(input({ map: { rfnd_a: 10.5 } }))).toBe('malformed_tally')
    expect(review(input({ map: [1000] }))).toBe('malformed_tally')
    expect(review(input({ mirror: 'x' }))).toBe('malformed_mirror')
    expect(review(input({ mirror: -1 }))).toBe('malformed_mirror')
    expect(review(input({ map: { rfnd_a: 2000, rfnd_b: 2000 } }))).toBe('tally_exceeds_charge')
    expect(review(input({ intent: { amount: undefined } }))).toBe('charge_unknown')
    const many = Object.fromEntries(Array.from({ length: MIRROR_MAX_REFUNDS + 1 }, (_, i) => [`r${i}`, 1]))
    expect(review(input({ map: many, intent: { amount: 1_000_000 } }))).toBe('too_many_refunds')
  })
  it('11 · LEGACY full refund: registration refunded, nothing counted on the authority → review (report only)', () => {
    expect(review(input({ map: {}, records: {}, reg: { paymentStatus: 'refunded' } }))).toBe('refunded_without_tally')
  })
})

describe('R-E · wiring', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
  const SRC = read('lib/refunds/refundMirrorReconciliation.ts')
  const CRON = read('app/api/cron/registration-reconciliation/route.ts')
  it('the repair writes ONE financial field, the recomputed sum — never an increment, the tally, an operation or a hold', () => {
    const repair = SRC.slice(SRC.indexOf("if (d.action === 'repair')"), SRC.indexOf("if (d.action === 'consistent')"))
    expect(repair).toMatch(/tx\.update\(regRef, \{ gatewayRefundedPaise: d\.totalPaise, updatedAt: FieldValue\.serverTimestamp\(\) \}\)/)
    expect(SRC).not.toMatch(/gatewayRefundedPaise: FieldValue\.increment/)
    expect(SRC).not.toMatch(/tx\.(update|set)\(intentRef/)
    expect(SRC).not.toMatch(/platformTransactions|releaseHold|refundOperations\./)
  })
  it('the cron step is the LAST, isolated, budgeted step of the existing reconciliation cron (no new scheduler)', () => {
    expect(CRON).toMatch(/runStep\(steps, budget, 'refundMirror', \{ minMs: 1_000, maxMs: 8_000 \},\n\s+\(\{ budgetMs \}\) => import\('@\/lib\/refunds\/refundMirrorReconciliation'\)\.then\(m => m\.reconcileRefundMirrors\(\{ budgetMs \}\)\)/)
    expect(CRON.indexOf("'refundMirror'")).toBeGreaterThan(CRON.indexOf("'eventCancellations'"))
  })
  it('monitoring gets counts only', () => {
    expect(SRC).toMatch(/console\.log\('\[refund-mirror\]', JSON\.stringify\(out\)\)/)
    expect(SRC).toMatch(/captureFinancialError\(err, \{ scope: 'refundMirror\.reconcile_failed', orderId \}\)/)
  })
})
