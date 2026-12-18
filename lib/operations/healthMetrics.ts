// Operations health aggregation (Phase G.4). Server-only, READ-ONLY.
//
// Builds the admin Operations dashboard snapshot. Uses Firestore count()
// aggregation queries (one cheap aggregation read each, no document reads) for
// every counter, plus a handful of tiny limit-1 / small-scan reads for "oldest"
// and "stuck" figures. Does not touch any business logic.

import { FieldPath, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { PRINT_BADGE_ROUNDS, STALE_ROUND_MS } from '@/lib/printAssets/badgeBilling/decisions'
import { OPERATIONS_METRICS, type CronMetricDoc } from '@/lib/monitoring/cronMetrics'
import { REFUND_HOLD_MIN_RELEASE_AGE_MS } from '@/lib/licensing/licenceRefundHold'
import { readHeldSettlementBreakdown, countDisputeHeldSettlements } from '@/lib/settlements/releaseEligibilityRead'
import { RELEASE_HEALTH_PERSISTENT_RUNS, RELEASE_BACKLOG_ALERT_MS } from '@/lib/settlements/releaseRunHealth'
import { readDebtTotals } from '@/lib/settlements/debtTotals'

type Query = FirebaseFirestore.Query

// ─── F-01 follow-up · captured-payment holds ─────────────────────────────────
// failedRefunds holds three kinds of CAPTURED payment that were deliberately not refunded (settleCapturedRegistration
// CapturedHoldKind). They are counted by kind and state — never as ordinary failed refunds — and each PAYMENT is
// counted once: holds are keyed per order (settlement_hold / duplicate_hold) or per payment (duplicate_payment_hold),
// so one payment could in principle carry two records; it is then counted in the first matching category below.
export const CAPTURED_HOLD_KINDS = ['settlement_hold', 'duplicate_hold', 'duplicate_payment_hold'] as const
const CAPTURED_HOLD_READ_CAP = 2_000
const UNRESOLVED_APPROVED = new Set(['open', 'pending', 'retrying'])

export interface CapturedHoldBreakdown {
  settlementAwaitingReview: number
  settlementApprovedForRefund: number
  /** of settlementApprovedForRefund, those in status 'open' — the ones the failedRefunds 'open' count includes */
  settlementApprovedOpen: number
  duplicateAwaitingReview: number
  capped: boolean
}

/** PURE — classify hold records (kind, status, orderId, paymentId), each payment counted at most once. */
export function classifyCapturedHolds(rows: Array<{ kind?: unknown; status?: unknown; orderId?: unknown; paymentId?: unknown }>, capped = false): CapturedHoldBreakdown {
  const out: CapturedHoldBreakdown = { settlementAwaitingReview: 0, settlementApprovedForRefund: 0, settlementApprovedOpen: 0, duplicateAwaitingReview: 0, capped }
  const seen = new Set<string>()
  const key = (r: { orderId?: unknown; paymentId?: unknown }) =>
    typeof r.paymentId === 'string' && r.paymentId ? `pay:${r.paymentId}` : typeof r.orderId === 'string' && r.orderId ? `order:${r.orderId}` : null
  // settlement holds first (the stronger claim on a payment), then the duplicate kinds
  const ordered = [...rows].sort((a, b) => Number(b.kind === 'settlement_hold') - Number(a.kind === 'settlement_hold'))
  for (const r of ordered) {
    const st = typeof r.status === 'string' ? r.status : ''
    const unresolved = st === 'review' || UNRESOLVED_APPROVED.has(st)
    if (!unresolved) continue                                   // retried / resolved / ignored: nothing outstanding
    const k = key(r)
    if (k) { if (seen.has(k)) continue; seen.add(k) }
    if (r.kind === 'settlement_hold') {
      if (st === 'review') out.settlementAwaitingReview++
      else { out.settlementApprovedForRefund++; if (st === 'open') out.settlementApprovedOpen++ }
    } else if ((r.kind === 'duplicate_hold' || r.kind === 'duplicate_payment_hold') && st === 'review') {
      out.duplicateAwaitingReview++
    }
  }
  return out
}

/** Bounded read of the hold records (single-field 'in' filter: no composite index). Null when the read fails. */
async function readCapturedHoldBreakdown(): Promise<CapturedHoldBreakdown | null> {
  try {
    const snap = await adminDb.collection('failedRefunds').where('kind', 'in', [...CAPTURED_HOLD_KINDS])
      .select('kind', 'status', 'orderId', 'paymentId').limit(CAPTURED_HOLD_READ_CAP + 1).get()
    const docs = snap.docs.slice(0, CAPTURED_HOLD_READ_CAP).map(d => d.data())
    return classifyCapturedHolds(docs, snap.size > CAPTURED_HOLD_READ_CAP)
  } catch {
    return null
  }
}

async function countOf(q: Query): Promise<number> {
  try { return (await q.count().get()).data().count } catch { return -1 }   // -1 = query failed
}

function tsToISO(v: unknown): string | null {
  if (v && typeof (v as { toDate?: () => Date }).toDate === 'function') return (v as { toDate: () => Date }).toDate().toISOString()
  return null
}
function tsToMillis(v: unknown): number {
  if (v && typeof (v as { toMillis?: () => number }).toMillis === 'function') return (v as { toMillis: () => number }).toMillis()
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? 0 : t }
  return 0
}

export interface FinancialHealth {
  pendingSettlements: number
  /**
   * Open failed refunds. F-01 follow-up — a settlement hold a Super Admin approved for refund is 'open' too, but it is
   * not a failed refund: it is subtracted here and counted in settlementHoldsApprovedForRefund instead.
   */
  failedRefunds: number
  /** F-01 follow-up — captured payments whose settlement was refused, awaiting a Super Admin ('review'; -1 = failed). */
  settlementHoldsAwaitingReview?: number
  /** F-01 follow-up — settlement holds approved for refund whose refund has not been issued yet (-1 = failed). */
  settlementHoldsApprovedForRefund?: number
  /** F-01 follow-up — duplicate-payment holds awaiting review (duplicate_hold + duplicate_payment_hold; -1 = failed). */
  duplicatePaymentHoldsAwaitingReview?: number
  /** F-01 follow-up — the hold read hit its cap: the three counts above are lower bounds. */
  capturedHoldsCapped?: boolean
  /** F-01 follow-up — stranded captures the late recovery pass still owns (re-verified at the gateway; -1 = failed). */
  strandedCapturesOpen?: number
  /** F-01 follow-up — stranded captures needing a Super Admin (gate-blocked, capture not found, intent missing; -1 = failed). */
  strandedCapturesNeedingReview?: number
  /** F-01 follow-up — of those, recoveries blocked by the event / lifecycle gate (owner decision: review, never automatic). */
  strandedCapturesGateBlocked?: number
  /** F-01 follow-up — the gate-blocked split read hit its cap: strandedCapturesGateBlocked is a LOWER BOUND. */
  strandedCapturesGateCapped?: boolean
  /** F-01 follow-up — deferred credits refused because the registration was deleted with its event, not conclusively refunded. */
  refusedCreditsNeedingReview?: number
  /** walletTopupReconciliation 'pending' — a captured top-up whose credit the cron is retrying (auto-drains). */
  pendingWalletTopups: number
  // RD-WALLET-W2.g (G10) — HELD top-up records: never retried, waiting for a Super Admin (Admin ›
  // Wallet Top-ups), and each one blocks its organizer's next top-up. One status each — a record has
  // exactly one — so these never overlap each other or `pendingWalletTopups`. Order-level holds are
  // not counted separately: every held order carries its own per-payment records (no double count).
  walletTopupsNeedsReview:      number   // 'needs_review'
  walletTopupsExhausted:        number   // 'exhausted' (W2.a retry limit reached)
  walletTopupDuplicatePayments: number   // 'duplicate_payment'
  pendingRegistrationReconciliation: number
  pendingDonationReconciliation: number
  outstandingClawbacks: number
  /**
   * F-09 — AMOUNTS beside the counts (aggregates over every record; -1 = query failed). Optional: additive.
   *   outstandingClawbackPaise    — Σ outstanding of open / partially recovered clawbacks (the count is outstandingClawbacks)
   *   cancellationExposureCount / Paise — open F-07 liabilities whose net was already released (reserved against payouts)
   *   disputesProtectedCount / disputeExposurePaise — payment disputes holding / reserving money; disputesNeedingReview
   */
  outstandingClawbackPaise?: number
  cancellationExposureCount?: number
  cancellationExposurePaise?: number
  disputesProtectedCount?: number
  disputeExposurePaise?: number
  disputesNeedingReview?: number
  /** RD-PRINT-P8 (W6) — badge purchase payments recorded as suspicious and not yet reviewed (-1 = query failed). */
  badgeSuspiciousUnreviewed: number
  /**
   * Captured licence-family payments held for review (failedRefunds kind 'license_payment_review', status 'review':
   * amount / currency / order mismatches and orphaned payments whose Razorpay order matches no licence order). Not
   * counted in failedRefunds (they are 'review', not 'open'). -1 = query failed. Optional: additive.
   */
  licencePaymentReviewsAwaitingReview?: number
  /**
   * F-05 — activation orders (`lic_`, purpose 'purchase') still `created` between 30 min and 7 days old (the
   * service-orders-reconcile grace and watch windows), from a bounded read (a lower bound when capped; -1 = failed).
   * Mostly abandoned checkouts: whether one was PAID is answered by that cron's activation report, not here.
   */
  activationOrdersStaleCreated?: number
  activationOrdersStaleCreatedCapped?: boolean
  /**
   * F-05 follow-up — open licence-activation recovery cases (licenceActivationRecovery, status 'open'): orders an
   * enforcing service-orders-reconcile run could not conclude (unknown gateway status, transient failure, authorised
   * payment). Revisited by every run regardless of age until conclusive (-1 = query failed).
   */
  licenceActivationRecoveryOpen?: number
  /** F-08 D — open capacity / add-on recovery cases (serviceOrderRecovery, status 'open'; -1 = query failed). */
  serviceOrderRecoveryOpen?: number
  /**
   * F-08 E — the recovery sweeps' EFFECTIVE modes and report completeness, from their last recorded run
   * (operationsMetrics/{cron}.lastRunInfo). null = never recorded (or unreadable). A report is only `clean` when
   * complete; `serviceReportOldestCycleAt` says how current that is.
   */
  sweepModes?: {
    serviceOrders: string | null; licenceActivation: string | null; walletTopups: string | null
    serviceReportComplete: boolean | null; serviceReportClean: boolean | null; serviceReportOldestCycleAt: string | null
    activationReportComplete: boolean | null; walletSweepComplete: boolean | null
    serviceSweepLastRunAt: string | null; walletSweepLastRunAt: string | null
  }
  /** RD-PRINT-P8 (W6) — open badge billing rounds older than 24 h, from a bounded scan (a lower bound; -1 = failed). */
  badgeRoundsStale: number
  /** RD-SA-COMMERCE-P1 (P1-5) — licence refund holds older than 15 min: an unfinished refund that is blocking
   *  ALL sales of its event (-1 = query failed). Never auto-released — a Super Admin resolves each one. */
  licenceRefundHoldsStale: number
  /** Licence orders in `refunding` (an unfinished refund; includes ones the pre-hold code left; -1 = failed). */
  licenceOrdersRefunding: number
  /** M2 — licences whose refund the gateway accepted then reported FAILED, not yet acknowledged (-1 = failed). */
  licenceRefundFailuresOpen: number
  /** M1 — settlement refund-hold closures that failed and wait in refundHoldClosureReconciliation (-1 = failed). */
  refundHoldClosuresPending: number
  /** Phase 2 — donation refunds the gateway PROCESSED whose accounting failed and is being retried (-1 = failed). */
  donationRefundAccountingRetrying: number
  /** Phase 2 — donation refund accounting that exhausted retries or failed permanently: manual (-1 = failed). */
  donationRefundAccountingNeedsReview: number
  /** Phase 2 — donation refunds accepted but not reported processed by the gateway for > 24 h (-1 = failed; bounded scan). */
  donationRefundsAwaitingGatewayStale: number
  /** Phase 2.2 — donations with a refund REQUEST whose gateway outcome is unresolved (held; -1 = failed). */
  donationRefundAttemptsUnresolved: number
  /** Phase 3.3 — registration refund ledger reversals queued for retry (refundLedgerReconciliation 'pending'; -1 = failed). */
  refundLedgerReversalsPending: number
  /** Phase 3.3 — ledger reversals that exhausted their retries or failed permanently: manual (-1 = failed). */
  refundLedgerReversalsNeedsReview: number
  /** Phase 3.3 — hold closures the evidence REFUSED (an open contradiction; the hold stays; -1 = failed). */
  refundHoldClosuresRefused: number
  /** Phase 3.3 — hold closures that exhausted their retries or failed permanently: manual (-1 = failed). */
  refundHoldClosuresNeedsReview: number
  /** F1 — settlement transactions held because a refund of their payment is open for review (-1 = failed). */
  settlementsHeldForRefundReview: number
  /** F-01 follow-up — held completed settlements awaiting organizer approval (expected state; -1 = failed). */
  settlementsHeldAwaitingApproval?: number
  /** F-01 follow-up — held for integrity review: registration missing, approval unverified (-1 = failed). */
  settlementsHeldForIntegrityReview?: number
  /** F-01 follow-up — held for any other reason (manual-refund / reversal-pending / legacy; -1 = failed). */
  settlementsHeldOther?: number
  /** F-10 — settlements held by an open payment dispute (their row stays 'pending'; -1 = count failed). */
  settlementsHeldForDispute?: number
  /**
   * F-10 — the HOURLY settlement release's last recorded run (operationsMetrics/release-funds.releaseHealth): its state
   * (released | refused | nothing_due | auto_release_disabled | settlements_disabled | frozen | failed — a disabled run is
   * never a release), the consecutive-run streaks and the oldest overdue releasable row. null = never recorded.
   */
  releaseEngine?: {
    state: string | null; lastRunAt: string | null; lastReleasedAt: string | null
    consecutiveCappedRuns: number; consecutiveBudgetRuns: number; consecutiveRefusedRuns: number; consecutiveFailedRuns: number; consecutiveDisabledRuns: number
    oldestOverdueMs: number | null
  } | null
  /** F-01 follow-up — the held breakdown read hit its cap: the three counts above are lower bounds. */
  settlementsHeldBreakdownCapped?: boolean
  /** F2 — registration refunds carrying a review reason (partial / contradictory / failed-after; -1 = failed). */
  registrationRefundsNeedingReview: number
}
export interface WebhookHealth {
  pendingDeliveries: number
  failedDeliveries: number
  exhaustedRetries: number
  oldestPendingAt: string | null
}
export interface BroadcastHealth {
  scheduled: number
  sending: number
  failed: number
  stuckSending: number
  /** RD-NOTIFY-01 outbox — notification emails that gave up after every retry / ended without a
   *  confirmed send (suppressed or no definite provider answer). Optional: older fixtures omit it. */
  notificationEmailsFailed?: number
  notificationEmailsUnconfirmed?: number
  /** RD-SRCH-NTF WP2 · CP5 — service-purchase admin emails whose legacy outcome cannot be proven (purchaseNotifications
   *  review.state 'needs_review'): never re-sent; visible until a Super Admin resolves each one. */
  purchaseEmailReviewsOpen?: number
  /** CP5 — notification replay records that gave up after every attempt ('dead') / found different content ('conflict'). */
  notificationReplayDead?: number
  notificationReplayConflict?: number
  /** Phase 5F.3 — event-cancellation notices (outbox counts; optional: absent when they could not be read). */
  cancellationEmailsFailed?: number
  cancellationEmailsUnconfirmed?: number
  cancellationWhatsAppFailed?: number
  cancellationWhatsAppUnconfirmed?: number
  cancellationWhatsAppCapacitySkipped?: number
  /** The platform switch and the Meta approval evidence freshness (server time). */
  cancellationWhatsAppEnabled?: boolean
  cancellationWhatsAppApproval?: string
  cancellationWhatsAppApprovalRemainingMs?: number
  /** 5F.3.1 (F2) — the capacity-skip figure is a LOWER BOUND (the reason breakdown is bounded). */
  cancellationWhatsAppSkipBreakdownPartial?: boolean
  /** 5F.3.1 (F3) — which cancellation monitoring reads FAILED this time (absent ⇒ all read). Never zeros in disguise. */
  cancellationMonitoringUnavailable?: CancellationMonitoringCategory[]
}
/** 5F.3.1 — the cancellation monitoring categories that can be individually unavailable. */
export type CancellationMonitoringCategory = 'notice_counts' | 'platform_setting'
export interface CronHealthEntry {
  cronName: string
  lastSuccessAt: string | null
  lastFailureAt: string | null
  runCount: number
  failureCount: number
  lastOk: boolean | null
  failedWithin24h: boolean
  stale: boolean   // GA-7E S1: last success older than its expected interval (stopped firing)
}
export interface DataIntegrity {
  eventMismatches:    number   // counter mismatches in the last 48h
  passMismatches:     number
  campaignMismatches: number
  sessionMismatches:  number
  walletMismatches:   number   // report-only — financial, never auto-repaired
  /** Phase 3.6A — per-donation refund integrity mismatches (report-only). */
  donationMismatches: number
  /** Phase 3.6A — wallets / donations whose checks could NOT complete (never counted as clean). */
  walletUnverifiable:   number
  donationUnverifiable: number
  /** Phase 3.8 — registration refund integrity mismatches / unverifiable checks (report-only). */
  registrationMismatches:   number
  registrationUnverifiable: number
  /** Phase 3.8 — settlement releases confirmed STUCK (a deterministic blocker) / overdue but unverifiable. */
  stuckReleases:            number
  releaseUnverifiable:      number
}
export interface OperationsHealth {
  financial:    FinancialHealth
  webhook:      WebhookHealth
  broadcast:    BroadcastHealth
  dataIntegrity: DataIntegrity
  crons:        CronHealthEntry[]
  generatedAt:  string
}

const STUCK_SENDING_MS = 30 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

// Every scheduled cron that records execution metrics (GA-7E S1: completed to the
// full set of 20 — added storage-cleanup — so the health panel has no blind spots).
const CRON_NAMES = [
  'broadcasts', 'webhooks', 'release-funds', 'reminders',
  'wallet-reconciliation', 'registration-reconciliation',
  'donation-reconciliation', 'session-reconciliation',
  'global-reconciliation',
  'certificate-jobs', 'certificate-claims',
  'registration-import', 'registration-bulk',
  'whatsapp-broadcasts', 'email-broadcasts', 'report-exports',
  'print-generation', 'print-packaging', 'ops-alerts', 'storage-cleanup',
  // MC-05 — Media Credits financial reconciliation (grants + refund payouts).
  'media-credit-reconciliation',
  // MC-06D — upload-session reclamation (seal → settle → reservation cleanup).
  'media-credit-sessions',
  // RD-REVIEW-02 — event review deadlines: reminders, Action Required and automatic closure.
  'review-deadlines',
  // EMAIL-REL-4 — the two one-time organizer onboarding reminders.
  'onboarding-reminders',
]

// GA-7E S1: expected execution interval per cron, used to detect a cron that has STOPPED FIRING —
// the audit's dead-cron blind spot. evaluateAlerts only flagged RECORDED failures; a cron that
// silently stops (scheduler drop, 401, boot crash) records nothing and was invisible.
//
// RD-CRON-ALERT-01 — these MUST be the intervals of the scheduler that actually runs the routes:
// the GitHub Actions workflows (.github/workflows/cron-*.yml; vercel.json has no crons). They were
// copied from an earlier all-Vercel plan and never updated when scheduling moved, so `release-funds`
// was expected HOURLY while it runs DAILY at 02:00 UTC — every healthy run tripped the critical
// "Cron(s) have stopped running: release-funds" alert ~2 hours later. `webhooks` (1 min expected vs
// every 10 min) had the same defect. tests/unit/cronAlertIntervals.test.ts now pins every entry to
// its workflow's schedule.
const MIN = 60 * 1000
export const CRON_INTERVAL_MS: Record<string, number> = {
  // Group A — cron-runners.yml, every 5 minutes
  'certificate-jobs': 5 * MIN, 'registration-import': 5 * MIN, 'registration-bulk': 5 * MIN,
  'broadcasts': 5 * MIN, 'whatsapp-broadcasts': 5 * MIN, 'email-broadcasts': 5 * MIN,
  'report-exports': 5 * MIN, 'print-generation': 5 * MIN, 'print-packaging': 5 * MIN,
  // Group B — cron-recovery.yml, every 10 minutes
  'webhooks': 10 * MIN,
  'registration-reconciliation': 10 * MIN, 'wallet-reconciliation': 10 * MIN, 'donation-reconciliation': 10 * MIN,
  'reminders': 10 * MIN, 'ops-alerts': 10 * MIN,
  'review-deadlines': 10 * MIN,
  'onboarding-reminders': 10 * MIN,
  'media-credit-reconciliation': 10 * MIN,
  'media-credit-sessions': 10 * MIN,
  // RD-PRINT-P8 (W6) — ID-badge purchase and billing-round recovery.
  'badge-orders-reconcile': 10 * MIN, 'badge-rounds-reconcile': 10 * MIN,
  // Financial remediation Phase 3 — captured capacity / add-on payment recovery.
  'service-orders-reconcile': 10 * MIN,
  // Group C — cron-cleanup.yml, hourly. F-10 — release-funds moved here from Group D (its only scheduled path):
  // stale after 2 h 5 min, so ONE missed / failed hourly run never alerts and a stopped job alerts within ~2 hours.
  'release-funds': 60 * MIN,
  'certificate-claims': 60 * MIN,
  // Group D — cron-maintenance.yml, daily at 02:00 UTC
  'session-reconciliation': 24 * 60 * MIN, 'global-reconciliation': 24 * 60 * MIN, 'storage-cleanup': 24 * 60 * MIN,
}
// A cron is STALE when its last success is older than 2× its interval + a 5-min grace
// (tolerates an occasional skipped run without false-positiving). A never-recorded cron is
// left to the dashboard (lastSuccessAt null) to avoid false alerts right after a deploy.
function staleThresholdMs(interval: number): number { return interval * 2 + 5 * MIN }
export function isStale(name: string, lastSuccessMs: number, now: number): boolean {
  const interval = CRON_INTERVAL_MS[name]
  return interval != null && lastSuccessMs > 0 && now - lastSuccessMs > staleThresholdMs(interval)
}
// Staleness on these financial/integrity crons is a CRITICAL page; others are a warning.
const CRITICAL_STALE_CRONS = new Set([
  'wallet-reconciliation', 'registration-reconciliation', 'donation-reconciliation',
  'session-reconciliation', 'global-reconciliation', 'release-funds', 'webhooks',
  // Staleness here means organizers are owed credits or payouts that nothing is retrying.
  'media-credit-reconciliation',
  // Staleness here means upload sessions are holding credits nothing will ever release.
  'media-credit-sessions',
  // RD-PRINT-P8 (W6) — staleness here means captured badge payments go unsettled, or badge units stay
  // reserved by rounds nothing is settling.
  'badge-orders-reconcile', 'badge-rounds-reconcile',
  // Financial remediation Phase 3 — staleness here means captured capacity / add-on payments nothing recovers.
  'service-orders-reconcile',
])

/** RD-PRINT-P8 (W6) — bounded scan for open badge rounds older than STALE_ROUND_MS (age checked in memory, no index). */
const STALE_ROUND_SCAN = 500
async function staleOpenBadgeRounds(now: number): Promise<number> {
  try {
    const snap = await adminDb.collection(PRINT_BADGE_ROUNDS).where('status', '==', 'reserved')
      .orderBy(FieldPath.documentId()).select('createdAt').limit(STALE_ROUND_SCAN).get()
    return snap.docs.filter(d => { const c = tsToMillis(d.get('createdAt')); return c > 0 && now - c > STALE_ROUND_MS }).length
  } catch {
    return -1
  }
}

const DATA_INTEGRITY_WINDOW_MS = 48 * 60 * 60 * 1000

export async function getOperationsHealth(): Promise<OperationsHealth> {
  const col = (name: string) => adminDb.collection(name)
  const now = Date.now()

  // ── Financial ──
  let activationStaleCapped = false   // F-05 — set by the index-26 read below
  const financialP = Promise.all([
    countOf(col('settlementRequests').where('status', '==', 'pending')),
    countOf(col('failedRefunds').where('status', '==', 'open')),
    countOf(col('walletTopupReconciliation').where('status', '==', 'pending')),
    countOf(col('registrationFinancialReconciliation').where('status', '==', 'pending')),
    countOf(col('donationFinancialReconciliation').where('status', '==', 'pending')),
    countOf(col('walletClawbacks').where('status', 'in', ['open', 'partially_recovered'])),
    // RD-WALLET-W2.g — held top-up records, one status per count (single-field, no index).
    countOf(col('walletTopupReconciliation').where('status', '==', 'needs_review')),
    countOf(col('walletTopupReconciliation').where('status', '==', 'exhausted')),
    countOf(col('walletTopupReconciliation').where('status', '==', 'duplicate_payment')),
    // RD-PRINT-P8 (W6) — badge billing: unreviewed suspicious payments (equality only), stale open rounds.
    countOf(col('suspiciousPayments').where('purpose', '==', 'print_badges').where('reviewed', '==', false)),
    staleOpenBadgeRounds(now),
    // RD-SA-COMMERCE-P1 (P1-5) — single-field range / equality: no composite index.
    countOf(col('eventLicenses').where('refundHold.at', '<', Timestamp.fromMillis(now - REFUND_HOLD_MIN_RELEASE_AGE_MS))),
    countOf(col('licenseOrders').where('status', '==', 'refunding')),
    // F1 / F2 — single-field equality / inequality: no composite index.
    // F-01 follow-up — ONLY refund-review holds (the Refund holds list's own query): approval-held and integrity-held
    // rows are counted separately below and must never read as "a refund is open for review".
    countOf(col('platformTransactions').where('releaseHold.reason', '==', 'refund_review')),
    // M1 — OPEN reviews only: a review closed with evidence (reviewClosed) no longer alerts.
    countOf(col('registrationRefunds').where('reviewOpen', '==', true)),
    // M2 — index 15 (appended last so no earlier index moves).
    countOf(col('eventLicenses').where('refundFailure.status', '==', 'open')),
    // M1 — index 16: hold closures queued for retry (failed, or waiting for a deferred ledger reversal).
    countOf(col('refundHoldClosureReconciliation').where('status', '==', 'pending')),
    // Phase 2 — indices 17 / 18 / 19: donation refund ACCOUNTING recovery (single-field equality on a
    // nested field: automatic index). Awaiting-gateway age is checked in memory over a bounded read.
    countOf(col('donationRefunds').where('accountingRecovery.state', '==', 'retry')),
    countOf(col('donationRefunds').where('accountingRecovery.state', '==', 'needs_review')),
    col('donationRefunds').where('accountingRecovery.state', '==', 'awaiting_gateway').limit(500).get().then(snap => {
      const cutoff = Date.now() - 24 * 60 * 60_000
      return snap.docs.filter(d => {
        const t = d.get('createdAt') as { toMillis?: () => number } | undefined
        return typeof t?.toMillis === 'function' && t.toMillis() < cutoff
      }).length
    }).catch(() => -1),
    // Phase 2.2 — index 20.
    countOf(col('donations').where('hasOpenRefundAttempt', '==', true)),
    // Phase 3.3 — indices 21–24: the registration refund queues (equality only).
    countOf(col('refundLedgerReconciliation').where('status', '==', 'pending')),
    countOf(col('refundLedgerReconciliation').where('status', '==', 'needs_review')),
    countOf(col('refundHoldClosureReconciliation').where('status', '==', 'refused')),
    countOf(col('refundHoldClosureReconciliation').where('status', '==', 'needs_review')),
    // Orphaned-payment backstop — index 25 (appended last so no earlier index moves; equality only).
    countOf(col('failedRefunds').where('kind', '==', 'license_payment_review').where('status', '==', 'review')),
    // F-05 — index 26 (appended last; equality only, age checked in memory over a bounded read).
    col('licenseOrders').where('purpose', '==', 'purchase').where('status', '==', 'created').limit(500).get().then(snap => {
      const t = Date.now()
      const n = snap.docs.filter(d => {
        const c = d.get('createdAt') as { toMillis?: () => number } | undefined
        const ms = typeof c?.toMillis === 'function' ? c.toMillis() : null
        return ms !== null && ms < t - 30 * MIN && ms > t - 7 * 24 * 60 * MIN
      }).length
      activationStaleCapped = snap.size >= 500
      return n
    }).catch(() => -1),
    // F-05 follow-up — index 27 (appended last; equality only).
    countOf(col('licenceActivationRecovery').where('status', '==', 'open')),
    // F-08 D — index 28 (appended last; equality only).
    countOf(col('serviceOrderRecovery').where('status', '==', 'open')),
  ])

  // ── Webhook ──
  const webhookP = Promise.all([
    countOf(col('webhookDeliveries').where('status', '==', 'pending')),
    countOf(col('webhookDeliveries').where('status', '==', 'failed')),
    // oldest pending — tiny query using the existing (status, nextRetryAt) index.
    col('webhookDeliveries').where('status', '==', 'pending').orderBy('nextRetryAt', 'asc').limit(1).get()
      .then(s => (s.empty ? null : tsToISO((s.docs[0].data() as { createdAt?: unknown }).createdAt) ?? tsToISO((s.docs[0].data() as { nextRetryAt?: unknown }).nextRetryAt)))
      .catch(() => null),
  ])

  // ── Broadcast ── (stuck = sending older than 30 min; small scan, sending set is tiny)
  const broadcastP = Promise.all([
    countOf(col('broadcastCampaigns').where('status', '==', 'scheduled')),
    countOf(col('broadcastCampaigns').where('status', '==', 'sending')),
    countOf(col('broadcastCampaigns').where('status', '==', 'failed')),
    col('broadcastCampaigns').where('status', '==', 'sending').limit(200).get()
      .then(s => s.docs.filter(d => {
        const data = d.data() as { updatedAt?: unknown; createdAt?: unknown }
        const started = tsToMillis(data.updatedAt) || tsToMillis(data.createdAt)
        return started > 0 && now - started > STUCK_SENDING_MS
      }).length)
      .catch(() => -1),
    // RD-NOTIFY-01 — terminal outbox outcomes (single-field equality: no composite index).
    countOf(col('notificationOutbox').where('status', '==', 'failed')),
    countOf(col('notificationOutbox').where('status', '==', 'unconfirmed')),
    // RD-SRCH-NTF WP2 · CP5 — single-field equalities (no composite index), one count() each.
    countOf(col('purchaseNotifications').where('review.state', '==', 'needs_review')),
    countOf(col('notificationReplay').where('status', '==', 'dead')),
    countOf(col('notificationReplay').where('status', '==', 'conflict')),
  ])

  // ── Cron metrics ──
  const cronP = col(OPERATIONS_METRICS).get().then(snap => {
    const byName = new Map<string, CronMetricDoc>()
    for (const d of snap.docs) byName.set(d.id, d.data() as CronMetricDoc)
    return CRON_NAMES.map<CronHealthEntry>(name => {
      const m = byName.get(name)
      const lastFailureMs = m ? tsToMillis(m.lastFailureAt) : 0
      const lastSuccessMs = m ? tsToMillis(m.lastSuccessAt) : 0
      return {
        cronName: name,
        lastSuccessAt: m ? tsToISO(m.lastSuccessAt) : null,
        lastFailureAt: m ? tsToISO(m.lastFailureAt) : null,
        runCount: m?.runCount ?? 0,
        failureCount: m?.failureCount ?? 0,
        lastOk: m ? m.lastOk : null,
        // A genuine recent failure: failed in the last 24h and not since recovered.
        failedWithin24h: lastFailureMs > 0 && now - lastFailureMs < DAY_MS && lastFailureMs >= lastSuccessMs,
        stale: isStale(name, lastSuccessMs, now),
      }
    })
  }).catch(() => CRON_NAMES.map<CronHealthEntry>(name => ({
    cronName: name, lastSuccessAt: null, lastFailureAt: null, runCount: 0, failureCount: 0, lastOk: null, failedWithin24h: false, stale: false,
  })))

  // ── Data integrity ── tally recent reconciliationReports (last 48h) by type.
  // The window is applied by the QUERY, so older reports are never read (or billed). A range and an order on the same
  // single field are served by Firestore's automatic index. The in-loop check stays as a guard on the same boundary.
  const cutoff = now - DATA_INTEGRITY_WINDOW_MS
  const integrityP = col('reconciliationReports').where('createdAt', '>=', Timestamp.fromMillis(cutoff)).orderBy('createdAt', 'desc').limit(1000).get()
    .then(snap => {
      const t = { event: 0, pass: 0, campaign: 0, session: 0, wallet: 0, donation: 0, registration: 0, release: 0, walletUnverifiable: 0, donationUnverifiable: 0, registrationUnverifiable: 0, releaseUnverifiable: 0 }
      for (const d of snap.docs) {
        const r = d.data() as { entityType?: string; kind?: string; createdAt?: unknown }
        if (tsToMillis(r.createdAt) < cutoff) break   // desc order → rest are older
        const key = r.entityType
        if (r.kind === 'unverifiable') {   // Phase 3.6A — a check that could not complete is never a mismatch count
          if (key === 'wallet') t.walletUnverifiable++
          else if (key === 'donation') t.donationUnverifiable++
          else if (key === 'registration') t.registrationUnverifiable++
          else if (key === 'release') t.releaseUnverifiable++
          continue
        }
        if (key === 'event' || key === 'pass' || key === 'campaign' || key === 'session' || key === 'wallet' || key === 'donation' || key === 'registration' || key === 'release') t[key]++
      }
      return t
    })
    .catch(() => ({ event: -1, pass: -1, campaign: -1, session: -1, wallet: -1, donation: -1, registration: -1, release: -1, walletUnverifiable: -1, donationUnverifiable: -1, registrationUnverifiable: -1, releaseUnverifiable: -1 }))
  // Phase 3.9 — the window above holds at most 1,000 reports, so a flood (a first run over legacy data writes
  // thousands) pushes older findings — including urgent ones — out of it. The global run now records its EXACT
  // counts (reconciliationRuns); when the latest run is inside the window, its counts are used instead.
  // F-08 E — the sweeps' last recorded run summaries (two document reads; a failed read is null, never a guess)
  const sweepP = (async () => Promise.all([col(OPERATIONS_METRICS).doc('service-orders-reconcile').get(), col(OPERATIONS_METRICS).doc('wallet-reconciliation').get()]))()   // never throws synchronously
    .then(([s, w]) => {
      const si = (s.exists ? s.get('lastRunInfo') : null) as Record<string, unknown> | null, wi = (w.exists ? w.get('lastRunInfo') : null) as Record<string, unknown> | null
      const str = (v: unknown) => (typeof v === 'string' ? v : null), bool = (v: unknown) => (typeof v === 'boolean' ? v : null)
      const oldest = typeof si?.reportOldestCycleCompletedAtMs === 'number' ? new Date(si.reportOldestCycleCompletedAtMs).toISOString() : null
      return {
        serviceOrders: str(si?.serviceOrders), licenceActivation: str(si?.licenceActivation), walletTopups: str(wi?.walletTopups),
        serviceReportComplete: bool(si?.reportComplete), serviceReportClean: bool(si?.reportClean), serviceReportOldestCycleAt: oldest,
        activationReportComplete: bool(si?.activationReportComplete), walletSweepComplete: bool(wi?.staleSweepComplete),
        serviceSweepLastRunAt: s.exists ? tsToISO(s.get('lastRunAt')) : null, walletSweepLastRunAt: w.exists ? tsToISO(w.get('lastRunAt')) : null,
      }
    }).catch(() => null)
  const runP = col('reconciliationRuns').orderBy('finishedAt', 'desc').limit(1).get()
    .then(s => (s.empty ? null : s.docs[0].data() as { finishedAt?: unknown; mismatchesByType?: Record<string, number>; unverifiableByType?: Record<string, number> }))
    .catch(() => null)

  // F-01 follow-up — the held settlements by kind (bounded read; a failed read reports -1, never 0).
  const heldP = readHeldSettlementBreakdown().catch(() => null)
  // F-10 — dispute-held settlements and the hourly release's recorded health (a failed read is -1 / null, never a guess)
  const disputeHeldP = countDisputeHeldSettlements()
  const releaseP = (async () => col(OPERATIONS_METRICS).doc('release-funds').get())()
    .then(s => {
      const r = (s.exists ? s.get('releaseHealth') : null) as Record<string, unknown> | null
      if (!r) return null
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
      const iso = (v: unknown) => (typeof v === 'number' ? new Date(v).toISOString() : null)
      return {
        state: typeof r.lastState === 'string' ? r.lastState : null, lastRunAt: iso(r.lastRunAtMs), lastReleasedAt: iso(r.lastReleasedAtMs),
        consecutiveCappedRuns: num(r.consecutiveCappedRuns), consecutiveBudgetRuns: num(r.consecutiveBudgetRuns), consecutiveRefusedRuns: num(r.consecutiveRefusedRuns),
        consecutiveFailedRuns: num(r.consecutiveFailedRuns), consecutiveDisabledRuns: num(r.consecutiveDisabledRuns),
        oldestOverdueMs: typeof r.oldestOverdueMs === 'number' ? r.oldestOverdueMs : null,
      }
    }).catch(() => null)
  // F-01 follow-up — captured-payment holds by kind and state (bounded read; a failed read reports -1, never 0).
  const capturedP = readCapturedHoldBreakdown()
  // F-01 follow-up — stranded captures (the late recovery pass) and refused credits awaiting a Super Admin.
  const strandedP = Promise.all([
    countOf(col('paymentReconciliationCases').where('strandedNextCheckAt', '>=', Timestamp.fromMillis(0))),
    (async () => {   // the TOTAL is an exact count; the gate-blocked split is a bounded read (capped ⇒ a lower bound)
      try {
        const total = await countOf(col('paymentReconciliationCases').where('strandedState', '==', 'review'))
        const s = await col('paymentReconciliationCases').where('strandedState', '==', 'review').select('strandedReviewReason').limit(501).get()
        const docs = s.docs.slice(0, 500)
        return { total, gate: docs.filter(x => String(x.get('strandedReviewReason') ?? '').startsWith('gate_blocked:')).length, capped: s.size > 500 }
      } catch { return null }
    })(),
    countOf(col('registrationFinancialReconciliation').where('status', '==', 'needs_review')),
  ])
  // F-09 — debt and reserved exposure as AMOUNTS (aggregates; a failed read is -1, never 0)
  const debtP = readDebtTotals().catch(() => null)
  // Phase 5F.3 — event-cancellation notice signals, read alongside (lazy, fail-soft: absent on any error)
  const cancelP = cancellationNoticeSignals()
  const [fin, wh, bc, tally, crons, run, held, captured, stranded, debt, sweepModes, disputeHeld, releaseEngine] = await Promise.all([financialP, webhookP, broadcastP, integrityP, cronP, runP, heldP, capturedP, strandedP, debtP, sweepP, disputeHeldP, releaseP])
  const cancelSignals = await cancelP
  const integrity = run && tsToMillis(run.finishedAt) >= now - DATA_INTEGRITY_WINDOW_MS
    ? (() => {
      const m = run.mismatchesByType ?? {}, u = run.unverifiableByType ?? {}
      const c = (o: Record<string, number>, k: string) => (typeof o[k] === 'number' ? o[k] : 0)
      return {
        // events and passes share one reconciler; its mismatches carry their own entity types
        event: c(m, 'event'), pass: c(m, 'pass'), campaign: c(m, 'campaign'), session: c(m, 'session'), wallet: c(m, 'wallet'),
        donation: c(m, 'donation'), registration: c(m, 'registration'), release: c(m, 'release'),
        walletUnverifiable: c(u, 'wallet'), donationUnverifiable: c(u, 'donation'), registrationUnverifiable: c(u, 'registration'), releaseUnverifiable: c(u, 'release'),
      }
    })()
    : tally

  return {
    financial: {
      // F-01 follow-up — an approved settlement hold is not a failed refund (unknown when the hold read failed: unchanged)
      pendingSettlements: fin[0], failedRefunds: fin[1] >= 0 && captured ? Math.max(0, fin[1] - captured.settlementApprovedOpen) : fin[1], pendingWalletTopups: fin[2],
      settlementHoldsAwaitingReview: captured?.settlementAwaitingReview ?? -1, settlementHoldsApprovedForRefund: captured?.settlementApprovedForRefund ?? -1,
      duplicatePaymentHoldsAwaitingReview: captured?.duplicateAwaitingReview ?? -1, capturedHoldsCapped: captured?.capped ?? false,
      strandedCapturesOpen: stranded[0], strandedCapturesNeedingReview: stranded[1]?.total ?? -1,
      strandedCapturesGateBlocked: stranded[1]?.gate ?? -1, strandedCapturesGateCapped: stranded[1]?.capped ?? false, refusedCreditsNeedingReview: stranded[2],
      walletTopupsNeedsReview: fin[6], walletTopupsExhausted: fin[7], walletTopupDuplicatePayments: fin[8],
      pendingRegistrationReconciliation: fin[3], pendingDonationReconciliation: fin[4], outstandingClawbacks: fin[5],
      outstandingClawbackPaise: debt?.clawbackOutstandingPaise ?? -1,
      cancellationExposureCount: debt?.cancellationExposureCount ?? -1, cancellationExposurePaise: debt?.cancellationExposurePaise ?? -1,
      disputesProtectedCount: debt?.disputesProtectedCount ?? -1, disputeExposurePaise: debt?.disputeExposurePaise ?? -1,
      disputesNeedingReview: debt?.disputesNeedingReview ?? -1,
      badgeSuspiciousUnreviewed: fin[9], badgeRoundsStale: fin[10],
      licenceRefundHoldsStale: fin[11], licenceOrdersRefunding: fin[12], licenceRefundFailuresOpen: fin[15], refundHoldClosuresPending: fin[16],
      donationRefundAccountingRetrying: fin[17], donationRefundAccountingNeedsReview: fin[18], donationRefundsAwaitingGatewayStale: fin[19], donationRefundAttemptsUnresolved: fin[20],
      refundLedgerReversalsPending: fin[21], refundLedgerReversalsNeedsReview: fin[22], refundHoldClosuresRefused: fin[23], refundHoldClosuresNeedsReview: fin[24],
      licencePaymentReviewsAwaitingReview: fin[25],
      activationOrdersStaleCreated: fin[26], activationOrdersStaleCreatedCapped: activationStaleCapped,
      licenceActivationRecoveryOpen: fin[27],
      serviceOrderRecoveryOpen: fin[28],
      ...(sweepModes ? { sweepModes } : {}),
      settlementsHeldForRefundReview: fin[13], registrationRefundsNeedingReview: fin[14],
      settlementsHeldAwaitingApproval: held?.awaitingApproval ?? -1, settlementsHeldForIntegrityReview: held?.integrity ?? -1,
      settlementsHeldOther: held?.other ?? -1, settlementsHeldBreakdownCapped: held?.capped ?? false,
      settlementsHeldForDispute: disputeHeld, releaseEngine,
    },
    webhook: { pendingDeliveries: wh[0], failedDeliveries: wh[1], exhaustedRetries: wh[1], oldestPendingAt: wh[2] },
    broadcast: { scheduled: bc[0], sending: bc[1], failed: bc[2], stuckSending: bc[3], notificationEmailsFailed: bc[4], notificationEmailsUnconfirmed: bc[5], purchaseEmailReviewsOpen: bc[6], notificationReplayDead: bc[7], notificationReplayConflict: bc[8], ...(cancelSignals ?? {}) },
    dataIntegrity: {
      eventMismatches: integrity.event, passMismatches: integrity.pass,
      campaignMismatches: integrity.campaign, sessionMismatches: integrity.session,
      walletMismatches: integrity.wallet,
      donationMismatches: integrity.donation, walletUnverifiable: integrity.walletUnverifiable, donationUnverifiable: integrity.donationUnverifiable,
      registrationMismatches: integrity.registration, registrationUnverifiable: integrity.registrationUnverifiable,
      stuckReleases: integrity.release, releaseUnverifiable: integrity.releaseUnverifiable,
    },
    crons,
    generatedAt: new Date(now).toISOString(),
  }
}

/**
 * Phase 5F.3 — event-cancellation notice signals for the health record: outbox counts (lib/notifications/
 * cancellationMonitoring — read-only, create-once messages, so replays never inflate them) and the cancellation
 * WhatsApp platform switch + Meta approval freshness (server time; nothing is verified, extended or enabled here).
 * Loaded lazily and fail-soft — 5F.3.1 (F3): the two reads fail INDEPENDENTLY and a failure is NAMED in
 * `cancellationMonitoringUnavailable` ('notice_counts' | 'platform_setting') instead of silently omitting fields, so
 * "could not be read" is never shown as zero. Nothing here throws, and nothing here touches delivery.
 */
async function cancellationNoticeSignals(): Promise<Partial<BroadcastHealth>> {
  const unavailable: CancellationMonitoringCategory[] = []
  const out: Partial<BroadcastHealth> = {}
  try {
    const { getCancellationNoticeHealth } = await import('@/lib/notifications/cancellationMonitoring')
    const counts = await getCancellationNoticeHealth()
    Object.assign(out, {
      cancellationEmailsFailed: counts.email.failed, cancellationEmailsUnconfirmed: counts.email.unconfirmed,
      cancellationWhatsAppFailed: counts.whatsapp.failed, cancellationWhatsAppUnconfirmed: counts.whatsapp.unconfirmed,
      cancellationWhatsAppCapacitySkipped: counts.whatsapp.skippedCapacity,
      // 5F.3.1 (F2) — the capacity figure comes from the bounded reason breakdown: say when it is a lower bound
      cancellationWhatsAppSkipBreakdownPartial: counts.breakdown.partial,
    })
  } catch {
    unavailable.push('notice_counts')
  }
  try {
    const [{ readCancellationWhatsAppPlatform }, { approvalFreshness }] = await Promise.all([
      import('@/lib/whatsapp/eventCancellation'), import('@/lib/whatsapp/eventCancellationPolicy'),
    ])
    const platform = await readCancellationWhatsAppPlatform()
    if (platform.loadFailed) throw new Error('platform setting unreadable')
    const fresh = approvalFreshness(platform)
    Object.assign(out, {
      cancellationWhatsAppEnabled: platform.parsed.state === 'ok' && platform.parsed.config.enabled,
      cancellationWhatsAppApproval: fresh.state, cancellationWhatsAppApprovalRemainingMs: fresh.remainingMs,
    })
  } catch {
    unavailable.push('platform_setting')
  }
  if (unavailable.length) out.cancellationMonitoringUnavailable = unavailable
  return out
}

// ─── Alert rules (Phase G.4 requirement 4) ─────────────────────────────────────

/** RD-WALLET-W2.g — held top-up records (the three disjoint statuses); a failed count (-1) adds 0. */
export function heldWalletTopupCount(f: Pick<FinancialHealth, 'walletTopupsNeedsReview' | 'walletTopupsExhausted' | 'walletTopupDuplicatePayments'>): number {
  return Math.max(0, f.walletTopupsNeedsReview) + Math.max(0, f.walletTopupsExhausted) + Math.max(0, f.walletTopupDuplicatePayments)
}

export type AlertSeverity = 'critical' | 'warning'
export interface OperationalAlert { id: string; severity: AlertSeverity; message: string }

export function evaluateAlerts(h: OperationsHealth): OperationalAlert[] {
  const alerts: OperationalAlert[] = []
  const push = (id: string, severity: AlertSeverity, message: string) => alerts.push({ id, severity, message })

  if (h.financial.failedRefunds > 0) push('failed_refunds', 'critical', `${h.financial.failedRefunds} failed refund(s) need manual action.`)
  // F-01 follow-up — captured payments that were deliberately NOT refunded: never failed refunds, never auto-resolved.
  const holdsPlus = h.financial.capturedHoldsCapped ? '+' : ''
  if ((h.financial.settlementHoldsAwaitingReview ?? 0) > 0) push('settlement_holds_review', 'warning', `${h.financial.settlementHoldsAwaitingReview}${holdsPlus} captured payment(s) awaiting settlement review: the registration was refused, none exists, and the payment was NOT refunded — a Super Admin decides each (Admin › Finance › Failed refunds).`)
  if ((h.financial.settlementHoldsApprovedForRefund ?? 0) > 0) push('settlement_holds_refund_pending', 'critical', `${h.financial.settlementHoldsApprovedForRefund}${holdsPlus} settlement hold(s) approved for refund are still awaiting the refund — retry each from Admin › Finance › Failed refunds.`)
  // F-01 follow-up — captured money with no registration and no hold that a person must decide (never automatic).
  if ((h.financial.strandedCapturesNeedingReview ?? 0) > 0) push('stranded_captures_review', 'critical', `${h.financial.strandedCapturesNeedingReview} captured payment(s) with no registration need Super Admin review (${Math.max(0, h.financial.strandedCapturesGateBlocked ?? 0)}${h.financial.strandedCapturesGateCapped ? '+' : ''} with recovery blocked by the event/lifecycle gate) — nothing is settled, held or refunded automatically (Admin › Finance › Failed refunds).`)
  if ((h.financial.refusedCreditsNeedingReview ?? 0) > 0) push('refused_credits_review', 'critical', `${h.financial.refusedCreditsNeedingReview} deferred credit(s) were refused because the registration was deleted with its event and the payment is not conclusively refunded — reconcile each (registrationFinancialReconciliation 'needs_review').`)
  if ((h.financial.duplicatePaymentHoldsAwaitingReview ?? 0) > 0) push('duplicate_payment_holds_review', 'warning', `${h.financial.duplicatePaymentHoldsAwaitingReview}${holdsPlus} duplicate-payment hold(s) awaiting review — the payment was NOT refunded (Admin › Finance › Failed refunds › Review).`)
  // RD-SA-COMMERCE-P1 (P1-5) — an unfinished licence refund stops every sale of its event. Critical, with the
  // count in the message (a new hold changes it). Never auto-released: Admin › Licenses › "Refund hold".
  if (h.financial.licenceRefundHoldsStale > 0) push('licence_refund_holds_stale', 'critical', `${h.financial.licenceRefundHoldsStale} licence refund hold(s) older than 15 minutes are blocking sales (Admin › Licenses › Refund hold).`)
  // M2 — money the organizer was told was refunded may not have left: critical until a Super Admin decides.
  if (h.financial.donationRefundAccountingNeedsReview > 0) push('donation_refund_accounting_needs_review', 'critical', `${h.financial.donationRefundAccountingNeedsReview} donation refund(s) were PROCESSED by the gateway but their accounting failed permanently or exhausted its retries — the donation stays held; manual intervention required (donationRefunds.accountingRecovery.state 'needs_review').`)
  if (h.financial.donationRefundAccountingRetrying > 0) push('donation_refund_accounting_retrying', 'warning', `${h.financial.donationRefundAccountingRetrying} donation refund(s) processed by the gateway are awaiting an accounting retry by the donation-reconciliation cron — the affected donations stay held.`)
  if (h.financial.donationRefundAttemptsUnresolved > 0) push('donation_refund_attempts_unresolved', 'warning', `${h.financial.donationRefundAttemptsUnresolved} donation(s) have a refund request whose gateway outcome is UNKNOWN — held; matched automatically when Razorpay shows the refund, otherwise resolved by a Super Admin (Refund holds) after 15 minutes.`)
  if (h.financial.donationRefundsAwaitingGatewayStale > 0) push('donation_refunds_awaiting_gateway', 'warning', `${h.financial.donationRefundsAwaitingGatewayStale} donation refund(s) accepted by the gateway more than 24 h ago were never reported processed — reconcile against Razorpay (nothing is accounted speculatively).`)
  if (h.financial.refundLedgerReversalsNeedsReview > 0) push('refund_ledger_reversals_needs_review', 'critical', `${h.financial.refundLedgerReversalsNeedsReview} registration refund ledger reversal(s) exhausted their retries or failed permanently — the refund left but the ledger/wallet were not debited; manual intervention required (refundLedgerReconciliation 'needs_review').`)
  if (h.financial.refundLedgerReversalsPending > 0) push('refund_ledger_reversals_pending', 'warning', `${h.financial.refundLedgerReversalsPending} registration refund ledger reversal(s) are queued for retry by the registration-reconciliation cron (refundLedgerReconciliation).`)
  if (h.financial.refundHoldClosuresNeedsReview > 0) push('refund_hold_closures_needs_review', 'critical', `${h.financial.refundHoldClosuresNeedsReview} settlement refund-hold closure(s) exhausted their retries or failed permanently — the holds stay; manual intervention required (refundHoldClosureReconciliation 'needs_review').`)
  if (h.financial.refundHoldClosuresRefused > 0) push('refund_hold_closures_refused', 'warning', `${h.financial.refundHoldClosuresRefused} settlement refund-hold closure(s) were refused by the evidence (an open contradiction) — the holds stay for the Super Admin refund-hold review.`)
  if (h.financial.refundHoldClosuresPending > 0) push('refund_hold_closures_pending', 'warning', `${h.financial.refundHoldClosuresPending} settlement refund-hold closure(s) failed and are queued for retry by the registration-reconciliation cron (refundHoldClosureReconciliation) — the holds stay in place.`)
  if (h.financial.licenceRefundFailuresOpen > 0) push('licence_refund_failures', 'critical', `${h.financial.licenceRefundFailuresOpen} licence refund(s) FAILED at the gateway after being accepted — the licence stays refunded; a Super Admin must decide (Admin › Licenses).`)
  // F1 / F2 — never resolve on their own; a Super Admin decides each one (funds stay unreleased meanwhile).
  if (h.financial.settlementsHeldForRefundReview > 0) push('settlements_held_refund_review', 'warning', `${h.financial.settlementsHeldForRefundReview} settlement transaction(s) held: a refund of the payment is open for review (platformTransactions releaseHold reason 'refund_review').`)
  // F-01 follow-up — awaiting approval is an expected state (no alert). An integrity hold never resolves on its own and
  // has no in-app resolution yet: the funds stay held in pending, never released, refunded or reversed automatically.
  if ((h.financial.settlementsHeldForIntegrityReview ?? 0) > 0) push('settlements_held_integrity_review', 'warning', `${h.financial.settlementsHeldForIntegrityReview}${h.financial.settlementsHeldBreakdownCapped ? '+' : ''} settlement transaction(s) held for integrity review: the registration is missing and its approval could not be verified (platformTransactions integrityHold). Funds stay held; there is no automatic release or refund.`)
  // F-10 — the hourly settlement release: disabled / paused, persistent cap / budget stops, repeated refusals or failures,
  // and a growing backlog. Each needs RELEASE_HEALTH_PERSISTENT_RUNS runs in a row (or RELEASE_BACKLOG_ALERT_MS overdue):
  // one transient run never alerts. A stopped job is the cron-staleness alert (2 h 5 min).
  const re = h.financial.releaseEngine
  if (re?.state === 'auto_release_disabled') push('settlement_auto_release_disabled', 'warning', 'Automatic settlement release is DISABLED (Business Configuration › settlements.autoRelease): the hourly job releases nothing — eligible funds wait for a manual Super Admin release.')
  if (re?.state === 'settlements_disabled' || re?.state === 'frozen') push('settlement_release_paused', 'warning', `Settlement release is ${re.state === 'frozen' ? 'FROZEN' : 'DISABLED'} (Business Configuration › settlements): no funds are being released.`)
  if (re && re.consecutiveCappedRuns >= RELEASE_HEALTH_PERSISTENT_RUNS) push('settlement_release_row_cap', 'warning', `The settlement release reached its per-run row limit ${re.consecutiveCappedRuns} runs in a row — eligible releases are queuing (oldest first).`)
  if (re && re.consecutiveBudgetRuns >= RELEASE_HEALTH_PERSISTENT_RUNS) push('settlement_release_budget', 'warning', `The settlement release ran out of its time budget ${re.consecutiveBudgetRuns} runs in a row — eligible releases are queuing (oldest first).`)
  if (re && re.consecutiveRefusedRuns >= RELEASE_HEALTH_PERSISTENT_RUNS) push('settlement_release_refusals', 'warning', `Eligible settlement releases were refused ${re.consecutiveRefusedRuns} runs in a row (e.g. a pending balance that cannot cover a release) — see Admin › Finance › Release engine.`)
  if (re && re.consecutiveFailedRuns >= RELEASE_HEALTH_PERSISTENT_RUNS) push('settlement_release_failing', 'warning', `The settlement release job failed ${re.consecutiveFailedRuns} runs in a row.`)
  if (re && typeof re.oldestOverdueMs === 'number' && re.oldestOverdueMs > RELEASE_BACKLOG_ALERT_MS) push('settlement_release_backlog', 'warning', `A releasable settlement has waited ${Math.floor(re.oldestOverdueMs / 3_600_000)} h past its eligibility without being released — the release backlog is not draining.`)
  if ((h.financial.settlementsHeldOther ?? 0) > 0) push('settlements_held_other', 'warning', `${h.financial.settlementsHeldOther}${h.financial.settlementsHeldBreakdownCapped ? '+' : ''} settlement transaction(s) held for another reason (a manual refund in progress, a refund reversal pending, or a legacy hold).`)
  if (h.financial.registrationRefundsNeedingReview > 0) push('registration_refunds_review', 'warning', `${h.financial.registrationRefundsNeedingReview} registration refund(s) need review (registrationRefunds.reviewOpen).`)
  // F-05 follow-up — captured licence-activation payments the sweep could not conclude yet (never auto-resolved by age).
  // F-08 D / E — capacity / add-on orders the sweep could not conclude, and a report that cannot yet be relied on
  if ((h.financial.serviceOrderRecoveryOpen ?? 0) > 0) push('service_order_recovery_open', 'warning', `${h.financial.serviceOrderRecoveryOpen} capacity / add-on order(s) could not be concluded by the service-orders-reconcile sweep yet (unknown gateway status, an authorised payment, a transient failure) — revisited every run until settled or held (serviceOrderRecovery).`)
  const sm = h.financial.sweepModes
  if (sm?.serviceOrders === 'report' && sm.serviceReportClean === false) push('service_order_report_not_clean', 'warning', `The service-orders-reconcile report ${sm.serviceReportComplete ? 'found captured, unresolved or authorised payments' : 'has not yet covered every eligible order — it is not a clean report'} (report mode: nothing is settled).`)
  if ((h.financial.licenceActivationRecoveryOpen ?? 0) > 0) push('licence_activation_recovery_open', 'warning', `${h.financial.licenceActivationRecoveryOpen} licence activation order(s) could not be concluded by the service-orders-reconcile sweep yet (unknown gateway status, a transient failure or an authorised payment) — revisited every run until settled or held (licenceActivationRecovery).`)
  if (h.financial.licenceOrdersRefunding > 0) push('licence_orders_refunding', 'warning', `${h.financial.licenceOrdersRefunding} licence order(s) in "refunding" — an unfinished refund (Admin › License Center).`)
  if (h.financial.outstandingClawbacks > 0) push('clawbacks', 'warning', `${h.financial.outstandingClawbacks} outstanding clawback(s)${(h.financial.outstandingClawbackPaise ?? -1) >= 0 ? ` — ₹${((h.financial.outstandingClawbackPaise ?? 0) / 100).toFixed(2)} owed by organizers` : ''}.`)
  // F-09 — reserved exposure and disputes never resolve on their own: a Super Admin decides each one.
  if ((h.financial.cancellationExposureCount ?? 0) > 0) push('cancellation_exposure', 'warning', `${h.financial.cancellationExposureCount} open cancellation liabilit(ies) over an already-released net (₹${(Math.max(0, h.financial.cancellationExposurePaise ?? 0) / 100).toFixed(2)} reserved against payouts) — Admin › Cancellation liabilities.`)
  if ((h.financial.disputesProtectedCount ?? 0) > 0) push('disputes_open', 'warning', `${h.financial.disputesProtectedCount} payment dispute(s) holding ₹${(Math.max(0, h.financial.disputeExposurePaise ?? 0) / 100).toFixed(2)} of organizer funds.`)
  if ((h.financial.disputesNeedingReview ?? 0) > 0) push('disputes_review', 'warning', `${h.financial.disputesNeedingReview} payment dispute(s) need review (invalid, ambiguous or contradictory evidence).`)
  // RD-WALLET-W2.g — held top-ups never resolve on their own (guard -1 = query failed). A warning:
  // the dashboard shows it; only critical alerts page.
  const heldTopups = heldWalletTopupCount(h.financial)
  if (heldTopups > 0) push('wallet_topups_held', 'warning', `${heldTopups} wallet top-up(s) held for Super Admin review (Admin › Wallet Top-ups).`)
  // RD-PRINT-P8 (W6) — a suspicious badge payment is real money nothing applied. A WARNING (dashboard):
  // there is no "mark reviewed" action yet, so a page could never clear — its money is also covered by
  // the open-hold (failedRefunds) critical alert where a hold exists. A stale open round holds units
  // (the recovery cron settles ended jobs; a stale one belongs to a job still running).
  // Orphaned-payment backstop — captured licence money nothing applied, awaiting an explicit Super Admin decision.
  if ((h.financial.licencePaymentReviewsAwaitingReview ?? 0) > 0) push('licence_payment_reviews', 'warning', `${h.financial.licencePaymentReviewsAwaitingReview} captured licence payment(s) held for review — nothing was applied and nothing was refunded (Admin › Finance › Failed refunds › Review).`)
  if (h.financial.badgeSuspiciousUnreviewed > 0) push('badge_suspicious_payments', 'warning', `${h.financial.badgeSuspiciousUnreviewed} ID-badge payment(s) recorded as suspicious and not reviewed (License Center › ID badges).`)
  if (h.financial.badgeRoundsStale > 0) push('badge_rounds_stale', 'warning', `${h.financial.badgeRoundsStale} ID-badge billing round(s) open for more than 24 hours (License Center › ID badges › Generation reconciliation).`)
  // RD-NOTIFY-01 — a notification email (Super Admin alert / organizer decision) that never reached
  // its recipient. A warning: the in-app item exists; the outbox doc's lastError names who and why.
  if ((h.broadcast.notificationEmailsFailed ?? 0) > 0) push('notification_emails_failed', 'warning', `${h.broadcast.notificationEmailsFailed} notification email(s) failed after every retry (notificationOutbox status 'failed' — see lastError).`)
  // RD-SRCH-NTF WP2 · CP5 — stays until each review is RESOLVED (marking the feed item read does not clear it).
  if ((h.broadcast.purchaseEmailReviewsOpen ?? 0) > 0) push('purchase_email_reviews_open', 'warning', `${h.broadcast.purchaseEmailReviewsOpen} service-purchase admin email(s) from before the outbox could not be proven delivered — never re-sent automatically; a Super Admin records each resolution (purchase email reviews).`)
  if ((h.broadcast.notificationReplayDead ?? 0) > 0) push('notification_replay_dead', 'warning', `${h.broadcast.notificationReplayDead} notification replay record(s) gave up after every attempt (notificationReplay status 'dead') — kept for 30 days, then removed.`)
  if ((h.broadcast.notificationReplayConflict ?? 0) > 0) push('notification_replay_conflict', 'warning', `${h.broadcast.notificationReplayConflict} notification replay record(s) found a different item under the same id (notificationReplay status 'conflict') — the existing item was left unchanged.`)
  if ((h.broadcast.notificationEmailsUnconfirmed ?? 0) > 0) push('notification_emails_unconfirmed', 'warning', `${h.broadcast.notificationEmailsUnconfirmed} notification email(s) were suppressed or got no definite answer from the email provider and were not re-sent (notificationOutbox status 'unconfirmed').`)
  // Phase 5F.3 — event-cancellation notices (subsets of the totals above, named so the mandatory email stands out)
  const b = h.broadcast
  if ((b.cancellationEmailsFailed ?? 0) > 0) push('cancellation_emails_failed', 'warning', `${b.cancellationEmailsFailed} mandatory event-cancellation email(s) failed after every retry — the attendee was not told by email.`)
  if ((b.cancellationEmailsUnconfirmed ?? 0) > 0) push('cancellation_emails_unconfirmed', 'warning', `${b.cancellationEmailsUnconfirmed} event-cancellation email(s) got no definite answer from the email provider (not re-sent).`)
  if ((b.cancellationWhatsAppCapacitySkipped ?? 0) > 0) {
    // 5F.3.1 (F2) — the figure comes from a bounded breakdown: when partial it is "at least", never the whole total
    const n = b.cancellationWhatsAppCapacitySkipped!
    push('cancellation_whatsapp_capacity_skipped', 'warning', b.cancellationWhatsAppSkipBreakdownPartial
      ? `At least ${n} event-cancellation WhatsApp message(s) were skipped for lack of prepaid capacity — a partial count: the reason breakdown covers only the first 5,000 skipped messages, so the real number may be higher (organizers can retry once capacity is added).`
      : `${n} event-cancellation WhatsApp message(s) were skipped for lack of prepaid capacity (organizers can retry once capacity is added).`)
  }
  // 5F.3.1 (F3) — monitoring that could not be READ is reported as such (one warning, naming what), never as zero
  if (b.cancellationMonitoringUnavailable && b.cancellationMonitoringUnavailable.length > 0) {
    const what = b.cancellationMonitoringUnavailable.map(c => c === 'notice_counts' ? 'cancellation notice counts' : 'the cancellation WhatsApp platform setting').join(' and ')
    push('cancellation_monitoring_unavailable', 'warning', `Could not read ${what} — these figures are UNAVAILABLE right now, not zero. Delivery is not affected; check again shortly.`)
  }
  if ((b.cancellationWhatsAppFailed ?? 0) > 0) push('cancellation_whatsapp_failed', 'warning', `${b.cancellationWhatsAppFailed} event-cancellation WhatsApp message(s) failed after every retry.`)
  if ((b.cancellationWhatsAppUnconfirmed ?? 0) > 0) push('cancellation_whatsapp_unconfirmed', 'warning', `${b.cancellationWhatsAppUnconfirmed} event-cancellation WhatsApp message(s) got no definite answer from WhatsApp (never re-sent).`)
  if (b.cancellationWhatsAppEnabled === true && b.cancellationWhatsAppApproval === 'expiring') {
    push('cancellation_whatsapp_approval_expiring', 'warning', `The event-cancellation WhatsApp template approval expires in ${Math.max(1, Math.round((b.cancellationWhatsAppApprovalRemainingMs ?? 0) / 3_600_000))} h — a Super Admin must verify it with Meta again (Admin → WhatsApp Templates).`)
  }
  if (b.cancellationWhatsAppEnabled === true && b.cancellationWhatsAppApproval !== undefined && !['fresh', 'expiring'].includes(b.cancellationWhatsAppApproval)) {
    push('cancellation_whatsapp_blocked', 'critical', `Event-cancellation WhatsApp is switched on but BLOCKED: the template approval is ${b.cancellationWhatsAppApproval.replace(/_/g, ' ')}. A Super Admin must verify it with Meta again (Admin → WhatsApp Templates); re-verifying does not turn sending back on by itself.`)
  }
  if (h.webhook.failedDeliveries > 10) push('webhook_failures', 'warning', `${h.webhook.failedDeliveries} webhook deliveries have failed (>10).`)
  const failedCrons = h.crons.filter(c => c.failedWithin24h)
  if (failedCrons.length > 0) push('cron_failure', 'critical', `Cron failure in the last 24h: ${failedCrons.map(c => c.cronName).join(', ')}.`)

  // GA-7E S1 — dead-cron staleness: a cron that has stopped firing (last success too old).
  const staleCrons = h.crons.filter(c => c.stale)
  const staleCritical = staleCrons.filter(c => CRITICAL_STALE_CRONS.has(c.cronName))
  const staleWarn     = staleCrons.filter(c => !CRITICAL_STALE_CRONS.has(c.cronName))
  if (staleCritical.length > 0) push('cron_stale_critical', 'critical', `Cron(s) have stopped running: ${staleCritical.map(c => c.cronName).join(', ')}.`)
  if (staleWarn.length > 0)     push('cron_stale', 'warning', `Cron(s) may have stopped running: ${staleWarn.map(c => c.cronName).join(', ')}.`)

  // GA-7E S1 — financial integrity: wallet mismatches are report-only (never auto-repaired),
  // so a mismatch requires manual review and must PAGE, not sit on a dashboard.
  if (h.dataIntegrity.walletMismatches > 0) push('wallet_mismatch', 'critical', `${h.dataIntegrity.walletMismatches} wallet balance mismatch(es) detected (report-only) — manual review required.`)
  // Phase 3.6A — a wallet that could not be verified is NOT clean: surfaced, never silent (legacy data or a failed
  // read). Report-only; the reasons are in reconciliationReports (kind 'unverifiable').
  if ((h.dataIntegrity.walletUnverifiable ?? 0) > 0) push('wallet_unverifiable', 'warning', `${h.dataIntegrity.walletUnverifiable} wallet check(s) could not complete in the last 48h (unreadable or legacy records) — those balances are unverified, not clean.`)
  if ((h.dataIntegrity.donationMismatches ?? 0) > 0) push('donation_refund_mismatch', 'critical', `${h.dataIntegrity.donationMismatches} donation refund integrity mismatch(es) detected (report-only) — manual review required.`)
  if ((h.dataIntegrity.registrationMismatches ?? 0) > 0) push('registration_refund_mismatch', 'critical', `${h.dataIntegrity.registrationMismatches} registration refund integrity finding(s) in the last 48h (report-only; includes the known M4 partial-refund-on-released-funds gap) — manual review required.`)
  if ((h.dataIntegrity.registrationUnverifiable ?? 0) > 0) push('registration_refund_unverifiable', 'warning', `${h.dataIntegrity.registrationUnverifiable} registration refund check(s) could not complete in the last 48h — unverified, not clean.`)
  if ((h.dataIntegrity.stuckReleases ?? 0) > 0) push('settlement_release_stuck', 'critical', `${h.dataIntegrity.stuckReleases} settlement release(s) are STUCK: the organizer's pending balance cannot cover them, so every daily run refuses them again (report-only; nothing was retried).`)
  if ((h.dataIntegrity.releaseUnverifiable ?? 0) > 0) push('settlement_release_unverifiable', 'warning', `${h.dataIntegrity.releaseUnverifiable} overdue settlement release(s) whose cause cannot be established (paused, backlog, unreadable, or no persisted failure evidence).`)
  if ((h.dataIntegrity.donationUnverifiable ?? 0) > 0) push('donation_refund_unverifiable', 'warning', `${h.dataIntegrity.donationUnverifiable} donation refund check(s) could not complete in the last 48h — unverified, not clean.`)
  // Other counter drift auto-repairs, but persistent drift is worth surfacing (guard -1 = query failed).
  const drift = Math.max(0, h.dataIntegrity.eventMismatches) + Math.max(0, h.dataIntegrity.passMismatches)
    + Math.max(0, h.dataIntegrity.campaignMismatches) + Math.max(0, h.dataIntegrity.sessionMismatches)
  if (drift > 0) push('counter_drift', 'warning', `${drift} counter mismatch(es) detected in the last 48h.`)

  return alerts
}

// GA-7E S1 — lightweight cron-health summary for the /api/health probe. Reads ONLY the
// operationsMetrics collection (one small doc per cron), NOT the financial/webhook/broadcast
// aggregations, so an uptime probe stays cheap.
export interface CronHealthSummary { tracked: number; failing: number; stale: number; staleNames: string[] }

export async function getCronHealthSummary(): Promise<CronHealthSummary> {
  const now = Date.now()
  const snap = await adminDb.collection(OPERATIONS_METRICS).get()
  const byName = new Map<string, CronMetricDoc>()
  for (const d of snap.docs) byName.set(d.id, d.data() as CronMetricDoc)
  let failing = 0, stale = 0
  const staleNames: string[] = []
  for (const name of CRON_NAMES) {
    const m = byName.get(name)
    const lastFailureMs = m ? tsToMillis(m.lastFailureAt) : 0
    const lastSuccessMs = m ? tsToMillis(m.lastSuccessAt) : 0
    if (lastFailureMs > 0 && now - lastFailureMs < DAY_MS && lastFailureMs >= lastSuccessMs) failing++
    if (isStale(name, lastSuccessMs, now)) { stale++; staleNames.push(name) }
  }
  return { tracked: CRON_NAMES.length, failing, stale, staleNames }
}
