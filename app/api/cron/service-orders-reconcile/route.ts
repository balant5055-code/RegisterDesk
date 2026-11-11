// GET/POST /api/cron/service-orders-reconcile
//
// Financial remediation Phase 3 — every 10 minutes (Group B, financial recovery): finds capacity-change
// and add-on payments Razorpay CAPTURED that the browser confirm and the webhook never applied, and
// settles each through the shared settlement (applied once, or durably held for Super Admin review)
// — lib/licensing/serviceOrderSweep.ts. An unknown or authorised-only gateway status is left unresolved
// and reported. Never refunds, never touches a wallet.
//
// OP-A3 · LIC-8 — AFTER the sweep, abandoned licence-family checkouts older than 30 minutes are expired
// (lib/licensing/licenceOrderExpiry.ts) — only on an affirmative "nothing captured or authorised" from the gateway, by
// a conditional transaction; a later payment is HELD like any superseded checkout. Its own switch,
// LICENCE_ORDER_EXPIRY_MODE (report-only unless exactly 'enforce', the shared parser); bounded per tick (lookups +
// wall-clock deadline) and skipped when the sweep halted on the gateway.
//
// MODE: report-only unless SERVICE_ORDER_SWEEP_MODE=enforce is set on the deployment (F-08: parsed by lib/cron/sweepMode.ts —
// trimmed, lower-cased, exactly `enforce`; anything else reports). A report run makes the gateway lookups and returns what
// it WOULD settle; its only write is its own report state (coverage across runs) — review `coverage` before enforcing.
// F-05 — captured licence ACTIVATION payments have their own switch, LICENCE_ACTIVATION_SWEEP_MODE (report by default).
// The response carries `effectiveModes` and the activation outcome counts; one structured log line per run says the same.
// F-08 E — the effective modes and the report completeness are also recorded on the cron's metrics document
// (operationsMetrics/service-orders-reconcile.lastRunInfo) and shown by Operations health.
//
// Reuses the existing cron infrastructure (isAuthorizedCron fail-closed auth + withCronMetrics).
// Scheduled in .github/workflows/cron-recovery.yml. Auth: `Authorization: Bearer <CRON_SECRET>`.

import { NextRequest, NextResponse } from 'next/server'
import { isAuthorizedCron, cronUnauthorized } from '@/lib/cron/auth'
import { withCronMetrics, attachCronRunInfo } from '@/lib/cron/withMetrics'
import { captureFinancialError, flushMonitoring } from '@/lib/monitoring/sentry'
import { sweepServiceOrders } from '@/lib/licensing/serviceOrderSweep'
import { parseSweepMode } from '@/lib/cron/sweepMode'
import { expireAbandonedLicenceOrders } from '@/lib/licensing/licenceOrderExpiry'

export const dynamic     = 'force-dynamic'
export const maxDuration = 60

const MAX_PER_TICK = 200

/** Enforcing is an explicit deployment decision; anything else is report-only (F-08 — the shared parser). */
export const serviceOrderSweepMode = (v: string | undefined) => parseSweepMode(v)
/**
 * F-05 — captured ACTIVATION payments are settled by the sweep only when LICENCE_ACTIVATION_SWEEP_MODE is 'enforce'
 * (case / whitespace-insensitive, the same shared parser as every sweep switch); anything else — including unset — reports only.
 */
export const licenceActivationSweepMode = (v: string | undefined) => parseSweepMode(v)
/** OP-A3 · LIC-8 — abandoned-checkout expiry: 'enforce' only when explicitly set; anything else reports. */
export const licenceOrderExpiryMode = (v: string | undefined) => parseSweepMode(v)
const EXPIRY_LOOKUPS_PER_TICK = 5
const EXPIRY_DEADLINE_MS = 50_000

async function handle(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCron(req)) return cronUnauthorized()
  const startedAt = Date.now()
  try {
    const result = await sweepServiceOrders({
      limit: MAX_PER_TICK, mode: serviceOrderSweepMode(process.env.SERVICE_ORDER_SWEEP_MODE),
      activationMode: licenceActivationSweepMode(process.env.LICENCE_ACTIVATION_SWEEP_MODE),
    })
    // OP-A3 · LIC-8 — expiry after the settlement sweep (a captured payment is settled before its order could expire).
    let expiry: Awaited<ReturnType<typeof expireAbandonedLicenceOrders>> | null = null
    if (!result.gatewayHalted) {
      try {
        expiry = await expireAbandonedLicenceOrders({ mode: licenceOrderExpiryMode(process.env.LICENCE_ORDER_EXPIRY_MODE), maxLookups: EXPIRY_LOOKUPS_PER_TICK, deadlineAtMs: startedAt + EXPIRY_DEADLINE_MS })
      } catch (err) {
        captureFinancialError(err, { scope: 'cron.licence_order_expiry' })
      }
    }
    const effectiveModes = { serviceOrders: result.mode, licenceActivation: result.activation?.mode ?? 'off' }
    const expiryRanAs = expiry?.mode ?? 'skipped'
    console.info('[cron/service-orders-reconcile] run', {
      ...effectiveModes, skipped: result.skipped, activationSkipped: result.activation?.skipped ?? null,
      activated: result.activation?.activated ?? 0, recorded: result.activation?.recorded ?? 0,
      unresolved: result.activation?.unresolved ?? 0, capped: result.activation?.capped ?? false,
      recoveryOpen: result.activation?.recovery.open ?? 0, recoveryResolved: result.activation?.recovery.resolved ?? 0,
    })
    await flushMonitoring()
    const res = NextResponse.json({ ...result, effectiveModes, licenceOrderExpiry: expiry })
    // F-08 E — fixed keys every run (a merge never leaves a stale value behind)
    attachCronRunInfo(res, {
      serviceOrders: result.mode, licenceActivation: effectiveModes.licenceActivation, skipped: result.skipped,
      reportComplete: result.coverage ? result.coverage.complete : null, reportClean: result.coverage ? result.coverage.clean : null,
      reportOldestCycleCompletedAtMs: result.coverage?.oldestCycleCompletedAtMs ?? null,
      activationReportComplete: result.activation ? result.activation.complete : null,
      serviceRecoveryOpen: result.recovery.open, activationRecoveryOpen: result.activation?.recovery.open ?? null,
      unresolved: result.unresolved, planned: result.planned.length, gatewayHalted: result.gatewayHalted,
      licenceOrderExpiry: expiryRanAs, expiryDue: expiry?.due ?? null, expiryExpired: expiry?.expired ?? null,
      expiryWouldExpire: expiry?.wouldExpire ?? null, expiryKept: expiry ? expiry.kept.captured + expiry.kept.authorized + expiry.kept.unknown : null,
    })
    return res
  } catch (err) {
    captureFinancialError(err, { scope: 'cron.service_orders_reconcile' })
    await flushMonitoring()
    return NextResponse.json({ error: 'reconciliation failed' }, { status: 500 })
  }
}

export const GET  = withCronMetrics('service-orders-reconcile', handle)
export const POST = withCronMetrics('service-orders-reconcile', handle)
