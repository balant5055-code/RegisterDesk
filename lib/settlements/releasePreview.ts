// The release preview — READ-ONLY, server-only. Extracted from app/api/admin/finance/release-preview/route.ts (P2.1B) so
// the Super Admin Financial Operations overview reuses the SAME computation; the route's response is unchanged.
//
// Eligibility (identical to the release job, lib/settlements/releaseFunds.ts, and the hourly cron):
//   status == 'completed' · releaseStatus == 'pending' · paidAt <= now − settlements.holdHours
// F-01 follow-up — rows the job would hold for approval / integrity review are `withheld`, not eligible (the job's own
// rule, decideApprovalForRows). F-10 — rows held by an open payment dispute are `withheld.disputeHeld`.
// P2.1A — bounded: ≤ PREVIEW_SCAN_CAP rows in the job's order (+1 probe) plus an exact count() of every match
// (eligibleState 'exact' | 'incomplete' — lower bounds); amounts are releasableAmountPaise (the job's own amount); the
// latest MANUAL run is one audit row (latestReleaseState 'failed' when that read fails — never "never run").
//
// Composite index: platformTransactions (status ASC, releaseStatus ASC, paidAt ASC) — the release job's own.

import { AggregateField, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { getSettlementConfig } from '@/lib/settlements/resolveSettlementConfig'
import type { ReleaseStatus } from '@/lib/fees/types'
import { decideApprovalForRows, readHeldSettlementBreakdown, isDisputeHeldRow, type HeldSettlementBreakdown } from '@/lib/settlements/releaseEligibilityRead'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'

/** The most rows one preview evaluates (= the release job's per-run maximum, businessConfig maximumSettlementsPerRun). */
export const PREVIEW_SCAN_CAP = 2000

export interface ReleasePreviewResponse {
  eligibleTransactions: number
  eligibleAmountPaise:  number
  latestReleaseAt:      string | null   // ISO 8601 or null if never run
  /** P2.1A — 'failed': the latest-run read failed (latestReleaseAt null does NOT mean "never run") */
  latestReleaseState?:  'ok' | 'failed'
  /**
   * P2.1A — 'exact': every matching row was evaluated · 'incomplete': more rows match than one preview evaluates —
   * eligibleTransactions / eligibleAmountPaise (and withheld) are LOWER BOUNDS over the scanned rows.
   */
  eligibleState?:       'exact' | 'incomplete'
  /** rows evaluated (≤ PREVIEW_SCAN_CAP) */
  scannedTransactions?: number
  /** every row matching the eligibility query (exact count()); null when that count could not be read */
  matchedTransactions?: number | null
  scanCap?:             number
  /**
   * F-01 follow-up — rows the query matches that the job will NOT release but hold: awaiting organizer approval
   * (legacy rows credited before F-01) or integrity review (registration missing, approval unverified).
   * Excluded from the eligible figures above.
   */
  withheld?: {
    awaitingApproval: { transactions: number; amountPaise: number }
    integrity:        { transactions: number; amountPaise: number }
  }
  /** F-01 follow-up — the rows already held, by kind (a row with several holds counts in each). */
  held?: HeldSettlementBreakdown
  /** F-10 — the last scheduled (hourly) release run, from its recorded health; null when never recorded. */
  scheduledRun?: { state: string | null; lastRunAt: string | null; lastReleasedAt: string | null; oldestOverdueMs: number | null } | null
}

/** The release cutoff: rows paid at or before it have served the hold time (Business Configuration — never drift). */
export async function releaseCutoff(nowMs = Date.now()): Promise<Timestamp> {
  const settlements = await getSettlementConfig()
  return Timestamp.fromMillis(nowMs - settlements.holdHours * 60 * 60 * 1000)
}

const eligibleQueryFor = (cutoff: Timestamp) => adminDb
  .collection('platformTransactions')
  .where('status',        '==', 'completed')
  .where('releaseStatus', '==', 'pending' satisfies ReleaseStatus)
  .where('paidAt',        '<=', cutoff)

/** How the release job will treat one time-eligible row (its own rules, the preview's evidence). */
export type PreviewRowClass = 'eligible' | 'awaiting_approval' | 'integrity' | 'dispute_held'

export interface PreviewRow {
  id: string
  data: Record<string, unknown>
  /** what the job would release for this row (releasableAmountPaise — net less manual / partial refund reversals) */
  amountPaise: number
  classification: PreviewRowClass
  /** the job's approval decision reason, when it holds the row */
  decisionReason: string | null
}

/**
 * P2.1E · the preview's ROWS — the job's query in the job's order (bounded, +1 probe), each classified by the job's own
 * rules (an open dispute hold first, then decideApprovalForRows). computeReleasePreview aggregates exactly these rows.
 * A failure of the scan or of the approval evidence THROWS (never an empty preview).
 */
export async function readPreviewRows(cutoff: Timestamp): Promise<{ rows: PreviewRow[]; complete: boolean }> {
  const probeSnap = await eligibleQueryFor(cutoff).orderBy('paidAt', 'asc').limit(PREVIEW_SCAN_CAP + 1).get()
  const eligibleSnap = { docs: probeSnap.docs.slice(0, PREVIEW_SCAN_CAP) }
  // F-01 follow-up — the release job's own approval / integrity decision for these rows (same pure rule, same
  // evidence): a row the job would hold for approval or integrity review is NOT eligible.
  const decisions = await decideApprovalForRows(eligibleSnap.docs.map(d => ({ id: d.id, data: d.data() as Record<string, unknown> })))
  const rows = eligibleSnap.docs.map((doc): PreviewRow => {
    const data = doc.data() as Record<string, unknown>
    // P2.1A — what the job would release for this row (net less manual / partial refund reversals)
    const amountPaise = releasableAmountPaise(data)
    // F-10 — an open payment dispute holds the row: never eligible (the release job refuses it), shown separately
    if (isDisputeHeldRow(data)) return { id: doc.id, data, amountPaise, classification: 'dispute_held', decisionReason: null }
    const decision = decisions.get(doc.id)
    if (decision?.action === 'hold') return { id: doc.id, data, amountPaise, classification: 'awaiting_approval', decisionReason: decision.reason }
    if (decision?.action === 'integrity_hold') return { id: doc.id, data, amountPaise, classification: 'integrity', decisionReason: decision.reason }
    return { id: doc.id, data, amountPaise, classification: 'eligible', decisionReason: null }
  })
  return { rows, complete: probeSnap.size <= PREVIEW_SCAN_CAP }
}

/**
 * PURE — the preview's totals over classified rows: the eligible count and amount, and the withheld rows by kind. The ONE
 * place these totals are added up — computeReleasePreview (the Release Engine tiles) and the event-wise breakdown
 * (lib/settlements/releaseBreakdown.ts) both call it, so the breakdown reconciles with the tiles by construction.
 */
export function summarizePreviewRows(rows: ReadonlyArray<Pick<PreviewRow, 'classification' | 'amountPaise'>>) {
  let eligibleCount = 0
  let eligiblePaise = 0
  const withheld = { awaitingApproval: { transactions: 0, amountPaise: 0 }, integrity: { transactions: 0, amountPaise: 0 }, disputeHeld: { transactions: 0, amountPaise: 0 } }
  for (const r of rows) {
    const bucket = r.classification === 'dispute_held' ? withheld.disputeHeld : r.classification === 'awaiting_approval' ? withheld.awaitingApproval : r.classification === 'integrity' ? withheld.integrity : null
    if (bucket) { bucket.transactions += 1; bucket.amountPaise += r.amountPaise; continue }
    eligibleCount += 1
    eligiblePaise += r.amountPaise
  }
  return { eligibleCount, eligiblePaise, withheld }
}

/** The release preview (a failure of the bounded eligible scan or the approval evidence THROWS — never an empty preview). */
export async function computeReleasePreview(): Promise<ReleasePreviewResponse> {
  const cutoff = await releaseCutoff()

  // The job's query, in the job's order, bounded (+1 probe row); an exact count of every match; the latest manual run.
  const eligibleQuery = eligibleQueryFor(cutoff)
  const [preview, matchedTransactions, latest] = await Promise.all([
    readPreviewRows(cutoff),
    // async + try: a failure thrown synchronously is caught like a rejected read (reported, never shown as zero / never run)
    (async () => { try { return (await eligibleQuery.count().get()).data().count } catch (err) { console.error('[release-preview] count failed:', err); return null } })(),
    (async () => {
      try { return { ok: true as const, snap: await adminDb.collection('adminAuditLogs').where('action', '==', 'finance.release_funds').orderBy('createdAt', 'desc').limit(1).get() } }
      catch (err) { console.error('[release-preview] latest run read failed:', err); return { ok: false as const } }
    })(),
  ])
  const complete = preview.complete
  const eligibleSnap = { docs: preview.rows }

  // the rows as the job will treat them (readPreviewRows): eligible, or withheld by kind
  const { eligibleCount, eligiblePaise, withheld } = summarizePreviewRows(preview.rows)
  const held = await readHeldSettlementBreakdown()
  const rh = await adminDb.collection('operationsMetrics').doc('release-funds').get().then(s => (s.exists ? s.get('releaseHealth') as Record<string, unknown> | undefined : undefined), () => undefined)
  const isoMs = (v: unknown) => (typeof v === 'number' ? new Date(v).toISOString() : null)
  const scheduledRun = rh ? { state: typeof rh.lastState === 'string' ? rh.lastState : null, lastRunAt: isoMs(rh.lastRunAtMs), lastReleasedAt: isoMs(rh.lastReleasedAtMs),
    oldestOverdueMs: typeof rh.oldestOverdueMs === 'number' ? rh.oldestOverdueMs : null } : null

  // The most recent manual release run: the newest audit row (ONE read)
  let latestReleaseAt: string | null = null
  if (latest.ok) {
    const ts = latest.snap.docs[0]?.get('createdAt') as Timestamp | undefined
    if (ts && typeof ts.toDate === 'function') latestReleaseAt = ts.toDate().toISOString()
  }

  return {
    eligibleTransactions: eligibleCount,
    eligibleAmountPaise:  eligiblePaise,
    latestReleaseAt,
    latestReleaseState:   latest.ok ? 'ok' : 'failed',
    eligibleState:        complete ? 'exact' : 'incomplete',
    scannedTransactions:  eligibleSnap.docs.length,
    matchedTransactions,
    scanCap:              PREVIEW_SCAN_CAP,
    withheld,
    held,
    scheduledRun,
  }
}

/**
 * P2.1B — the UPPER bound of what could be released now when the preview is capped: the releasable amount of EVERY
 * time-eligible row (net − manual − partial reversals, as single-field sums over the job's own query), BEFORE the
 * approval / integrity / dispute withholding the bounded scan applies. Each read: null = failed.
 * Indexes: platformTransactions (status, releaseStatus, paidAt, {netSettlementPaise · manualRefund.reversedNetPaise ·
 * gatewayPartialRefund.reversedNetPaise}).
 */
export async function readEligibleUpperBound(cutoff: Timestamp): Promise<{ net: number | null; manual: number | null; partial: number | null }> {
  const q = eligibleQueryFor(cutoff)
  const sum = async (field: string) => {
    try { return Number((await q.aggregate({ s: AggregateField.sum(field) }).get()).data().s ?? 0) }
    catch (err) { console.error(`[release-preview] upper-bound sum ${field} failed:`, err); return null }
  }
  const [net, manual, partial] = await Promise.all([sum('netSettlementPaise'), sum('manualRefund.reversedNetPaise'), sum('gatewayPartialRefund.reversedNetPaise')])
  return { net, manual, partial }
}
