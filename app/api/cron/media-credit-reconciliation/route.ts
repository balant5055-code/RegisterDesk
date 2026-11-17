// GET/POST /api/cron/media-credit-reconciliation
//
// The Media Credits financial scheduler. Drains BOTH queues and reports orphans:
//   • captured purchases whose credits were never granted   (MC-04's `paid` parking)
//   • approved refunds whose payout never completed          (MC-05's `approved` parking)
//
// Auth: `Authorization: Bearer <CRON_SECRET>`, fail-closed — the same gate every other cron
// route uses. This endpoint moves real money, so an unauthenticated call must not reach the
// drains at all.
//
// SAFE TO RUN REPEATEDLY. Grants are idempotent on `purchase:{purchaseId}`; refund payouts
// ask Razorpay whether a refund tagged with our refundId already exists and adopt it rather
// than creating a second one. Overlapping invocations therefore cannot double-pay.
//
// A drain never throws into the response: individual failures are counted and left in place
// for the next tick, so one poisoned record cannot stop the queue.

import { NextRequest, NextResponse } from 'next/server'
import { isAuthorizedCron, cronUnauthorized } from '@/lib/cron/auth'
import { captureFinancialError, captureError, flushMonitoring } from '@/lib/monitoring/sentry'
import { recordCronExecution } from '@/lib/monitoring/cronMetrics'
import { runReconciliation } from '@/features/media-credits/services/reconciliation'
import { recoverMissingPaidNotices } from '@/features/media-credits/services/refundNotifications'
import { getCreditPolicy } from '@/features/media-credits/services'

export const dynamic     = 'force-dynamic'
export const maxDuration = 60

const CRON_NAME = 'media-credit-reconciliation'
/**
 * Batch 7.1 (M-7) — ONE envelope for the whole run (it used to be 45 s for the reconciliation ALONE, after an unbounded
 * notice recovery). The paid-notice recovery may take at most NOTICE_RECOVERY_MAX_MS; the reconciliation gets what is left
 * of RUN_WORK_BUDGET_MS. The rest of maxDuration (≥ 15 s) stays free for monitoring and the response.
 */
const RUN_WORK_BUDGET_MS      = 45_000
const NOTICE_RECOVERY_MAX_MS  = 8_000
/** Below this the reconciliation is not started this run (deferred, not failed — its queues stay due). */
const RECONCILIATION_MIN_MS   = 5_000

async function handle(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCron(req)) return cronUnauthorized()
  const startedAtMs = Date.now()

  let ok = false, detail = ''
  // Phase 5C.1 — recovers a settled refund's missing PAID notice (a crash between markSettled and its enqueue).
  // Notification-only: no gateway, no refund / wallet / ledger / claim write. Runs BEFORE the credits check on
  // purpose: a legacy approved refund can still be settled (admin retry) while credits are off, and its notice
  // must not be lost. Its own guard — a failure here never touches the financial drain below.
  let paidNotices: Awaited<ReturnType<typeof recoverMissingPaidNotices>> | null = null
  try { paidNotices = await recoverMissingPaidNotices({ deadlineAtMs: startedAtMs + NOTICE_RECOVERY_MAX_MS }) } catch (err) {
    captureError(err, { scope: 'cron.media_credit_reconciliation.paid_notices', area: 'notifications' })
  }
  const noticeDetail = paidNotices
    ? ` paidNotices=${paidNotices.enqueued}+${paidNotices.existing}/${paidNotices.scanned}${paidNotices.failed ? ` failed=${paidNotices.failed}` : ''}${paidNotices.stoppedByDeadline ? ' deferred' : ''}`
    : ' paidNotices=error'
  try {
    // With credits off there is nothing to reconcile and no reason to scan. Reported as a
    // successful no-op so the monitoring stays green rather than looking like a dead cron.
    if (!(await getCreditPolicy()).creditsEnabled) {
      ok = true; detail = `skipped:credits_disabled${noticeDetail}`
      return NextResponse.json({ skipped: true, reason: 'credits_disabled', paidNotices })
    }

    // Budget stays under `maxDuration` so the run finishes and reports rather than being
    // killed mid-drain with nothing recorded. Batch 7.1 — what is LEFT of the run's envelope after the notice recovery.
    const reconciliationBudgetMs = RUN_WORK_BUDGET_MS - (Date.now() - startedAtMs)
    if (reconciliationBudgetMs < RECONCILIATION_MIN_MS) {
      ok = true; detail = `deferred:budget${noticeDetail}`
      return NextResponse.json({ deferred: true, reason: 'budget', paidNotices })
    }
    const result = await runReconciliation({ limit: 100, budgetMs: reconciliationBudgetMs })
    ok = true
    detail = `grants=${result.grants.resolved}/${result.grants.scanned} `
           + `refundsAwaitingManualPayout=${result.refundsAwaitingManualPayout} `
           + `orphans=${result.orphans.unrecordedPaidPurchases.length + result.orphans.stuckRefunds.length}`
           + noticeDetail
    return NextResponse.json({ ...result, paidNotices })
  } catch (err) {
    detail = err instanceof Error ? err.message : 'error'
    captureFinancialError(err, { scope: 'cron.media_credit_reconciliation' })
    return NextResponse.json({ error: 'cron_failed' }, { status: 500 })
  } finally {
    await recordCronExecution(CRON_NAME, { ok, detail }).catch(() => {})
    await flushMonitoring()
  }
}

export async function GET(req: NextRequest):  Promise<NextResponse> { return handle(req) }
export async function POST(req: NextRequest): Promise<NextResponse> { return handle(req) }
