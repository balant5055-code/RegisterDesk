// GET/POST /api/cron/registration-reconciliation
//
// Drains pending registrationFinancialReconciliation records — registrations
// whose POST-COMMIT wallet credit + ledger write failed transiently. Replays the
// atomic, idempotent recordPlatformTransactionAndCredit, so the organizer is
// credited exactly once and no refund/registration state is ever touched.
//
// Auth: Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`. Fail-closed
// when CRON_SECRET is unset.

import { NextRequest, NextResponse } from 'next/server'
import { retryPendingRegistrationFinancials, retryPendingRefundLedgerReversals, retryPendingRefundHoldClosures, recoverUncreditedRegistrations, recoverCapturedPaymentIntents, recoverStrandedCaptures } from '@/lib/payments/registrationReconciliation'
import { isAuthorizedCron, cronUnauthorized } from '@/lib/cron/auth'
import { captureFinancialError, flushMonitoring } from '@/lib/monitoring/sentry'
import { recordCronExecution } from '@/lib/monitoring/cronMetrics'

export const dynamic     = 'force-dynamic'
export const maxDuration = 60

async function handle(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCron(req)) return cronUnauthorized()
  let ok = false, detail = ''
  try {
    // RD-PAY-P0-3 — FIRST: recover captures the browser never settled and the webhook
    // never told us about. This runs before the ledger sweep on purpose: it CREATES the
    // registrations whose ledgers that sweep then verifies, so a capture recovered on this
    // run is credited on the same run rather than waiting for the next one.
    const captureSweep = await recoverCapturedPaymentIntents(200)
    const credits   = await retryPendingRegistrationFinancials(100)
    const reversals = await retryPendingRefundLedgerReversals(100)
    // M1 — settlement refund-hold closures that failed or waited for a reversal (after the reversals).
    // Evidence-gated, audited, idempotent; moves no money.
    const holdClosures = await retryPendingRefundHoldClosures(100)
    // PL-A5 · P2-04 — full refunds stuck refund_pending > 30 min whose webhook never arrived: the GATEWAY's own refund
    // record is read and a terminal outcome applied through the existing webhook handler (≤ 6 checks, 12 s). Isolated:
    // a failure here never stops the passes below.
    // (the import is inside the chain, so a module-load failure is contained too)
    const refundFinalizer = await import('@/lib/refunds/pendingRefundFinalizer')
      .then(m => m.finalizeStalledRefunds())
      .catch(err => { captureFinancialError(err, { scope: 'cron.refund_finalizer' }); return { error: 'refund_finalizer_failed' } })
    // RD-PAY-GA-01A — self-heal paid registrations missing their ptx_ ledger (the residual
    // hard-kill window that leaves no reconciliation record). Idempotent + cursor-bounded.
    const ledgerSweep = await recoverUncreditedRegistrations(500)
    // F-01 follow-up — LAST, and isolated: captures the sweep's 24 h window no longer covers (stranded cases,
    // re-verified at the gateway: at most 25 calls a run, each case at most every 6 h; never refunds). Nothing
    // above depends on it, and a failure here can no longer stop the credit, reversal and ledger drains.
    let strandedCaptures: Awaited<ReturnType<typeof recoverStrandedCaptures>> | { error: string }
    try {
      strandedCaptures = await recoverStrandedCaptures(25)
    } catch (err) {
      captureFinancialError(err, { scope: 'cron.registration_reconciliation.stranded_captures' })
      strandedCaptures = { error: err instanceof Error ? err.message : 'stranded_captures_failed' }
    }
    // F-07 — resume event-cancellation protection passes still running (isolated: never stops the drains above)
    let eventCancellations: Record<string, unknown>
    try {
      // loaded here (not at the top) so this step stays isolated: nothing it loads can stop the drains above
      const { drainEventCancellationProtections } = await import('@/lib/registrations/eventCancellationProtection')
      eventCancellations = await drainEventCancellationProtections({ budgetMs: 20_000 })
    } catch (err) {
      captureFinancialError(err, { scope: 'cron.registration_reconciliation.event_cancellation_protection' })
      eventCancellations = { error: err instanceof Error ? err.message : 'event_cancellation_protection_failed' }
    }
    const result = { captureSweep, strandedCaptures, credits, reversals, holdClosures, refundFinalizer, ledgerSweep, eventCancellations }
    ok = true; detail = JSON.stringify(result)
    return NextResponse.json(result)
  } catch (err) {
    detail = err instanceof Error ? err.message : 'error'
    captureFinancialError(err, { scope: 'cron.registration_reconciliation' })
    return NextResponse.json({ error: 'cron_failed' }, { status: 500 })
  } finally {
    await recordCronExecution('registration-reconciliation', { ok, detail }).catch(() => {})
    await flushMonitoring()
  }
}

export async function GET(req: NextRequest):  Promise<NextResponse> { return handle(req) }
export async function POST(req: NextRequest): Promise<NextResponse> { return handle(req) }
