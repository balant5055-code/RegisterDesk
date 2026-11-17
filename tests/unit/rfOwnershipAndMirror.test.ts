// R-F — A: a settled paid registration's owner (registrations.uid) comes from the intent recorded at order creation,
// never from the session presenting the payment; B: the full-refund transition mirrors only what the authoritative
// intent tally accepted. Pure rules + wiring pins.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/razorpay/client', () => ({ razorpay: {} }))

const { resolveSettlementUid } = await import('@/lib/payments/settlementIdentity')
const { planFinalizeMirror, planFullRefundCount } = await import('@/lib/refunds/registrationRefunds')

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const S = (uid: string, email: string | null = 'buyer@rd.test', emailVerified = true) => ({ uid, email, emailVerified })

describe('R-F · A — resolveSettlementUid: the intent is the owner', () => {
  it('the intent\'s recorded uid is kept; another user\'s session NEVER replaces it (conflict reported)', () => {
    expect(resolveSettlementUid({ uid: 'buyerA', attendee: { email: 'buyer@rd.test' } }, S('otherB'))).toEqual({ uid: 'buyerA', source: 'intent', conflict: 'session_differs_from_intent' })
  })
  it('same buyer signed in at both steps → unchanged behaviour', () => {
    expect(resolveSettlementUid({ uid: 'buyerA' }, S('buyerA'))).toEqual({ uid: 'buyerA', source: 'intent', conflict: null })
    expect(resolveSettlementUid({ uid: 'buyerA' }, null)).toEqual({ uid: 'buyerA', source: 'intent', conflict: null })   // webhook / sweep
  })
  it('a GUEST checkout with no session stays a guest registration (unchanged)', () => {
    expect(resolveSettlementUid({ attendee: { email: 'buyer@rd.test' } }, undefined)).toEqual({ uid: null, source: 'none', conflict: null })
  })
  it('a guest checkout is linked ONLY to a session whose VERIFIED email is the buyer\'s (case / space-insensitive)', () => {
    expect(resolveSettlementUid({ attendee: { email: ' Buyer@RD.test ' } }, S('buyerA', 'buyer@rd.test'))).toEqual({ uid: 'buyerA', source: 'session_verified_email', conflict: null })
    expect(resolveSettlementUid({ attendee: { email: 'buyer@rd.test' } }, S('otherB', 'other@rd.test'))).toEqual({ uid: null, source: 'none', conflict: 'session_email_mismatch' })
    expect(resolveSettlementUid({ attendee: { email: 'buyer@rd.test' } }, S('otherB', 'buyer@rd.test', false))).toEqual({ uid: null, source: 'none', conflict: 'session_email_unverified' })
    expect(resolveSettlementUid({ attendee: { email: 'buyer@rd.test' } }, S('phoneOnly', null))).toEqual({ uid: null, source: 'none', conflict: 'session_email_mismatch' })
    expect(resolveSettlementUid({ attendee: {} }, S('buyerA'))).toEqual({ uid: null, source: 'none', conflict: 'session_email_mismatch' })
  })
  it('a malformed recorded uid is ambiguous evidence → no owner (never handed to the session)', () => {
    for (const uid of [42, { a: 1 }, 'has space', 'a/b', 'x'.repeat(129)]) {
      expect(resolveSettlementUid({ uid, attendee: { email: 'buyer@rd.test' } }, S('buyerA'))).toEqual({ uid: null, source: 'none', conflict: 'intent_uid_malformed' })
    }
  })
  it('real Firebase uid shapes (custom-token / staff style) are accepted as recorded', () => {
    for (const uid of ['AbC123xyz', 'staff_9f8e', 'user:with.dots@x', 'x'.repeat(128)]) expect(resolveSettlementUid({ uid }, null).uid).toBe(uid)
  })
})

describe('R-F · B — planFinalizeMirror: only what the authority accepted', () => {
  const refund = { refundId: 'rfnd_f', amountPaise: 3000 }
  const intent = (o: Record<string, unknown> = {}) => ({ amount: 3000, gatewayRefundsPaise: {}, ...o })
  it('counted NOW → the tally\'s sum (others + this)', () => {
    const count = planFullRefundCount(intent(), refund, null)
    expect(planFinalizeMirror({}, refund, count, undefined)).toBe(3000)
    const after = planFullRefundCount(intent({ gatewayRefundsPaise: { rfnd_p: 1000 } }), { refundId: 'rfnd_f', amountPaise: 2000 }, null)
    expect(planFinalizeMirror({ rfnd_p: 1000 }, { refundId: 'rfnd_f', amountPaise: 2000 }, after, 1000)).toBe(3000)
  })
  it('ALREADY counted (duplicate webhook) → recomputed from the tally, never incremented again', () => {
    const count = planFullRefundCount(intent({ gatewayRefundsPaise: { rfnd_f: 3000 } }), refund, null)
    expect(planFinalizeMirror({ rfnd_f: 3000 }, refund, count, 3000)).toBe(3000)
    expect(planFinalizeMirror({ rfnd_f: 3000 }, refund, null, undefined)).toBe(3000)
  })
  it('DECLINED by the tally (manual refund conflict, partial, exceeding) → nothing mirrored (pre-R-F: countedOthers + amount)', () => {
    const manual = planFullRefundCount(intent({ manualRefundsPaise: { mr_1: 1000 } }), refund, null)
    expect(manual).toBeNull()
    expect(planFinalizeMirror({}, refund, manual, undefined)).toBeNull()
    const partial = planFullRefundCount(intent(), { refundId: 'rfnd_f', amountPaise: 2000 }, null)
    expect(planFinalizeMirror({}, { refundId: 'rfnd_f', amountPaise: 2000 }, partial, undefined)).toBeNull()
    const exceeds = planFullRefundCount(intent({ gatewayRefundsPaise: { rfnd_p: 2000 } }), refund, null)
    expect(planFinalizeMirror({ rfnd_p: 2000 }, refund, exceeds, 2000)).toBeNull()
  })
  it('a HIGHER mirror is never lowered', () => {
    const count = planFullRefundCount(intent(), refund, null)
    expect(planFinalizeMirror({}, refund, count, 3500)).toBeNull()
    expect(planFinalizeMirror({}, refund, count, 3000)).toBe(3000)
  })
  it('a malformed tally counts as empty (no inflation from junk)', () => {
    expect(planFinalizeMirror([1, 2], refund, null, undefined)).toBeNull()
    expect(planFinalizeMirror({ rfnd_f: -1 }, refund, null, undefined)).toBeNull()
  })
})

describe('R-F · wiring', () => {
  const SETTLE = read('lib/payments/settleCapturedRegistration.ts')
  const VERIFY = read('app/api/registrations/verify-payment/route.ts')
  const REFUNDS = read('lib/refunds/registrationRefunds.ts')
  it('settlement writes the RESOLVED owner — the session never overrides the intent', () => {
    expect(SETTLE).not.toMatch(/uidOverride\?:|uidOverride \?\?|\{ [^}]*uidOverride \} = args/)
    expect(SETTLE).toMatch(/const owner = resolveSettlementUid\(intent, session\)/)
    expect(SETTLE).toMatch(/\.\.\.\(owner\.uid \? \{ uid: owner\.uid \} : \{\}\)/)
    expect(SETTLE).not.toMatch(/uid: [a-zA-Z]+ \?\? intent\.uid/)
  })
  it('verify-payment passes the VERIFIED token identity as evidence only; the request body carries no identity', () => {
    expect(VERIFY).not.toMatch(/uidOverride:/)
    expect(VERIFY).toMatch(/session = \{ uid: decoded\.uid, email: typeof decoded\.email === 'string' \? decoded\.email : null, emailVerified: decoded\.email_verified === true \}/)
    expect(VERIFY).toMatch(/interface VerifyBody \{\n\s+razorpay_order_id: +string\n\s+razorpay_payment_id: string\n\s+razorpay_signature: +string\n\}/)
  })
  it('the full-refund transition mirrors planFinalizeMirror — never `countedOthers + amount` unconditionally', () => {
    expect(REFUNDS).toMatch(/mirrorPaise = planFinalizeMirror\(intentSnap\.get\('gatewayRefundsPaise'\), refund, count,/)
    expect(REFUNDS).toMatch(/\.\.\.\(mirrorPaise !== null \? \{ gatewayRefundedPaise: mirrorPaise \} : \{\}\)/)
    expect(REFUNDS).not.toMatch(/\{ gatewayRefundedPaise: cumulative \}/)
  })
})
