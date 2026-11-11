// P2.2 A+B+C — the PURE rules and SOURCE pins:
//   B · G3 by-design refund classification in the nightly reconciler (evaluateRegistrationRefunds) · G4 the P2.1G
//       classifier's real markers · G5 the release-time amount reconstruction (releasableAmountAtRelease)
//   C · G10 provider normalization (paymentIntentFromData) at the three former raw-cast sites
//   A · G6–G9 query-level date filters, bounded reads, cursor isolation and the financial guard (source pins; the
//       behaviour is proved on the emulator: tests/emulator/p22FinancialReadIntegrity.emu.test.ts)

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => undefined, captureFinancialError: () => undefined }))

import { evaluateRegistrationRefunds, byDesignExclusion, type RegistrationRefundFacts } from '@/lib/reconciliation/registrationRefunds'
import { releasableAmountAtRelease, releasableAmountPaise, type ReversalRowFact } from '@/lib/settlements/releaseAmount'
import { paymentIntentFromData } from '@/lib/firebase/firestore/paymentIntents'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const NOW = Date.UTC(2026, 10, 6, 6, 0, 0)
const DAY = 86_400_000
const ts = (m: number) => ({ toMillis: () => m })
type Doc = { id: string } & Record<string, unknown>
const intent = (counted: Record<string, number> = {}, extra: Record<string, unknown> = {}): Doc => ({ id: 'order_1', amount: 10_000, registrationId: 'reg1', ...(Object.keys(counted).length ? { gatewayRefundsPaise: counted } : {}), ...extra })
const rec = (id: string, amountPaise: number, extra: Record<string, unknown> = {}): Doc => ({ id, amountPaise, status: 'linked', createdAt: ts(NOW - 3 * DAY), ...extra })
const ev = (f: Partial<RegistrationRefundFacts>) => evaluateRegistrationRefunds({ orderId: 'order_1', intent: intent(), records: [], recordsCapped: false, ptx: { id: 'ptx_reg1', status: 'completed', releaseStatus: 'pending', netSettlementPaise: 9_000 }, registration: { id: 'reg1', paymentStatus: 'paid' }, reversalQueued: false, nowMs: NOW, ...f })

describe('G3 · by-design refunds in the nightly reconciler — excluded / unverifiable, never refundNotCounted', () => {
  it('a refund of ANOTHER captured payment (the webhook marker) is excluded — not a mismatch, not persisted', () => {
    const v = ev({ records: [rec('dup', 10_000, { status: 'processed', metadata: { duplicatePaymentRefund: true } })] })
    expect(v).toEqual({ mismatches: [], unverifiable: [], excluded: [{ refundId: 'dup', reason: 'duplicate_payment_refund' }] })
  })
  it('a refund processed BEFORE settlement (stamped on the intent) is excluded', () => {
    expect(ev({ intent: intent({}, { preSettlementRefunds: { pre1: { amountPaise: 10_000 } } }), records: [rec('pre1', 10_000, { status: 'unlinked' })] }).excluded).toEqual([{ refundId: 'pre1', reason: 'pre_settlement_refund' }])
  })
  it('a refund beyond the charge (reviewReasons) is UNVERIFIABLE (not counted by design) — still visible', () => {
    expect(ev({ records: [rec('x', 4_000, { reviewOpen: true, reviewRequired: 'refund_exceeds_charge', reviewReasons: ['refund_exceeds_charge'] })] }))
      .toEqual({ mismatches: [], unverifiable: [expect.objectContaining({ check: 'refund:x', reason: 'not_counted_by_design:refund_exceeds_charge' })] })
    expect(ev({ records: [rec('y', 1_000, { reviewReasons: ['refund_after_full'] })] }).unverifiable).toEqual([expect.objectContaining({ reason: 'not_counted_by_design:refund_after_full' })])
  })
  it('NOT weakened: an ordinary uncounted refund of this payment is still refundNotCounted; "unlinked" alone is not a marker', () => {
    expect(ev({ records: [rec('a', 500)] }).mismatches.map(m => m.field)).toEqual(['refundNotCounted:a'])
    expect(ev({ records: [rec('a', 500, { status: 'unlinked' })] }).mismatches.map(m => m.field)).toEqual(['refundNotCounted:a'])
    expect(ev({ records: [rec('a', 500, { metadata: { kind: 'exceeds' } })] }).mismatches.map(m => m.field)).toEqual(['refundNotCounted:a'])
    // a by-design record that IS counted is compared like any other
    expect(ev({ intent: intent({ dup: 1_000 }), records: [rec('dup', 1_500, { metadata: { duplicatePaymentRefund: true } })], ptx: { id: 'p', status: 'completed', releaseStatus: 'held', releaseHold: { refundIds: ['dup'] } } }).mismatches.map(m => m.field)).toEqual(['refundAmount:dup'])
  })
  it('a by-design record no longer MASKS reversalWithoutRefund', () => {
    const v = ev({ records: [rec('dup', 10_000, { status: 'processed', metadata: { duplicatePaymentRefund: true } })], ptx: { id: 'ptx_reg1', status: 'refunded', netSettlementPaise: 9_000 } })
    expect(v.mismatches.map(m => m.field)).toEqual(['reversalWithoutRefund'])
    expect(byDesignExclusion({ id: 'z' }, null)).toBeNull()
  })
  it('existing legitimate mismatches are unchanged', () => {
    expect(ev({ intent: intent({ a: 1_000 }), records: [rec('a', 1_000, { status: 'failed' })] }).mismatches.map(m => m.field)).toContain('failedRefundCounted:a')
    expect(ev({ intent: intent({ a: 1_000 }), records: [], ptx: { id: 'p', status: 'completed', releaseStatus: 'held', releaseHold: { refundIds: ['a'] } } }).mismatches.map(m => m.field)).toEqual(['countedWithoutRecord:a'])
  })
})

describe('G5 · the release-time amount — reconstructed only from complete evidence', () => {
  const T = Date.UTC(2026, 9, 1, 10, 0, 0)
  const row = (ms: number | null, net: unknown): ReversalRowFact => ({ createdAtMs: ms, netSettlementPaise: net })
  const base = { netSettlementPaise: 10_000, releasedAtMs: T, manualRows: new Map<string, ReversalRowFact | null>(), partialRows: new Map<string, ReversalRowFact | null>() }
  it('no reversal recorded → nothing to reconstruct (the difference stays unexplained)', () => {
    expect(releasableAmountAtRelease(base)).toEqual({ state: 'no_reversals' })
  })
  it('a partial refund AFTER the release: the release-time amount is the full net', () => {
    const r = releasableAmountAtRelease({ ...base, gatewayPartialRefund: { refundIds: ['p1'], reversedNetPaise: 2_500 }, partialRows: new Map([['p1', row(T + 60_000, -2_500)]]) })
    expect(r).toEqual({ state: 'reconstructed', amountPaise: 10_000, reversalsBeforeRelease: 0, reversalsAfterRelease: 1 })
  })
  it('one manual refund before and one partial after: only the earlier one reduces the release (the job’s own formula)', () => {
    const r = releasableAmountAtRelease({ ...base, manualRefund: { refundIds: ['m1'], reversedNetPaise: 3_000 }, gatewayPartialRefund: { refundIds: ['p1'], reversedNetPaise: 1_000 },
      manualRows: new Map([['m1', row(T - 60_000, -3_000)]]), partialRows: new Map([['p1', row(T + 60_000, -1_000)]]) })
    expect(r).toMatchObject({ state: 'reconstructed', amountPaise: releasableAmountPaise({ netSettlementPaise: 10_000, manualRefund: { reversedNetPaise: 3_000 }, gatewayPartialRefund: { reversedNetPaise: 0 } }) })
    expect(r).toMatchObject({ amountPaise: 7_000 })
  })
  it('AMBIGUOUS — never a guess: missing row, unreadable time, the release instant, rows that do not sum, unreadable release time / net', () => {
    const p = (rows: Map<string, ReversalRowFact | null>, reversed = 2_500) => ({ ...base, gatewayPartialRefund: { refundIds: ['p1'], reversedNetPaise: reversed }, partialRows: rows })
    expect(releasableAmountAtRelease(p(new Map([['p1', null]])))).toMatchObject({ state: 'ambiguous', why: expect.stringMatching(/reversal_row_missing/) })
    expect(releasableAmountAtRelease(p(new Map([['p1', row(null, -2_500)]])))).toMatchObject({ state: 'ambiguous', why: expect.stringMatching(/reversal_time_unreadable/) })
    expect(releasableAmountAtRelease(p(new Map([['p1', row(T, -2_500)]])))).toMatchObject({ state: 'ambiguous', why: expect.stringMatching(/at_release_instant/) })
    expect(releasableAmountAtRelease(p(new Map([['p1', row(T + 1, -2_000)]])))).toMatchObject({ state: 'ambiguous', why: expect.stringMatching(/do_not_sum/) })
    expect(releasableAmountAtRelease(p(new Map([['p1', row(T + 1, -2.5)]])))).toMatchObject({ state: 'ambiguous', why: expect.stringMatching(/amount_unreadable/) })
    expect(releasableAmountAtRelease({ ...p(new Map([['p1', row(T + 1, -2_500)]])), releasedAtMs: null })).toMatchObject({ state: 'ambiguous', why: 'released_at_unreadable' })
    expect(releasableAmountAtRelease({ ...p(new Map([['p1', row(T + 1, -2_500)]])), netSettlementPaise: '10000' })).toMatchObject({ state: 'ambiguous', why: 'ledger_net_unreadable' })
  })
  it('the evidence sweep: matches as before; a later refund is confirmed only when reconstructed; ambiguous is NOT an inconsistency', () => {
    const a = src('lib/settlements/releaseAttempts.ts')
    expect(a).toContain("if (r.state === 'no_reversals') return 'inconsistent_release_amount'")
    expect(a).toContain("if (r.state === 'ambiguous') return 'release_amount_unverifiable'")
    expect(a).toContain("resolution = 'confirmed_release_before_later_refund'")
    expect("release_amount_unverifiable".startsWith('inconsistent_')).toBe(false)              // not counted as an inconsistency by the sweep
    expect(src('lib/settlements/releaseFunds.ts')).not.toMatch(/releasableAmountAtRelease/)  // the release job is unchanged
  })
})

describe('G4 · the P2.1G classifier uses the engine’s markers (see also tests/unit/p21gReconciliation.test.ts)', () => {
  it('the caller passes the intent’s pre-settlement refund ids; a refund beyond the charge is listed, not excluded', () => {
    const r = src('lib/finance/reconciliation/reconReads.ts')
    expect(r).toContain('const pre = new Set(Object.keys(rec(it?.preSettlementRefunds)))')
    expect(r).toContain("kind: 'refund_beyond_charge', severity: 'high', state: 'incomplete'")
    const rules = src('lib/finance/reconciliation/reconRules.ts')
    expect(rules).not.toContain("kind === 'exceeds' ||")                                       // the old (wrong) marker, as code
    expect(rules).not.toContain("|| d.status === 'unlinked') return")
    expect(rules).toContain("if (reasons.includes('refund_exceeds_charge')) return { state: 'beyond_charge'")
  })
})

describe('G10 · provider normalization (paymentIntentFromData)', () => {
  it('a legacy intent without provider reads as razorpay; an explicit provider is kept; nothing else changes', () => {
    const legacy = { orderId: 'o', amount: 500, status: 'paid', paymentId: 'pay' }
    expect(paymentIntentFromData(legacy)).toEqual({ ...legacy, provider: 'razorpay' })
    expect(paymentIntentFromData({ ...legacy, provider: 'cashfree' })?.provider).toBe('cashfree')
    expect(paymentIntentFromData({ ...legacy, provider: 'razorpay' })?.provider).toBe('razorpay')
    expect(paymentIntentFromData({ ...legacy, provider: 'paypal' })?.provider).toBe('razorpay')      // unknown → the legacy reading (readProvider)
    expect(paymentIntentFromData({ ...legacy, provider: null })?.provider).toBe('razorpay')
    expect(paymentIntentFromData(undefined)).toBeUndefined()
  })
  it('the three former raw-cast sites use it; getPaymentIntent too', () => {
    for (const f of ['app/api/organizer/registrations/[registrationId]/refund/route.ts', 'app/api/receipts/[registrationId]/route.ts', 'lib/payments/settleCapturedRegistration.ts']) {
      const s = src(f)
      expect(s, f).toContain('paymentIntentFromData(')
      expect(s, f).not.toMatch(/\.data\(\) as PaymentIntentRecord/)
    }
    expect(src('lib/firebase/firestore/paymentIntents.ts')).toContain('return paymentIntentFromData(snap.data()) ?? null')
  })
})

describe('A · G6–G9 (SOURCE TEXT — the behaviour is proved on the emulator)', () => {
  it('G6: the clawback date range is in the QUERY, then a cursor page — no in-memory filter after the limit', () => {
    const s = src('lib/clawbacks/clawbackService.ts')
    expect(s).toContain("if (f.startDate)    q = q.where('createdAt', '>=', Timestamp.fromDate(new Date(f.startDate)))")
    expect(s).toContain("if (f.endDate)      q = q.where('createdAt', '<=', Timestamp.fromDate(new Date(f.endDate)))")
    expect(s).not.toMatch(/rows\.filter\(r => r\.createdAt/)
    expect(s).toContain('q.startAfter(c)')
  })
  it('G7: payout profiles — one cursor page + count(), one batched user read; no whole-collection get()', () => {
    const s = src('app/api/admin/payout-profiles/route.ts')
    expect(s).not.toContain('const allSnap = await query.get()')
    expect(s).toContain('query.limit(pageSize + 1).get(), filtered.count().get()')
    expect(s).toContain('adminDb.getAll(...docs.map(d => adminDb.doc(`users/${d.id}`)))')
    expect(s).not.toMatch(/docs\.map\(async[\s\S]{0,200}adminDb\.doc\(`users\//)
  })
  it('G8: organizer settlements — cursor must name one of THIS workspace’s requests; no fixed 100 cap', () => {
    const s = src('app/api/organizer/settlements/route.ts')
    expect(s).toContain("if (!c.exists || c.get('organizerUid') !== uid)")
    expect(s).toContain(".where('organizerUid', '==', uid)")
    expect(s).not.toMatch(/\.limit\(100\)\n\s*\.get\(\)/)
  })
  it('G9: the three finance reads use requireSuperAdmin (no resolveAdminUid left)', () => {
    for (const f of ['app/api/admin/settlements/route.ts', 'app/api/admin/finance/release-preview/route.ts', 'app/api/admin/payout-profiles/route.ts']) {
      const s = src(f)
      expect(s, f).toContain("import { requireSuperAdmin }")
      expect(s, f).toContain('const superGate = await requireSuperAdmin(req)')
      expect(s, f).not.toMatch(/import \{ resolveAdminUid \}|await resolveAdminUid\(/)
    }
  })
})
