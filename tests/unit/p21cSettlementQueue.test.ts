// P2.1C — Settlement Queue: the PURE rules (filters, rupees → paise, India-time ranges, cursor, statuses, hold kinds,
// amounts, ordering), the STATIC composite-index coverage (the emulator does not enforce composite indexes, so a query
// shape without a declared index would only fail in production), and SOURCE-TEXT read-only pins.
// Behaviour on real Firestore: tests/emulator/p21cSettlementQueue.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'

// releaseAmount → manualRefundRules → confirmedTransfer imports the Admin SDK module (an existing chain); nothing here reads it
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
import { join } from 'path'
import {
  rupeesToPaise, parseQueueQuery, encodeCursor, decodeCursor, filterHash, deriveQueueStatus, holdKindsOf, queueAmounts,
  compareForQueue, isAfterCursor, cursorValueOf, queueQueryShapes, allQueueIndexes, rowMatchesPlan,
  QUEUE_PAGE_MAX, QUEUE_DISPUTE_CAP, RELEASE_STATES, type QueuePlan,
} from '@/lib/settlements/settlementQueueRules'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'
import {
  RELEASE_STATE_FILTER_LABEL, RELEASE_STATE_FILTER_HINT, RELEASE_STATE_OPTIONS, RELEASE_STATE_PARAM, STATUS_LABEL, releaseStateParamValue,
} from '@/lib/settlements/settlementQueueLabels'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const q = (o: Record<string, string>) => (k: string) => (k in o ? o[k] : null)
const NOW = Date.UTC(2026, 10, 5, 12, 0)          // 2026-11-05 17:30 IST
const ts = (ms: number) => ({ seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1_000_000, toMillis: () => ms })
const plan = (o: Record<string, string> = {}) => { const r = parseQueueQuery(q(o), NOW); if (!r.ok) throw new Error(r.error); return r.plan }
const err = (o: Record<string, string>) => { const r = parseQueueQuery(q(o), NOW); if (r.ok) throw new Error('expected a validation error'); return r }

describe('rupees → integer paise (no floating point)', () => {
  it('converts whole rupees and up to two decimals exactly', () => {
    expect(rupeesToPaise('1250')).toBe(125_000)
    expect(rupeesToPaise('1250.5')).toBe(125_050)
    expect(rupeesToPaise('1250.05')).toBe(125_005)
    expect(rupeesToPaise('0.1')).toBe(10)
    expect(rupeesToPaise('0.29')).toBe(29)                      // 0.29 * 100 = 28.999… in floating point
    expect(rupeesToPaise(' 7 ')).toBe(700)
  })
  it('refuses anything that is not a plain non-negative amount', () => {
    for (const bad of ['', '-1', '1.234', 'abc', '1e3', '1,000', '₹5', '.5', '12345678901']) expect(rupeesToPaise(bad)).toBeNull()
  })
})

describe('filter parsing and validation (server-side)', () => {
  it('defaults: every status, all time, date order, 25 rows', () => {
    const p = plan()
    expect(p).toMatchObject({ releaseStates: ['pending', 'held', 'released'], mode: 'ledger', sortField: 'paidAt', rangeField: null, pageSize: 25, organizerUid: null, eventId: null, cursor: null })
  })
  it('status ∩ held ∩ released → the effective releaseStatus set', () => {
    expect(plan({ releaseState: 'held,released' }).releaseStates).toEqual(['held', 'released'])
    expect(plan({ held: 'held' }).releaseStates).toEqual(['held'])
    expect(plan({ held: 'not_held' }).releaseStates).toEqual(['pending', 'released'])
    expect(plan({ released: 'not_released' }).releaseStates).toEqual(['pending', 'held'])
    expect(plan({ held: 'not_held', released: 'not_released' }).releaseStates).toEqual(['pending'])
    expect(plan({ dispute: 'only' }).mode).toBe('dispute')
  })
  it('contradictory and unknown values are refused with a named field', () => {
    expect(err({ held: 'held', released: 'released' })).toMatchObject({ field: 'releaseState' })
    expect(err({ releaseState: 'pending', held: 'held' })).toMatchObject({ field: 'releaseState' })
    expect(err({ releaseState: 'pending,paid' })).toMatchObject({ field: 'releaseState' })
    expect(err({ held: 'maybe' }).field).toBe('held')
    expect(err({ released: 'yes' }).field).toBe('released')
    expect(err({ dispute: 'all' }).field).toBe('dispute')
    expect(err({ organizer: 'a/b' }).field).toBe('organizer')
    expect(err({ event: '../x' }).field).toBe('event')
    for (const l of ['0', String(QUEUE_PAGE_MAX + 1), '2.5', 'x']) expect(err({ limit: l }).field).toBe('limit')
    expect(plan({ limit: String(QUEUE_PAGE_MAX) }).pageSize).toBe(QUEUE_PAGE_MAX)
  })
  it('India-time date range: half-open IST days; reversed / future / invalid refused', () => {
    const p = plan({ range: 'custom', from: '2026-10-15', to: '2026-10-15' })
    expect(p.range).toMatchObject({ fromMs: Date.UTC(2026, 9, 14, 18, 30), toMs: Date.UTC(2026, 9, 15, 18, 30) })
    expect(p).toMatchObject({ rangeField: 'paidAt', sortField: 'paidAt' })
    expect(plan({ range: 'today' }).range).toMatchObject({ fromDay: '2026-11-05', toDay: '2026-11-05' })
    expect(err({ range: 'custom', from: '2026-10-16', to: '2026-10-15' }).field).toBe('range')
    expect(err({ range: 'custom', from: '2026-11-01', to: '2026-11-30' }).field).toBe('range')
    expect(err({ range: 'weekly' }).field).toBe('range')
  })
  it('amount range: paise, min ≤ max, and it orders by organizer net', () => {
    expect(plan({ min: '50', max: '120.50' })).toMatchObject({ minPaise: 5_000, maxPaise: 12_050, rangeField: 'netSettlementPaise', sortField: 'netSettlementPaise' })
    expect(plan({ min: '50' })).toMatchObject({ minPaise: 5_000, maxPaise: null })
    expect(err({ min: '100', max: '50' }).field).toBe('min')
    expect(err({ min: '1.234' }).field).toBe('min')
    expect(err({ max: '-5' }).field).toBe('max')
  })
  it('a date range together with an amount range is refused with a clear message; orders must match the range', () => {
    const e = err({ range: '7d', min: '10' })
    expect(e.field).toBe('range')
    expect(e.error).toMatch(/either a date range or an amount range/)
    expect(err({ range: '7d', sort: 'amount' }).error).toMatch(/Amount order is not available with a date range/)
    expect(err({ min: '10', sort: 'date' }).error).toMatch(/Date order is not available with an amount range/)
    expect(plan({ sort: 'amount' })).toMatchObject({ sortField: 'netSettlementPaise', rangeField: null })
  })
})

describe('cursor — opaque, bound to the filters, full timestamp precision', () => {
  it('round-trips (timestamp and paise values)', () => {
    const p = plan()
    const raw = encodeCursor(p.hash, { v: { s: 1_790_000_000, n: 123_456_789 }, id: 'ptx_a' })
    expect(plan({ cursor: raw }).cursor).toEqual({ v: { s: 1_790_000_000, n: 123_456_789 }, id: 'ptx_a' })
    const pa = plan({ sort: 'amount' })
    expect(plan({ sort: 'amount', cursor: encodeCursor(pa.hash, { v: 9_000, id: 'ptx_b' }) }).cursor).toEqual({ v: 9_000, id: 'ptx_b' })
  })
  it('a cursor minted for other filters, a malformed one, or a value of the wrong kind is refused', () => {
    const other = plan({ organizer: 'orgA' })
    const raw = encodeCursor(other.hash, { v: { s: 1, n: 0 }, id: 'ptx_a' })
    expect(err({ cursor: raw }).error).toMatch(/different filters/)
    expect(err({ cursor: 'not-base64-json' }).field).toBe('cursor')
    expect(err({ cursor: encodeCursor(plan().hash, { v: 5, id: 'x' }) }).field).toBe('cursor')        // paise value on a date order
    expect(decodeCursor(encodeCursor('h', { v: { s: 1, n: 0 }, id: '' }), 'h').ok).toBe(false)
  })
  it('the hash covers what selects or orders rows, and only that', () => {
    const a = plan(), b = plan({ limit: '50' })
    expect(a.hash).toBe(b.hash)                                 // page size does not change the set
    expect(plan({ held: 'not_held', released: 'not_released' }).hash).toBe(plan({ releaseState: 'pending' }).hash)   // same effective set
    expect(plan({ organizer: 'x' }).hash).not.toBe(a.hash)
    expect(plan({ sort: 'amount' }).hash).not.toBe(a.hash)
    expect(filterHash(a)).toBe(a.hash)
  })
})

describe('row status and hold kinds', () => {
  const cutoff = NOW - 48 * 3_600_000
  const row = (o: Record<string, unknown>) => ({ status: 'completed', releaseStatus: 'pending', paidAt: ts(NOW - 3_600_000), ...o })
  it('every settlement status', () => {
    expect(deriveQueueStatus(row({}), cutoff)).toBe('pending')
    expect(deriveQueueStatus(row({ paidAt: ts(cutoff) }), cutoff)).toBe('past_hold_period')
    expect(deriveQueueStatus(row({ paidAt: ts(cutoff - 1) }), null)).toBe('pending')          // hold unknown: never guessed
    expect(deriveQueueStatus(row({ disputeHolds: { d1: {} } }), cutoff)).toBe('dispute_hold')
    expect(deriveQueueStatus(row({ releaseStatus: 'held' }), cutoff)).toBe('held')
    expect(deriveQueueStatus(row({ releaseStatus: 'released' }), cutoff)).toBe('released')
    expect(deriveQueueStatus(row({ status: 'refunded', releaseStatus: 'released' }), cutoff)).toBe('refunded')
    expect(deriveQueueStatus(row({ status: 'disputed' }), cutoff)).toBe('dispute_lost')
    expect(deriveQueueStatus(row({ status: 'pending' }), cutoff)).toBe('unknown')
    expect(deriveQueueStatus(row({ releaseStatus: 'paused' }), cutoff)).toBe('unknown')
  })
  it('every hold kind, several at once, and an unexplained hold', () => {
    expect(holdKindsOf({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } })).toEqual(['refund_review'])
    expect(holdKindsOf({ releaseStatus: 'held', releaseHold: { reason: 'refund_reversal_pending' } })).toEqual(['refund_reversal_pending'])
    expect(holdKindsOf({ releaseStatus: 'held', manualRefundHold: { refundId: 'm' } })).toEqual(['manual_refund'])
    expect(holdKindsOf({ releaseStatus: 'held', approvalHold: { reason: 'x' } })).toEqual(['approval'])
    expect(holdKindsOf({ releaseStatus: 'held', integrityHold: { reason: 'x' } })).toEqual(['integrity'])
    expect(holdKindsOf({ releaseStatus: 'held', cancellationHold: { liabilityId: 'r' } })).toEqual(['cancellation'])
    expect(holdKindsOf({ releaseStatus: 'pending', disputeHolds: { d: {} } })).toEqual(['dispute'])
    expect(holdKindsOf({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' }, cancellationHold: {}, disputeHolds: { d: {} } })).toEqual(['refund_review', 'cancellation', 'dispute'])
    expect(holdKindsOf({ releaseStatus: 'held' })).toEqual(['unclassified'])
    expect(holdKindsOf({ releaseStatus: 'held', disputeHolds: { d: {} } })).toEqual(['dispute', 'unclassified'])
    expect(holdKindsOf({ releaseStatus: 'held', releaseHold: { reason: 'other' } })).toEqual(['unclassified'])
  })
})

describe('row amounts — integer paise, the release job amount, missing ≠ 0', () => {
  const base = { grossAmountPaise: 10_000, platformFeeBasePaise: 500, platformFeeGstPaise: 90, platformFeeTotalPaise: 590, gatewayFeeEstimatePaise: 236, netSettlementPaise: 9_174 }
  it('a plain pending row: estimate labelled, nothing deducted, remaining = releasable', () => {
    const a = queueAmounts(base, 'pending')
    expect(a).toMatchObject({ grossPaise: 10_000, platformFeePaise: 590, gatewayFeePaise: 236, gatewayFeeBasis: 'estimated', refundDeductionsPaise: 0, netPaise: 9_174, releasablePaise: 9_174, heldPaise: 0, remaining: { kind: 'paise', paise: 9_174 }, issues: [] })
  })
  it('the actual gateway charge wins when recorded', () => {
    expect(queueAmounts({ ...base, gatewayFeeActualPaise: 250, gatewayTaxPaise: 38 }, 'pending')).toMatchObject({ gatewayFeePaise: 250, gatewayFeeBasis: 'actual' })
  })
  it('manual + partial reversals are deducted exactly as the release job does; held and remaining follow the status', () => {
    const row = { ...base, manualRefund: { reversedNetPaise: 2_000 }, gatewayPartialRefund: { reversedNetPaise: 3_600 } }
    const h = queueAmounts(row, 'held')
    expect(h).toMatchObject({ refundDeductionsPaise: 5_600, releasablePaise: 3_574, heldPaise: 3_574, remaining: { kind: 'paise', paise: 3_574 } })
    expect(h.releasablePaise).toBe(releasableAmountPaise(row))
    expect(queueAmounts(row, 'dispute_hold').heldPaise).toBe(3_574)
    expect(queueAmounts(row, 'released')).toMatchObject({ heldPaise: 0, remaining: { kind: 'organizer_level' } })
    expect(queueAmounts(row, 'refunded')).toMatchObject({ heldPaise: 0, remaining: { kind: 'not_payable' } })
    expect(queueAmounts({ ...base, manualRefund: { reversedNetPaise: 99_999 } }, 'pending').releasablePaise).toBe(0)   // never negative
  })
  it('a missing or non-integer amount is null with a named issue — never 0', () => {
    const a = queueAmounts({ ...base, netSettlementPaise: undefined }, 'pending')
    expect(a).toMatchObject({ netPaise: null, releasablePaise: null, remaining: { kind: 'paise', paise: null } })
    expect(a.issues.join(' ')).toMatch(/Organizer net is missing/)
    expect(queueAmounts({ ...base, grossAmountPaise: 10.5 }, 'pending').grossPaise).toBeNull()
    const r = queueAmounts({ ...base, manualRefund: { reversedNetPaise: 'x' } }, 'pending')
    expect(r).toMatchObject({ refundDeductionsPaise: null, releasablePaise: null })
    expect(queueAmounts({ grossAmountPaise: 100, netSettlementPaise: 90 }, 'pending')).toMatchObject({ platformFeePaise: null, gatewayFeePaise: null, gatewayFeeBasis: null })
  })
})

describe('in-memory order (dispute set) matches Firestore: value desc, then document id desc', () => {
  it('ties broken by id; full nanosecond precision; rows after the cursor', () => {
    const t = (s: number, n: number) => ({ seconds: s, nanoseconds: n })
    const rows = [
      { id: 'ptx_b', data: { paidAt: t(100, 5) } }, { id: 'ptx_a', data: { paidAt: t(100, 5) } },
      { id: 'ptx_c', data: { paidAt: t(100, 6) } }, { id: 'ptx_d', data: { paidAt: t(99, 999_999_999) } },
    ]
    expect([...rows].sort(compareForQueue('paidAt')).map(r => r.id)).toEqual(['ptx_c', 'ptx_b', 'ptx_a', 'ptx_d'])
    const cur = { v: cursorValueOf('paidAt', rows[0].data)!, id: 'ptx_b' }
    expect(rows.filter(r => isAfterCursor('paidAt', cur, r)).map(r => r.id).sort()).toEqual(['ptx_a', 'ptx_d'])
    const nets = [{ id: 'x', data: { netSettlementPaise: 5 } }, { id: 'y', data: { netSettlementPaise: 5 } }, { id: 'z', data: { netSettlementPaise: 9 } }]
    expect([...nets].sort(compareForQueue('netSettlementPaise')).map(r => r.id)).toEqual(['z', 'y', 'x'])
    expect(nets.filter(r => isAfterCursor('netSettlementPaise', { v: 5, id: 'y' }, r)).map(r => r.id)).toEqual(['x'])
  })
  it('rowMatchesPlan applies every filter to a read row', () => {
    const p: QueuePlan = plan({ organizer: 'o1', range: 'custom', from: '2026-10-15', to: '2026-10-15', releaseState: 'pending,held' })
    const inDay = ts(Date.UTC(2026, 9, 15, 18, 29, 59, 999)), nextDay = ts(Date.UTC(2026, 9, 15, 18, 30))
    expect(rowMatchesPlan({ organizerUid: 'o1', releaseStatus: 'pending', paidAt: inDay }, p)).toBe(true)
    expect(rowMatchesPlan({ organizerUid: 'o1', releaseStatus: 'pending', paidAt: nextDay }, p)).toBe(false)
    expect(rowMatchesPlan({ organizerUid: 'o2', releaseStatus: 'pending', paidAt: inDay }, p)).toBe(false)
    expect(rowMatchesPlan({ organizerUid: 'o1', releaseStatus: 'released', paidAt: inDay }, p)).toBe(false)
    const a = plan({ min: '50', max: '60' })
    expect(rowMatchesPlan({ releaseStatus: 'pending', netSettlementPaise: 5_000 }, a)).toBe(true)
    expect(rowMatchesPlan({ releaseStatus: 'pending', netSettlementPaise: 6_001 }, a)).toBe(false)
    expect(rowMatchesPlan({ releaseStatus: 'pending' }, a)).toBe(false)
  })
})

describe('composite index coverage (STATIC — the emulator does not enforce composite indexes)', () => {
  const declared = (JSON.parse(src('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order?: string }> }> }).indexes
  const has = (group: string, fields: Array<[string, string]>) =>
    declared.some(i => i.collectionGroup === group && i.queryScope === 'COLLECTION' && JSON.stringify(i.fields.map(f => [f.fieldPath, f.order])) === JSON.stringify(fields))
  it('every query shape of every filter combination maps to a declared platformTransactions index', () => {
    const combos: Array<Record<string, string>> = []
    for (const organizer of [null, 'o']) for (const event of [null, 'e']) for (const extra of [{}, { sort: 'amount' }, { range: '7d' }, { min: '1' }, { max: '9' }, { min: '1', max: '9' }, { releaseState: 'held' }]) {
      combos.push({ ...(organizer ? { organizer } : {}), ...(event ? { event } : {}), ...extra })
    }
    let shapes = 0
    for (const c of combos) {
      for (const s of queueQueryShapes(plan(c))) {
        shapes++
        expect(has('platformTransactions', s.fields), `${JSON.stringify(c)} · ${s.purpose} · ${JSON.stringify(s.fields)}`).toBe(true)
      }
    }
    expect(shapes).toBeGreaterThan(combos.length)
    expect(allQueueIndexes()).toHaveLength(16)
    for (const f of allQueueIndexes()) expect(has('platformTransactions', f)).toBe(true)
  })
  it('the detail drawer\'s ordered / multi-field queries have their declared indexes', () => {
    expect(has('adminAuditLogs', [['entityId', 'ASCENDING'], ['createdAt', 'DESCENDING']])).toBe(true)          // entityId in […] newest first
    expect(has('settlementRequests', [['organizerUid', 'ASCENDING'], ['requestedAt', 'DESCENDING']])).toBe(true)  // payout context
    // the rest are single-field equality reads (automatic indexes): parentTransactionId, ptxId, transactionId, registrationId, paymentId, donationId
    const detail = src('lib/settlements/settlementDetail.ts')
    for (const f of ["where('parentTransactionId', '=='", "where('ptxId', '=='", "where('transactionId', '=='", "where('registrationId', '=='", "where('paymentId', '=='", "where('donationId', '=='"]) expect(detail).toContain(f)
  })
})

describe('read-only and Super Admin only (SOURCE TEXT — not a runtime test)', () => {
  const files = [
    'lib/settlements/settlementQueue.ts', 'lib/settlements/settlementDetail.ts', 'lib/settlements/settlementQueueRules.ts',
    'app/api/admin/finance/settlement-queue/route.ts', 'app/api/admin/finance/settlement-queue/[ptxId]/route.ts', 'app/api/admin/finance/settlement-queue/events/route.ts',
  ]
  it('no Firestore write, transaction or batch anywhere in the queue (Map / Set / hash methods are not writes)', () => {
    const firestoreWrite = /\.doc\([^)]*\)\s*\.(set|update|delete|create)\(|\.collection\([^)]*\)\s*\.add\(|\b(tx|t|txn|batch|ref|docRef|snap\.ref|s\.ref|d\.ref)\.(set|update|delete|create)\(|runTransaction|\.batch\(\)|bulkWriter|FieldValue/
    for (const f of files) expect(src(f), f).not.toMatch(firestoreWrite)
    // the pattern does catch a write (so the pin is not vacuous)
    expect("adminDb.collection('x').doc(id).update({ a: 1 })").toMatch(firestoreWrite)
    expect('await tx.set(ref, {})').toMatch(firestoreWrite)
  })
  it('no money-moving module is imported (release, payout, refund execution, hold resolution)', () => {
    for (const f of files) {
      expect(src(f), f).not.toMatch(/releaseFunds|markPaid|confirmedTransfer|refundHoldReview|cancellationLiabilityReview|refundOperationStore|manualRefunds'|gatewayPartialReversal|lib\/payments\/razorpay|createRefund/)
    }
  })
  it('every route is GET-only and gated by requireSuperAdmin', () => {
    for (const f of files.filter(x => x.startsWith('app/'))) {
      const s = src(f)
      expect(s, f).toContain('requireSuperAdmin(req)')
      expect(s, f).toMatch(/export async function GET\(/)
      expect(s, f).not.toMatch(/export (async )?function (POST|PUT|PATCH|DELETE)/)
      expect(s, f).toContain("'Cache-Control': 'no-store'")
    }
  })
  it('the page and the drawer offer no action and never sum page rows into a total', () => {
    const ui = src('app/(admin)/admin/finance/settlement-queue/PageClient.tsx') + src('components/admin/finance-operations/SettlementDetailDrawer.tsx')
    expect(ui).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'|release-funds|\/api\/admin\/settlements\//)
    expect(ui).not.toMatch(/rows\.reduce\(/)
    expect(ui).toContain('data.totals.count'); expect(ui).toContain('data.totals.net')
    expect(ui).toContain("'Organizer-level'".slice(1, -1))
  })
  it('the payout context is labelled as not linked; collection names and caps match their sources', () => {
    expect(src('lib/settlements/settlementDetail.ts')).toContain("export const PAYOUT_CONTEXT_LABEL = 'Organizer payouts — not linked to this payment.'")
    expect(src('lib/payments/gatewayRefunds.ts')).toContain("export const GATEWAY_REFUNDS = 'gatewayRefunds'")
    expect(src('lib/settlements/settlementDetail.ts')).toContain("const GATEWAY_REFUNDS = 'gatewayRefunds'")
    expect(src('lib/finance/operationsOverview.ts')).toContain(`export const DISPUTE_SCAN_CAP = ${QUEUE_DISPUTE_CAP}`)
  })
  it('the base query always selects releaseStatus in [...] (reversal child rows carry none) and keeps a document-id tie-break', () => {
    const s = src('lib/settlements/settlementQueue.ts')
    expect(s).toContain("q = q.where('releaseStatus', 'in', p.releaseStates)")
    expect(s).toContain(".orderBy(p.sortField, 'desc').orderBy(FieldPath.documentId(), 'desc')")
    expect(s).toContain('.limit(p.pageSize + 1)')
  })
  it('navigation has the Settlement Queue entry under Finance', () => {
    const nav = src('config/navigation.ts')
    expect(nav).toContain("ADMIN_SETTLEMENT_QUEUE:      '/admin/finance/settlement-queue'")
    expect(nav).toContain("{ label: 'Settlement Queue', href: ROUTES.ADMIN_SETTLEMENT_QUEUE")
  })
})

describe('"Release state" filter — label, options, parameter and request stay consistent (P2.1C review)', () => {
  it('is named Release state, and its options are exactly the stored release states', () => {
    expect(RELEASE_STATE_FILTER_LABEL).toBe('Release state')
    expect(RELEASE_STATE_PARAM).toBe('releaseState')
    expect(RELEASE_STATE_OPTIONS.map(o => o.value)).toEqual([...RELEASE_STATES])          // the server's canonical set, same order
    expect(RELEASE_STATE_OPTIONS.map(o => o.label)).toEqual(['Pending release', 'Release held', 'Released'])
  })
  it('no option is labelled as a derived status the filter cannot select', () => {
    const derivedOnly = ['past_hold_period', 'dispute_hold', 'refunded', 'dispute_lost', 'unknown'] as const
    for (const o of RELEASE_STATE_OPTIONS) for (const d of derivedOnly) expect(o.label).not.toBe(STATUS_LABEL[d])
    for (const words of ['Refund', 'dispute', 'Past hold period']) expect(RELEASE_STATE_FILTER_HINT).toMatch(new RegExp(words))
  })
  it('selection → parameter: canonical order, nothing sent for "all", never an empty value', () => {
    expect(releaseStateParamValue(['pending', 'held', 'released'])).toBeNull()
    expect(releaseStateParamValue(['released', 'pending'])).toBe('pending,released')         // click order does not matter
    expect(releaseStateParamValue(['held'])).toBe('held')
    expect(releaseStateParamValue([])).toBeNull()                                             // the page refuses to apply an empty selection
  })
  it('request round trip: the parameter the page sends selects exactly the chosen release states on the server', () => {
    const chosen: string[][] = [['pending'], ['held'], ['released'], ['pending', 'held'], ['held', 'released'], ['pending', 'released'], ['pending', 'held', 'released']]
    for (const c of chosen) {
      const v = releaseStateParamValue(c)
      const p = plan(v ? { [RELEASE_STATE_PARAM]: v } : {})
      expect(p.releaseStates, c.join(',')).toEqual(RELEASE_STATES.filter(s => c.includes(s)))
    }
  })
  it('the former "status" parameter is refused with a message naming releaseState (never silently ignored)', () => {
    const e = err({ status: 'held' })
    expect(e.field).toBe('status')
    expect(e.error).toMatch(/now "releaseState"/)
    expect(err({ releaseState: 'refunded' }).error).toMatch(/Unknown release state "refunded"/)   // a derived status is not a release state
  })
  it('the page renders the shared label / options / hint, sends the shared parameter, and still shows derived statuses in the table', () => {
    const ui = src('app/(admin)/admin/finance/settlement-queue/PageClient.tsx')
    expect(ui).not.toContain('Settlement status')
    expect(ui).toContain('{RELEASE_STATE_FILTER_LABEL}</legend>')
    expect(ui).toContain('RELEASE_STATE_OPTIONS.map(s =>')
    expect(ui).toContain('{s.label}')
    expect(ui).toContain('{RELEASE_STATE_FILTER_HINT}')
    expect(ui).toContain('const rs = releaseStateParamValue(f.releaseStates)\n  if (rs) p.set(RELEASE_STATE_PARAM, rs)')
    expect(ui).not.toMatch(/p\.set\('status'/)
    expect(ui).toContain('disabled={conflict || noReleaseState ||')
    expect(ui).toContain('<StatusPill tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</StatusPill>')   // derived status stays visible
    expect(ui).toContain('<Th>Status</Th>')
  })
})
