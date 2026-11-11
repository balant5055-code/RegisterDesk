// P2.1B · Super Admin FINANCIAL OPERATIONS overview — READ-ONLY, server-only. Writes nothing, moves no money.
//
// Seven platform-wide metrics, each from its authoritative record, each with its own state (lib/finance/metric.ts) so a
// failed read never reads as 0 and one failing source never hides the others. No stored summary; no list page, capped
// preview, cached balance or duplicated record is ever presented as an exact total.
//
// Ledger row = platformTransactions (status 'completed'; negative reversal rows carry 'refunded' and are excluded).
// Releasable amount R = netSettlementPaise − manualRefund.reversedNetPaise − gatewayPartialRefund.reversedNetPaise —
// the release job's own amount (lib/settlements/releaseAmount.ts), aggregated as three single-field sums (one sum per
// query: a multi-sum aggregation silently drops documents lacking any of the fields). The writers keep each row's
// reversals ≤ its net (F-09 / manual caps; manual and gateway refunds are exclusive), so the aggregate equals Σ R.
//
//   A pending       — rows releaseStatus ∈ {pending, held}: Σ R (held is a SUBSET, shown as C — never added on top)
//   B eligible      — the release preview (lib/settlements/releasePreview.ts): exact ≤ PREVIEW_SCAN_CAP matches; above,
//                     lower bound (the scan) + upper bound (Σ R over every time-eligible row) + the exact match count.
//                     On demand only (it reads up to 2,001 rows + approval evidence).
//   C held          — non-dispute: rows releaseStatus 'held' (refund review, manual refund, approval, integrity,
//                     cancellation — every such hold sets 'held'; a row is counted once however many holds it carries)
//                     + dispute-only: rows still 'pending' blocked by disputeHolds (from active hold-protected disputes,
//                     ≤ DISPUTE_SCAN_CAP, deduplicated by row). The two parts are disjoint by releaseStatus.
//   D awaiting payout — requested (pending + approved payout requests, exact) and, SEPARATELY, the wallet-based
//                     available balance (Σ organizerRevenueWallets.availablePaise — balance-based, never combined).
//   E released      — settlementReleases (one record per released row, written atomically by the release job) Σ amountPaise,
//                     by releasedAt; release-run AUDIT rows are never summed. Deleting an event / organizer purges its
//                     records (historical visibility can drop).
//   F paid out      — settlementRequests status 'paid' Σ amountPaise, by paidAt (approved / pending are never paid).
//   G exceptions    — separate counts / amounts per category; no grand total; subsets labelled.
//                     REFUND COVERAGE (P2.1B review) — every refund source with a queryable authoritative state is read
//                     (failed refunds by kind, P1 requests, full refunds in flight, gateway-pending recorded refunds,
//                     refund records under review, pending manual refunds, external refunds in review, ledger-reversal /
//                     hold-closure backlogs, donation and licence refund exceptions). NOT queryable platform-wide: a
//                     PARTIAL refund operation a Super Admin started directly (not from a request) — it lives only in a
//                     map on its payment intent. That gap is reported (refundCoverage.complete = false, an 'unavailable'
//                     line), never hidden behind an exact-looking count.

import type { Query } from 'firebase-admin/firestore'
import { AggregateField, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import {
  composeSumMetric, composeCountMetric, addMetrics, failedMetric, unavailableMetric, weakestState, type Metric, type Read,
} from '@/lib/finance/metric'
import { readReleaseClampCorrection, CLAMP_CANDIDATE_CAP } from '@/lib/settlements/releaseAggregate'
import type { ResolvedRange } from '@/lib/finance/dateRange'
import { readPayoutTotals } from '@/lib/settlements/payoutTotals'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'
import { computeReleasePreview, readEligibleUpperBound, releaseCutoff, PREVIEW_SCAN_CAP } from '@/lib/settlements/releasePreview'
import { isDisputeHeldRow, readHeldSettlementBreakdown, type HeldSettlementBreakdown } from '@/lib/settlements/releaseEligibilityRead'
import { readDebtTotals } from '@/lib/settlements/debtTotals'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { REFUND_REQUESTS } from '@/lib/refunds/refundRequests'
import { MANUAL_REFUNDS_COLLECTION } from '@/lib/refunds/manualRefundRules'
// = GATEWAY_REFUNDS in lib/payments/gatewayRefunds.ts (not imported: that module loads the gateway client; a unit test pins it)
const GATEWAY_REFUNDS = 'gatewayRefunds'

/** Active hold-protected disputes read for the dispute-only held amount (beyond: lower bound). */
export const DISPUTE_SCAN_CAP = 500
/** Open release failures whose rows are read for their amount (beyond: lower bound; the count stays exact). */
export const RELEASE_FAILURE_SCAN_CAP = 200

// ─── reads (async + try: a failure thrown synchronously is caught exactly like a rejected read) ───────────────────

const count = async (q: Query): Promise<Read> => {
  try { return (await q.count().get()).data().count } catch (err) { console.error('[operationsOverview] count failed:', err); return null }
}
const sum = async (q: Query, field: string): Promise<Read> => {
  try { return Number((await q.aggregate({ s: AggregateField.sum(field) }).get()).data().s ?? 0) } catch (err) { console.error(`[operationsOverview] sum ${field} failed:`, err); return null }
}
const build = <T>(f: () => T): T | null => { try { return f() } catch (err) { console.error('[operationsOverview] query build failed:', err); return null } }
const countOf = (q: Query | null) => (q ? count(q) : Promise.resolve<Read>(null))
const sumOf = (q: Query | null, field: string) => (q ? sum(q, field) : Promise.resolve<Read>(null))

/** Every metric is computed in isolation: an unexpected throw becomes a FAILED metric, never a missing / zero one. */
async function isolated(basis: string, f: () => Promise<Metric>): Promise<Metric> {
  try { return await f() } catch (err) { console.error('[operationsOverview] metric failed:', basis, err); return failedMetric(basis, err instanceof Error ? err.message.slice(0, 200) : 'read failed') }
}

const R_FIELDS = { net: 'netSettlementPaise', manual: 'manualRefund.reversedNetPaise', partial: 'gatewayPartialRefund.reversedNetPaise' } as const

/**
 * The rows whose FIELD holds a number — the completeness check of every Σ (P2.1D review). A range filter matches numbers
 * only (Firestore range filters are type-bound), so a record whose amount is missing, null or not a number is counted
 * as carrying no usable amount. (orderBy(field) — the previous check — still includes null, which sum() silently skips.)
 * Same declared index as orderBy(field).
 */
const numericOnly = (q: Query, field: string): Query => q.where(field, '>=', -Number.MAX_VALUE)

/** The per-row clamp correction for a query (null when it could not be read — the metric then fails, never a guess). */
const clampOf = (q: Query | null, keep?: (row: Record<string, unknown>) => boolean) => (q
  ? readReleaseClampCorrection(q, keep).catch((err: unknown) => { console.error('[operationsOverview] clamp correction failed:', err); return null })
  : Promise.resolve(null))
const clampCapIssue = `more than ${CLAMP_CANDIDATE_CAP.toLocaleString('en-IN')} rows of one kind carry a reversal or a negative net — the per-row release clamp was applied to the first ${CLAMP_CANDIDATE_CAP.toLocaleString('en-IN')} of each; the amount may differ from the release job's`

/**
 * Σ R over ledger rows with this releaseStatus, with the release job's PER-ROW semantics (P2.1D review): Σ releasable =
 * (Σ net − Σ manual − Σ partial) + Σ per-row clamp correction (lib/settlements/releaseAggregate.ts) — never the plain
 * field difference, which goes below the job's amount wherever a row's reversals exceed its net. Completeness: rows the
 * net index holds. Any failed read (the correction included) ⇒ failed; a capped correction ⇒ incomplete.
 */
export async function ledgerPart(releaseStatus: 'pending' | 'held', basis: string): Promise<Metric> {
  const base = build(() => adminDb.collection('platformTransactions').where('status', '==', 'completed').where('releaseStatus', '==', releaseStatus))
  const [c, ic, net, manual, partial, clamp] = await Promise.all([
    countOf(base), countOf(build(() => numericOnly(base!, R_FIELDS.net))),
    sumOf(base, R_FIELDS.net), sumOf(base, R_FIELDS.manual), sumOf(base, R_FIELDS.partial), clampOf(base),
  ])
  const m = composeSumMetric({ basis, count: c, indexedCount: ic, sums: [
    { label: 'net', value: net }, { label: 'manual refund reversals', value: manual, sign: -1 }, { label: 'partial refund reversals', value: partial, sign: -1 },
    { label: 'per-row release clamp (rows whose reversals exceed their net)', value: clamp ? clamp.correctionPaise : null },
  ] })
  return clamp?.capped && m.state !== 'failed' ? { ...m, state: weakestState([m.state, 'incomplete']), issues: [...m.issues, clampCapIssue] } : m
}

/** C · dispute-only held rows: pending rows blocked by an ACTIVE hold-protected dispute (deduplicated by row). */
export async function readDisputeOnlyHeld(): Promise<Metric & { onAlreadyHeldRows: number }> {
  const basis = 'Rows still pending but blocked by an active dispute hold (paymentDisputes holdActive, protection hold → their ledger rows), Σ net − manual − partial reversals, each row once'
  const snap = await adminDb.collection(PAYMENT_DISPUTES).where('holdActive', '==', true).where('protection', '==', 'hold').limit(DISPUTE_SCAN_CAP + 1).get()
  const capped = snap.size > DISPUTE_SCAN_CAP
  const ptxIds = [...new Set(snap.docs.slice(0, DISPUTE_SCAN_CAP).map(d => d.get('ptxId')).filter((x): x is string => typeof x === 'string' && x.length > 0))]
  let valuePaise = 0, rows = 0, onAlreadyHeldRows = 0
  for (let i = 0; i < ptxIds.length; i += 100) {
    const refs = ptxIds.slice(i, i + 100).map(id => adminDb.collection('platformTransactions').doc(id))
    for (const s of await adminDb.getAll(...refs)) {
      const d = s.exists ? s.data() as Record<string, unknown> : null
      if (!d || d.status !== 'completed' || !isDisputeHeldRow(d)) continue
      if (d.releaseStatus === 'held') { onAlreadyHeldRows++; continue }          // already in the non-dispute held part
      if (d.releaseStatus !== 'pending') continue
      rows++; valuePaise += releasableAmountPaise(d)
    }
  }
  return {
    valuePaise, count: rows, currency: 'INR', state: capped ? 'lower_bound' : 'exact', calculatedAt: new Date().toISOString(), basis,
    issues: capped ? [`more than ${DISPUTE_SCAN_CAP} active dispute holds — only the first ${DISPUTE_SCAN_CAP} were read`] : [],
    onAlreadyHeldRows,
  }
}

// ─── E · released, recovered debt, open release failures (shared: Financial Operations P2.1B, Release Management P2.1E) ──

const releasedBaseFor = (range: ResolvedRange) => {
  const col = adminDb.collection('settlementReleases')
  return range.fromMs === null || range.toMs === null ? col : col.where('releasedAt', '>=', Timestamp.fromMillis(range.fromMs)).where('releasedAt', '<', Timestamp.fromMillis(range.toMs))
}

/** E · settlementReleases in the range: count and Σ amountPaise (numeric completeness). */
export function readReleasedMetric(range: ResolvedRange): Promise<Metric> {
  const releasedBase = () => releasedBaseFor(range)
  return isolated('Released', async () => {
    const base = build(releasedBase)
    // completeness: the records whose amount is a NUMBER — with a date range a second range field (the declared
    // (releasedAt, amountPaise) index); orderBy would include null / malformed amounts that sum() skips
    const indexed = build(() => numericOnly(base!, 'amountPaise'))
    const [c, ic, s] = await Promise.all([countOf(base), countOf(indexed), sumOf(base, 'amountPaise')])
    return composeSumMetric({ basis: 'settlementReleases (one record per released ledger row, written with the release) Σ amountPaise, by releasedAt — release-run audit rows are never summed', count: c, indexedCount: ic, sums: [{ label: 'amountPaise', value: s }] })
  })
}
/** E · the part of the releases in the range that paid clawback debt (optional field: absent = 0). */
export function readRecoveredDebtMetric(range: ResolvedRange): Promise<Metric> {
  const releasedBase = () => releasedBaseFor(range)
  return isolated('Recovered debt at release', async () => {
    const base = build(releasedBase)
    const [c, s] = await Promise.all([countOf(base), sumOf(base, 'recoveredClawbackPaise')])
    return composeSumMetric({ basis: 'settlementReleases Σ recoveredClawbackPaise (the part of each release that paid clawback debt; absent on records before Phase 3 = 0)', count: c, sums: [{ label: 'recoveredClawbackPaise', value: s }] })
  })
}

/** G · open release failures (settlementReleaseAttempts status open): count; amount = their rows' release-job amount. */
export function readReleaseFailuresMetric(): Promise<Metric> {
  return isolated('Open release failures', async () => {
    const col = adminDb.collection('settlementReleaseAttempts').where('status', '==', 'open')
    const [c, snap] = await Promise.all([count(col), col.limit(RELEASE_FAILURE_SCAN_CAP + 1).get()])
    if (c === null) return failedMetric('settlementReleaseAttempts status open', 'read failed: count')
    const ids = snap.docs.slice(0, RELEASE_FAILURE_SCAN_CAP).map(d => d.id)
    let valuePaise = 0
    for (let i = 0; i < ids.length; i += 100) {
      for (const s of await adminDb.getAll(...ids.slice(i, i + 100).map(id => adminDb.collection('platformTransactions').doc(id)))) {
        if (s.exists && s.get('status') === 'completed' && s.get('releaseStatus') !== 'released') valuePaise += releasableAmountPaise(s.data() as Record<string, unknown>)
      }
    }
    const capped = snap.size > RELEASE_FAILURE_SCAN_CAP
    return { valuePaise, count: c, currency: 'INR', state: capped ? 'lower_bound' : 'exact', calculatedAt: new Date().toISOString(),
      basis: 'settlementReleaseAttempts status open (one per ledger row the release job could not release): count; amount = their rows\' net − reversals',
      issues: capped ? [`amount covers the first ${RELEASE_FAILURE_SCAN_CAP} of ${c} open failures`] : [] }
  })
}

/** The refund sources that cannot be read platform-wide (shown with every refund line set — never hidden). */
export const REFUND_COVERAGE_GAPS = [
  'Partial refund operations started directly by a Super Admin (not from a refund request) cannot be listed platform-wide.',
  'Gateway-pending refunds recorded before P1-B cannot be told apart from completed ones.',
] as const

/** Σ field over a query, with the completeness check (rows the field's index holds) — isolated: a failure is FAILED. */
export function aggregateSumMetric(basis: string, q: () => Query, field: string, opts?: { optionalField?: boolean }): Promise<Metric> {
  return isolated(basis, async () => {
    const base = build(q)
    // an OPTIONAL field (absent = 0 by definition) has no completeness check: a record without it is not missing an amount
    const [c, ic, s] = await Promise.all([countOf(base), opts?.optionalField ? Promise.resolve(undefined) : countOf(build(() => numericOnly(base!, field))), sumOf(base, field)])
    return composeSumMetric({ basis, count: c, indexedCount: ic, sums: [{ label: field, value: s }] })
  })
}
/** count() of a query, as a count-only metric — isolated: a failure is FAILED. */
export function aggregateCountMetric(basis: string, q: () => Query): Promise<Metric> {
  return isolated(basis, async () => composeCountMetric(basis, await countOf(build(q))))
}

/** G · the refund exception lines (failed refunds by kind, open refund requests, every other refund source). Each line is
 *  isolated; lines may overlap — never added. Shared by the overview (P2.1B) and Holds & Liabilities (P2.1D). */
export async function readRefundExceptionLines(): Promise<{ failedRefunds: Record<string, Metric>; refundRequests: Record<string, Metric>; refundOperations: Record<string, Metric> }> {
  const failedRefundsP = Promise.all([
    ...FAILED_REFUND_KINDS.map(k => isolated(`failed refunds ${k}`, async () => {
      const q = build(() => adminDb.collection('failedRefunds').where('status', 'in', ['open', 'review']).where('kind', '==', k))
      const [c, ic, s] = await Promise.all([countOf(q), countOf(build(() => numericOnly(q!, 'amountPaise'))), sumOf(q, 'amountPaise')])
      return composeSumMetric({ basis: `failedRefunds kind ${k}, status open / review: count and Σ amountPaise`, count: c, indexedCount: ic, sums: [{ label: 'amountPaise', value: s }] })
    }).then(m => [k, m] as const)),
    isolated('failed refunds (other / no kind)', async () => {
      const [all, ...kinds] = await Promise.all([
        count(adminDb.collection('failedRefunds').where('status', 'in', ['open', 'review'])),
        ...FAILED_REFUND_KINDS.map(k => count(adminDb.collection('failedRefunds').where('status', 'in', ['open', 'review']).where('kind', '==', k))),
      ])
      const known = kinds.some(k => k === null) || all === null ? null : all - kinds.reduce<number>((t, k) => t + (k as number), 0)
      return composeCountMetric('failedRefunds status open / review whose kind is none of the known kinds (records written before kinds existed, or an unrecognised kind): count only', known)
    }).then(m => ['unclassified', m] as const),
  ]).then(e => Object.fromEntries(e))

  const refundRequestsP = Promise.all(REFUND_REQUEST_OPEN.map(st => isolated(`refund requests ${st}`, async () => {
    const q = adminDb.collection(REFUND_REQUESTS).where('status', '==', st)
    const [c, ic, s] = await Promise.all([count(q), countOf(build(() => numericOnly(q, 'requestedPaise'))), sum(q, 'requestedPaise')])
    return composeSumMetric({ basis: `organizerRefundRequests status ${st}: count and Σ requestedPaise (requested, not refunded)`, count: c, indexedCount: ic, sums: [{ label: 'requestedPaise', value: s }] })
  }).then(m => [st, m] as const))).then(e => Object.fromEntries(e))

  // P2.1B review — every other refund source with a queryable authoritative state (lines may overlap: no total)
  const sumLine = (key: string, basis: string, q: () => Query, field: string) => aggregateSumMetric(basis, q, field).then(m => [key, m] as const)
  const countLine = (key: string, basis: string, q: () => Query) => aggregateCountMetric(basis, q).then(m => [key, m] as const)
  const refundOpsP = Promise.all([
    sumLine('fullRefundsInFlight', 'Registrations refund_pending (a full refund — gateway or manual — claimed and not yet confirmed): count and Σ claimed amount. Overlaps the refund requests in processing and the pending manual refunds.',
      () => adminDb.collection('registrations').where('paymentStatus', '==', 'refund_pending'), 'refundClaim.amountPaise'),
    sumLine('gatewayPendingRecorded', 'Refunds the gateway ACCEPTED but has not confirmed, recorded by the refund route since P1-B (registrationRefunds linked, origin organizer, gatewayStatus pending): count and Σ amount',
      () => adminDb.collection('registrationRefunds').where('status', '==', 'linked').where('origin', '==', 'organizer').where('metadata.gatewayStatus', '==', 'pending'), 'amountPaise')
      .then(([k, m]) => [k, { ...m, state: m.state === 'exact' ? 'incomplete' as const : m.state,
        issues: [...m.issues, 'refunds started before P1-B that are still pending at the gateway carry no marker and cannot be told apart from completed ones — not counted'] }] as const),
    sumLine('recordsUnderReview', 'Registration refund records with an open review (partial / exceeding / failed-while-pending / conflicting refunds): count and Σ amount',
      () => adminDb.collection('registrationRefunds').where('reviewOpen', '==', true), 'amountPaise'),
    sumLine('manualPending', 'Manual (outside-gateway) refunds requested and not yet completed: count and Σ amount',
      () => adminDb.collection(MANUAL_REFUNDS_COLLECTION).where('status', '==', 'pending'), 'amountPaise'),
    countLine('externalUnderReview', 'Refunds made at the gateway outside RegisterDesk awaiting Super Admin review (gatewayRefunds review.state open): count',
      () => adminDb.collection(GATEWAY_REFUNDS).where('review.state', '==', 'open')),
    countLine('ledgerReversalBacklog', 'Refund ledger reversals queued and not yet applied (refundLedgerReconciliation pending): count',
      () => adminDb.collection('refundLedgerReconciliation').where('status', '==', 'pending')),
    countLine('ledgerReversalNeedsReview', 'Refund ledger reversals the drain could not apply (refundLedgerReconciliation needs_review): count',
      () => adminDb.collection('refundLedgerReconciliation').where('status', '==', 'needs_review')),
    countLine('holdClosureUnresolved', 'Refund holds whose automatic closure was refused or needs review (refundHoldClosureReconciliation refused / needs_review): count',
      () => adminDb.collection('refundHoldClosureReconciliation').where('status', 'in', ['refused', 'needs_review'])),
    countLine('donationOpenAttempts', 'Donations with a refund attempt in flight (hasOpenRefundAttempt): count',
      () => adminDb.collection('donations').where('hasOpenRefundAttempt', '==', true)),
    countLine('donationAccountingReview', 'Donation refunds processed by the gateway whose accounting needs review (accountingRecovery needs_review): count',
      () => adminDb.collection('donationRefunds').where('accountingRecovery.state', '==', 'needs_review')),
    countLine('licenceRefundFailures', 'Platform licence refunds the gateway failed, open (eventLicenses refundFailure open): count',
      () => adminDb.collection('eventLicenses').where('refundFailure.status', '==', 'open')),
    countLine('licenceOrdersRefunding', 'Platform licence orders with a refund in progress (licenseOrders refunding): count',
      () => adminDb.collection('licenseOrders').where('status', '==', 'refunding')),
    Promise.resolve(['partialOperationsDirect', unavailableMetric(
      'Partial refund operations a Super Admin started directly through the refund route (not from a refund request)',
      'not queryable platform-wide: an operation lives only in a map on its payment intent — those started from a request are counted under refund requests (approved / processing)')] as const),
  ]).then(e => Object.fromEntries(e))

  const [failedRefunds, refundRequests, refundOperations] = await Promise.all([failedRefundsP, refundRequestsP, refundOpsP])
  return { failedRefunds, refundRequests, refundOperations }
}

// ─── the overview ─────────────────────────────────────────────────────────────────────────────────────────────

export interface OperationsOverview {
  calculatedAt: string
  timezone: 'Asia/Kolkata'
  current: {
    pending: Metric
    held: { total: Metric; nonDispute: Metric; disputeOnly: Metric & { onAlreadyHeldRows?: number }; breakdown: (HeldSettlementBreakdown & { state: 'ok' }) | { state: 'failed' } }
    eligible: Metric & { matchedCount?: number | null; scanCap?: number }
    awaitingPayout: { requested: Metric; walletAvailable: Metric }
  }
  period: { range: ResolvedRange; released: Metric; recoveredDebt: Metric; paidOut: Metric }
  exceptions: {
    releaseFailures: Metric
    lastScheduledRun: { state: string | null; lastRunAt: string | null } | { state: 'failed' } | null
    payoutPending: Metric
    payoutApproved: Metric
    payoutReview: Metric
    transferExceptions: Metric
    failedRefunds: Record<string, Metric>
    refundRequests: Record<string, Metric>
    /** every other refund source, one line each (lines may overlap — never added together) */
    refundOperations: Record<string, Metric>
    /** false: some refund operations cannot be queried platform-wide — named in `gaps` */
    refundCoverage: { complete: boolean; gaps: string[] }
    cancellationLiabilities: Metric
    disputesProtected: Metric
    disputesInReview: Metric
    clawbacks: Metric
  }
}

// every kind written to failedRefunds (registration refunds, captured-payment holds, licence payment reviews)
const FAILED_REFUND_KINDS = ['failed_refund', 'settlement_hold', 'duplicate_hold', 'duplicate_payment_hold', 'license_payment_review'] as const
const REFUND_REQUEST_OPEN = ['pending_review', 'approved', 'processing'] as const

export async function readOperationsOverview(input: { range: ResolvedRange; includeEligible: boolean }): Promise<OperationsOverview> {
  const calculatedAt = new Date().toISOString()
  const ts = (ms: number) => Timestamp.fromMillis(ms)
  const { range } = input

  // payout totals are read once and feed D, F (all time) and G
  const payoutTotalsP = readPayoutTotals().catch((err: unknown) => {
    console.error('[operationsOverview] payout totals failed:', err)
    return { state: 'failed' as const, stats: null, issues: ['read failed'] }
  })
  const debtP = readDebtTotals().catch(() => null)

  const pendingPartP = isolated('pending part', () => ledgerPart('pending', 'Ledger rows releaseStatus pending (status completed): Σ the release job amount per row (net − manual − partial refund reversals, never negative per row)'))
  const heldPartP = isolated('held part', () => ledgerPart('held', 'Ledger rows releaseStatus held (status completed) — refund review, manual refund, approval, integrity, cancellation holds; each row once: Σ the release job amount per row (net − manual − partial refund reversals, never negative per row)'))
  const disputeOnlyP = readDisputeOnlyHeld().catch((err: unknown) => ({
    ...failedMetric('Rows still pending but blocked by an active dispute hold', err instanceof Error ? err.message.slice(0, 200) : 'read failed'), onAlreadyHeldRows: 0,
  }))
  const breakdownP = readHeldSettlementBreakdown().then(b => ({ ...b, state: 'ok' as const }), () => ({ state: 'failed' as const }))

  const eligibleP: Promise<Metric & { matchedCount?: number | null; scanCap?: number }> = input.includeEligible
    ? isolated('Eligible for release', async () => {
      const basis = 'The release preview: status completed, releaseStatus pending, paidAt ≤ now − hold time, less rows the release job withholds (approval, integrity, dispute), valued at net − manual − partial reversals'
      const pv = await computeReleasePreview()
      if (pv.eligibleState !== 'incomplete') {
        return { valuePaise: pv.eligibleAmountPaise, count: pv.eligibleTransactions, currency: 'INR', state: 'exact', calculatedAt: new Date().toISOString(), basis, issues: [], matchedCount: pv.matchedTransactions ?? null, scanCap: PREVIEW_SCAN_CAP }
      }
      const cutoff = await releaseCutoff()
      const cutoffMs = cutoff.toMillis()
      const [ub, clamp] = await Promise.all([
        readEligibleUpperBound(cutoff),
        // the same rows as the upper-bound query (status completed, pending, paidAt ≤ cutoff): paidAt filtered in memory
        clampOf(build(() => adminDb.collection('platformTransactions').where('status', '==', 'completed').where('releaseStatus', '==', 'pending')),
          row => { const t = row.paidAt as { toMillis?: () => number } | undefined; return !!t && typeof t.toMillis === 'function' && t.toMillis() <= cutoffMs }),
      ])
      // an upper bound must not understate: the per-row clamp is applied; a partial / unreadable correction ⇒ no bound
      const upper = ub.net === null || ub.manual === null || ub.partial === null || !clamp || clamp.capped ? null : Math.max(0, ub.net - ub.manual - ub.partial + clamp.correctionPaise)
      return {
        valuePaise: pv.eligibleAmountPaise, upperBoundPaise: upper, count: pv.eligibleTransactions, currency: 'INR', state: 'lower_bound',
        calculatedAt: new Date().toISOString(), basis,
        issues: [
          `${pv.matchedTransactions ?? 'more than ' + PREVIEW_SCAN_CAP} rows match; the oldest ${pv.scannedTransactions} were evaluated — the value is a lower bound`,
          ...(upper === null ? ['the upper bound could not be read'] : ['the upper bound counts every time-eligible row before approval / integrity / dispute withholding']),
        ],
        matchedCount: pv.matchedTransactions ?? null, scanCap: PREVIEW_SCAN_CAP,
      }
    })
    : Promise.resolve({ ...unavailableMetric('The release preview (on demand)', 'not calculated — request it (it evaluates up to 2,000 rows)'), scanCap: PREVIEW_SCAN_CAP })

  const walletP = isolated('Available wallet balance (balance-based)', async () => {
    const col = adminDb.collection('organizerRevenueWallets')
    const [c, s] = await Promise.all([count(col), sum(col, 'availablePaise')])
    // balance-based: maintained wallet balances, NOT derived from the ledger — shown apart from the requested amount
    return composeSumMetric({ basis: 'Balance-based: Σ organizerRevenueWallets.availablePaise (maintained wallet balances, not derived from the ledger)', count: c, sums: [{ label: 'availablePaise', value: s }] })
  })

  const releasedP = readReleasedMetric(range)
  const recoveredP = readRecoveredDebtMetric(range)
  const paidRangeP = range.fromMs === null || range.toMs === null ? null : isolated('Paid out', async () => {
    const base = build(() => adminDb.collection('settlementRequests').where('status', '==', 'paid').where('paidAt', '>=', ts(range.fromMs!)).where('paidAt', '<', ts(range.toMs!)))
    // completeness: amounts that are numbers (second range field — the declared (status, paidAt, amountPaise) index)
    const [c, ic, s] = await Promise.all([countOf(base), countOf(build(() => numericOnly(base!, 'amountPaise'))), sumOf(base, 'amountPaise')])
    return composeSumMetric({ basis: 'settlementRequests status paid (marked paid by a Super Admin) Σ amountPaise, by paidAt', count: c, indexedCount: ic, sums: [{ label: 'amountPaise', value: s }] })
  })

  const releaseFailuresP = readReleaseFailuresMetric()
  const lastRunP = adminDb.collection('operationsMetrics').doc('release-funds').get().then(s => {
    const rh = s.exists ? s.get('releaseHealth') as Record<string, unknown> | undefined : undefined
    return rh ? { state: typeof rh.lastState === 'string' ? rh.lastState : null, lastRunAt: typeof rh.lastRunAtMs === 'number' ? new Date(rh.lastRunAtMs).toISOString() : null } : null
  }, () => ({ state: 'failed' as const }))

  const payoutReviewP = isolated('Payout requests under review', async () => composeCountMetric(
    'settlementRequests payoutReview.status open — a SUBSET of pending / approved (a refund left the request unbacked)',
    await count(adminDb.collection('settlementRequests').where('payoutReview.status', '==', 'open'))))
  const transferExceptionsP = isolated('Transfer exceptions', async () => composeCountMetric(
    'settlementRequests transferException.status pending_approval — a SUBSET of approved (changed destination, awaiting Super Admin approval)',
    await count(adminDb.collection('settlementRequests').where('transferException.status', '==', 'pending_approval'))))

  const refundLinesP = readRefundExceptionLines()

  const [pendingPart, heldPart, disputeOnly, breakdown, eligible, wallet, released, recovered, paidRange, releaseFailures, lastRun,
    payoutReview, transferExceptions, refundLines, payout, debt] = await Promise.all([
    pendingPartP, heldPartP, disputeOnlyP, breakdownP, eligibleP, walletP, releasedP, recoveredP, paidRangeP, releaseFailuresP, lastRunP,
    payoutReviewP, transferExceptionsP, refundLinesP, payoutTotalsP, debtP,
  ])
  const { failedRefunds, refundRequests, refundOperations } = refundLines

  // A = pending ∪ held (disjoint by releaseStatus) · C = held ∪ dispute-only (disjoint by releaseStatus)
  const pending = addMetrics('Ledger rows not yet released (releaseStatus pending or held, status completed): Σ the release job amount per row (net − manual − partial refund reversals, never negative per row). Held is a subset.', [pendingPart, heldPart])
  const heldTotal = addMetrics('Held total: non-dispute holds (releaseStatus held) + rows still pending but dispute-held — disjoint, each row once', [heldPart, disputeOnly])

  const payoutMetric = (basis: string, countOf: (s: NonNullable<typeof payout.stats>) => number, paiseOf: (s: NonNullable<typeof payout.stats>) => number): Metric => {
    if (payout.state === 'failed' || !payout.stats) return failedMetric(basis, 'payout totals could not be read')
    return { valuePaise: paiseOf(payout.stats), count: countOf(payout.stats), currency: 'INR', state: payout.state === 'incomplete' ? 'incomplete' : 'exact', calculatedAt, basis, issues: payout.issues }
  }
  const paidOut = paidRange ?? payoutMetric('settlementRequests status paid (marked paid by a Super Admin) Σ amountPaise, all time', s => s.paidCount, s => s.paidPaise)

  const debtMetric = (basis: string, c: number | undefined, p: number | undefined): Metric => {
    if (!debt || c === undefined || c < 0 || (p !== undefined && p < 0)) return failedMetric(basis, 'read failed')
    return p === undefined ? composeCountMetric(basis, c) : { valuePaise: p, count: c, currency: 'INR', state: 'exact', calculatedAt, basis, issues: [] }
  }

  return {
    calculatedAt, timezone: 'Asia/Kolkata',
    current: {
      pending,
      held: { total: heldTotal, nonDispute: heldPart, disputeOnly, breakdown },
      eligible,
      awaitingPayout: {
        requested: payoutMetric('Payout requests pending or approved (requested, not yet paid): Σ amountPaise', s => s.pendingCount + s.approvedCount, s => s.outstandingPaise),
        walletAvailable: wallet,
      },
    },
    period: { range, released, recoveredDebt: recovered, paidOut },
    exceptions: {
      releaseFailures, lastScheduledRun: lastRun,
      payoutPending: payoutMetric('Payout requests pending approval: Σ amountPaise', s => s.pendingCount, s => s.pendingPaise),
      payoutApproved: payoutMetric('Payout requests approved, awaiting transfer confirmation (mark paid): Σ amountPaise', s => s.approvedCount, s => s.approvedPaise),
      payoutReview, transferExceptions, failedRefunds, refundRequests, refundOperations,
      refundCoverage: { complete: false, gaps: [...REFUND_COVERAGE_GAPS] },
      cancellationLiabilities: debtMetric('Cancellation liabilities over an already-released net (open / partially refunded): Σ platform exposure', debt?.cancellationExposureCount, debt?.cancellationExposurePaise),
      disputesProtected: debtMetric('Payment disputes with an active hold / reservation: Σ exposure', debt?.disputesProtectedCount, debt?.disputeExposurePaise),
      disputesInReview: debtMetric('Payment disputes awaiting Super Admin review', debt?.disputesNeedingReview, undefined),
      clawbacks: debtMetric('Clawback debt outstanding (open / partially recovered): Σ outstanding', debt?.clawbackOutstandingCount, debt?.clawbackOutstandingPaise),
    },
  }
}
