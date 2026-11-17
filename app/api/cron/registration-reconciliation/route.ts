// GET/POST /api/cron/registration-reconciliation
//
// Drains pending registrationFinancialReconciliation records — registrations
// whose POST-COMMIT wallet credit + ledger write failed transiently. Replays the
// atomic, idempotent recordPlatformTransactionAndCredit, so the organizer is
// credited exactly once and no refund/registration state is ever touched.
//
// Auth: Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`. Fail-closed
// when CRON_SECRET is unset.
//
// R-B · BOUNDED EXECUTION. The platform kills this function at maxDuration (60 s): work still running then was lost
// silently and its monitoring record never written, and the capture sweep alone (up to 200 sequential, unbounded gateway
// reads) could consume it all. Now:
//   • ONE elapsed-time deadline (RUN_BUDGET_MS less RESERVE_MS for monitoring + the response); each step gets its share
//     of what is LEFT (never more than its own cap) and is not started at all without its minimum — it is then
//     'deferred' (neither failed nor done: its records stay due, the next run — 10 min later — takes them);
//   • every gateway read is time-bounded and never outlives the deadline (a timeout is inconclusive: re-checked later,
//     never a failure, never "unpaid");
//   • every step has its OWN failure boundary (a throw is recorded and the run continues with the next INDEPENDENT step);
//     a step whose prerequisite did not succeed is skipped (the hold closures wait for the reversals they depend on);
//   • the run is recorded twice: a start marker before any work, and per-step status / duration / deferred counts at
//     the end (operationsMetrics/registration-reconciliation.lastRunInfo) — error NAMES only, never messages.
// The order is unchanged: the capture sweep first (it CREATES registrations the credit drain and the ledger sweep then
// verify, so a recovered capture is credited on the same run), the stranded-capture pass and event-cancellation drain last.
// After them: the event-update notice drain (EMAIL-REL-2), then the refund-mirror reconciliation (R-E), the final step.
// Batch 7.1 — every step now honours its share: the credit / reversal / hold-closure / ledger drains take a deadline and
// a cap (they used to run unbounded once started), and the event-cancellation drain stops within one registration of its
// deadline and leaves the refund mirror a reserve. The order, the 60 s budget and the 12 s reserve are unchanged.

import { NextRequest, NextResponse } from 'next/server'
import { retryPendingRegistrationFinancials, retryPendingRefundLedgerReversals, retryPendingRefundHoldClosures, recoverUncreditedRegistrations, recoverCapturedPaymentIntents, recoverStrandedCaptures } from '@/lib/payments/registrationReconciliation'
import { isAuthorizedCron, cronUnauthorized } from '@/lib/cron/auth'
import { captureFinancialError, flushMonitoring } from '@/lib/monitoring/sentry'
import { recordCronExecution, recordCronStart } from '@/lib/monitoring/cronMetrics'
import { cronBudget, runStep, type StepRecord } from '@/lib/cron/executionBudget'

export const dynamic     = 'force-dynamic'
export const maxDuration = 60

const CRON_NAME = 'registration-reconciliation'
/** the platform's hard limit for this function (= maxDuration) */
const RUN_BUDGET_MS = 60_000
/** kept free after the last step may START: monitoring writes, the response, and one in-flight gateway read's overrun */
const RESERVE_MS = 12_000
/** EMAIL-REL-2 event-update notices: the least worth starting with, and the most they may take (their original cap) */
const EVENT_UPDATE_NOTICES_MIN_MS = 2_000
const EVENT_UPDATE_NOTICES_MAX_MS = 10_000
/** left untouched for the refund-mirror step that follows: originally sized for a pass that checked the clock once per
 *  page (≤ 100 sequential outbox creates) — one page's overrun (≤ 5 s) plus the mirror's own 1 s minimum. Batch 7.1: the
 *  pass now checks before every registration (overrun ≤ one create); the reserve is kept unchanged, so the notice
 *  drain's start / deferral thresholds are exactly what they were. */
const EVENT_UPDATE_NOTICES_MIRROR_RESERVE_MS = 6_000
/**
 * Batch 7.1 (M-5) — the four drains that used to ignore the budget once started now stop at their deadline (no record is
 * started past it) and each may take at most this much of what is left, so none can consume the time of the steps after
 * it. Their records stay due; the next run (10 min later) resumes them.
 */
const CREDITS_MAX_MS        = 8_000
const REVERSALS_MAX_MS      = 6_000
const HOLD_CLOSURES_MAX_MS  = 4_000
const LEDGER_SWEEP_MAX_MS   = 6_000
/**
 * Batch 7.1 (H-2) — the event-cancellation drain stops within one registration of its deadline. It is handed what is
 * left MINUS this tail reserve (the refund mirror's 1 s minimum + one registration's overrun), so a cancellation backlog
 * can never starve the refund mirror; with less than its own 2 s + the reserve left it is deferred (the release job keeps
 * refusing that event's payouts until its pass completes, so a deferral is always safe).
 */
const EVENT_CANCELLATIONS_MIN_MS      = 2_000
const EVENT_CANCELLATIONS_MAX_MS      = 20_000
const EVENT_CANCELLATIONS_TAIL_RESERVE_MS = 3_000

async function handle(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCron(req)) return cronUnauthorized()
  const budget = cronBudget(RUN_BUDGET_MS, RESERVE_MS)
  const steps: Record<string, StepRecord> = {}
  const result: Record<string, unknown> = {}
  let fatal: string | null = null
  await recordCronStart(CRON_NAME).catch(() => undefined)   // never blocks the run
  const fail = (scope: string) => (err: unknown) => captureFinancialError(err, { scope: `cron.registration_reconciliation.${scope}` })
  try {
    // RD-PAY-P0-3 — FIRST: recover captures the browser never settled and the webhook
    // never told us about. This runs before the ledger sweep on purpose: it CREATES the
    // registrations whose ledgers that sweep then verifies, so a capture recovered on this
    // run is credited on the same run rather than waiting for the next one.
    result.captureSweep = await runStep(steps, budget, 'captureSweep', { minMs: 3_000, maxMs: 20_000 },
      ({ deadlineAtMs }) => recoverCapturedPaymentIntents(200, { deadlineAtMs }), fail('capture_sweep'), r => r.deferredForNextRun)
    result.credits = await runStep(steps, budget, 'credits', { minMs: 1_000, maxMs: CREDITS_MAX_MS },
      ({ deadlineAtMs }) => retryPendingRegistrationFinancials(100, { deadlineAtMs }), fail('credits'), r => r.deferredForNextRun)
    result.reversals = await runStep(steps, budget, 'reversals', { minMs: 1_000, maxMs: REVERSALS_MAX_MS },
      ({ deadlineAtMs }) => retryPendingRefundLedgerReversals(100, { deadlineAtMs }), fail('reversals'), r => r.deferredForNextRun)
    // M1 — settlement refund-hold closures that failed or waited for a reversal: AFTER the reversals, and only when that
    // drain succeeded (a closure depends on its reversal). Evidence-gated, audited, idempotent; moves no money.
    result.holdClosures = await runStep(steps, budget, 'holdClosures', { minMs: 1_000, maxMs: HOLD_CLOSURES_MAX_MS, requires: ['reversals'] },
      ({ deadlineAtMs }) => retryPendingRefundHoldClosures(100, { deadlineAtMs }), fail('hold_closures'), r => r.deferredForNextRun)
    // PL-A5 · P2-04 — full refunds stuck refund_pending > 30 min whose webhook never arrived: the GATEWAY's own refund
    // record is read and a terminal outcome applied through the existing webhook handler (≤ 6 checks, ≤ 12 s of what is
    // left). The import is inside the step, so a module-load failure is contained too.
    result.refundFinalizer = await runStep(steps, budget, 'refundFinalizer', { minMs: 2_000, maxMs: 12_000 },
      ({ budgetMs }) => import('@/lib/refunds/pendingRefundFinalizer').then(m => m.finalizeStalledRefunds({ budgetMs })),
      fail('refund_finalizer'), r => r.deferredForNextRun)
    // R-D — PARTIAL refunds whose webhook never arrived (the registration stays paid, so the pass above cannot see them):
    // independent of the pass above (a failure there never skips this one), and given only what is left (≤ 12 s).
    result.partialRefundFinalizer = await runStep(steps, budget, 'partialRefundFinalizer', { minMs: 2_000, maxMs: 12_000 },
      ({ budgetMs }) => import('@/lib/refunds/pendingRefundFinalizer').then(m => m.finalizeStalledPartialRefunds({ budgetMs })),
      fail('partial_refund_finalizer'), r => r.deferredForNextRun)
    // RD-PAY-GA-01A — self-heal paid registrations missing their ptx_ ledger (the residual
    // hard-kill window that leaves no reconciliation record). Idempotent + cursor-bounded.
    result.ledgerSweep = await runStep(steps, budget, 'ledgerSweep', { minMs: 1_000, maxMs: LEDGER_SWEEP_MAX_MS },
      ({ deadlineAtMs }) => recoverUncreditedRegistrations(500, { deadlineAtMs }), fail('ledger_sweep'), r => r.deferredForNextRun)
    // F-01 follow-up — LATE, and isolated: captures the sweep's 24 h window no longer covers (stranded cases,
    // re-verified at the gateway: at most 25 calls a run, each case at most every 6 h; never refunds). Nothing
    // above depends on it, and a failure here can no longer stop the credit, reversal and ledger drains.
    result.strandedCaptures = await runStep(steps, budget, 'strandedCaptures', { minMs: 2_000, maxMs: 10_000 },
      ({ deadlineAtMs }) => recoverStrandedCaptures(25, Date.now(), { deadlineAtMs }), fail('stranded_captures'), r => r.deferredForNextRun)
    // F-07 — resume event-cancellation protection passes still running (isolated; loaded inside the step)
    result.eventCancellations = await runStep(steps, budget, 'eventCancellations',
      { minMs: EVENT_CANCELLATIONS_MIN_MS + EVENT_CANCELLATIONS_TAIL_RESERVE_MS,
        maxMs: Math.max(0, Math.min(EVENT_CANCELLATIONS_MAX_MS, budget.remainingMs() - EVENT_CANCELLATIONS_TAIL_RESERVE_MS)) },
      ({ budgetMs }) => import('@/lib/registrations/eventCancellationProtection').then(m => m.drainEventCancellationProtections({ budgetMs })),
      fail('event_cancellation_protection'), r => r.deferredForNextRun)
    // EMAIL-REL-2 — resume attendee event-update notices still staging (not money; isolated, loaded inside the step).
    // It must never starve the refund-mirror step after it: it starts only when its own minimum PLUS the mirror's
    // reserve is left, and is handed at most what is left minus that reserve (capped at its original 10 s).
    result.eventUpdateNotices = await runStep(steps, budget, 'eventUpdateNotices',
      { minMs: EVENT_UPDATE_NOTICES_MIN_MS + EVENT_UPDATE_NOTICES_MIRROR_RESERVE_MS,
        maxMs: Math.max(0, Math.min(EVENT_UPDATE_NOTICES_MAX_MS, budget.remainingMs() - EVENT_UPDATE_NOTICES_MIRROR_RESERVE_MS)) },
      ({ budgetMs }) => import('@/lib/notifications/attendeeEventNotices').then(m => m.drainEventUpdateNotices({ budgetMs })),
      fail('event_update_notices'))
    // R-E — the registration's gateway-refund MIRROR recomputed from the authoritative intent tally: raised only with
    // complete refund evidence, never lowered, never an increment; anything contradictory is flagged for review. LAST
    // (it only reads what the steps above counted) and isolated; cursor-paged, so a deferred run resumes where it stopped.
    result.refundMirror = await runStep(steps, budget, 'refundMirror', { minMs: 1_000, maxMs: 8_000 },
      ({ budgetMs }) => import('@/lib/refunds/refundMirrorReconciliation').then(m => m.reconcileRefundMirrors({ budgetMs })),
      fail('refund_mirror'), r => r.deferred)
  } catch (err) {
    // runStep never throws: only a fault in this handler itself lands here
    fatal = err instanceof Error ? err.name : 'error'
    captureFinancialError(err, { scope: 'cron.registration_reconciliation' })
  }

  const errored = Object.entries(steps).filter(([, s]) => s.status === 'error').map(([k]) => k)
  const deferred = Object.entries(steps).filter(([, s]) => s.status === 'deferred').map(([k]) => k)
  const skipped = Object.entries(steps).filter(([, s]) => s.status === 'skipped_dependency').map(([k]) => k)
  const budgetExhausted = deferred.length > 0 || Object.values(result).some(r => !!r && typeof r === 'object' && ((r as { stoppedByDeadline?: unknown }).stoppedByDeadline === true || (r as { stoppedByBudget?: unknown }).stoppedByBudget === true))
  const ok = !fatal && errored.length === 0 && skipped.length === 0
  const overall = fatal ? 'failed' : errored.length || skipped.length ? 'degraded' : budgetExhausted ? 'ok_deferred' : 'ok'
  const finishedAtMs = Date.now()
  const info = {
    overall, budgetExhausted, startedAtMs: budget.startedAtMs, finishedAtMs, durationMs: finishedAtMs - budget.startedAtMs,
    deadlineMs: budget.deadlineAtMs - budget.startedAtMs, steps, ...(fatal ? { fatal } : {}),
  }
  // Monitoring never hides the run's own outcome: it cannot throw (recordCronExecution swallows its errors), and the
  // response below is built from the run's results, not from whether monitoring succeeded.
  try {
    await recordCronExecution(CRON_NAME, {
      ok, durationMs: finishedAtMs - budget.startedAtMs, info,
      detail: JSON.stringify({ overall, errored, deferred, skipped, budgetExhausted }),
    })
  } catch (err) {
    console.error('[registration-reconciliation] monitoring record failed (the run result stands):', err instanceof Error ? err.name : 'error')
  }
  try { await flushMonitoring() } catch { /* monitoring transport — never the run's outcome */ }

  // A step that did not produce a result is still REPORTED in its place (P2-3: a failing step is reported, never hidden):
  // its status, and for a throw its error NAME (a message may carry gateway payloads or identifiers — never echoed).
  for (const [name, s] of Object.entries(steps)) {
    if (result[name] == null) result[name] = { status: s.status, ...(s.error ? { error: s.error } : {}) }
  }
  if (fatal) return NextResponse.json({ error: 'cron_failed', steps, budgetExhausted }, { status: 500 })
  // P2-3 — the run ANSWERS (200) whenever it ran to the end: a failed step is isolated, reported here and recorded as a
  // failed run in operationsMetrics (ok: false); only a fault in the handler itself answers 500.
  return NextResponse.json({ ...result, steps, overall, budgetExhausted })
}

export async function GET(req: NextRequest):  Promise<NextResponse> { return handle(req) }
export async function POST(req: NextRequest): Promise<NextResponse> { return handle(req) }
