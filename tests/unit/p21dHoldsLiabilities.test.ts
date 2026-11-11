// P2.1D — Holds & Liabilities: the PURE rules (hold classification with the release-job amount, overlap, drill-down
// parameters, category definitions), the STATIC composite-index coverage (the emulator does not enforce composite
// indexes) and SOURCE-TEXT read-only pins. Behaviour on real Firestore: tests/emulator/p21dHoldsLiabilities.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

// releaseAmount → manualRefundRules → confirmedTransfer imports the Admin SDK module (an existing chain); nothing here reads it
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import {
  HOLD_CATEGORIES, HOLD_KEYS, LIABILITIES, LIABILITY_GROUPS, RECORD_CATEGORIES, holdCategoriesOf, summarizeHeldRows,
  parseRecordsQuery, pageById, holdCategoryOfRecords, RECORDS_PAGE_MAX,
} from '@/lib/finance/holdsLiabilitiesRules'
import { holdKindsOf } from '@/lib/settlements/settlementQueueRules'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const q = (o: Record<string, string>) => (k: string) => (k in o ? o[k] : null)
const row = (id: string, o: Record<string, unknown>) => ({ id, data: { status: 'completed', releaseStatus: 'held', netSettlementPaise: 10_000, ...o } })

describe('hold categories — one per authoritative marker', () => {
  it('every category is a hold kind the ledger rows actually carry (shared with the Settlement Queue)', () => {
    const kinds = new Set(['refund_review', 'refund_reversal_pending', 'manual_refund', 'approval', 'integrity', 'cancellation', 'dispute', 'unclassified'])
    for (const c of HOLD_CATEGORIES) expect(kinds.has(c.kind), c.key).toBe(true)
    expect(HOLD_KEYS).toEqual(['refund_review', 'pending_reversal', 'manual_refund', 'cancellation', 'approval', 'integrity', 'dispute', 'unclassified'])
  })
  it('classifies each marker, several at once, and an unexplained hold', () => {
    expect(holdCategoriesOf({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } })).toEqual(['refund_review'])
    expect(holdCategoriesOf({ releaseStatus: 'held', releaseHold: { reason: 'refund_reversal_pending' } })).toEqual(['pending_reversal'])
    expect(holdCategoriesOf({ releaseStatus: 'held', manualRefundHold: {} })).toEqual(['manual_refund'])
    expect(holdCategoriesOf({ releaseStatus: 'held', cancellationHold: {}, approvalHold: {} })).toEqual(['cancellation', 'approval'])
    expect(holdCategoriesOf({ releaseStatus: 'held', integrityHold: {} })).toEqual(['integrity'])
    expect(holdCategoriesOf({ releaseStatus: 'pending', disputeHolds: { d: {} } })).toEqual(['dispute'])
    expect(holdCategoriesOf({ releaseStatus: 'held' })).toEqual(['unclassified'])
    expect(holdCategoriesOf({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } })).toEqual(
      HOLD_CATEGORIES.filter(c => holdKindsOf({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } }).includes(c.kind)).map(c => c.key))
  })
})

describe('summarizeHeldRows — the release-job amount, overlap counted in each category, never added', () => {
  it('amounts are the release job amount per row (reversals deducted, never negative)', () => {
    const rows = [
      row('a', { releaseHold: { reason: 'refund_review' }, manualRefund: { reversedNetPaise: 2_000 } }),            // 8,000
      row('b', { integrityHold: {}, netSettlementPaise: 7_000, gatewayPartialRefund: { reversedNetPaise: 7_500 } }), // 0, not −500
    ]
    const s = summarizeHeldRows(rows)
    expect(s.byCategory.refund_review).toEqual({ count: 1, valuePaise: 8_000, missingAmount: 0 })
    expect(s.byCategory.integrity).toEqual({ count: 1, valuePaise: 0, missingAmount: 0 })
    expect(s.distinctValuePaise).toBe(8_000)
    expect(s.distinctValuePaise).toBe(rows.reduce((t, r) => t + releasableAmountPaise(r.data), 0))
  })
  it('a row with several holds is counted in EACH category, once in the distinct total', () => {
    const s = summarizeHeldRows([row('a', { cancellationHold: {}, approvalHold: {}, netSettlementPaise: 6_000 }), row('b', { approvalHold: {}, netSettlementPaise: 1_000 })])
    expect(s.byCategory.cancellation).toMatchObject({ count: 1, valuePaise: 6_000 })
    expect(s.byCategory.approval).toMatchObject({ count: 2, valuePaise: 7_000 })
    expect(s.multiHoldRows).toBe(1)
    expect(s.distinctValuePaise).toBe(7_000)                                                             // not 13,000
    const sumOfCategories = Object.values(s.byCategory).reduce((t, c) => t + c.valuePaise, 0)
    expect(sumOfCategories).toBeGreaterThan(s.distinctValuePaise)                                        // why categories are never added
  })
  it('a missing / non-integer organizer net is counted with its amount EXCLUDED (incomplete), never as 0 value silently', () => {
    const s = summarizeHeldRows([row('a', { approvalHold: {}, netSettlementPaise: undefined }), row('b', { approvalHold: {}, netSettlementPaise: 10.5 }), row('c', { approvalHold: {} })])
    expect(s.byCategory.approval).toEqual({ count: 3, valuePaise: 10_000, missingAmount: 2 })
    expect(s.missingAmountRows).toBe(2)
  })
  it('an exact zero is a genuine zero: no rows → every category 0 with nothing missing', () => {
    const s = summarizeHeldRows([])
    for (const k of HOLD_KEYS) expect(s.byCategory[k]).toEqual({ count: 0, valuePaise: 0, missingAmount: 0 })
  })
})

describe('liability definitions — lifecycle stages, overlaps named, no grand total', () => {
  it('unique keys; every overlap names a real category; every drill-down exists', () => {
    const keys = LIABILITIES.map(d => d.key)
    expect(new Set(keys).size).toBe(keys.length)
    const known = new Set([...keys, 'refundRequests.*', 'failedRefunds.*', 'failedRefunds.failed_refund'])
    for (const d of LIABILITIES) {
      for (const o of d.overlaps) expect(known.has(o), `${d.key} → ${o}`).toBe(true)
      if (d.records) expect(RECORD_CATEGORIES).toContain(d.records)
      expect(Object.keys(LIABILITY_GROUPS)).toContain(d.group)
    }
  })
  it('requested / approved / processing are never described as refunded; deductions are labelled as not owed', () => {
    for (const d of LIABILITIES.filter(x => ['requested', 'approved', 'processing'].includes(x.stage))) expect(d.definition).not.toMatch(/\brefunded money\b|\bcompleted\b(?! and reconciled)/)
    expect(LIABILITIES.find(d => d.key === 'refundRequested')!.definition).toMatch(/requested, not refunded/)
    expect(LIABILITIES.find(d => d.key === 'cancellationPartialRefunded')!.definition).toMatch(/never owed/)
    expect(LIABILITIES.find(d => d.key === 'clawbackRecovered')!.definition).toMatch(/never owed/)
    expect(LIABILITIES.find(d => d.key === 'cancellationOpen')!.definition).toMatch(/AUTHORITATIVE refunds/)
    expect(LIABILITIES.find(d => d.key === 'disputesProtected')!.definition).toMatch(/a hold, not an additional liability/)
  })
})

describe('drill-down parameters and paging', () => {
  it('validates category, cursor and page size', () => {
    expect(parseRecordsQuery(q({ category: 'hold_dispute' }))).toEqual({ ok: true, category: 'hold_dispute', cursor: null, limit: 25 })
    expect(parseRecordsQuery(q({ category: 'clawback_open', cursor: 'clawback_ptx_1', limit: String(RECORDS_PAGE_MAX) }))).toMatchObject({ ok: true, limit: RECORDS_PAGE_MAX })
    expect(parseRecordsQuery(q({ category: 'everything' }))).toMatchObject({ ok: false, field: 'category' })
    expect(parseRecordsQuery(q({}))).toMatchObject({ ok: false, field: 'category' })
    expect(parseRecordsQuery(q({ category: 'manual_pending', cursor: '../x' }))).toMatchObject({ ok: false, field: 'cursor' })
    for (const l of ['0', '101', '2.5', 'x']) expect(parseRecordsQuery(q({ category: 'manual_pending', limit: l }))).toMatchObject({ ok: false, field: 'limit' })
    expect(holdCategoryOfRecords('hold_pending_reversal')).toBe('pending_reversal')
    expect(holdCategoryOfRecords('cancellation_open')).toBeNull()
  })
  it('pageById: id order, cursor = last id, complete without duplicates', () => {
    const items = ['d', 'a', 'c', 'b', 'e'].map(id => ({ id }))
    const seen: string[] = []
    let cursor: string | null = null, pages = 0
    do { const r = pageById(items, cursor, 2); seen.push(...r.page.map(x => x.id)); cursor = r.nextCursor; pages++ } while (cursor)
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']); expect(pages).toBe(3)
    expect(pageById(items, 'e', 2)).toEqual({ page: [], nextCursor: null })
  })
})

describe('composite index coverage (STATIC — the emulator does not enforce composite indexes)', () => {
  const declared = (JSON.parse(src('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order?: string }> }> }).indexes
  const has = (g: string, f: string[]) => declared.some(i => i.collectionGroup === g && i.queryScope === 'COLLECTION' && JSON.stringify(i.fields.map(x => x.fieldPath)) === JSON.stringify(f) && i.fields.every(x => x.order === 'ASCENDING'))
  const server = src('lib/finance/holdsLiabilities.ts')
  it('every new sum (equality or `in` on status + Σ field, and its completeness order) has its declared index', () => {
    const shapes: Array<[string, string[], string]> = [
      ['registrationCancellationLiabilities', ['status', 'outstandingRefundPaise'], "'outstandingRefundPaise')"],
      ['registrationCancellationLiabilities', ['status', 'refundedPaise'], "'refundedPaise')"],
      ['walletClawbacks', ['status', 'outstandingAmountPaise'], "'outstandingAmountPaise')"],
      ['walletClawbacks', ['status', 'recoveredAmountPaise'], "'recoveredAmountPaise')"],
      ['walletClawbacks', ['status', 'offPlatformRecoveredAmountPaise'], "'offPlatformRecoveredAmountPaise', { optionalField: true })"],
      ['organizerRefundRequests', ['status', 'requestedPaise'], "where('status', '==', 'failed'), 'requestedPaise')"],
    ]
    for (const [g, f, text] of shapes) {
      expect(has(g, f), `${g} ${f.join(',')}`).toBe(true)
      expect(server, text).toContain(text)
    }
  })
  it('the reused P2.1B reads keep their declared indexes (held aggregate, failed refunds, manual / gateway-pending refunds)', () => {
    for (const f of ['netSettlementPaise', 'manualRefund.reversedNetPaise', 'gatewayPartialRefund.reversedNetPaise']) expect(has('platformTransactions', ['status', 'releaseStatus', f])).toBe(true)
    expect(has('failedRefunds', ['status', 'kind', 'amountPaise'])).toBe(true)
    expect(has('manualRegistrationRefunds', ['status', 'amountPaise'])).toBe(true)
    expect(has('registrationRefunds', ['status', 'origin', 'metadata.gatewayStatus', 'amountPaise'])).toBe(true)
  })
  it('the remaining queries are equality-only (or document-id ordered) — served without a composite index', () => {
    expect(server).toContain(".where('releaseStatus', '==', 'held').where('status', '==', 'completed')\n    .select(...HELD_ROW_FIELDS)")
    expect(server).toContain(".where('releaseStatus', '==', 'released').where('releaseHold.alreadyReleased', '==', true)")
    expect(server).toContain('src.query().orderBy(FieldPath.documentId())')
    expect(server).not.toMatch(/orderBy\('(createdAt|updatedAt|amountPaise|outstandingAmountPaise)'/)
  })
})

describe('read-only, Super Admin only, reuse (SOURCE TEXT — not a runtime test)', () => {
  const files = ['lib/finance/holdsLiabilities.ts', 'lib/finance/holdsLiabilitiesRules.ts', 'lib/finance/holdsLiabilitiesDefs.ts',
    'app/api/admin/finance/holds-liabilities/route.ts', 'app/api/admin/finance/holds-liabilities/records/route.ts']
  const firestoreWrite = /\.doc\([^)]*\)\s*\.(set|update|delete|create)\(|\.collection\([^)]*\)\s*\.add\(|\b(tx|t|txn|batch|ref|docRef)\.(set|update|delete|create)\(|runTransaction|\.batch\(\)|bulkWriter|FieldValue/
  it('no Firestore write anywhere; no money-moving module imported', () => {
    for (const f of files) {
      expect(src(f), f).not.toMatch(firestoreWrite)
      expect(src(f), f).not.toMatch(/releaseFunds|markPaid|confirmedTransfer'|refundHoldReview|cancellationLiabilityReview|refundOperationStore|clawbackService|manualRefunds'|gatewayPartialReversal|lib\/payments\/razorpay|createRefund/)
    }
  })
  it('routes are GET-only, Super Admin gated, no-store', () => {
    for (const f of files.filter(x => x.startsWith('app/'))) {
      const s = src(f)
      expect(s).toContain('requireSuperAdmin(req)'); expect(s).toMatch(/export async function GET\(/)
      expect(s).not.toMatch(/export (async )?function (POST|PUT|PATCH|DELETE)/); expect(s).toContain("'Cache-Control': 'no-store'")
    }
  })
  it('reuses the existing calculations (release-job amount, P2.1B held aggregate / dispute read / refund lines, debt totals)', () => {
    const s = src('lib/finance/holdsLiabilities.ts'), r = src('lib/finance/holdsLiabilitiesRules.ts')
    for (const name of ['ledgerPart(', 'readDisputeOnlyHeld()', 'readRefundExceptionLines()', 'readDebtTotals()', 'releasableAmountPaise(']) expect(s).toContain(name)
    expect(r).toContain('releasableAmountPaise(r.data)'); expect(r).toContain('holdKindsOf(row)')
    expect(src('lib/finance/operationsOverview.ts')).toContain('const refundLinesP = readRefundExceptionLines()')
  })
  it('the page offers no action, adds no categories into a total, and keeps holds apart from liabilities', () => {
    const ui = src('app/(admin)/admin/finance/holds-liabilities/PageClient.tsx')
    expect(ui).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'|release-funds|\/api\/admin\/settlements\/|\/api\/admin\/clawbacks\//)
    expect(ui).not.toMatch(/\.reduce\(/)
    expect(ui).toContain('<strong className="font-semibold text-foreground">not liabilities</strong>')
    expect(ui).toContain('there is no grand total')
    // the browser imports only dependency-free definitions (the rules module uses node:crypto / the Admin SDK chain)
    expect(ui).not.toContain("from '@/lib/finance/holdsLiabilitiesRules'")
    expect(src('lib/finance/holdsLiabilitiesDefs.ts').match(/^import .*$/gm)).toEqual(["import type { HoldKind } from '@/lib/settlements/settlementQueueLabels'"])
  })
  it('navigation has the Holds & Liabilities entry under Finance', () => {
    const nav = src('config/navigation.ts')
    expect(nav).toContain("ADMIN_HOLDS_LIABILITIES:     '/admin/finance/holds-liabilities'")
    expect(nav).toContain("{ label: 'Holds & Liabilities', href: ROUTES.ADMIN_HOLDS_LIABILITIES")
  })
})

describe('deductions are marked "Not owed" (P2.1D QA)', () => {
  it('exactly the refunded-so-far and recovered-so-far lines are deductions, and the page labels them Not owed', () => {
    expect(LIABILITIES.filter(d => d.deduction).map(d => d.key)).toEqual(['cancellationPartialRefunded', 'clawbackRecovered'])
    expect(src('app/(admin)/admin/finance/holds-liabilities/PageClient.tsx')).toContain('{d.deduction ? <StatusPill tone="success">Not owed</StatusPill>')
  })
})

describe('double-counting review (P2.1D review) — every overlap is declared on BOTH lines', () => {
  const REQUEST_KEYS = ['refundRequested', 'refundApproved', 'refundProcessing']
  const covers = (list: string[], key: string) => list.includes(key) || (REQUEST_KEYS.includes(key) && list.includes('refundRequests.*'))
  it('overlaps are symmetric (a line that can describe the same obligation as another names it, and vice versa)', () => {
    const keys = new Set(LIABILITIES.map(d => d.key))
    const asym: string[] = []
    for (const a of LIABILITIES) for (const o of a.overlaps) {
      if (!keys.has(o)) continue
      if (!covers(LIABILITIES.find(d => d.key === o)!.overlaps, a.key)) asym.push(`${o} does not name ${a.key}`)
    }
    expect(asym).toEqual([])
  })
  it('potential exposure is never a liability: its own group, "potential" stage, the exact dispute label', () => {
    const pot = LIABILITIES.filter(d => d.group === 'potential_exposure').map(d => d.key)
    expect(pot).toEqual(['cancellationExposure', 'disputesProtected', 'disputesInReview'])
    expect(LIABILITIES.find(d => d.key === 'disputesProtected')).toMatchObject({ label: 'Dispute exposure (potential)', stage: 'potential' })
    expect(LIABILITY_GROUPS.potential_exposure).toBe('Potential exposure — not currently owed')
    const ui = src('app/(admin)/admin/finance/holds-liabilities/PageClient.tsx')
    expect(ui).toContain('<strong className="font-semibold">not owed now</strong> and not part of the liabilities above')
    expect(src('app/(admin)/admin/finance/operations/PageClient.tsx')).toContain('<MetricLine label="Dispute exposure (potential)"')
  })
})

describe('P2.1B held / pending aggregate = the release job per row (P2.1D review)', () => {
  // the release job's own expression (releaseFunds.ts), inline here on purpose: the identity is checked against it
  const job = (r: Record<string, unknown>) => {
    const net = r.netSettlementPaise as number
    const m = (r.manualRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise
    const manual = typeof m === 'number' && Number.isFinite(m) ? Math.max(0, m) : 0
    const p = (r.gatewayPartialRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise
    const partial = typeof p === 'number' && Number.isSafeInteger(p) && p > 0 ? p : 0
    return Math.max(0, Math.max(0, net - manual) - partial)
  }
  const agg = (r: Record<string, unknown>) => {
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    return n(r.netSettlementPaise) - n((r.manualRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise) - n((r.gatewayPartialRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise)
  }
  it('regression: reversals exceeding a row\'s net — the plain difference goes negative, the job releases 0', async () => {
    const { releaseClampCorrectionPaise } = await import('@/lib/settlements/releaseAmount')
    const row = { netSettlementPaise: 7_000, gatewayPartialRefund: { reversedNetPaise: 7_500 } }
    expect(agg(row)).toBe(-500)
    expect(job(row)).toBe(0)
    expect(releasableAmountPaise(row)).toBe(0)
    expect(releaseClampCorrectionPaise(row)).toBe(500)
    expect(agg(row) + releaseClampCorrectionPaise(row)).toBe(job(row))
  })
  it('multi-row: Σ field aggregate + Σ correction = Σ release job, row by row and in total; normal rows need no correction', async () => {
    const { releaseClampCorrectionPaise } = await import('@/lib/settlements/releaseAmount')
    const rows: Array<Record<string, unknown>> = [
      { netSettlementPaise: 10_000 },                                                              // ordinary
      { netSettlementPaise: 10_000, manualRefund: { reversedNetPaise: 2_000 } },                   // within the net
      { netSettlementPaise: 3_000, manualRefund: { reversedNetPaise: 5_000 } },                    // manual beyond the net
      { netSettlementPaise: 4_000, manualRefund: { reversedNetPaise: 1_000 }, gatewayPartialRefund: { reversedNetPaise: 3_500 } }, // both, beyond
      { netSettlementPaise: 7_000, gatewayPartialRefund: { reversedNetPaise: 7_500 } },            // partial beyond
      { netSettlementPaise: -200 },                                                                // negative net
      { netSettlementPaise: 5_000, manualRefund: { reversedNetPaise: -300 } },                     // corrupt negative reversal (job: 0)
      { netSettlementPaise: 5_000, gatewayPartialRefund: { reversedNetPaise: 10.5 } },             // non-integer partial (job: 0)
      { netSettlementPaise: 0 },
    ]
    for (const r of rows) expect(agg(r) + releaseClampCorrectionPaise(r), JSON.stringify(r)).toBe(job(r))
    const aggregate = rows.reduce((t, r) => t + agg(r), 0), release = rows.reduce((t, r) => t + job(r), 0)
    const correction = rows.reduce((t, r) => t + releaseClampCorrectionPaise(r), 0)
    expect(aggregate).not.toBe(release)                       // the old P2.1B figure
    expect(aggregate + correction).toBe(release)              // the corrected one
    for (const r of rows.slice(0, 2)) expect(releaseClampCorrectionPaise(r)).toBe(0)
  })
  it('the candidate filters find every row whose correction can be non-zero (and use only declared-index fields)', async () => {
    const { CLAMP_CANDIDATE_FILTERS } = await import('@/lib/settlements/releaseAggregate')
    expect(CLAMP_CANDIDATE_FILTERS).toEqual([
      ['manualRefund.reversedNetPaise', '>', 0], ['manualRefund.reversedNetPaise', '<', 0],
      ['gatewayPartialRefund.reversedNetPaise', '>', 0], ['gatewayPartialRefund.reversedNetPaise', '<', 0], ['netSettlementPaise', '<', 0],
    ])
    const declared = (JSON.parse(src('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string }> }> }).indexes
    for (const [f] of CLAMP_CANDIDATE_FILTERS) expect(declared.some(i => i.collectionGroup === 'platformTransactions' && JSON.stringify(i.fields.map(x => x.fieldPath)) === JSON.stringify(['status', 'releaseStatus', f])), f).toBe(true)
    const ov = src('lib/finance/operationsOverview.ts')
    expect(ov).toContain("{ label: 'per-row release clamp (rows whose reversals exceed their net)', value: clamp ? clamp.correctionPaise : null }")
    expect(ov).toContain('ub.net - ub.manual - ub.partial + clamp.correctionPaise')
    expect(src('lib/settlements/releaseFunds.ts')).not.toContain('releaseClampCorrectionPaise')      // the job is unchanged
  })
})

describe('cancellation liability evidence (P2.1D review) — authoritative refunds only, each refund once', () => {
  it('the same refund named by the intent, a processed record and a repeated delivery counts ONCE; pending / failed / requested never count', async () => {
    const { refundEvidenceFor } = await import('@/lib/settlements/cancellationLiabilityReview')
    const ev = refundEvidenceFor({
      paymentId: 'pay',
      intent: { gatewayRefundsPaise: { rf1: 2_000, rfFail: 1_000 } },                  // counted on the intent when processed
      refundRecords: [
        { id: 'rf1', status: 'processed', amountPaise: 2_000, gatewayPaymentId: 'pay' },   // same refund as the intent's rf1
        { id: 'rf1', status: 'processed', amountPaise: 2_000, gatewayPaymentId: 'pay' },   // a duplicate delivery
        { id: 'rfFail', status: 'failed', amountPaise: 1_000, gatewayPaymentId: 'pay' },   // failed: uncounted even though on the intent
        { id: 'rfPend', status: 'linked', amountPaise: 3_000, gatewayPaymentId: 'pay' },   // accepted, not confirmed
      ],
      manualRefunds: [
        { id: 'm1', status: 'completed', amountPaise: 500 }, { id: 'm1', status: 'completed', amountPaise: 500 },
        { id: 'm2', status: 'pending', amountPaise: 9_000 }, { id: 'm3', status: 'cancelled', amountPaise: 9_000 },
      ],
    })
    expect(ev.refundedPaise).toBe(2_500)
    expect(Object.keys(ev.refunds).sort()).toEqual(['m1', 'rf1'])
    // the reconciler writes ABSOLUTE values from this evidence (outstanding = charge − refunded), so re-running it on the
    // same evidence cannot reduce the outstanding amount twice
    const charge = 5_000
    expect(charge - ev.refundedPaise).toBe(2_500)
    expect(charge - refundEvidenceFor({ paymentId: 'pay', intent: { gatewayRefundsPaise: { rf1: 2_000 } }, refundRecords: [], manualRefunds: [{ id: 'm1', status: 'completed', amountPaise: 500 }] }).refundedPaise).toBe(2_500)
  })
})

describe('completeness counts only NUMERIC amounts (P2.1D review)', () => {
  it('every Σ completeness check that can use it is a numeric range (orderBy includes null, which sum() skips)', () => {
    const ov = src('lib/finance/operationsOverview.ts')
    expect(ov).toContain("const numericOnly = (q: Query, field: string): Query => q.where(field, '>=', -Number.MAX_VALUE)")
    for (const use of ['numericOnly(base!, R_FIELDS.net)', 'numericOnly(base!, field)', "numericOnly(q!, 'amountPaise')", "numericOnly(q, 'requestedPaise')", "numericOnly(base!, 'amountPaise')"]) expect(ov, use).toContain(use)
    // the date-ranged movement checks too (a SECOND range field — served by the declared (releasedAt, amountPaise) and
    // (status, paidAt, amountPaise) indexes): no completeness check is orderBy-based any more
    expect(ov).not.toContain(".orderBy('releasedAt').orderBy('amountPaise')")
    expect(ov).not.toContain(".orderBy('paidAt').orderBy('amountPaise')")
    expect(ov.split("numericOnly(base!, 'amountPaise')").length - 1).toBe(2)
  })
  it('P2.1C totals and paging are type-bound: Σ net completeness counts numbers; each order pages only values of its type', () => {
    const q = src('lib/settlements/settlementQueue.ts')
    expect(q).toContain("const numericNet = (q: Query): Query => q.where('netSettlementPaise', '>=', -Number.MAX_VALUE)")
    expect(q).toContain('count(build(() => numericNet(base!)))')
    expect(q).toContain("indexedCount: numeric")
    expect(q).toContain("let q = listable(baseQuery(p), p).orderBy(p.sortField, 'desc').orderBy(FieldPath.documentId(), 'desc')")
    expect(q).toContain("if (p.sortField === 'paidAt' && p.rangeField !== 'paidAt') return q.where('paidAt', '>=', EARLIEST)")
    expect(q).not.toContain(".orderBy('netSettlementPaise')))")
    expect(q).not.toContain(".orderBy('paidAt').orderBy('netSettlementPaise')")
  })
})
