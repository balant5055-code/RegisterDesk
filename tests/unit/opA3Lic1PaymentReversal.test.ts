// OP-A3 · LIC-1 — the pure reversal rules, and the source contracts that wire them into every consumer.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import {
  aggregateDisputes, applyMappingResolution, applyReversalReview, applySafeguard, disputeEvidenceFor, protectionFor, effectiveState, evidenceState, mergeReversalEvidence, nextDisputeEvidence,
  orderServiceUnits, publishedPaymentReversals, reversalBlocksServiceRequests, reversalHeldUnits, reversalRegistrationBlock, reviewOpenFor,
  type PaymentReversalEntry,
} from '@/lib/licensing/paymentReversalRules'
import { licenceRegistrationBlock } from '@/lib/licensing/licenceRegistrationBlock'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')
const ID = {
  orderId: 'lic_d1', paymentId: 'pay_1', purpose: 'purchase', organizerUid: 'u1', seatBearing: true, chargedPaise: 10_000, units: { whatsapp: 100, certificates: 50 }, licenceEventId: 'ev1', ledgerDraftId: 'd1',
  mapping: { state: 'single' as const, candidates: ['ev1'], stubbed: [], resolvedTo: null, resolvedBy: null, resolvedAtMs: null },
}
let t = 0
const ev = (x: Record<string, unknown>) => ({ key: `k${++t}`, nowMs: t, ...x })
const entry = (...evs: Array<Record<string, unknown>>): PaymentReversalEntry => {
  let e: PaymentReversalEntry | null = null
  for (const x of evs) e = mergeReversalEvidence(e, ID, ev(x)).next
  return e!
}

describe('evidence → state', () => {
  it('full refund ⇒ reversed; partial ⇒ partial (review, nothing held); nothing ⇒ cleared', () => {
    expect(evidenceState({ refundedPaise: 10_000, chargedPaise: 10_000, dispute: null })).toBe('reversed')
    expect(evidenceState({ refundedPaise: 12_000, chargedPaise: 10_000, dispute: null })).toBe('reversed')
    expect(evidenceState({ refundedPaise: 1, chargedPaise: 10_000, dispute: null })).toBe('partial')
    expect(evidenceState({ refundedPaise: 0, chargedPaise: 10_000, dispute: null })).toBe('cleared')
  })
  it('an unknown charge never turns a refund into a FULL reversal (review instead of guessing)', () => {
    expect(evidenceState({ refundedPaise: 50_000, chargedPaise: null, dispute: null })).toBe('partial')
  })
  it('dispute open ⇒ disputed; lost ⇒ reversed; won with no refund ⇒ cleared; won never clears refunded money', () => {
    expect(evidenceState({ refundedPaise: 0, chargedPaise: 10_000, dispute: 'open' })).toBe('disputed')
    expect(evidenceState({ refundedPaise: 0, chargedPaise: 10_000, dispute: 'lost' })).toBe('reversed')
    expect(evidenceState({ refundedPaise: 0, chargedPaise: 10_000, dispute: 'won' })).toBe('cleared')
    expect(evidenceState({ refundedPaise: 10_000, chargedPaise: 10_000, dispute: 'won' })).toBe('reversed')
    expect(evidenceState({ refundedPaise: 3_000, chargedPaise: 10_000, dispute: 'won' })).toBe('partial')
  })
})

describe('dispute transitions (out-of-order safe, per dispute)', () => {
  it('won and lost are terminal against a late "open"; won → lost stands; lost is final', () => {
    expect(nextDisputeEvidence('won', 'open')).toBe('won')
    expect(nextDisputeEvidence('lost', 'open')).toBe('lost')
    expect(nextDisputeEvidence('lost', 'won')).toBe('lost')
    expect(nextDisputeEvidence('won', 'lost')).toBe('lost')
    expect(nextDisputeEvidence(null, 'open')).toBe('open')
    expect(nextDisputeEvidence('open', 'won')).toBe('won')
  })
  it('aggregate: any lost ⇒ lost; else any open ⇒ open; else won', () => {
    expect(aggregateDisputes({ a: 'won', b: 'open' })).toBe('open')
    expect(aggregateDisputes({ a: 'won', b: 'lost' })).toBe('lost')
    expect(aggregateDisputes({ a: 'won' })).toBe('won')
    expect(aggregateDisputes({})).toBeNull()
  })
  it('"closed" without a stated outcome stays open (an ambiguous event never releases)', () => {
    expect(disputeEvidenceFor('closed', 'closed')).toBe('open')
    expect(disputeEvidenceFor('closed', 'won')).toBe('won')
    expect(disputeEvidenceFor('closed', 'lost')).toBe('lost')
  })
  it('one dispute\'s resolution never decides another', () => {
    const e = entry({ dispute: 'open', disputeId: 'd1' }, { dispute: 'open', disputeId: 'd2' }, { dispute: 'won', disputeId: 'd1' })
    expect(e).toMatchObject({ dispute: 'open', state: 'disputed', disputes: { d1: 'won', d2: 'open' } })
  })
})

describe('merge: idempotent, monotonic, history kept', () => {
  it('the same evidence key twice changes nothing; refunded money never decreases', () => {
    const a = mergeReversalEvidence(null, ID, { key: 'refund:r1:processed', nowMs: 1, refundedPaise: 4_000, refundId: 'r1' }).next
    const b = mergeReversalEvidence(a, ID, { key: 'refund:r1:processed', nowMs: 2, refundedPaise: 4_000, refundId: 'r1' })
    expect(b.changed).toBe(false)
    const c = mergeReversalEvidence(a, ID, { key: 'refund:r2:processed', nowMs: 3, refundedPaise: 1_000, refundId: 'r2' }).next
    expect(c.refundedPaise).toBe(4_000)
    expect(c.history).toHaveLength(2)
    expect(c.refundIds).toEqual(['r1', 'r2'])
  })
})

describe('Super Admin review', () => {
  const rv = (decision: 'restore_entitlement' | 'keep_reversal', e: PaymentReversalEntry) => applyReversalReview(e, { decision, by: 'sa', reason: 'checked', requestId: 'req12345', atMs: 99, refundedPaise: e.refundedPaise, dispute: e.dispute })
  it('restore clears what it saw; MORE refunded money or a worse dispute re-activates and re-opens review', () => {
    const e = rv('restore_entitlement', entry({ refundedPaise: 10_000, refundId: 'r1' }))
    expect(effectiveState(e)).toBe('cleared')
    expect(reviewOpenFor(e)).toBe(false)
    const worse = mergeReversalEvidence(e, ID, ev({ dispute: 'lost', disputeId: 'dx' })).next
    expect(worse.state).toBe('reversed')
    expect(worse.reviewOpen).toBe(true)
  })
  it('keep_reversal escalates a partial refund to a full hold and closes the review', () => {
    const e = rv('keep_reversal', entry({ refundedPaise: 3_000, refundId: 'r1' }))
    expect(e).toMatchObject({ state: 'reversed', reviewOpen: false })
  })
  it('history records every decision', () => {
    const e = rv('keep_reversal', entry({ refundedPaise: 3_000, refundId: 'r1' }))
    expect(e.history.at(-1)!.kind).toBe('review')
  })
})

describe('what an entry blocks / holds', () => {
  it('only SEAT-BEARING active entries block new registrations (through licenceRegistrationBlock)', () => {
    const full = entry({ refundedPaise: 10_000, refundId: 'r1' })
    expect(reversalRegistrationBlock({ paymentReversals: { a: full } })).toBe('payment_reversed')
    expect(licenceRegistrationBlock({ paymentReversals: { a: full } })).toBe('payment_reversed')
    expect(licenceRegistrationBlock({ paymentReversals: { a: { ...full, seatBearing: false } } })).toBeNull()
    expect(licenceRegistrationBlock({ paymentReversals: { a: entry({ dispute: 'open', disputeId: 'd' }) } })).toBe('payment_disputed')
    expect(licenceRegistrationBlock({ paymentReversals: { a: entry({ refundedPaise: 1_000, refundId: 'r' }) } })).toBeNull()   // partial: review, not a block
    expect(licenceRegistrationBlock({})).toBeNull()
  })
  it('the existing lifecycle states keep their precedence', () => {
    expect(licenceRegistrationBlock({ admin: { lifecycle: 'suspended' }, paymentReversals: { a: entry({ refundedPaise: 10_000, refundId: 'r' }) } })).toBe('suspended')
  })
  it('units held = the active orders\' own units only; partial / cleared hold nothing', () => {
    const ledger = { paymentReversals: {
      a: entry({ refundedPaise: 10_000, refundId: 'r1' }),
      b: { ...entry({ refundedPaise: 1_000, refundId: 'r2' }), units: { whatsapp: 500 } },
    } }
    expect(reversalHeldUnits(ledger, 'whatsapp')).toBe(100)
    expect(reversalHeldUnits(ledger, 'certificates')).toBe(50)
    expect(reversalHeldUnits(ledger, 'media')).toBe(0)
  })
  it('service requests are refused while active OR awaiting review', () => {
    expect(reversalBlocksServiceRequests({ paymentReversals: { a: entry({ refundedPaise: 1_000, refundId: 'r' }) } })).toBe(true)
    expect(reversalBlocksServiceRequests({ paymentReversals: { a: entry({ dispute: 'won', disputeId: 'd' }) } })).toBe(false)
    expect(reversalBlocksServiceRequests({})).toBe(false)
  })
  it('orderServiceUnits sums the order\'s own lines; publish copies only seat-bearing entries', () => {
    expect(orderServiceUnits([{ service: 'whatsapp', quantity: 10 }, { service: 'whatsapp', quantity: 5 }, { service: 'media', quantity: 0 }, null])).toEqual({ whatsapp: 15 })
    const full = entry({ refundedPaise: 10_000, refundId: 'r' })
    expect(publishedPaymentReversals([{ paymentReversal: full }, { paymentReversal: { ...full, orderId: 'add_x', seatBearing: false } }, null], 's1'))
      .toEqual({ paymentReversals: { lic_d1: { ...full, licenceEventId: 's1' } } })
    expect(publishedPaymentReversals([null, {}], 's1')).toEqual({})
  })
})

describe('LIC-1 hardening — mapping and evidence problems', () => {
  const amb = { state: 'ambiguous' as const, candidates: ['ev1', 'ev2'], stubbed: [], resolvedTo: null, resolvedBy: null, resolvedAtMs: null }
  it('an ambiguous / unresolved mapping keeps the review open while the evidence stands', () => {
    const e = entry({ refundedPaise: 10_000, refundId: 'r' })
    expect(reviewOpenFor({ ...e, mapping: amb, review: { decision: 'keep_reversal', by: 'sa', reason: 'x', requestId: 'r1234567', atMs: 1, refundedPaise: 10_000, dispute: null } })).toBe(true)
    expect(reviewOpenFor({ ...e, mapping: { ...amb, state: 'unresolved', candidates: [] } })).toBe(true)
    expect(reviewOpenFor({ ...entry({ dispute: 'won', disputeId: 'd' }), mapping: amb })).toBe(false)   // no standing evidence
  })
  it('resolve: only a candidate of an AMBIGUOUS mapping; idempotent for the same event; recorded in history', () => {
    const e = { ...entry({ refundedPaise: 10_000, refundId: 'r' }), mapping: amb }
    expect(applyMappingResolution(e, { slug: 'evX', by: 'sa', requestId: 'r1234567', atMs: 5 })).toBeNull()
    const r = applyMappingResolution(e, { slug: 'ev2', by: 'sa', requestId: 'r1234567', atMs: 5 })!
    expect(r.mapping).toMatchObject({ state: 'resolved', resolvedTo: 'ev2', resolvedBy: 'sa' })
    expect(r.licenceEventId).toBe('ev2')
    expect(r.history.at(-1)!.kind).toBe('mapping')
    expect(applyMappingResolution(r, { slug: 'ev2', by: 'sa', requestId: 'r7654321', atMs: 6 })).toBe(r)
    expect(applyMappingResolution(r, { slug: 'ev1', by: 'sa', requestId: 'r7654321', atMs: 6 })).toBeNull()
  })
  it('a NEW evidence problem re-opens a decided review; a contradictory "won" never releases', () => {
    const decided = applyReversalReview(entry({ refundedPaise: 10_000, refundId: 'r' }), { decision: 'keep_reversal', by: 'sa', reason: 'x', requestId: 'r1234567', atMs: 1, refundedPaise: 10_000, dispute: null })
    expect(decided.reviewOpen).toBe(false)
    const again = mergeReversalEvidence(decided, ID, ev({ refundedPaise: 10_000, refundId: 'r2', problems: ['refund:currency_mismatch'] })).next
    expect(again.reviewOpen).toBe(true)
    expect(disputeEvidenceFor('won', 'won', ['status_disagrees_with_event'])).toBe('open')
    expect(disputeEvidenceFor('closed', 'won', ['x'])).toBe('open')
    expect(disputeEvidenceFor('lost', 'lost', ['x'])).toBe('lost')
  })
})

describe('LIC-1 final review — protection is explicit; unresolved / incomplete are never "protected"', () => {
  it('protectionFor', () => {
    expect(protectionFor(true, 'single')).toBe('protected')
    expect(protectionFor(true, 'ambiguous')).toBe('protected')
    expect(protectionFor(true, 'resolved')).toBe('protected')
    expect(protectionFor(true, 'incomplete')).toBe('partial')
    expect(protectionFor(true, 'unresolved')).toBe('unprotected')
    expect(protectionFor(true, 'unpublished')).toBe('pending_publish')
    expect(protectionFor(false, 'single')).toBe('not_applicable')
  })
  const unres = { state: 'unresolved' as const, candidates: [], stubbed: [], resolvedTo: null, resolvedBy: null, resolvedAtMs: null }
  it('an UNRESOLVED reversal stays open until a safeguard sees its evidence; the safeguard never makes it protected; newer evidence re-opens', () => {
    const base = { ...entry({ refundedPaise: 10_000, refundId: 'r' }), mapping: unres }
    expect(reviewOpenFor(base)).toBe(true)
    // a keep / restore decision alone does not settle an unresolved mapping
    expect(reviewOpenFor({ ...base, review: { decision: 'keep_reversal', by: 'sa', reason: 'x', requestId: 'r1234567', atMs: 1, refundedPaise: 10_000, dispute: null } })).toBe(true)
    const ack = applySafeguard(base, { by: 'sa', reason: 'manual suspension', requestId: 'r1234567', atMs: 2 })!
    expect(ack).toMatchObject({ reviewOpen: false, protection: 'unprotected' })
    const worse = mergeReversalEvidence(ack, { ...ID, mapping: unres }, ev({ dispute: 'lost', disputeId: 'd9' })).next
    expect(worse).toMatchObject({ reviewOpen: true, protection: 'unprotected' })
    expect(applySafeguard({ ...base, mapping: { ...unres, state: 'single', candidates: ['ev1'] } }, { by: 'sa', reason: 'x', requestId: 'r1234567', atMs: 2 })).toBeNull()
  })
  it('resolution: INCOMPLETE is never resolvable; UNRESOLVED only with an owner-verified event', () => {
    const e = entry({ refundedPaise: 10_000, refundId: 'r' })
    expect(applyMappingResolution({ ...e, mapping: { ...unres, state: 'incomplete', candidates: ['ev1', 'ev2'] } }, { slug: 'ev1', by: 'sa', requestId: 'r1234567', atMs: 3 })).toBeNull()
    expect(applyMappingResolution({ ...e, mapping: unres }, { slug: 'evZ', by: 'sa', requestId: 'r1234567', atMs: 3 })).toBeNull()
    expect(applyMappingResolution({ ...e, mapping: unres }, { slug: 'evZ', by: 'sa', requestId: 'r1234567', atMs: 3, ownerVerifiedEvent: true }))
      .toMatchObject({ protection: 'protected', mapping: { state: 'resolved', resolvedTo: 'evZ', candidates: ['evZ'] } })
  })
  it('an incomplete mapping keeps the review open', () => {
    expect(reviewOpenFor({ ...entry({ refundedPaise: 10_000, refundId: 'r' }), mapping: { ...unres, state: 'incomplete', candidates: ['a'] } })).toBe(true)
  })
})

describe('source contracts — every consumer reads the hold', () => {
  it('consumption subtracts unavailableUnits (licence-refund hold + reversal hold); the refund code keeps its own heldRefundUnits', () => {
    const ledgerSrc = src('lib/licensing/serviceAllowanceLedger.ts')
    expect(ledgerSrc).toMatch(/export function unavailableUnits[\s\S]{0,200}heldRefundUnits\(d, service\) \+ reversalHeldUnits\(d, service\)/)
    expect(ledgerSrc).toContain('availableUnits(l) - unavailableUnits(ledger, service) >= quantity')
    expect(ledgerSrc).toContain('availableUnits(ledgerLine(d, service)) - unavailableUnits(d, service)')
    expect(src('lib/certificates/capacity.ts')).toContain("unavailableUnits(ledger, 'certificates')")
    expect(src('features/media-studio/services/photoCapacityGate.ts')).toContain("unavailableUnits(snap.data() as ServiceLedgerDoc, 'media')")
    expect(src('lib/admin/licenseAdminService.ts')).toContain('heldRefundUnits(ledger, k)')
  })
  it('service requests refuse on submit AND on decision', () => {
    expect((src('lib/wallet/serviceRequests.ts').match(/reversalBlocksServiceRequests\(rec\.ledger\) \|\| reversalBlocksServiceRequests\(rec\.licence\)/g) ?? []).length).toBe(2)
  })
  it('the webhook records the reversal AFTER the gateway-refund record, and for every dispute event', () => {
    const w = src('app/api/webhooks/razorpay/route.ts')
    expect(w).toMatch(/await recordExternalRefund\(ev, 'refund\.processed', at\.orderId\)\r?\n[\s\S]{0,900}if \(at\.purpose === 'license' && !ev\.paymentMismatch\) \{\r?\n\s*await recordLicencePaymentReversal\(\{ paymentId: ev\.paymentId, razorpayOrderId: ev\.orderId, source: 'refund', refundId: razorpayRefundId \}\)/)
    expect(w).toMatch(/await handleDisputeEvent\([\s\S]{0,700}await recordLicencePaymentReversal\(\{[\s\S]{0,200}source: 'dispute'/)
  })
  it('publish carries pre-publish reversals onto the licence it creates', () => {
    expect(src('app/api/events/publish/route.ts')).toContain('...publishedPaymentReversals([orderNow, ...addonOrdersNow.docs.map(')
  })
})
