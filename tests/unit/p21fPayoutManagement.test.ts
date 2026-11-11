// P2.1F — Payout Management: the PURE rules (lifecycle, amounts at each stage, unresolved states, reference masking,
// reconciliation exceptions, queue parameters), the STATIC composite-index coverage, and SOURCE-TEXT pins (read-only;
// the existing payout workflow reused — never a second payout path). Behaviour on real Firestore, through the real
// organizer request and Super Admin PATCH routes: tests/emulator/p21fPayoutManagement.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  payoutAmounts, unresolvedOf, statusOf, maskReference, requestExceptions, walletExceptions, sortExceptions, rupeesToPaise,
  parseQueue, queueIndex, amountDefect, AMOUNT_DEFECT_LABEL, EXCEPTION_DEFS, STATUS_LABEL, STALE_APPROVAL_DAYS, PAYOUT_STATUSES, PAGE_MAX, type PayoutException,
} from '@/lib/settlements/payoutManagementRules'
import { canonicalUtr, recordableUtr } from '@/lib/settlements/utr'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const q = (o: Record<string, string>) => (k: string) => (k in o ? o[k] : null)
const NOW = Date.UTC(2026, 10, 6, 6, 0, 0)
const DAY = 86_400_000
const ts = (msv: number) => ({ toMillis: () => msv })
const NO_RANGE = { fromMs: null, toMs: null }

describe('lifecycle — the four recorded states, nothing inferred', () => {
  it('statuses and labels', () => {
    expect(PAYOUT_STATUSES).toEqual(['pending', 'approved', 'paid', 'rejected'])
    expect(statusOf({ status: 'paid' })).toBe('paid')
    expect(statusOf({ status: 'failed' })).toBe('unknown')        // there is no failed state — never inferred
    expect(statusOf({})).toBe('unknown')
    expect(STATUS_LABEL.approved).toMatch(/awaiting transfer/)
    expect(STATUS_LABEL.paid).toMatch(/transfer recorded/)
  })
})

describe('amounts at each stage', () => {
  it('pending, reserved', () => {
    expect(payoutAmounts({ status: 'pending', amountPaise: 50_000, reserved: true })).toEqual({ requestedPaise: 50_000, reservedPaise: 50_000, debitedPaise: 0, debitedSource: 'not_debited', confirmedPaidPaise: 0, shortfallPaise: null })
  })
  it('approved with the reservation released by an open review holds nothing', () => {
    expect(payoutAmounts({ status: 'approved', amountPaise: 50_000, reserved: false, payoutReview: { status: 'open' } })).toMatchObject({ reservedPaise: 0, debitedPaise: 0, confirmedPaidPaise: 0 })
  })
  it('paid (standard path) — the whole amount debited and confirmed; nothing reserved', () => {
    expect(payoutAmounts({ status: 'paid', amountPaise: 50_000, reserved: true })).toMatchObject({ reservedPaise: 0, debitedPaise: 50_000, debitedSource: 'request', confirmedPaidPaise: 50_000 })
  })
  it('paid after a review with a shortfall — debited is amount − shortfall', () => {
    expect(payoutAmounts({ status: 'paid', amountPaise: 50_000, payoutReview: { status: 'resolved', shortfallPaise: 12_000 } })).toMatchObject({ debitedPaise: 38_000, confirmedPaidPaise: 50_000, shortfallPaise: 12_000 })
  })
  it('paid through an approved transfer exception — the debit lives in its audit row only (no figure invented)', () => {
    expect(payoutAmounts({ status: 'paid', amountPaise: 50_000, transferException: { status: 'approved' } })).toMatchObject({ debitedPaise: null, debitedSource: 'audit_only', confirmedPaidPaise: 50_000 })
  })
  it('rejected — nothing reserved, debited or paid', () => {
    expect(payoutAmounts({ status: 'rejected', amountPaise: 50_000, reserved: true })).toMatchObject({ reservedPaise: 0, debitedPaise: 0, confirmedPaidPaise: 0 })
  })
  it('a malformed amount is null, never 0', () => {
    for (const a of [undefined, '500', 1.5, Number.NaN]) {
      const r = payoutAmounts({ status: 'paid', amountPaise: a })
      expect(r.requestedPaise).toBeNull(); expect(r.debitedPaise).toBeNull(); expect(r.reservedPaise).toBeNull()
    }
  })
})

describe('unresolved states', () => {
  it('review, exception, stale approval — only on open requests', () => {
    expect(unresolvedOf({ status: 'approved', payoutReview: { status: 'open' } }, NOW)).toEqual(['review_open'])
    expect(unresolvedOf({ status: 'approved', transferException: { status: 'pending_approval' } }, NOW)).toEqual(['exception_pending'])
    expect(unresolvedOf({ status: 'approved', approvedAt: ts(NOW - (STALE_APPROVAL_DAYS + 1) * DAY) }, NOW)).toEqual(['stale_approval'])
    expect(unresolvedOf({ status: 'approved', approvedAt: ts(NOW - (STALE_APPROVAL_DAYS - 1) * DAY) }, NOW)).toEqual([])
    expect(unresolvedOf({ status: 'paid', payoutReview: { status: 'open' } }, NOW)).toEqual([])
    // a stale approval already under review / exception is reported as that, not twice
    expect(unresolvedOf({ status: 'approved', approvedAt: ts(NOW - 30 * DAY), payoutReview: { status: 'open' } }, NOW)).toEqual(['review_open'])
  })
})

describe('reference masking', () => {
  it('shows the first 2 and last 4 only', () => {
    expect(maskReference('UTR1234567890')).toBe('UT•••••••7890')
    expect(maskReference('ABCDEFGHIJKLMNOPQRSTUVWX')).toBe('AB••••••••UVWX')     // at most 8 dots
    expect(maskReference('ABC12')).toBe('•••12')
    expect(maskReference('')).toBeNull(); expect(maskReference(null)).toBeNull(); expect(maskReference(42)).toBeNull()
  })
})

describe('reconciliation exceptions', () => {
  const paid = (id: string, extra: Record<string, unknown> = {}) => ({ id, data: { status: 'paid', organizerUid: 'org1', amountPaise: 10_000, utrNumber: `UTR${id.toUpperCase()}0001`, paidAt: ts(NOW), ...extra } })
  const run = (docs: Array<{ id: string; data: Record<string, unknown> }>, refs = new Map<string, { settlementId: string | null } | null>(), conf = new Map<string, boolean | null>()) =>
    requestExceptions(docs, NOW, refs, conf, canonicalUtr, recordableUtr)
  const kinds = (xs: PayoutException[]) => xs.map(x => `${x.kind}:${x.subject.id}`).sort()

  it('a clean paid payout with its reservation and confirmation has none', () => {
    const p = paid('a')
    expect(run([p], new Map([[canonicalUtr(p.data.utrNumber)!, { settlementId: 'a' }]]), new Map([['a', true]]))).toEqual([])
  })
  it('missing / invalid reference; missing date; missing confirmation; malformed amount', () => {
    expect(kinds(run([paid('a', { utrNumber: undefined })]))).toEqual(['paid_without_reference:a'])
    expect(kinds(run([paid('b', { utrNumber: 'x!' })]))).toEqual(['paid_reference_invalid:b'])
    expect(kinds(run([paid('c', { paidAt: undefined })]))).toEqual(['paid_without_date:c'])
    expect(kinds(run([paid('d')], undefined, new Map([['d', false]])))).toEqual(['paid_without_confirmation:d'])
    expect(kinds(run([paid('d')], undefined, new Map([['d', null]])))).toEqual([])   // no audit row read → no verdict
    expect(kinds(run([paid('e', { amountPaise: '100' })]))).toEqual(['malformed_amount:e'])
    expect(kinds(run([paid('f', { amountPaise: 0 })]))).toEqual(['malformed_amount:f'])
  })
  it('a reference not reserved to its payout (missing, or naming another); unread → no verdict', () => {
    const p = paid('a'), c = canonicalUtr(p.data.utrNumber)!
    expect(kinds(run([p], new Map([[c, null]])))).toEqual(['paid_reference_unreserved:a'])
    const other = run([p], new Map([[c, { settlementId: 'zzz' }]]))
    expect(other[0]).toMatchObject({ kind: 'paid_reference_unreserved', detail: { reservedFor: 'zzz' } })
    expect(run([p], new Map())).toEqual([])
  })
  it('the same reference on two paid payouts — both flagged, canonical match (case / separators)', () => {
    const xs = run([paid('a', { utrNumber: 'utr-123456' }), paid('b', { utrNumber: 'UTR 123456' }), paid('c', { utrNumber: 'UTR999999' })])
    expect(kinds(xs)).toEqual(['duplicate_reference:a', 'duplicate_reference:b'])
    expect(xs[0].detail).toMatchObject({ payouts: 2 })
    expect(String(xs[0].detail.reference)).not.toContain('123456')                  // masked
  })
  it('unresolved and unreserved open requests', () => {
    expect(kinds(run([{ id: 'r', data: { status: 'approved', amountPaise: 1, reserved: false, payoutReview: { status: 'open' } } }]))).toEqual(['review_open:r'])
    expect(kinds(run([{ id: 'x', data: { status: 'approved', amountPaise: 1, reserved: true, transferException: { status: 'pending_approval' } } }]))).toEqual(['exception_pending:x'])
    expect(kinds(run([{ id: 's', data: { status: 'approved', amountPaise: 1, reserved: true, approvedAt: ts(NOW - 9 * DAY) } }]))).toEqual(['stale_approval:s'])
    expect(kinds(run([{ id: 'u', data: { status: 'pending', amountPaise: 1 } }]))).toEqual(['unreserved_open_request:u'])
  })
  it('wallet: settled vs Σ paid; reserved vs Σ open reserved; null → no verdict', () => {
    expect(walletExceptions('o', { settledPaise: 10_000, inTransitPaise: 5_000 }, 10_000, 5_000)).toEqual([])
    expect(walletExceptions('o', { settledPaise: 9_000, inTransitPaise: 0 }, 10_000, 0)[0]).toMatchObject({ kind: 'settled_below_paid', severity: 'high', detail: { differencePaise: -1_000 } })
    expect(walletExceptions('o', { settledPaise: 11_000, inTransitPaise: 0 }, 10_000, 0)[0].kind).toBe('settled_above_paid')
    expect(walletExceptions('o', { settledPaise: 0, inTransitPaise: 7_000 }, 0, 5_000)[0].kind).toBe('reserved_above_open')
    expect(walletExceptions('o', { settledPaise: 0, inTransitPaise: undefined }, 0, 5_000)[0].kind).toBe('open_above_reserved')  // absent = 0
    expect(walletExceptions('o', { settledPaise: 1, inTransitPaise: 1 }, null, null)).toEqual([])
    expect(walletExceptions('o', { settledPaise: 'x', inTransitPaise: 0 }, 5, 0)).toEqual([])             // unreadable → no verdict
    expect(walletExceptions('o', null, 5, 5)).toEqual([])
  })
  it('every kind names a source and a severity; sorted high first', () => {
    for (const [k, d] of Object.entries(EXCEPTION_DEFS)) { expect(d.source.length, k).toBeGreaterThan(5); expect(['high', 'medium', 'low']).toContain(d.severity) }
    const xs = sortExceptions([...run([{ id: 'u', data: { status: 'pending', amountPaise: 1 } }]), ...walletExceptions('o', { settledPaise: 0, inTransitPaise: 0 }, 5, 0)])
    expect(xs.map(x => x.severity)).toEqual(['high', 'low'])
  })
})

describe('P2.1F correction — malformed amounts, rejected payouts included', () => {
  it('amountDefect classifies every malformed amount; a positive whole number is valid', () => {
    expect(amountDefect(500)).toBeNull()
    expect(amountDefect(undefined)).toBe('missing'); expect(amountDefect(null)).toBe('null'); expect(amountDefect('500')).toBe('text')
    expect(amountDefect(10.5)).toBe('fractional'); expect(amountDefect(Number.NaN)).toBe('not_a_number'); expect(amountDefect(Infinity)).toBe('not_finite')
    expect(amountDefect(0)).toBe('not_positive'); expect(amountDefect(-5)).toBe('not_positive'); expect(amountDefect({})).toBe('not_a_number')
    expect(amountDefect(2 ** 60)).toBe('fractional')                                  // beyond safe integers: not exact paise
    expect(AMOUNT_DEFECT_LABEL.fractional).toBe('not a whole number of paise')
  })
  it('a rejected request with a malformed amount is a LOW data-quality exception naming the field — nothing else', () => {
    const rej = (id: string, amountPaise: unknown, extra: Record<string, unknown> = {}) => ({ id, data: { status: 'rejected', organizerUid: 'org1', ...(amountPaise === undefined ? {} : { amountPaise }), ...extra } })
    const docs = [rej('m', undefined), rej('n', null), rej('t', '700'), rej('f', 10.5), rej('ok', 500),
      rej('x', 'abc', { reserved: true, approvedAt: ts(NOW - 30 * DAY), payoutReview: { status: 'open' }, utrNumber: 'UTR123456' })]
    const xs = requestExceptions(docs, NOW, new Map(), new Map(), canonicalUtr, recordableUtr)
    expect(xs.map(x => `${x.kind}:${x.subject.id}`).sort()).toEqual(['malformed_amount:f', 'malformed_amount:m', 'malformed_amount:n', 'malformed_amount:t', 'malformed_amount:x'])
    expect(xs.every(x => x.severity === 'low')).toBe(true)                             // no money moved — no liability implied
    expect(xs.find(x => x.subject.id === 'f')!.detail).toEqual({ status: 'rejected', field: 'amountPaise', defect: 'not a whole number of paise' })
    expect(xs.find(x => x.subject.id === 't')!.detail).toMatchObject({ defect: 'stored as text' })
    expect(xs.find(x => x.subject.id === 'm')!.detail).toMatchObject({ defect: 'missing' })
    expect(xs.find(x => x.subject.id === 'n')!.detail).toMatchObject({ defect: 'null' })
    // the same defect on a PAID request stays high severity
    const paidBad = requestExceptions([{ id: 'p', data: { status: 'paid', organizerUid: 'o', amountPaise: 10.5, utrNumber: 'UTR123456', paidAt: ts(NOW) } }], NOW, new Map(), new Map(), canonicalUtr, recordableUtr)
    expect(paidBad).toEqual([expect.objectContaining({ kind: 'malformed_amount', severity: 'high', detail: { status: 'paid', field: 'amountPaise', defect: 'not a whole number of paise' } })])
  })
  it('a malformed rejected amount never enters the wallet sums (no inferred debit or liability)', () => {
    const pm = src('lib/settlements/payoutManagement.ts')
    expect(pm).toContain('requestExceptions([...paid, ...open, ...rejected], nowMs,')
    expect(pm).toContain('for (const p of paid) {'); expect(pm).toContain('for (const p of open) {')
    expect(pm).not.toContain('for (const p of rejected)')
    expect(pm).toContain("state: paidCapped || openCapped || walletCapped || rejectedCapped ? 'lower_bound'")
  })
})

describe('queue parameters', () => {
  it('rupees → integer paise', () => {
    expect(rupeesToPaise('1')).toBe(100); expect(rupeesToPaise('12.5')).toBe(1_250); expect(rupeesToPaise('0.07')).toBe(7)
    for (const bad of ['-1', '1.234', 'abc', '1e3', '']) expect(rupeesToPaise(bad), bad).toBeNull()
  })
  it('defaults and the sort field', () => {
    expect(parseQueue(q({}), NO_RANGE)).toEqual({ ok: true, plan: { organizerUid: null, status: null, unresolved: null, fromMs: null, toMs: null, minPaise: null, maxPaise: null, sortField: 'requestedAt', cursor: null, limit: 25 } })
    expect(parseQueue(q({ min: '100', organizer: 'org_1', status: 'paid' }), NO_RANGE)).toMatchObject({ ok: true, plan: { minPaise: 10_000, sortField: 'amountPaise', organizerUid: 'org_1', status: 'paid' } })
  })
  it('every invalid parameter is rejected and named', () => {
    const cases: Array<[Record<string, string>, string, { fromMs: number | null; toMs: number | null }?]> = [
      [{ status: 'failed' }, 'status'], [{ unresolved: 'x' }, 'unresolved'], [{ status: 'paid', unresolved: 'review' }, 'unresolved'],
      [{ organizer: 'a/b' }, 'organizer'], [{ min: '1.234' }, 'min'], [{ max: 'x' }, 'max'], [{ min: '10', max: '5' }, 'min'],
      [{ min: '1' }, 'range', { fromMs: 1, toMs: 2 }], [{ min: '1', unresolved: 'review' }, 'unresolved'],
      [{ cursor: '../x' }, 'cursor'], [{ limit: '0' }, 'limit'], [{ limit: String(PAGE_MAX + 1) }, 'limit'], [{ limit: '2.5' }, 'limit'],
    ]
    for (const [o, field, range] of cases) expect(parseQueue(q(o), range ?? NO_RANGE), JSON.stringify(o)).toMatchObject({ ok: false, field })
  })
})

describe('composite index coverage (STATIC — the emulator does not enforce composite indexes)', () => {
  const declared = (JSON.parse(src('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order?: string }> }> }).indexes
  const has = (g: string, f: Array<[string, string]>) => declared.some(i => i.collectionGroup === g && i.queryScope === 'COLLECTION' && JSON.stringify(i.fields.map(x => [x.fieldPath, x.order])) === JSON.stringify(f))
  const s = src('lib/settlements/payoutManagement.ts')
  it('every queue filter combination maps to a declared index (or a single-field one)', () => {
    let checked = 0
    for (const organizerUid of [null, 'o']) for (const status of [null, 'paid'] as const) for (const unresolved of [null, 'review', 'exception'] as const) for (const sortField of ['requestedAt', 'amountPaise'] as const) {
      if (status && unresolved) continue                                   // rejected by parseQueue
      if (unresolved && sortField === 'amountPaise') continue              // rejected by parseQueue
      const idx = queueIndex({ organizerUid, status, unresolved, sortField })
      if (idx === null) { expect(organizerUid || status || unresolved).toBeFalsy(); continue }
      expect(has('settlementRequests', idx), JSON.stringify(idx)).toBe(true); checked++
    }
    expect(checked).toBe(10)
    // the query builder applies the equalities in the index order, then the sort
    expect(s.indexOf("where('organizerUid', '==', p.organizerUid)")).toBeLessThan(s.indexOf("where('status', '==', p.status)"))
    expect(s).toContain("return q.orderBy(p.sortField, 'desc')")
  })
  it('the overview aggregates (numeric completeness adds amountPaise >= …) and the exception scans', () => {
    // payoutSumMetric = aggregateSumMetric(…, 'amountPaise') + scanWholePaise(q()) — both add amountPaise >= −MAX to q
    expect(s).toContain("aggregateSumMetric(basis, q, 'amountPaise')"); expect(s).toContain('scanWholePaise(q())')
    expect(s).toContain("payoutSumMetric(`${label}: settlementRequests status ${s} — count and Σ amountPaise`, () => adminDb.collection(REQUESTS).where('status', '==', s))")
    expect(has('settlementRequests', [['status', 'ASCENDING'], ['amountPaise', 'ASCENDING']])).toBe(true)
    expect(s).toContain("where('payoutReview.status', '==', 'open')),")
    expect(has('settlementRequests', [['payoutReview.status', 'ASCENDING'], ['amountPaise', 'ASCENDING']])).toBe(true)
    expect(s).toContain("where('transferException.status', '==', 'pending_approval')),")
    expect(has('settlementRequests', [['transferException.status', 'ASCENDING'], ['amountPaise', 'ASCENDING']])).toBe(true)
    expect(s).toContain(".where('status', '==', 'approved').where('approvedAt', '<', staleCut)),")
    // the rejected data-quality scan: equality only (single-field index)
    expect(s).toContain(".where('status', '==', 'rejected').select('status', 'amountPaise', 'organizerUid').limit(CAP + 1)")
    expect(has('settlementRequests', [['status', 'ASCENDING'], ['approvedAt', 'ASCENDING']])).toBe(true)
    expect(has('settlementRequests', [['status', 'ASCENDING'], ['approvedAt', 'ASCENDING'], ['amountPaise', 'ASCENDING']])).toBe(true)
    expect(s).toContain(".where('status', '==', 'paid').orderBy('paidAt', 'desc')")
    expect(has('settlementRequests', [['status', 'ASCENDING'], ['paidAt', 'DESCENDING']])).toBe(true)
    expect(s).toContain(".where('action', '==', 'settlement.paid').orderBy('createdAt', 'desc')")
    expect(has('adminAuditLogs', [['action', 'ASCENDING'], ['createdAt', 'DESCENDING']])).toBe(true)
    expect(s).toContain(".where('entityId', '==', id).orderBy('createdAt', 'desc')")
    expect(has('adminAuditLogs', [['entityId', 'ASCENDING'], ['createdAt', 'DESCENDING']])).toBe(true)
  })
  it('the settlementRequests index declarations are unique (a pre-existing registrations duplicate is out of scope)', () => {
    const keys = declared.filter(i => i.collectionGroup === 'settlementRequests').map(i => `${i.queryScope}|${JSON.stringify(i.fields)}`)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('read-only; the existing payout workflow reused (SOURCE TEXT — not a runtime test)', () => {
  const files = ['lib/settlements/payoutManagement.ts', 'lib/settlements/payoutManagementRules.ts', 'app/api/admin/finance/payout-management/route.ts']
  const firestoreWrite = /\.doc\([^)]*\)\s*\.(set|update|delete|create)\(|\.collection\([^)]*\)\s*\.add\(|\b(tx|t|txn|batch|ref|docRef)\.(set|update|delete|create)\(|runTransaction|\.batch\(\)|bulkWriter|FieldValue/
  it('no Firestore write; no payout / transfer / refund / release module', () => {
    for (const f of files) {
      expect(src(f), f).not.toMatch(firestoreWrite)
      expect(src(f), f).not.toMatch(/confirmedTransfer'|markPaid|lib\/settlements\/releaseFunds|releaseEligibleFunds|clawbackService|refundHoldReview|lib\/payments\/razorpay|lib\/payments\/cashfree|payoutReviewService|stageNotification/)
    }
  })
  it('the route is GET-only, Super Admin gated, no-store', () => {
    const r = src('app/api/admin/finance/payout-management/route.ts')
    expect(r).toContain('requireSuperAdmin(req)'); expect(r).toMatch(/export async function GET\(/)
    expect(r).not.toMatch(/export (async )?function (POST|PUT|PATCH|DELETE)/); expect(r).toContain("'Cache-Control': 'no-store'")
  })
  it('the page offers no payout action — it points to the existing audited workflow', () => {
    const ui = src('app/(admin)/admin/finance/payout-management/PageClient.tsx')
    expect(ui).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'|\/api\/admin\/settlements\//)
    expect(ui).toContain('Record payout — disabled here')
    expect(ui).toMatch(/<button type="button" disabled aria-disabled="true"/)
    expect(ui).toContain('RegisterDesk never makes, retries or verifies a bank transfer.')
    expect(ui).toContain('not linked to individual settlements or payments')
    // the client imports only the pure rules (types from the server module are type-only)
    expect(ui).toMatch(/import type \{ Overview, QueueRow, DetailSection \} from '@\/lib\/settlements\/payoutManagement'/)
  })
  it('navigation has the Payout Management entry under Finance', () => {
    const n = src('config/navigation.ts')
    expect(n.replace(/\s+/g, ' ')).toContain("ADMIN_PAYOUT_MANAGEMENT: '/admin/finance/payout-management'")
    expect(n).toContain("label: 'Payout Management'")
  })
  it('"failed" is reported Unavailable — never counted', () => {
    expect(src('lib/settlements/payoutManagement.ts')).toContain("unavailableMetric('Failed payouts'")
  })
})
