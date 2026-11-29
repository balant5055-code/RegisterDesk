// GET/POST /api/cron/ops-alerts
//
// GA-5 S2 — pushes CRITICAL operational alerts to the ops inbox (email), closing the
// dashboard-only alerting gap. Delegates to deliverCriticalAlerts, which reuses the
// existing health rules + notification engine and de-dupes delivery. Fail-closed auth.
//
// RD-SRCH-NTF WP2 · CP3 — a BOUNDED run (lib/notifications/recoveryScheduler.ts). Same route, same schedule:
//   0. the run lease — a live lease means another invocation (the cron's curl retry) owns this tick → 200 'overlap';
//   1. P1 recovery, always first, window 12 s (stale-claim sweep, replay drain, purchase reconciliation — rotating);
//   2. P2 critical alerts and P3 outbox drain, in an order that ALTERNATES every run; nothing new starts after 55 s
//      (P3, when first, after 43 s) and no provider attempt starts unless its worst case still fits;
//   3. the lease is released (fenced). Each phase is isolated: one failing never skips the others; 500 only if all fail.
// Attendee / support outbox messages are gated at the message level only (documented exception).

import { NextRequest, NextResponse } from 'next/server'
import { isAuthorizedCron, cronUnauthorized } from '@/lib/cron/auth'
import { withCronMetrics } from '@/lib/cron/withMetrics'
import { deliverCriticalAlerts } from '@/lib/operations/alertDelivery'
import { drainOutbox } from '@/lib/notifications/outbox'
import { flushMonitoring } from '@/lib/monitoring/sentry'
import {
  acquireRunLease, releaseRunLease, runP1, replayOp, withUnitTimeout,
  WORK_DEADLINE_MS, P1_WINDOW_MS, P3_FIRST_DEADLINE_MS, RUN_LEASE_ACQUIRE_TIMEOUT_MS,
} from '@/lib/notifications/recoveryScheduler'
import { sweepOp, reconcileOp } from '@/lib/notifications/purchaseRecovery'

export const dynamic     = 'force-dynamic'
export const maxDuration = 60

const failed = (e: unknown) => ({ error: e instanceof Error ? e.message : 'failed' })

async function handle(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCron(req)) return cronUnauthorized()
  const start = Date.now()
  const end   = start + WORK_DEADLINE_MS
  try {
    const lease = await withUnitTimeout(signal => acquireRunLease(start, signal), RUN_LEASE_ACQUIRE_TIMEOUT_MS)
    if (!lease.ok) {
      console.error('[cron/ops-alerts] run lease unavailable', lease.reason)
      return NextResponse.json({ error: 'run_lease_unavailable' }, { status: 500 })
    }
    if (!lease.value.acquired) return NextResponse.json({ skipped: 'overlap' })
    const { leaseId, fence, order, rotation } = lease.value

    // P1 — recovery first, every run: the stale-claim sweep, the replay drain and purchase reconciliation (CP5),
    // each with its own quota, the leading one rotating per run.
    const sweep = sweepOp(start), replay = replayOp(start), reconcile = reconcileOp(start)
    const recovery = await runP1([sweep, replay, reconcile], rotation, start + P1_WINDOW_MS)
      .then(r => ({ ...r, sweepOutcomes: sweep.outcomes, replayOutcomes: replay.outcomes, reconcileOutcomes: reconcile.outcomes }))
      .catch(failed)

    // P2 / P3 — alternating order.
    const p2 = () => deliverCriticalAlerts(start, end).catch(failed)
    const p3 = (deadlineAt: number) => drainOutbox(50, start, deadlineAt).catch(failed)
    let result: Awaited<ReturnType<typeof p2>>
    let outbox: Awaited<ReturnType<typeof p3>>
    if (order === 'P2_FIRST') { result = await p2(); outbox = await p3(end) }
    else { outbox = await p3(start + P3_FIRST_DEADLINE_MS); result = await p2() }

    await releaseRunLease(leaseId, fence)
    const allFailed = 'error' in result && 'error' in outbox && 'error' in recovery
    return NextResponse.json({ ...result, outbox, recovery, order }, { status: allFailed ? 500 : 200 })
  } catch (err) {
    console.error('[cron/ops-alerts] error:', err)
    return NextResponse.json({ error: 'ops_alerts_failed' }, { status: 500 })
  } finally {
    await flushMonitoring()
  }
}

export const GET  = withCronMetrics('ops-alerts', handle)
export const POST = withCronMetrics('ops-alerts', handle)
