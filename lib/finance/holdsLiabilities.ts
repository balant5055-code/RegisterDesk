// P2.1D · Holds & Liabilities — the READ-ONLY reads. Server-only. Writes nothing (pinned by a source-text test).
//
// HOLDS (settlement amounts that exist and are restricted — never a liability):
//   all holds   — the exact ledger aggregate of held rows (P2.1B `ledgerPart('held')`): Σ net − manual − partial.
//   by category — the held completed rows read once (up to HELD_BREAKDOWN_SCAN_CAP, by document id; beyond: every
//                 category is a LOWER BOUND), each row's release-job amount (releasableAmountPaise) added to EVERY
//                 category it carries (rows with several holds are counted in each — categories are never added).
//   dispute     — held rows carrying a dispute hold (from that read) + rows still PENDING but dispute-held
//                 (P2.1B readDisputeOnlyHeld, capped at 500) — disjoint by releaseStatus.
//   released under refund review — count only: a refund review on a settlement ALREADY released restricts no
//                 unreleased money (releaseHold.alreadyReleased; the row stays released).
// LIABILITIES (obligations recorded in their own collections — each kept separate, overlaps named, no grand total):
//   F-07 cancellation liabilities by status (Σ reconciled outstandingRefundPaise), refund requests by lifecycle stage,
//   refunds in flight / pending at the gateway / manual pending, failed and unresolved refunds (P2.1B readers, reused),
//   clawback debt by status (Σ outstandingAmountPaise — already net of recoveries) and the recoveries deducted,
//   payment disputes (debtTotals, reused).
// RECORDS — a bounded drill-down per category, cursor-paged by document id; a link to a ledger row is given only when
//   the record names it (or it is the registration's own deterministic row) AND that row exists.

import type { Query } from 'firebase-admin/firestore'
import { FieldPath } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { addMetrics, failedMetric, composeCountMetric, weakestState, type Metric, type MetricState } from '@/lib/finance/metric'
import {
  ledgerPart, readDisputeOnlyHeld, readRefundExceptionLines, aggregateSumMetric, aggregateCountMetric, DISPUTE_SCAN_CAP, REFUND_COVERAGE_GAPS,
} from '@/lib/finance/operationsOverview'
import { readDebtTotals } from '@/lib/settlements/debtTotals'
import { HELD_BREAKDOWN_SCAN_CAP, isDisputeHeldRow } from '@/lib/settlements/releaseEligibilityRead'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { REFUND_REQUESTS } from '@/lib/refunds/refundRequests'
import { MANUAL_REFUNDS_COLLECTION } from '@/lib/refunds/manualRefundRules'
import { CANCELLATION_LIABILITIES } from '@/lib/registrations/cancellationLiability'
import { intOrNull } from '@/lib/settlements/settlementQueueRules'
import {
  HOLD_CATEGORIES, HOLD_KEYS, HELD_ROW_FIELDS, holdCategoriesOf, holdCategoryOfRecords, pageById, summarizeHeldRows,
  type HoldCategoryKey, type RecordsCategory,
} from '@/lib/finance/holdsLiabilitiesRules'

const LEDGER = 'platformTransactions'
const CLAWBACKS = 'walletClawbacks'
type Row = Record<string, unknown>
const now = () => new Date().toISOString()
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const rec = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {})
const iso = (v: unknown): string | null => {
  const t = v as { toMillis?: () => number } | null
  return t && typeof t.toMillis === 'function' ? new Date(t.toMillis()).toISOString() : typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString() : null
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 240)

// ─── holds ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The held, completed ledger rows (projection), first HELD_BREAKDOWN_SCAN_CAP by document id. Throws on a read error. */
async function readHeldRows(): Promise<{ rows: Array<{ id: string; data: Row }>; capped: boolean }> {
  const snap = await adminDb.collection(LEDGER).where('releaseStatus', '==', 'held').where('status', '==', 'completed')
    .select(...HELD_ROW_FIELDS).limit(HELD_BREAKDOWN_SCAN_CAP + 1).get()
  return { rows: snap.docs.slice(0, HELD_BREAKDOWN_SCAN_CAP).map(d => ({ id: d.id, data: d.data() as Row })), capped: snap.size > HELD_BREAKDOWN_SCAN_CAP }
}

/** Ledger rows still PENDING but dispute-held (active hold-protected disputes, capped like P2.1B). Throws on a read error. */
async function readPendingDisputeRows(): Promise<{ rows: Array<{ id: string; data: Row }>; capped: boolean }> {
  const snap = await adminDb.collection(PAYMENT_DISPUTES).where('holdActive', '==', true).where('protection', '==', 'hold').limit(DISPUTE_SCAN_CAP + 1).get()
  const ids = [...new Set(snap.docs.slice(0, DISPUTE_SCAN_CAP).map(d => d.get('ptxId')).filter((x): x is string => typeof x === 'string' && x.length > 0))]
  const rows: Array<{ id: string; data: Row }> = []
  for (let i = 0; i < ids.length; i += 100) {
    for (const s of await adminDb.getAll(...ids.slice(i, i + 100).map(id => adminDb.collection(LEDGER).doc(id)))) {
      const d = s.exists ? (s.data() as Row) : null
      if (d && d.status === 'completed' && d.releaseStatus === 'pending' && isDisputeHeldRow(d)) rows.push({ id: s.id, data: d })
    }
  }
  return { rows, capped: snap.size > DISPUTE_SCAN_CAP }
}

export interface HoldsResult {
  calculatedAt: string
  /** every non-dispute held row once (exact ledger aggregate) — the restricted amount, not a liability */
  allHolds: Metric
  categories: Record<HoldCategoryKey, Metric>
  /** how the categories overlap (from the held-row read) */
  overlap: { state: MetricState; rowsRead: number | null; multiHoldRows: number | null; cap: number; capped: boolean | null; issues: string[] }
  releasedUnderReview: Metric
}

const CAT_BASIS = (label: string, definition: string) => `${label}: ${definition} Count of held completed ledger rows carrying it; amount = Σ the release job's amount for each row (net − manual − partial refund reversals, never negative). A row with several holds counts in each category.`

export async function readHolds(): Promise<HoldsResult> {
  const calculatedAt = now()
  const [allHolds, disputeOnly, held, releasedUnderReview] = await Promise.all([
    ledgerPart('held', 'All held settlements: ledger rows releaseStatus held (status completed), each once — Σ net − manual − partial refund reversals. Dispute-only holds (rows still pending) are under Dispute holds.')
      .catch((err: unknown) => failedMetric('All held settlements', `read failed: ${errText(err)}`)),
    readDisputeOnlyHeld().catch((err: unknown) => ({ ...failedMetric('Rows still pending but dispute-held', `read failed: ${errText(err)}`), onAlreadyHeldRows: 0 })),
    readHeldRows().then(r => ({ ok: true as const, ...r }), (err: unknown) => { console.error('[holdsLiabilities] held rows failed:', err); return { ok: false as const, error: errText(err) } }),
    aggregateCountMetric('Refund reviews on settlements already RELEASED (releaseHold.alreadyReleased; the row stays released): count — they restrict no unreleased money, so they carry no hold amount',
      () => adminDb.collection(LEDGER).where('releaseStatus', '==', 'released').where('releaseHold.alreadyReleased', '==', true)),
  ])

  const capIssue = `more than ${HELD_BREAKDOWN_SCAN_CAP.toLocaleString('en-IN')} held rows — only the first ${HELD_BREAKDOWN_SCAN_CAP.toLocaleString('en-IN')} (by id) were read; every category is a lower bound`
  const categories = {} as Record<HoldCategoryKey, Metric>
  if (!held.ok) {
    for (const c of HOLD_CATEGORIES) categories[c.key] = failedMetric(CAT_BASIS(c.label, c.definition), `read failed: ${held.error}`)
    categories.dispute = failedMetric(CAT_BASIS('Dispute holds', HOLD_CATEGORIES.find(c => c.key === 'dispute')!.definition), `read failed: ${held.error}`)
  } else {
    const s = summarizeHeldRows(held.rows)
    for (const c of HOLD_CATEGORIES) {
      const t = s.byCategory[c.key]
      const issues = [...(held.capped ? [capIssue] : []), ...(t.missingAmount ? [`${t.missingAmount} row(s) carry no usable organizer net — counted, amount excluded`] : [])]
      const state = weakestState([...(held.capped ? ['lower_bound' as const] : []), ...(t.missingAmount ? ['incomplete' as const] : []), 'exact'])
      categories[c.key] = { valuePaise: t.valuePaise, count: t.count, currency: 'INR', state, calculatedAt: now(), basis: CAT_BASIS(c.label, c.definition), issues }
    }
    // dispute = held rows with a dispute hold (above) + rows still pending but dispute-held (disjoint by releaseStatus)
    categories.dispute = addMetrics(
      'Dispute holds: held completed rows carrying a dispute hold + rows still pending but blocked by an active dispute hold (paymentDisputes holdActive, protection hold), each row once — Σ the release job amount',
      [categories.dispute, disputeOnly])
  }

  const overlapIssues: string[] = []
  let overlapState: MetricState = held.ok ? (held.capped ? 'lower_bound' : 'exact') : 'failed'
  if (held.ok && !held.capped && typeof allHolds.count === 'number' && allHolds.count !== held.rows.length) {
    overlapIssues.push(`the held rows read (${held.rows.length}) differ from the held count (${allHolds.count}) — settlements changed between the two reads; refresh`)
    overlapState = 'incomplete'
  }
  if (held.ok && held.capped) overlapIssues.push(capIssue)
  const s = held.ok ? summarizeHeldRows(held.rows) : null

  // ALL HOLDS — P2.1B's held aggregate, which now applies the release job's per-row clamp (P2.1D review): exact at any
  // scale, independent of the held-row read cap. When every held row WAS read, the two are cross-checked; a difference
  // (settlements changed between the reads) is stated, never hidden.
  const allHoldsOut: Metric = { ...allHolds, basis: 'All held settlements: each held completed ledger row once, Σ the release job amount (net − manual − partial refund reversals, never negative per row). Dispute-only holds on still-pending rows are under Dispute holds.' }
  if (held.ok && !held.capped && s && typeof allHolds.valuePaise === 'number' && allHolds.state === 'exact' && !s.missingAmountRows && allHolds.valuePaise !== s.distinctValuePaise) {
    allHoldsOut.state = 'incomplete'
    allHoldsOut.issues = [...allHolds.issues, `the held rows read sum to ${s.distinctValuePaise} paise — settlements changed between the two reads; refresh`]
  }
  return {
    calculatedAt, allHolds: allHoldsOut, categories, releasedUnderReview,
    overlap: { state: overlapState, rowsRead: held.ok ? held.rows.length : null, multiHoldRows: s ? s.multiHoldRows : null, cap: HELD_BREAKDOWN_SCAN_CAP, capped: held.ok ? held.capped : null, issues: overlapIssues },
  }
}

// ─── liabilities ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface LiabilitiesResult {
  calculatedAt: string
  lines: Record<string, Metric>
  failedRefunds: Record<string, Metric>
  otherRefundLines: Record<string, Metric>
  coverage: { complete: false; gaps: string[] }
}

const OTHER_REFUND_KEYS = ['externalUnderReview', 'ledgerReversalBacklog', 'ledgerReversalNeedsReview', 'holdClosureUnresolved', 'donationOpenAttempts', 'donationAccountingReview', 'licenceRefundFailures', 'licenceOrdersRefunding', 'partialOperationsDirect'] as const

export async function readLiabilities(): Promise<LiabilitiesResult> {
  const calculatedAt = now()
  const liab = (st: string) => () => adminDb.collection(CANCELLATION_LIABILITIES).where('status', '==', st)
  const claw = (st: string) => () => adminDb.collection(CLAWBACKS).where('status', '==', st)
  const clawOutstanding = () => adminDb.collection(CLAWBACKS).where('status', 'in', ['open', 'partially_recovered'])
  const failLines = (basis: string) => ({ failedRefunds: {} as Record<string, Metric>, refundRequests: {} as Record<string, Metric>, refundOperations: {} as Record<string, Metric>, error: basis })

  const [refund, debt, cOpen, cPartial, cPartialRefunded, reqFailed, kOpen, kPartial, kWallet, kOffPlatform] = await Promise.all([
    readRefundExceptionLines().then(r => ({ ...r, error: null as string | null }), (err: unknown) => failLines(errText(err))),
    readDebtTotals().catch(() => null),
    aggregateSumMetric('F-07 cancellation liabilities status open: Σ outstandingRefundPaise (the charge less processed gateway and completed manual refunds, as last reconciled)', liab('open'), 'outstandingRefundPaise'),
    aggregateSumMetric('F-07 cancellation liabilities status partially_refunded: Σ outstandingRefundPaise (as last reconciled)', liab('partially_refunded'), 'outstandingRefundPaise'),
    aggregateSumMetric('F-07 cancellation liabilities status partially_refunded: Σ refundedPaise (already refunded — not owed)', liab('partially_refunded'), 'refundedPaise'),
    aggregateSumMetric('Organizer refund requests status failed: Σ requestedPaise (the request refunded nothing)', () => adminDb.collection(REFUND_REQUESTS).where('status', '==', 'failed'), 'requestedPaise'),
    aggregateSumMetric('walletClawbacks status open: Σ outstandingAmountPaise', claw('open'), 'outstandingAmountPaise'),
    aggregateSumMetric('walletClawbacks status partially_recovered: Σ outstandingAmountPaise (already net of recoveries)', claw('partially_recovered'), 'outstandingAmountPaise'),
    aggregateSumMetric('walletClawbacks open / partially_recovered: Σ recoveredAmountPaise (recovered from the wallet and releases)', clawOutstanding, 'recoveredAmountPaise'),
    aggregateSumMetric('walletClawbacks open / partially_recovered: Σ offPlatformRecoveredAmountPaise (recorded manually; absent = 0)', clawOutstanding, 'offPlatformRecoveredAmountPaise', { optionalField: true }),
  ])

  const fromRefund = (group: Record<string, Metric>, key: string, basis: string): Metric =>
    group[key] ?? failedMetric(basis, refund.error ? `read failed: ${refund.error}` : 'not available')
  const debtMetric = (basis: string, c: number | undefined, p: number | undefined): Metric => {
    if (!debt || c === undefined || c < 0 || (p !== undefined && p < 0)) return failedMetric(basis, 'read failed')
    return p === undefined ? composeCountMetric(basis, c) : { valuePaise: p, count: c, currency: 'INR', state: 'exact', calculatedAt: now(), basis, issues: [] }
  }

  const lines: Record<string, Metric> = {
    cancellationOpen: cOpen,
    cancellationPartial: cPartial,
    cancellationPartialRefunded: cPartialRefunded,
    cancellationExposure: debtMetric('F-07 liabilities (open / partially refunded) whose organizer net was released before the cancellation: Σ amounts.platformExposurePaise', debt?.cancellationExposureCount, debt?.cancellationExposurePaise),
    refundRequested: fromRefund(refund.refundRequests, 'pending_review', 'Organizer refund requests pending_review'),
    refundApproved: fromRefund(refund.refundRequests, 'approved', 'Organizer refund requests approved'),
    refundProcessing: fromRefund(refund.refundRequests, 'processing', 'Organizer refund requests processing'),
    fullRefundsInFlight: fromRefund(refund.refundOperations, 'fullRefundsInFlight', 'Registrations refund_pending'),
    gatewayPendingRecorded: fromRefund(refund.refundOperations, 'gatewayPendingRecorded', 'Refund records pending at the gateway'),
    manualPending: fromRefund(refund.refundOperations, 'manualPending', 'Manual refunds pending'),
    refundRequestFailed: reqFailed,
    recordsUnderReview: fromRefund(refund.refundOperations, 'recordsUnderReview', 'Refund records under review'),
    clawbackOpen: kOpen,
    clawbackPartial: kPartial,
    // two sums over the SAME clawbacks: the count is the clawbacks once (addMetrics would add the two counts)
    clawbackRecovered: { ...addMetrics('Recovered so far on outstanding clawbacks: Σ recoveredAmountPaise + Σ offPlatformRecoveredAmountPaise (deducted — not owed)', [kWallet, kOffPlatform]), count: kWallet.count },
    disputesProtected: debtMetric('Payment disputes with an active hold / reservation: Σ exposurePaise', debt?.disputesProtectedCount, debt?.disputeExposurePaise),
    disputesInReview: debtMetric('Payment disputes awaiting Super Admin review', debt?.disputesNeedingReview, undefined),
  }
  const otherRefundLines = Object.fromEntries(OTHER_REFUND_KEYS.map(k => [k, fromRefund(refund.refundOperations, k, k)]))
  return { calculatedAt, lines, failedRefunds: refund.error ? {} : refund.failedRefunds, otherRefundLines, coverage: { complete: false, gaps: [...REFUND_COVERAGE_GAPS] } }
}

// ─── drill-down records ───────────────────────────────────────────────────────────────────────────────────────────

export interface RecordRow {
  id: string
  organizerUid: string | null
  status: string | null
  /** the category's amount for this record (integer paise; null = missing on the record — not zero) */
  amountPaise: number | null
  /** other amounts on the record, named */
  amounts: Record<string, number | null>
  at: string | null
  registrationId: string | null
  /** the ledger row, ONLY when authoritative: named by the record or the registration's own row, and verified to exist */
  ledger: { id: string; link: 'verified' | 'not_found' | 'unverified' } | null
  /** why there is no ledger link (when there is none) */
  linkNote: string | null
  holdCategories?: HoldCategoryKey[]
  flags: string[]
}

export interface RecordsResult {
  category: RecordsCategory
  state: 'exact' | 'lower_bound' | 'failed'
  rows: RecordRow[]
  nextCursor: string | null
  issues: string[]
  error: string | null
  calculatedAt: string
}

/** Verify candidate ledger ids exist (one getAll); a failure leaves them 'unverified' (named, never assumed). */
async function verifyLedger(rows: RecordRow[], candidate: (r: RecordRow) => string | null): Promise<string[]> {
  const ids = [...new Set(rows.map(candidate).filter((x): x is string => !!x && /^[A-Za-z0-9_-]{1,200}$/.test(x)))]
  if (!ids.length) return []
  try {
    const found = new Set<string>()
    for (let i = 0; i < ids.length; i += 100) for (const s of await adminDb.getAll(...ids.slice(i, i + 100).map(id => adminDb.collection(LEDGER).doc(id)))) if (s.exists) found.add(s.id)
    for (const r of rows) { const c = candidate(r); if (c) r.ledger = { id: c, link: found.has(c) ? 'verified' : 'not_found' } }
    return []
  } catch (err) {
    console.error('[holdsLiabilities] ledger verification failed:', err)
    for (const r of rows) { const c = candidate(r); if (c) r.ledger = { id: c, link: 'unverified' } }
    return ['the ledger rows could not be verified — links are shown unverified']
  }
}

type LiabilitySource = {
  query: () => Query
  map: (id: string, d: Row) => RecordRow
  /** the authoritative ledger id this record names (or null) */
  ledgerOf: (r: RecordRow, d: Row) => string | null
  noLink: string
}

const base = (id: string, d: Row, amountPaise: number | null, amounts: Record<string, number | null>, at: unknown, registrationId: string | null): RecordRow => ({
  id, organizerUid: str(d.organizerUid), status: str(d.status), amountPaise, amounts, at: iso(at), registrationId, ledger: null, linkNote: null, flags: [],
})

function liabilitySource(c: RecordsCategory): LiabilitySource | null {
  const regRow = (r: RecordRow) => (r.registrationId ? `ptx_${r.registrationId}` : null)
  const liability = (st: string): LiabilitySource => ({
    query: () => adminDb.collection(CANCELLATION_LIABILITIES).where('status', '==', st),
    map: (id, d) => {
      const r = base(id, d, intOrNull(d.outstandingRefundPaise), { charged: intOrNull(rec(d.amounts).chargedPaise), refunded: intOrNull(d.refundedPaise), organizerNetReleased: intOrNull(rec(d.amounts).platformExposurePaise) }, d.createdAt, id)
      if (d.evidenceConflict) r.flags.push('Refund evidence conflicts with the charge — not resolved')
      if (str(d.settlementAtCancellation)) r.flags.push(`Settlement at cancellation: ${str(d.settlementAtCancellation)}`)
      return r
    },
    ledgerOf: (_r, d) => str(rec(d.ledger).txId),
    noLink: 'The liability names no ledger row',
  })
  const request = (st: string): LiabilitySource => ({
    query: () => adminDb.collection(REFUND_REQUESTS).where('status', '==', st),
    map: (id, d) => base(id, d, intOrNull(d.requestedPaise), {}, d.createdAtMs ?? d.createdAt, str(d.registrationId)),
    ledgerOf: regRow, noLink: 'The request names no registration',
  })
  const clawback = (st: string): LiabilitySource => ({
    query: () => adminDb.collection(CLAWBACKS).where('status', '==', st),
    map: (id, d) => base(id, d, intOrNull(d.outstandingAmountPaise), { reversal: intOrNull(d.reversalAmountPaise), recovered: intOrNull(d.recoveredAmountPaise), offPlatformRecovered: d.offPlatformRecoveredAmountPaise === undefined ? 0 : intOrNull(d.offPlatformRecoveredAmountPaise) }, d.createdAt, str(d.sourceType) === 'registration' ? str(d.sourceId) : null),
    ledgerOf: (_r, d) => str(d.transactionId),
    noLink: 'The clawback names no ledger row (organizer-level debt)',
  })
  const failed = (kind: string): LiabilitySource => ({
    query: () => adminDb.collection('failedRefunds').where('status', 'in', ['open', 'review']).where('kind', '==', kind),
    map: (id, d) => { const r = base(id, d, intOrNull(d.amountPaise), {}, d.createdAt, str(d.registrationId)); if (str(d.paymentId)) r.flags.push(`Payment ${str(d.paymentId)}`); return r },
    ledgerOf: regRow, noLink: 'The record names no registration — its payment is not linked to a settlement row here',
  })
  switch (c) {
    case 'cancellation_open': return liability('open')
    case 'cancellation_partial': return liability('partially_refunded')
    case 'request_pending_review': return request('pending_review')
    case 'request_approved': return request('approved')
    case 'request_processing': return request('processing')
    case 'request_failed': return request('failed')
    case 'gateway_pending': return {
      query: () => adminDb.collection('registrationRefunds').where('status', '==', 'linked').where('origin', '==', 'organizer').where('metadata.gatewayStatus', '==', 'pending'),
      map: (id, d) => base(id, d, intOrNull(d.amountPaise), {}, d.createdAt, str(d.registrationId)),
      ledgerOf: regRow, noLink: 'The refund record names no registration',
    }
    case 'manual_pending': return {
      query: () => adminDb.collection(MANUAL_REFUNDS_COLLECTION).where('status', '==', 'pending'),
      map: (id, d) => base(id, d, intOrNull(d.amountPaise), {}, d.createdAt, str(d.registrationId)),
      ledgerOf: regRow, noLink: 'The manual refund names no registration',
    }
    case 'clawback_open': return clawback('open')
    case 'clawback_partial': return clawback('partially_recovered')
    case 'failed_failed_refund': return failed('failed_refund')
    case 'failed_settlement_hold': return failed('settlement_hold')
    case 'failed_duplicate_hold': return failed('duplicate_hold')
    case 'failed_duplicate_payment_hold': return failed('duplicate_payment_hold')
    case 'failed_license_payment_review': return failed('license_payment_review')
    default: return null
  }
}

export async function readRecords(category: RecordsCategory, cursor: string | null, limit: number): Promise<RecordsResult> {
  const calculatedAt = now()
  const holdKey = holdCategoryOfRecords(category)
  try {
    if (holdKey) {
      const [held, pend] = await Promise.all([readHeldRows(), holdKey === 'dispute' ? readPendingDisputeRows() : Promise.resolve({ rows: [], capped: false })])
      const items = [...held.rows.filter(r => holdCategoriesOf(r.data).includes(holdKey)), ...pend.rows]
      const { page, nextCursor } = pageById(items, cursor, limit)
      const rows: RecordRow[] = page.map(r => ({
        id: r.id, organizerUid: str(r.data.organizerUid), status: str(r.data.releaseStatus),
        amountPaise: intOrNull(r.data.netSettlementPaise) === null ? null : releasableAmountPaise(r.data),
        amounts: { net: intOrNull(r.data.netSettlementPaise) }, at: iso(r.data.paidAt), registrationId: null,
        ledger: { id: r.id, link: 'verified' }, linkNote: null, holdCategories: holdCategoriesOf(r.data), flags: [],
      }))
      const capped = held.capped || pend.capped
      return { category, state: capped ? 'lower_bound' : 'exact', rows, nextCursor, calculatedAt, error: null,
        issues: capped ? ['the underlying read is capped — this list is not every row'] : [] }
    }
    const src = liabilitySource(category)
    if (!src) throw new Error('unknown category')
    let q = src.query().orderBy(FieldPath.documentId())
    if (cursor) q = q.startAfter(cursor)
    const snap = await q.limit(limit + 1).get()
    const docs = snap.docs.slice(0, limit)
    const data = new Map(docs.map(d => [d.id, d.data() as Row]))
    const rows = docs.map(d => src.map(d.id, d.data() as Row))
    const issues = await verifyLedger(rows, r => src.ledgerOf(r, data.get(r.id) ?? {}))
    for (const r of rows) if (!r.ledger) r.linkNote = src.noLink
    return { category, state: 'exact', rows, nextCursor: snap.size > limit ? docs[docs.length - 1].id : null, issues, error: null, calculatedAt }
  } catch (err) {
    console.error('[holdsLiabilities] records failed:', category, err)
    return { category, state: 'failed', rows: [], nextCursor: null, issues: [], error: errText(err), calculatedAt }
  }
}

export { HOLD_KEYS }
