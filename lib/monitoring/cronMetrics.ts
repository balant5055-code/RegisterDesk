// Cron execution health metrics (Phase G.4). Server-only.
//
// recordCronExecution writes a per-cron health document to operationsMetrics so the
// admin Operations dashboard can show last-success / last-failure / run + failure
// counts. Never throws — monitoring must never break a cron run.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'

export const OPERATIONS_METRICS = 'operationsMetrics'

export interface CronExecutionInput {
  ok:          boolean
  durationMs?: number
  detail?:     string   // short summary of the run (e.g. JSON of the result)
  /** F-08 E — a small structured summary (fixed keys per cron), stored as lastRunInfo. */
  info?:       Record<string, unknown>
}

export interface CronMetricDoc {
  cronName:       string
  lastRunAt:      unknown
  lastSuccessAt?: unknown
  lastFailureAt?: unknown
  runCount:       number
  failureCount:   number
  lastOk:         boolean
  lastDurationMs?: number
  lastDetail?:    string
  /** F-08 E — the last run's structured summary (e.g. effective sweep modes, report completeness). */
  lastRunInfo?:   Record<string, unknown>
  updatedAt:      unknown
}

/**
 * R-B — marks that a run STARTED (lastStartedAt), before any work. A run the platform kills at its maxDuration never
 * reaches recordCronExecution; with this marker such a run is visible (lastStartedAt later than lastRunAt) instead of
 * silent. Never throws, never counts a run (runCount / failureCount stay recordCronExecution's).
 */
export async function recordCronStart(cronName: string): Promise<void> {
  try {
    await adminDb.collection(OPERATIONS_METRICS).doc(cronName).set({ cronName, lastStartedAt: FieldValue.serverTimestamp() }, { merge: true })
  } catch (e) {
    console.error('[recordCronStart] failed (non-fatal):', cronName, e instanceof Error ? e.name : 'error')
  }
}

/** Records one cron run into operationsMetrics/{cronName}. Fire-and-forget safe. */
export async function recordCronExecution(cronName: string, input: CronExecutionInput): Promise<void> {
  try {
    const now = FieldValue.serverTimestamp()
    const update: Record<string, unknown> = {
      cronName,
      lastRunAt: now,
      runCount:  FieldValue.increment(1),
      lastOk:    input.ok,
      updatedAt: now,
    }
    if (input.durationMs !== undefined) update.lastDurationMs = input.durationMs
    if (input.detail !== undefined)     update.lastDetail = input.detail.slice(0, 500)
    if (input.info !== undefined)       update.lastRunInfo = input.info
    if (input.ok) {
      update.lastSuccessAt = now
    } else {
      update.lastFailureAt = now
      update.failureCount  = FieldValue.increment(1)
    }
    await adminDb.collection(OPERATIONS_METRICS).doc(cronName).set(update, { merge: true })
  } catch (e) {
    console.error('[recordCronExecution] failed (non-fatal):', cronName, e)
  }
}
