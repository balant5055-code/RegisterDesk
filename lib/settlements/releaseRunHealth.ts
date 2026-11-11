// F-10 · operational health of the HOURLY settlement release (app/api/cron/release-funds). Server-only.
//
// The release itself is unchanged (lib/settlements/releaseFunds.ts). This records, after every scheduled run, WHAT the
// run was — never confusing "released nothing because automatic release is switched off" with a successful release —
// and the signals that tell a persistent problem from a transient one:
//   state                    released | refused (eligible rows, none released) | nothing_due | auto_release_disabled |
//                            settlements_disabled | frozen | failed
//   consecutive*Runs         how many runs IN A ROW stopped on the row cap / the time budget / with refused rows /
//                            failed outright / were disabled (reset by the first run without it)
//   oldestOverdueMs          how long the OLDEST releasable row has waited PAST its eligibility (paidAt + holdHours):
//                            a backlog that keeps growing shows here even when every single run "succeeds".
//                            Rows held by an open payment dispute (F-09 disputeHolds) are not releasable and are
//                            excluded; rows refused for an under-funded pending bucket are included (they are stuck).
// Stored on operationsMetrics/release-funds.releaseHealth (fixed keys every run) in one transaction, so two overlapping
// runs never lose a count. Operations health turns it into warnings (only after RELEASE_HEALTH_PERSISTENT_RUNS runs or
// RELEASE_BACKLOG_ALERT_MS overdue — one transient failure never alerts).

import { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { OPERATIONS_METRICS } from '@/lib/monitoring/cronMetrics'
import type { ReleaseFundsResult } from '@/lib/settlements/releaseFunds'

export type ReleaseRunState = 'released' | 'refused' | 'nothing_due' | 'auto_release_disabled' | 'settlements_disabled' | 'frozen' | 'failed'

/** A warning needs this many consecutive runs (≈ 3 hours on the hourly schedule). */
export const RELEASE_HEALTH_PERSISTENT_RUNS = 3
/** A releasable row overdue this long (≈ three hourly runs past eligibility) is a backlog warning. */
export const RELEASE_BACKLOG_ALERT_MS = 3 * 60 * 60 * 1000
/** Rows read (oldest first) to find the oldest releasable one past dispute-held rows. */
const OVERDUE_SCAN = 25

export interface ReleaseRunHealth {
  lastState: ReleaseRunState
  lastRunAtMs: number
  lastReleasedAtMs: number | null
  lastProcessed: number; lastReleasedAmountPaise: number; lastFailures: number; lastHeld: number
  lastStoppedByRowCap: boolean; lastStoppedByBudget: boolean; lastNotStartedForBudget: number
  consecutiveCappedRuns: number; consecutiveBudgetRuns: number; consecutiveRefusedRuns: number
  consecutiveFailedRuns: number; consecutiveDisabledRuns: number
  oldestOverdueMs: number | null; oldestOverdueTxId: string | null
}

export interface ReleaseRunInput {
  state: ReleaseRunState
  result?: ReleaseFundsResult | null
  oldest?: { overdueMs: number; txId: string } | null
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const streak = (prev: unknown, hit: boolean) => (hit ? n(prev) + 1 : 0)

/** PURE — the health after one run, from the previous health (absent ⇒ a first run). */
export function nextReleaseRunHealth(prev: Partial<ReleaseRunHealth> | null | undefined, run: ReleaseRunInput, nowMs: number): ReleaseRunHealth {
  const r = run.result ?? null
  const ran = run.state === 'released' || run.state === 'refused' || run.state === 'nothing_due'
  return {
    lastState: run.state,
    lastRunAtMs: nowMs,
    lastReleasedAtMs: run.state === 'released' ? nowMs : (typeof prev?.lastReleasedAtMs === 'number' ? prev.lastReleasedAtMs : null),
    lastProcessed: n(r?.processed), lastReleasedAmountPaise: n(r?.releasedAmountPaise), lastFailures: n(r?.failures), lastHeld: n(r?.held),
    lastStoppedByRowCap: r?.stoppedByRowCap === true, lastStoppedByBudget: r?.stoppedByBudget === true, lastNotStartedForBudget: n(r?.notStartedForBudget),
    consecutiveCappedRuns: streak(prev?.consecutiveCappedRuns, ran && r?.stoppedByRowCap === true),
    consecutiveBudgetRuns: streak(prev?.consecutiveBudgetRuns, ran && r?.stoppedByBudget === true),
    consecutiveRefusedRuns: streak(prev?.consecutiveRefusedRuns, ran && n(r?.failures) > 0),
    consecutiveFailedRuns: streak(prev?.consecutiveFailedRuns, run.state === 'failed'),
    consecutiveDisabledRuns: streak(prev?.consecutiveDisabledRuns, run.state === 'auto_release_disabled' || run.state === 'settlements_disabled' || run.state === 'frozen'),
    // a run that could not look (failed / disabled) keeps the last known backlog figure
    oldestOverdueMs: run.oldest !== undefined ? (run.oldest?.overdueMs ?? null) : (typeof prev?.oldestOverdueMs === 'number' ? prev.oldestOverdueMs : null),
    oldestOverdueTxId: run.oldest !== undefined ? (run.oldest?.txId ?? null) : (typeof prev?.oldestOverdueTxId === 'string' ? prev.oldestOverdueTxId : null),
  }
}

/** PURE — the run's state from the settlement policy and the job's result. */
export function releaseRunState(policy: { enabled: boolean; frozen: boolean; autoRelease: boolean }, result: ReleaseFundsResult | null): ReleaseRunState {
  if (!policy.autoRelease) return 'auto_release_disabled'
  if (!policy.enabled) return 'settlements_disabled'
  if (policy.frozen) return 'frozen'
  if (!result) return 'failed'
  if (result.processed > 0) return 'released'
  return result.failures > 0 ? 'refused' : 'nothing_due'
}

/**
 * READ-ONLY — the oldest releasable row still waiting after its eligibility (the release job's own query and order),
 * skipping rows held by an open payment dispute. null: nothing overdue (or nothing found within the scan).
 */
export async function readOldestOverdueRelease(holdHours: number, nowMs = Date.now()): Promise<{ overdueMs: number; txId: string } | null> {
  const holdMs = holdHours * 60 * 60 * 1000
  const snap = await adminDb.collection('platformTransactions')
    .where('status', '==', 'completed').where('releaseStatus', '==', 'pending')
    .where('paidAt', '<=', Timestamp.fromMillis(nowMs - holdMs))
    .orderBy('paidAt', 'asc').limit(OVERDUE_SCAN).get()
  for (const d of snap.docs) {
    if (Object.keys((d.get('disputeHolds') ?? {}) as object).length > 0) continue
    const paid = (d.get('paidAt') as { toMillis?: () => number } | undefined)?.toMillis?.()
    if (typeof paid === 'number') return { overdueMs: Math.max(0, nowMs - (paid + holdMs)), txId: d.id }
  }
  return null
}

/** Record one run's health (transaction on operationsMetrics/release-funds; never throws). */
export async function recordReleaseRunHealth(run: ReleaseRunInput, nowMs = Date.now()): Promise<ReleaseRunHealth | null> {
  const ref = adminDb.collection(OPERATIONS_METRICS).doc('release-funds')
  try {
    return await adminDb.runTransaction(async tx => {
      const snap = await tx.get(ref)
      const next = nextReleaseRunHealth(snap.exists ? snap.get('releaseHealth') as Partial<ReleaseRunHealth> : null, run, nowMs)
      tx.set(ref, { releaseHealth: next }, { merge: true })
      return next
    })
  } catch (e) {
    console.error('[releaseRunHealth] not recorded (non-fatal):', e instanceof Error ? e.message : e)
    return null
  }
}
