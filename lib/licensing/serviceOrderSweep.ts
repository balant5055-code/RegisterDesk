// Financial remediation · Phase 3 — the capacity / add-on RECOVERY SWEEP (cron:
// /api/cron/service-orders-reconcile, every 10 min). Server-only.
//
// The webhook and the browser confirm routes are the primary settlement paths. This sweep finds a
// payment Razorpay CAPTURED that neither applied (a lost webhook, a tab closed before confirm, a confirm
// that failed) and settles it through the SAME shared function the webhook uses
// (serviceOrderSettlement.settleServiceOrderCapture): applied once, or durably held. It never refunds,
// never expires or cancels an order, never edits a snapshot and never touches a wallet.
//
//   PENDING walk — capacity / add-on orders still `created`, past SETTLE_GRACE_MS (the browser confirm and
//                  the webhook normally land well inside it) and younger than WATCH_MS
//   TERMINAL walks — `failed`, `expired`, `refunded` capacity / add-on orders younger than WATCH_MS: a
//                  late capture the webhook missed is HELD (the order's own, already-accounted payment
//                  arriving again changes nothing)
//   For each order: list EVERY payment on its Razorpay order (not only the expected amount — a captured
//   payment with the wrong amount or currency is money too, and is held for review):
//     lookup failed / timed out / unusable ... UNRESOLVED: counted and reported, nothing written (never "unpaid")
//     a payment for another Razorpay order .... UNRESOLVED (identity cannot be trusted)
//     authorised, not captured ................ waiting: counted, revisited next run
//     nothing captured ........................ counted; nothing written (unpaid orders are NOT expired here)
//     captured ................................ settleServiceOrderCapture for EACH captured payment, the
//                                               order re-read before each (the expected-amount payment first)
//
// ═══ SAFETY ═══════════════════════════════════════════════════════════════════
// • MODE. 'report' (the default, and what the cron route uses unless SERVICE_ORDER_SWEEP_MODE=enforce — parsed by
//   lib/cron/sweepMode.ts: trimmed, lower-cased, exactly `enforce`) performs the lookups and returns what WOULD be
//   settled. It never settles, holds, takes a lease, writes an enforcement checkpoint or a recovery case. F-08 C — its
//   ONLY write is its own report state `<statePath>_report` (per walk: report cursor + the findings of the current and
//   the last complete pass), so successive report runs cover the whole population and `coverage.complete` /
//   `coverage.clean` say whether they have — an incomplete report is never clean. 'enforce' settles.
// • F-08 D · RECOVERY CASES (the F-05 pattern) — an enforcing run that cannot CONCLUDE an order (unknown / timed-out
//   lookup, authorised-not-captured, a vanished order, a settlement refused because the order changed, an error) keeps
//   `serviceOrderRecovery/{orderId}` open (attempts, last reason, back-off); every run first revisits the due cases
//   WHATEVER the order's age through the same examination and the shared settlement, and resolves a case only on a
//   conclusive result. A bounded history walk (SERVICE_HISTORY_MAX lookups per run, its own cursors) finds orders older
//   than WATCH_MS that no enforcing run enrolled (e.g. captured while the sweep only reported) and enrols those with a
//   captured / authorised / unknown payment — never settling them itself. Only an OPEN case counts as enrolled: a RESOLVED
//   one is looked up again and REOPENED (transactionally, history appended) only for a newly captured payment the order
//   has not accounted for (its own payment, its hold, a payment-keyed duplicate / review hold, or the case's
//   resolvedPaymentIds) — never for an already-accounted payment or an unknown answer.
// • ONE RUN AT A TIME. An enforcing run takes a lease in the state document (transaction; held for
//   LEASE_MS, released at the end). A run that finds a live lease of another run does nothing
//   (`skipped: 'overlap'`). Even if two runs do overlap (an expired lease), every settlement is an
//   idempotent transaction — the order status gate and the deterministic hold ids — so no payment is
//   granted twice or held twice.
// • PROGRESS. Each walk visits its set in DOCUMENT-ID order from its own cursor; checkpoints are
//   compare-and-set on a per-walk version and are only ever written at an order actually processed. A run
//   killed between checkpoints re-visits the un-checkpointed tail next time (idempotent). One order's
//   error is counted and the walk moves on; a query failure throws before anything is processed.
// • GATEWAY. Each lookup is raced against LOOKUP_TIMEOUT_MS (a timeout is UNKNOWN); after
//   MAX_CONSECUTIVE_LOOKUP_TIMEOUTS the run stops making lookups (bounded in-flight requests).
// Equality filters + document-id order only (the same query shape as the badge sweep; no new index).
//
// ═══ F-05 · ACTIVATION orders (`lic_<draftId>`, purpose 'purchase') — report, or enforce when asked ═══
// The webhook and the browser confirm were the only settlement paths for an activation payment; a missed
// `payment.captured` left it unsettled for ever (self-heal runs only if the organizer returns). The
// ACTIVATION walks below find those payments with the same lookups, windows, budget and progress code:
//   activation_pending — `created` activation orders past the grace period, inside the watch window
//   activation_failed / activation_expired — terminal ones inside the watch window (this includes every
//                  superseded archive `lic_{d}__sup_{rzp}`, status failed / failReason superseded)
// and REPORT what the webhook's settlement would do with each captured payment (proposeActivationOutcome).
// activationMode 'report' (the DEFAULT, independent of `mode`): they never settle — no activation, hold, order,
// licence-history or entitlement write, no lease and no checkpoint (progress is kept in memory, paged within the budget).
// activationMode 'enforce': each captured payment is settled through the WEBHOOK'S OWN recovery,
// licencePaymentRecovery.recoverLicensePaymentCaptured (via 'sweep') — the same order lookup by Razorpay order id,
// amount + currency against the order, paid / superseded / held / unpayable handling, and the shared activation with its
// F-04 lifecycle guard (a deleted or missing draft is HELD, never activated). Never a second implementation. Safety:
//   • only payments the gateway listed for the order's own Razorpay order (fetchOrderPayments: any payment naming
//     another order ⇒ unknown, nothing settled), status 'captured'; authorised / unknown ⇒ nothing written
//   • a document that is neither `lic_<eventId>` nor its archive ⇒ a payment-keyed review, never settled
//   • its own lease (`<statePath>_activation`): one enforcing activation run at a time; every settlement is idempotent
//     anyway (the activation transaction, deterministic holds, payment-keyed duplicates / reviews)
//   • at most ACTIVATION_SETTLE_MAX settlement calls per run, inside the same time budget and gateway-timeout halt
//   • 'retry' (a transient failure) writes nothing financial: reported (unresolvedEntries + monitoring) and revisited
//   • RECOVERY CASES — the walks only look at orders younger than WATCH_MS. An enforcing run that cannot CONCLUDE an order
//     (unknown / timed-out lookup, a transient settlement failure, an authorised-not-captured payment, or the settlement
//     cap) records a durable case `licenceActivationRecovery/{orderDocId}` (status 'open'; attempts, last reason,
//     back-off). Every run first revisits the open cases that are due — WHATEVER the order's age — through the same
//     examination and the same shared recovery, and resolves a case only on a conclusive result (settled / held / no
//     payment). Bounded: at most ACTIVATION_RECOVERY_MAX cases per run, exponential back-off (ACTIVATION_RECOVERY_BACKOFF_MS
//     doubling, capped at ACTIVATION_RECOVERY_BACKOFF_MAX_MS), open-case read capped at ACTIVATION_RECOVERY_SCAN_MAX.
//     Report mode reads the cases and writes nothing. Open cases are counted by operations health (an alert).
//   • HISTORY — orders older than WATCH_MS that no run ever enrolled are found by a slow, cursor-paged history walk over
//     the same activation-order queries (doc-id order; the cursor is persisted in `<statePath>_activation` by enforcing
//     runs only, so it advances and wraps — no old order is skipped for ever). At most ACTIVATION_HISTORY_MAX gateway
//     lookups per run; in-window and already-enrolled orders cost none. An old order with a captured / authorised /
//     unknown payment is ENROLLED as a recovery case due now (never settled here): the recovery walk above settles or
//     holds it through the shared recovery on the next run. No payment ⇒ not enrolled (revisited on the next cycle).
// The capacity / add-on walks above are unchanged and keep their own counters.

import { FieldPath, FieldValue, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore'
import { randomUUID } from 'node:crypto'
import { adminDb } from '@/lib/firebase/admin'
import { razorpay } from '@/lib/razorpay/client'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { LICENSE_ORDERS_COLLECTION, licenseOrderConverter, isCapacityChangePurpose, type LicenseOrderDoc } from './schema'
import { type ServiceOrderSettlement } from './serviceOrderSettlement'
import { scheduleServicePurchaseNotification } from '@/lib/notifications/servicePurchase'
// OP-A3 · PAY-9 — the two settlements, guarded against a capture after refund (their own code is unchanged)
import { recoverLicensePaymentCapturedGuarded, settleServiceOrderCaptureGuarded } from './captureAfterRefund'
import { readDraftCommerceStage, type DraftCommerceStage } from './draftSubmission'
import { reviewUntrustedLicenceOrderPayment } from './licencePaymentRecovery'
import { supersededActivationOrderId } from './manualRefundHold'

export const SERVICE_SWEEP_STATE_PATH = 'system/serviceOrderSweep'
/** A created order is left to the browser confirm and the webhook for this long. */
export const SETTLE_GRACE_MS = 30 * 60_000
/** Orders older than this are not looked up any more (the webhook stays the path for them). */
export const WATCH_MS = 7 * 24 * 3_600_000
export const SWEEP_BUDGET_MS = 40_000
export const CHECKPOINT_EVERY = 25
/** An enforcing run's lease: longer than any run (route maxDuration 60 s), short enough to recover a crash. */
export const LEASE_MS = 120_000
/** One Razorpay lookup may take at most this long (then: unknown) — the badge sweep's value. */
export const LOOKUP_TIMEOUT_MS = 8_000
/** After this many CONSECUTIVE lookup timeouts the run stops making lookups (bounded in-flight requests). */
export const MAX_CONSECUTIVE_LOOKUP_TIMEOUTS = 2
/** At most this many unresolved / planned entries are returned in a summary. */
export const REPORT_ENTRIES_MAX = 50
/** F-05 — an enforcing activation run makes at most this many settlement calls (bounded Firestore + gateway load). */
export const ACTIVATION_SETTLE_MAX = 25
/** F-05 follow-up — durable recovery cases for activation orders an enforcing run could not conclude (server-only). */
export const ACTIVATION_RECOVERY_COLLECTION = 'licenceActivationRecovery'
/** At most this many due recovery cases are re-examined per run; at most this many open cases are read per run. */
export const ACTIVATION_RECOVERY_MAX = 25
export const ACTIVATION_RECOVERY_SCAN_MAX = 500
/** Back-off before a case is re-examined: BACKOFF_MS × 2^(attempts − 1), at most BACKOFF_MAX_MS. */
export const ACTIVATION_RECOVERY_BACKOFF_MS = 10 * 60_000
export const ACTIVATION_RECOVERY_BACKOFF_MAX_MS = 24 * 3_600_000
/** F-05 final — the history walk makes at most this many gateway lookups per run (old orders are found slowly, never all at once). */
export const ACTIVATION_HISTORY_MAX = 10
/** F-08 D — durable recovery cases for capacity / add-on orders an enforcing run could not conclude (server-only). */
export const SERVICE_RECOVERY_COLLECTION = 'serviceOrderRecovery'
export const SERVICE_RECOVERY_MAX = 25
export const SERVICE_RECOVERY_SCAN_MAX = 500
/** F-08 D — the service history walk makes at most this many gateway lookups per run. */
export const SERVICE_HISTORY_MAX = 10
/** F-08 C — report mode's own state document: `<statePath>` + this suffix (never the enforcement checkpoints). */
export const SERVICE_REPORT_STATE_SUFFIX = '_report'
export const recoveryBackoffMs = (attempts: number) =>
  Math.min(ACTIVATION_RECOVERY_BACKOFF_MAX_MS, ACTIVATION_RECOVERY_BACKOFF_MS * 2 ** Math.max(0, attempts - 1))

export type SweepMode = 'report' | 'enforce'
export const TERMINAL_WALKS = ['failed', 'expired', 'refunded'] as const
export type ServiceSweepWalk = 'pending' | (typeof TERMINAL_WALKS)[number]
/** F-08 D — the service history walks (orders older than the window), one per order status. */
export const SERVICE_HISTORY_STATUSES = ['created', ...TERMINAL_WALKS] as const
export type ServiceHistoryWalk = `service_history_${(typeof SERVICE_HISTORY_STATUSES)[number]}`
/** F-05 — the activation walks (report-only; never checkpointed). */
export const ACTIVATION_TERMINAL_WALKS = ['failed', 'expired'] as const
export type ActivationSweepWalk = 'activation_pending' | `activation_${(typeof ACTIVATION_TERMINAL_WALKS)[number]}`
  | 'history_created' | `history_${(typeof ACTIVATION_TERMINAL_WALKS)[number]}`

// ─── The gateway: every payment on a Razorpay order ─────────────────────────────

export interface GatewayPayment { id: string; status: string; amount: number; currency: string; /** when the customer started it, if reported */ createdAtMs?: number }
export type OrderPaymentsLookup = { state: 'ok'; payments: GatewayPayment[] } | { state: 'unknown'; why: string }

/**
 * Every payment Razorpay holds for `razorpayOrderId`. Never throws. Anything it cannot trust — a failed
 * call, an unusable response, a malformed item, or a payment that names ANOTHER Razorpay order — is
 * 'unknown' (the order is left unresolved), never "no payment".
 */
export async function fetchOrderPayments(razorpayOrderId: string): Promise<OrderPaymentsLookup> {
  try {
    const res = await razorpay.orders.fetchPayments(razorpayOrderId) as { items?: unknown } | null | undefined
    if (!res || !Array.isArray(res.items)) return { state: 'unknown', why: 'unusable_response' }
    const payments: GatewayPayment[] = []
    for (const raw of res.items as Array<Record<string, unknown> | null>) {
      if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.status !== 'string'
          || typeof raw.amount !== 'number' || !Number.isFinite(raw.amount) || typeof raw.currency !== 'string') {
        return { state: 'unknown', why: 'malformed_payment' }
      }
      if (raw.order_id !== undefined && raw.order_id !== razorpayOrderId) return { state: 'unknown', why: 'payment_order_mismatch' }
      payments.push({ id: raw.id, status: raw.status, amount: raw.amount, currency: raw.currency,
        ...(typeof raw.created_at === 'number' && Number.isFinite(raw.created_at) ? { createdAtMs: raw.created_at * 1000 } : {}) })
    }
    return { state: 'ok', payments }
  } catch {
    return { state: 'unknown', why: 'lookup_failed' }
  }
}

/**
 * Race a lookup against `ms` (the Razorpay SDK sets no HTTP timeout). A timeout is UNKNOWN; the losing
 * promise is detached — its late result is discarded and nothing awaits it.
 */
export async function lookupPaymentsWithTimeout(lookup: () => Promise<OrderPaymentsLookup>, ms: number): Promise<OrderPaymentsLookup | { state: 'timeout' }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const work = lookup().catch((): OrderPaymentsLookup => ({ state: 'unknown', why: 'lookup_failed' }))
  const timeout = new Promise<{ state: 'timeout' }>(resolve => { timer = setTimeout(() => resolve({ state: 'timeout' }), ms) })
  try { return await Promise.race([work, timeout]) } finally { if (timer) clearTimeout(timer) }
}

// ─── State: lease + per-walk cursors (system/serviceOrderSweep, or a test-scoped path) ─────────────

interface WalkState { cursor: string | null; version: number }
const readWalk = (data: unknown, walk: ServiceSweepWalk | ActivationSweepWalk | ServiceHistoryWalk): WalkState => {
  const w = (data && typeof data === 'object' ? (data as Record<string, unknown>)[walk] : undefined) as Partial<WalkState> | undefined
  return {
    cursor: typeof w?.cursor === 'string' ? w.cursor : null,
    version: typeof w?.version === 'number' && Number.isInteger(w.version) && w.version >= 0 ? w.version : 0,
  }
}

/** Take the run lease unless another run holds a live one. */
export async function acquireSweepLease(statePath: string, runId: string, nowMs: number, leaseMs: number): Promise<boolean> {
  const ref = adminDb.doc(statePath)
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    const lease = (snap.exists ? snap.get('lease') : null) as { runId?: unknown; expiresAtMs?: unknown } | null
    if (lease && lease.runId !== runId && typeof lease.expiresAtMs === 'number' && lease.expiresAtMs > nowMs) return false
    txn.set(ref, { lease: { runId, expiresAtMs: nowMs + leaseMs, at: FieldValue.serverTimestamp() } }, { merge: true })
    return true
  })
}

/** Release the lease — only this run's. */
export async function releaseSweepLease(statePath: string, runId: string): Promise<void> {
  const ref = adminDb.doc(statePath)
  await adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    if (snap.exists && (snap.get('lease') as { runId?: unknown } | null)?.runId === runId) txn.update(ref, { lease: FieldValue.delete() })
  })
}

/** Compare-and-set a walk's cursor. Null when another run checkpointed first (nothing written). */
async function commitCheckpoint(statePath: string, walk: ServiceSweepWalk | ServiceHistoryWalk, expectedVersion: number, cursor: string | null): Promise<number | null> {
  const ref = adminDb.doc(statePath)
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    if (readWalk(snap.exists ? snap.data() : undefined, walk).version !== expectedVersion) return null
    txn.set(ref, { [walk]: { cursor, version: expectedVersion + 1, updatedAt: FieldValue.serverTimestamp() } }, { merge: true })
    return expectedVersion + 1
  })
}

export interface ServiceWalkReport { processed: number; cursor: string | null; wrapped: boolean; stoppedBy: 'deadline' | 'stale' | 'gateway' | null }

async function walkPage(statePath: string, walk: ServiceSweepWalk | ActivationSweepWalk | ServiceHistoryWalk, base: Query, o: {
  limit: number; deadline: number; clock: () => number; checkpointEvery: number; persist: boolean
  /** F-05 — start after this cursor instead of the stored one (an in-memory, never-persisted walk). */
  from?: string | null
}, processOne: (d: QueryDocumentSnapshot) => Promise<void | 'halt'>): Promise<ServiceWalkReport> {
  const stateSnap = o.from !== undefined ? null : await adminDb.doc(statePath).get()
  const start = o.from !== undefined ? { cursor: o.from, version: 0 } : readWalk(stateSnap?.exists ? stateSnap.data() : undefined, walk as ServiceSweepWalk)
  let q = base.orderBy(FieldPath.documentId())
  if (start.cursor) q = q.startAfter(start.cursor)
  const page = await q.limit(o.limit).get()                 // a failure throws: nothing processed, nothing saved
  let version = start.version, committed = start.cursor, last: string | null = null, since = 0, processed = 0
  let stoppedBy: ServiceWalkReport['stoppedBy'] = null
  for (const d of page.docs) {
    if (o.clock() >= o.deadline) { stoppedBy = 'deadline'; break }
    const signal = await processOne(d)
    last = d.id; processed++; since++
    if (signal === 'halt') { stoppedBy = 'gateway'; break }
    if (o.persist && since >= o.checkpointEvery) {
      const v = await commitCheckpoint(statePath, walk as ServiceSweepWalk, version, last)
      if (v === null) return { processed, cursor: committed, wrapped: false, stoppedBy: 'stale' }
      version = v; committed = last; since = 0
    }
  }
  const wrapped = stoppedBy === null && page.size < o.limit
  const final = wrapped ? null : (last ?? committed)
  if (o.persist && final !== committed) {
    const v = await commitCheckpoint(statePath, walk as ServiceSweepWalk, version, final)
    if (v === null) return { processed, cursor: committed, wrapped: false, stoppedBy: 'stale' }
    committed = final
  }
  return { processed, cursor: o.persist ? committed : final, wrapped, stoppedBy }
}

// ─── The sweep ───────────────────────────────────────────────────────────────

export interface SweepEntry { orderId: string; razorpayOrderId: string | null; detail: string; paymentId?: string }

export interface ServiceSweepResult {
  mode: SweepMode
  skipped: 'overlap' | null
  /** Orders looked at (in the watch window, with a Razorpay order). */
  checked: number
  /** `held` — holds CREATED by this run; `alreadyHeld` — a payment whose hold already existed (a replay). */
  applied: number; alreadyApplied: number; held: number; alreadyHeld: number; noAction: number
  waitingAuthorized: number; unpaid: number; unresolved: number; errors: number; lookupTimeouts: number
  gatewayHalted: boolean
  /** report mode: what an enforcing run would do with each captured payment. */
  planned: SweepEntry[]
  /** Payments / orders whose state could not be established — for review. */
  unresolvedEntries: SweepEntry[]
  walks: Partial<Record<ServiceSweepWalk | ServiceHistoryWalk, ServiceWalkReport>>
  /** F-08 D — recovery cases: open when the run began (read, capped), re-examined, deferred, and — enforce only —
   *  enrolled (new or still unresolved) and resolved (a conclusive result). */
  recovery: { open: number; examined: number; deferred: number; enrolled: number; resolved: number }
  /** F-08 D — history walks (orders older than the window): looked up and — enforce only — enrolled. */
  history: { scanned: number; alreadyEnrolled: number; lookups: number; withPayment: number; noPayment: number; unknown: number; enrolled: number
    /** a resolved case reopened for a newly captured payment (also counted in enrolled) / a resolved case whose captured payments are all accounted */
    reopened: number; alreadyAccounted: number }
  /** F-08 C — report mode: coverage across runs (null when enforcing). */
  coverage: ReportCoverage | null
  /** F-05 — the activation-order report (absent when the run was told to skip it). Never settles. */
  activation?: ActivationSweepReport
}

// ─── F-05 · activation orders: what the webhook's settlement WOULD do (pure, read-only) ─────────────

/**
 * The outcome the webhook's licence settlement (recoverLicensePaymentCaptured) would reach for one CAPTURED
 * payment on one activation order — predicted, never performed. Branches in the webhook's order (verified against
 * route.ts recoverLicensePaymentCaptured, serviceOrderSettlement and finalizeLicensePurchase):
 *   superseded order, no hold / its own hold (isSupersededUnheld):
 *     would_hold_mismatch ........ amount / currency differs (payment-keyed review)
 *     would_hold_superseded_paid . no hold yet (holdSupersededPayment)
 *     already_held ............... the hold records THIS payment (idempotent)
 *     would_hold_further_payment . the hold records ANOTHER payment: holdSupersededPayment records this one as its
 *                                  own payment-keyed duplicate (license_dup_{paymentId}); the order hold is unchanged
 *   failed order with another hold (holdFurtherPaymentOnHeldOrder): would_hold_mismatch | already_held |
 *                                  would_hold_further_payment (payment-keyed duplicate hold)
 *   other non-created order (holdPaymentOnUnpayableOrder): already_accounted (the order's own payment) |
 *                                  would_hold_unpayable (review 'order_not_payable')
 *   created order: would_hold_mismatch → a hold on a created order (the activation answers 'ineligible'; the shared
 *                                  recovery records it on the order's state: already_held | would_hold_further_payment) →
 *                                  would_hold_lifecycle (submitted, deleted, or the draft missing — F-04) → would_attempt_activation
 * NOT modelled (the activation may still HOLD a would_attempt_activation payment): an unresolvable tier, an
 * underpaid order, an exhausted coupon, the photo cap, unapplicable service lines. The webhook does not check the
 * document id; review_order_identity (neither `lic_<eventId>` nor its archive) is this report's own stricter check
 * — the webhook would retry such an order as 'superseded'.
 */
export type ActivationOutcome =
  | 'would_attempt_activation' | 'would_hold_lifecycle' | 'would_hold_mismatch' | 'would_hold_superseded_paid'
  | 'would_hold_unpayable' | 'already_held' | 'already_accounted' | 'would_hold_further_payment'
  | 'review_order_identity'
export const ACTIVATION_OUTCOMES: readonly ActivationOutcome[] = [
  'would_attempt_activation', 'would_hold_lifecycle', 'would_hold_mismatch', 'would_hold_superseded_paid', 'would_hold_unpayable',
  'already_held', 'already_accounted', 'would_hold_further_payment', 'review_order_identity',
]

export interface ActivationOrderView {
  orderId: string; eventId?: unknown; status?: unknown; failReason?: unknown; razorpayOrderId?: unknown
  razorpayAmountPaise?: unknown; manualRefundHoldId?: unknown; razorpayPaymentId?: unknown
}

export function proposeActivationOutcome(o: ActivationOrderView, p: GatewayPayment, ctx: {
  /** created orders only: the draft's commerce stage (a missing draft is 'deleted') */
  stage?: DraftCommerceStage
  /** the payment id the order's existing hold records (null: no hold / unreadable) */
  heldPaymentId?: string | null
}): ActivationOutcome {
  const eventId = typeof o.eventId === 'string' ? o.eventId : ''
  const rzp = typeof o.razorpayOrderId === 'string' ? o.razorpayOrderId : ''
  if (!eventId || !rzp || (o.orderId !== `lic_${eventId}` && o.orderId !== supersededActivationOrderId(eventId, rzp))) return 'review_order_identity'
  const expected = typeof o.razorpayAmountPaise === 'number' && Number.isFinite(o.razorpayAmountPaise) ? o.razorpayAmountPaise : -1
  const mismatch = p.currency !== 'INR' || p.amount !== expected || expected <= 0
  const hold = typeof o.manualRefundHoldId === 'string' && o.manualRefundHoldId ? o.manualRefundHoldId : null
  const same = hold !== null && ctx.heldPaymentId === p.id
  if (o.status === 'failed' && o.failReason === 'superseded' && (hold === null || hold === `license_hold_${o.orderId}`)) {
    if (mismatch) return 'would_hold_mismatch'
    return hold === null ? 'would_hold_superseded_paid' : same ? 'already_held' : 'would_hold_further_payment'
  }
  if (o.status === 'failed' && hold !== null) return mismatch ? 'would_hold_mismatch' : same ? 'already_held' : 'would_hold_further_payment'
  if (o.status !== 'created') return o.razorpayPaymentId === p.id ? 'already_accounted' : 'would_hold_unpayable'
  if (mismatch) return 'would_hold_mismatch'
  if (hold !== null) return same ? 'already_held' : 'would_hold_further_payment'
  if (ctx.stage && ctx.stage !== 'never_submitted') return 'would_hold_lifecycle'
  return 'would_attempt_activation'
}

export interface ActivationSweepReport {
  mode: 'report' | 'enforce'
  /** enforce: another enforcing activation run holds the lease — nothing was looked at or written. */
  skipped: 'overlap' | null
  /** enforce: settlements made through the shared recovery — activated (paid by this payment) / recorded (a hold or
   *  review written or found) — and whether the per-run settlement cap stopped the walk. */
  activated: number; recorded: number; capped: boolean
  /** Recovery cases: open when the run began (read, capped), re-examined, deferred (back-off / per-run cap), and — enforce
   *  only — enrolled (new or still unresolved) and resolved (a conclusive result). */
  recovery: { open: number; examined: number; deferred: number; enrolled: number; resolved: number }
  /** History walk (orders older than the window): looked up, by category, and — enforce only — enrolled. */
  history: {
    scanned: number; alreadyEnrolled: number; lookups: number; withPayment: number; noPayment: number; unknown: number
    archives: number; deletedDrafts: number; untrusted: number; enrolled: number
    walks: Partial<Record<ActivationSweepWalk, ServiceWalkReport>>
  }
  /** F-08 C — every in-window activation walk reached its end in THIS run (report paging is in memory, per run). */
  complete: boolean
  /** Activation orders looked at (in their window, with a Razorpay order). */
  checked: number
  /** Captured payments found on them. */
  captured: number
  waitingAuthorized: number; unpaid: number; unresolved: number; errors: number; lookupTimeouts: number
  gatewayHalted: boolean
  /** Captured payments per proposed outcome. */
  outcomes: Record<ActivationOutcome, number>
  /** What the webhook's settlement would do with each captured payment (detail: `<outcome>:<status>:<amount>:<currency>`). */
  proposed: SweepEntry[]
  unresolvedEntries: SweepEntry[]
  walks: Partial<Record<ActivationSweepWalk, ServiceWalkReport>>
}

const tsMs = (v: unknown): number | null =>
  v && typeof (v as { toMillis?: () => number }).toMillis === 'function' ? (v as { toMillis: () => number }).toMillis() : null
const isServicePurpose = (p: unknown) => isCapacityChangePurpose(p) || p === 'addon'

export async function sweepServiceOrders(opts: {
  mode?: SweepMode
  limit?: number; nowMs?: number; budgetMs?: number; checkpointEvery?: number; clock?: () => number
  lookupTimeoutMs?: number; leaseMs?: number
  /**
   * Isolation for tests (and a scoped manual run): the walks only see this organizer's orders, and
   * progress / lease live at `statePath`. The cron route passes neither.
   */
  scope?: { organizerUid?: string; statePath?: string }
  /** F-05 — the activation-order report: on unless false. Its windows (default: SETTLE_GRACE_MS / WATCH_MS). */
  activation?: boolean; activationGraceMs?: number; activationWatchMs?: number
  /** F-05 — 'enforce' settles captured activation payments through the webhook's recovery; anything else reports. */
  activationMode?: 'report' | 'enforce'; activationSettleMax?: number; activationRecoveryMax?: number; activationHistoryMax?: number
  /** F-08 D — per-run bounds of the service recovery-case revisit and history walk (default SERVICE_RECOVERY_MAX / SERVICE_HISTORY_MAX). */
  recoveryMax?: number; historyMax?: number
} = {}): Promise<ServiceSweepResult> {
  const mode: SweepMode = opts.mode === 'enforce' ? 'enforce' : 'report'
  const persist = mode === 'enforce'
  const nowMs = opts.nowMs ?? Date.now()
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 500))
  const clock = opts.clock ?? Date.now
  const startedAt = clock()
  const budget = Math.max(0, opts.budgetMs ?? SWEEP_BUDGET_MS)
  const every = Math.max(1, Math.min(opts.checkpointEvery ?? CHECKPOINT_EVERY, limit))
  const lookupMs = Math.max(1, opts.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS)
  const statePath = opts.scope?.statePath ?? SERVICE_SWEEP_STATE_PATH
  const r: ServiceSweepResult = {
    mode, skipped: null, checked: 0, applied: 0, alreadyApplied: 0, held: 0, alreadyHeld: 0, noAction: 0,
    waitingAuthorized: 0, unpaid: 0, unresolved: 0, errors: 0, lookupTimeouts: 0, gatewayHalted: false,
    planned: [], unresolvedEntries: [], walks: {},
    recovery: { open: 0, examined: 0, deferred: 0, enrolled: 0, resolved: 0 },
    history: { scanned: 0, alreadyEnrolled: 0, lookups: 0, withPayment: 0, noPayment: 0, unknown: 0, enrolled: 0, reopened: 0, alreadyAccounted: 0 },
    coverage: null,
  }
  const note = (list: SweepEntry[], e: SweepEntry) => { if (list.length < REPORT_ENTRIES_MAX) list.push(e) }
  const recoveryMax = Math.max(0, opts.recoveryMax ?? SERVICE_RECOVERY_MAX)
  const historyMax = Math.max(0, opts.historyMax ?? SERVICE_HISTORY_MAX)

  const runId = randomUUID()
  if (persist && !(await acquireSweepLease(statePath, runId, nowMs, Math.max(1, opts.leaseMs ?? LEASE_MS)))) {
    return { ...r, skipped: 'overlap' }
  }

  let consecutiveTimeouts = 0
  const lookup = async (razorpayOrderId: string) => {
    const res = await lookupPaymentsWithTimeout(() => fetchOrderPayments(razorpayOrderId), lookupMs)
    if (res.state === 'timeout') {
      r.lookupTimeouts++
      if (++consecutiveTimeouts >= MAX_CONSECUTIVE_LOOKUP_TIMEOUTS) r.gatewayHalted = true
    } else consecutiveTimeouts = 0
    return res
  }
  const tally = (s: ServiceOrderSettlement) => {
    if (s.kind === 'applied') r.applied++
    else if (s.kind === 'already_applied') r.alreadyApplied++
    else if (s.kind === 'held') { if (s.created) r.held++; else r.alreadyHeld++ }
    else r.noAction++
    return s
  }
  // F-08 C — this run's findings, committed (report mode) per walk together with that walk's report cursor
  const cyc: CycleCounts = zeroCycle()

  // An order is looked up at most once per run: one the pending walk just held (now `failed`) is not
  // looked up again by the terminal walks of the same run.
  const visited = new Set<string>()
  /** Why an order could not be concluded (null: nothing to record — skipped, or report mode). A conclusive settlement
   *  carries the captured payment ids it handled (kept on the resolved case: they are accounted for by that order). */
  type Verdict = { unresolved: string } | { concluded: string; paymentIds?: string[] } | null
  /** One order: look up its payments, then settle each captured one (order re-read before each). */
  const examine = async (d: { id: string; data: () => unknown }, window: 'pending' | 'terminal' | 'recovery'): Promise<{ halt: boolean; verdict: Verdict }> => {
    const o = { ...(d.data() as LicenseOrderDoc), orderId: d.id }
    if (visited.has(o.orderId)) return { halt: false, verdict: null }
    if (!isServicePurpose(o.purpose) || !o.razorpayOrderId) return { halt: false, verdict: window === 'recovery' ? { concluded: 'not_a_service_order' } : null }
    if (window !== 'recovery') {   // F-08 D — a recovery case is revisited WHATEVER the order's age
      const created = tsMs((o as { createdAt?: unknown }).createdAt)
      if (window === 'pending' && created !== null && created + SETTLE_GRACE_MS > nowMs) return { halt: false, verdict: null }   // confirm / webhook first
      if (created === null ? window === 'terminal' : created + WATCH_MS < nowMs) return { halt: false, verdict: null }           // out of the watch window
    }
    r.checked++; cyc.checked++
    visited.add(o.orderId)
    const rzp = o.razorpayOrderId
    try {
      const found = await lookup(rzp)
      if (found.state === 'timeout' || found.state === 'unknown') {
        const why = found.state === 'timeout' ? 'lookup_timeout' : found.why
        r.unresolved++; cyc.unresolved++
        note(r.unresolvedEntries, { orderId: o.orderId, razorpayOrderId: rzp, detail: why })
        captureFinancialError('service_order_sweep_unresolved', { scope: 'service_orders.sweep_unresolved', orderId: o.orderId, razorpayOrderId: rzp, why: found.state === 'timeout' ? 'timeout' : found.why })
        return { halt: r.gatewayHalted, verdict: { unresolved: why } }
      }
      const expected = Math.max(0, o.razorpayAmountPaise ?? 0)
      const captured = found.payments.filter(p => p.status === 'captured')
        .sort((a, b) => Number(b.amount === expected && b.currency === 'INR') - Number(a.amount === expected && a.currency === 'INR'))
      if (captured.length === 0) {
        if (found.payments.some(p => p.status === 'authorized')) { r.waitingAuthorized++; cyc.waitingAuthorized++; return { halt: false, verdict: { unresolved: 'authorized' } } }
        r.unpaid++
        return { halt: false, verdict: { concluded: 'no_captured_payment' } }
      }
      let unresolvedWhy: string | null = null
      const handled: string[] = []
      for (const p of captured) {
        if (!persist) { note(r.planned, { orderId: o.orderId, razorpayOrderId: rzp, paymentId: p.id, detail: `would_settle:${o.status}:${p.amount}:${p.currency}` }); cyc.wouldSettle++; continue }
        const fresh = await adminDb.collection(LICENSE_ORDERS_COLLECTION).withConverter(licenseOrderConverter).doc(o.orderId).get()
        if (!fresh.exists) { r.unresolved++; cyc.unresolved++; unresolvedWhy = 'order_vanished'; note(r.unresolvedEntries, { orderId: o.orderId, razorpayOrderId: rzp, paymentId: p.id, detail: 'order_vanished' }); continue }
        const s = tally(await settleServiceOrderCaptureGuarded({
          order: { ...(fresh.data() as LicenseOrderDoc), orderId: fresh.id } as never,
          razorpayOrderId: rzp, paymentId: p.id, amountPaise: p.amount, currency: p.currency,
          gatewayStatus: 'captured', source: 'sweep',
        }))
        // EMAIL-REL-3 — a capture the sweep applied gets the same purchase confirmation as every other path (once per order)
        if (s.kind === 'applied' || s.kind === 'already_applied') scheduleServicePurchaseNotification(o.orderId)
        // the shared settlement refused because the order changed under it (a race): not concluded — revisited
        if (s.kind === 'no_action' && s.reason.endsWith('_order_changed')) unresolvedWhy = s.reason
        else handled.push(p.id)
      }
      return { halt: false, verdict: persist ? (unresolvedWhy ? { unresolved: unresolvedWhy } : { concluded: 'settled', paymentIds: handled }) : null }
    } catch (err) {
      // Transient (Firestore / transaction): nothing half-applied — every settlement is one transaction.
      // Counted; the order is revisited on a later run (and, enforcing, kept as a recovery case).
      r.errors++; cyc.errors++
      captureFinancialError(err, { scope: 'service_orders.sweep', orderId: o.orderId })
      return { halt: false, verdict: { unresolved: 'error' } }
    }
  }

  // ── F-08 D · recovery cases (the F-05 pattern): read in every mode, written only by an enforcing run ──
  const caseCol = adminDb.collection(SERVICE_RECOVERY_COLLECTION)
  const openCases = new Map<string, Record<string, unknown>>()
  /** enforce: keep the case open (new or still unresolved), or resolve it on a conclusive result. Never touches the order. */
  const bookkeep = async (orderId: string, data: Record<string, unknown>, verdict: Verdict) => {
    if (!persist || verdict === null) return
    const existing = openCases.get(orderId)
    if ('concluded' in verdict) {
      if (!existing) return
      const ids = verdict.paymentIds ?? []
      await caseCol.doc(orderId).set({
        status: 'resolved', resolution: verdict.concluded, resolvedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        ...(ids.length ? { resolvedPaymentIds: FieldValue.arrayUnion(...ids) } : {}),
        resolutionHistory: FieldValue.arrayUnion({ resolution: verdict.concluded, atMs: nowMs, paymentIds: ids }),
      }, { merge: true })
      openCases.delete(orderId)
      r.recovery.resolved++
      return
    }
    const attempts = (typeof existing?.attempts === 'number' ? existing.attempts : 0) + 1
    await caseCol.doc(orderId).set({
      orderId, status: 'open', lastReason: verdict.unresolved, attempts, nextAttemptAtMs: nowMs + recoveryBackoffMs(attempts),
      razorpayOrderId: data.razorpayOrderId ?? existing?.razorpayOrderId ?? null, eventId: data.eventId ?? null,
      organizerUid: data.organizerUid ?? null, purpose: data.purpose ?? null,
      lastSeenAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      ...(existing ? {} : { origin: 'window', firstSeenAt: FieldValue.serverTimestamp(), createdAtMs: nowMs }),
    }, { merge: true })
    openCases.set(orderId, { ...(existing ?? {}), attempts })
    r.recovery.enrolled++
  }
  const recover = async (d: QueryDocumentSnapshot, window: 'pending' | 'terminal'): Promise<void | 'halt'> => {
    const x = await examine(d, window)
    await bookkeep(d.id, d.data() as Record<string, unknown>, x.verdict).catch(err => { r.errors++; cyc.errors++; captureFinancialError(err, { scope: 'service_orders.recovery_case', orderId: d.id }) })
    return x.halt ? 'halt' : undefined
  }
  const col = adminDb.collection(LICENSE_ORDERS_COLLECTION)
  /** Re-examines the open cases that are due, whatever the order's age (bounded per run). */
  const recoverCases = async (deadline: number) => {
    const open = caseCol.where('status', '==', 'open')
    const snap = await (opts.scope?.organizerUid ? open.where('organizerUid', '==', opts.scope.organizerUid) : open)
      .orderBy(FieldPath.documentId()).limit(SERVICE_RECOVERY_SCAN_MAX).get()
    for (const c of snap.docs) openCases.set(c.id, c.data())
    r.recovery.open = snap.size
    for (const c of snap.docs) {
      const due = typeof c.get('nextAttemptAtMs') === 'number' ? c.get('nextAttemptAtMs') as number : 0
      if (due > nowMs || r.recovery.examined >= recoveryMax) { r.recovery.deferred++; continue }   // deferring costs no budget
      if (r.gatewayHalted || clock() >= deadline) break
      r.recovery.examined++
      const orderSnap = await col.doc(c.id).get()
      if (!orderSnap.exists) {
        r.unresolved++; cyc.unresolved++
        note(r.unresolvedEntries, { orderId: c.id, razorpayOrderId: typeof c.get('razorpayOrderId') === 'string' ? c.get('razorpayOrderId') : null, detail: 'order_missing' })
        await bookkeep(c.id, c.data(), { unresolved: 'order_missing' }).catch(() => { r.errors++; cyc.errors++ })
        continue
      }
      const x = await examine(orderSnap, 'recovery')
      await bookkeep(c.id, orderSnap.data() as Record<string, unknown>, x.verdict)
        .catch(err => { r.errors++; cyc.errors++; captureFinancialError(err, { scope: 'service_orders.recovery_case', orderId: c.id }) })
      if (x.halt) break
    }
  }
  /**
   * F-08 D — ONE order older than the window (never enrolled by an in-window run — e.g. captured while the sweep only
   * reported): looked up (bounded per run) and — enforce only — enrolled as a recovery case due now when the gateway
   * shows a captured / authorised payment or cannot answer. Never settles here: the next run's case revisit does, through
   * the same examination and the shared settlement.
   */
  const historical = async (d: QueryDocumentSnapshot): Promise<void | 'halt'> => {
    const data = d.data() as Record<string, unknown>
    const rzp = typeof data.razorpayOrderId === 'string' && data.razorpayOrderId ? data.razorpayOrderId : null
    if (!isServicePurpose(data.purpose) || !rzp) return
    const created = tsMs(data.createdAt)
    if (created !== null ? created + WATCH_MS >= nowMs : data.status === 'created') return   // the in-window walks cover it
    r.history.scanned++
    if (openCases.has(d.id) || visited.has(d.id)) { r.history.alreadyEnrolled++; return }
    const caseSnap = await caseCol.doc(d.id).get()
    if (caseSnap.exists && caseSnap.get('status') !== 'resolved') { r.history.alreadyEnrolled++; return }   // open (or unknown state): never touched here
    const resolved = caseSnap.exists ? caseSnap.data() as Record<string, unknown> : null
    r.history.lookups++
    const found = await lookup(rzp)
    let reason: string | null = null
    let fresh: string[] = []
    if (found.state === 'timeout' || found.state === 'unknown') {
      r.history.unknown++; cyc.unresolved++
      // a RESOLVED case is reopened only on a captured payment it never accounted for — never on an unknown answer
      if (!resolved) reason = `historical_${found.state === 'timeout' ? 'lookup_timeout' : found.why}`
    } else if (resolved) {
      const capturedIds = found.payments.filter(p => p.status === 'captured').map(p => p.id)
      fresh = capturedIds.length ? await unaccountedPayments(data, resolved, capturedIds) : []
      if (fresh.length) { r.history.withPayment++; cyc.wouldSettle++; reason = 'historical_new_payment' }
      else if (capturedIds.length) r.history.alreadyAccounted++
      else r.history.noPayment++
    }
    else if (found.payments.some(p => p.status === 'captured')) { r.history.withPayment++; cyc.wouldSettle++; reason = 'historical_payment' }
    else if (found.payments.some(p => p.status === 'authorized')) { r.history.withPayment++; cyc.waitingAuthorized++; reason = 'historical_authorized' }
    else r.history.noPayment++
    if (reason && persist && resolved) {
      // reopen in a transaction: only a case still RESOLVED is reopened (a concurrent run that reopened it first wins);
      // its resolution, resolution history and earlier reason are kept — the reopening is appended to reopenHistory
      const ref = caseCol.doc(d.id)
      try {
        const reopened = await adminDb.runTransaction(async txn => {
          const cur = await txn.get(ref)
          if (!cur.exists || cur.get('status') !== 'resolved') return false
          txn.update(ref, {
            status: 'open', lastReason: reason, attempts: 0, nextAttemptAtMs: nowMs,
            reopenCount: FieldValue.increment(1), reopenedAt: FieldValue.serverTimestamp(),
            reopenHistory: FieldValue.arrayUnion({ atMs: nowMs, priorResolution: cur.get('resolution') ?? null, newPaymentIds: fresh }),
            lastSeenAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
          })
          return true
        })
        if (reopened) { r.history.reopened++; r.history.enrolled++ } else r.history.alreadyEnrolled++
      } catch (err) { r.errors++; cyc.errors++; captureFinancialError(err, { scope: 'service_orders.history_reopen', orderId: d.id }) }
      return r.gatewayHalted || r.history.lookups >= historyMax ? 'halt' : undefined
    }
    if (reason && persist) {
      try {
        await caseCol.doc(d.id).create({
          orderId: d.id, status: 'open', origin: 'historical', lastReason: reason, attempts: 0, nextAttemptAtMs: nowMs,
          razorpayOrderId: rzp, eventId: data.eventId ?? null, organizerUid: data.organizerUid ?? null, purpose: data.purpose ?? null,
          firstSeenAt: FieldValue.serverTimestamp(), createdAtMs: nowMs, lastSeenAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        })
        r.history.enrolled++
      } catch (err) {
        if ((err as { code?: unknown }).code === 6) r.history.alreadyEnrolled++   // ALREADY_EXISTS — a concurrent enrolment
        else { r.errors++; cyc.errors++; captureFinancialError(err, { scope: 'service_orders.history_enrol', orderId: d.id }) }
      }
    }
    return r.gatewayHalted || r.history.lookups >= historyMax ? 'halt' : undefined
  }

  // enforce: the enforcement checkpoints (statePath); report: the report cursors and cycle findings, kept apart
  const reportPath = `${statePath}${SERVICE_REPORT_STATE_SUFFIX}`
  const runWalk = (walk: ServiceSweepWalk | ServiceHistoryWalk, base: Query, deadline: number, checkpointEvery: number, fn: (d: QueryDocumentSnapshot) => Promise<void | 'halt'>) =>
    persist
      ? walkPage(statePath, walk, base, { limit, deadline, clock, checkpointEvery, persist }, fn)
      : reportWalk(reportPath, walk, base, { limit, deadline, clock, nowMs }, fn, cyc)
  try {
    const scoped = (q: Query) => opts.scope?.organizerUid ? q.where('organizerUid', '==', opts.scope.organizerUid) : q
    const halfway = startedAt + Math.max(0, Math.floor(budget / 2) - lookupMs)
    await recoverCases(halfway)
    // PENDING: half the budget (minus one lookup, so its last lookup ends in time); TERMINAL + HISTORY: the rest.
    r.walks.pending = await runWalk('pending', scoped(col.where('status', '==', 'created')), halfway, every, d => recover(d, 'pending'))
    for (const walk of TERMINAL_WALKS) {
      if (r.gatewayHalted) break
      r.walks[walk] = await runWalk(walk, scoped(col.where('status', '==', walk)), startedAt + budget - lookupMs, every, d => recover(d, 'terminal'))
    }
    for (const status of SERVICE_HISTORY_STATUSES) {
      if (r.gatewayHalted || r.history.lookups >= historyMax || clock() >= startedAt + budget - lookupMs) break
      r.walks[`service_history_${status}`] = await runWalk(`service_history_${status}`, scoped(col.where('status', '==', status)), startedAt + budget - lookupMs, limit, historical)
    }
    if (!persist) r.coverage = await readReportCoverage(reportPath, r.recovery.open)
    // F-05 — activation orders (report unless activationMode is 'enforce'), in whatever budget the walks above left.
    if (opts.activation !== false && !r.gatewayHalted) {
      r.activation = await reportActivationOrders({
        nowMs, limit, clock, deadline: startedAt + budget - lookupMs, lookupMs, statePath, organizerUid: opts.scope?.organizerUid,
        graceMs: Math.max(0, opts.activationGraceMs ?? SETTLE_GRACE_MS), watchMs: Math.max(0, opts.activationWatchMs ?? WATCH_MS),
        enforce: opts.activationMode === 'enforce', settleMax: Math.max(0, opts.activationSettleMax ?? ACTIVATION_SETTLE_MAX),
        leaseMs: Math.max(1, opts.leaseMs ?? LEASE_MS), recoveryMax: Math.max(0, opts.activationRecoveryMax ?? ACTIVATION_RECOVERY_MAX),
        historyMax: Math.max(0, opts.activationHistoryMax ?? ACTIVATION_HISTORY_MAX),
      })
    }
  } finally {
    if (persist) await releaseSweepLease(statePath, runId).catch(err => captureFinancialError(err, { scope: 'service_orders.sweep_lease_release' }))
  }
  return r
}

/**
 * F-08 D — the captured payments in `capturedIds` that the ORDER has not accounted for: not its own payment
 * (razorpayPaymentId), not the payment on its own hold (failedRefunds/{manualRefundHoldId}), not a payment-keyed
 * duplicate / review hold (failedRefunds/license_dup_{id} | license_review_{id}), and not one its resolved recovery
 * case already settled (resolvedPaymentIds). READ-ONLY.
 */
async function unaccountedPayments(order: Record<string, unknown>, resolvedCase: Record<string, unknown>, capturedIds: string[]): Promise<string[]> {
  const known = new Set<string>(Array.isArray(resolvedCase.resolvedPaymentIds) ? resolvedCase.resolvedPaymentIds.filter((x): x is string => typeof x === 'string') : [])
  if (typeof order.razorpayPaymentId === 'string' && order.razorpayPaymentId) known.add(order.razorpayPaymentId)
  const holds = adminDb.collection('failedRefunds')
  if (typeof order.manualRefundHoldId === 'string' && order.manualRefundHoldId) {
    const held = (await holds.doc(order.manualRefundHoldId).get()).get('paymentId')
    if (typeof held === 'string' && held) known.add(held)
  }
  const out: string[] = []
  for (const id of capturedIds) {
    if (known.has(id)) continue
    const [dup, review] = await Promise.all([holds.doc(`license_dup_${id}`).get(), holds.doc(`license_review_${id}`).get()])
    if (!dup.exists && !review.exists) out.push(id)
  }
  return out
}

// ─── F-08 C · report-mode coverage across runs ───────────────────────────────────────────────────

/** Findings one report walk accumulates over a full pass of its population (a cycle). */
export interface CycleCounts { checked: number; wouldSettle: number; unresolved: number; waitingAuthorized: number; errors: number }
const CYCLE_KEYS = ['checked', 'wouldSettle', 'unresolved', 'waitingAuthorized', 'errors'] as const
const zeroCycle = (): CycleCounts => ({ checked: 0, wouldSettle: 0, unresolved: 0, waitingAuthorized: 0, errors: 0 })
const findings = (c: CycleCounts) => c.wouldSettle + c.unresolved + c.waitingAuthorized + c.errors
const readCycle = (v: unknown): CycleCounts => {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const c = zeroCycle()
  for (const k of CYCLE_KEYS) c[k] = typeof o[k] === 'number' && Number.isFinite(o[k]) ? o[k] as number : 0
  return c
}
interface ReportWalkState {
  cursor: string | null; version: number
  cycle: CycleCounts & { startedAtMs: number | null }
  lastCycle: (CycleCounts & { startedAtMs: number | null; completedAtMs: number }) | null
}
const readReportWalk = (data: unknown, walk: string): ReportWalkState => {
  const w = (data && typeof data === 'object' ? (data as Record<string, unknown>)[walk] : undefined) as Record<string, unknown> | undefined
  const cyc = (w?.cycle ?? {}) as Record<string, unknown>
  const last = w?.lastCycle as Record<string, unknown> | null | undefined
  return {
    cursor: typeof w?.cursor === 'string' ? w.cursor : null,
    version: typeof w?.version === 'number' && Number.isInteger(w.version) && w.version >= 0 ? w.version : 0,
    cycle: { ...readCycle(cyc), startedAtMs: typeof cyc.startedAtMs === 'number' ? cyc.startedAtMs : null },
    lastCycle: last && typeof last.completedAtMs === 'number'
      ? { ...readCycle(last), startedAtMs: typeof last.startedAtMs === 'number' ? last.startedAtMs : null, completedAtMs: last.completedAtMs }
      : null,
  }
}

/**
 * Report mode — one page of a walk from its REPORT cursor (`<statePath>_report`, never the enforcement checkpoints).
 * The cursor and the findings of the page are committed TOGETHER, once, at the end of the walk (compare-and-set): a run
 * killed before that commits nothing and the page is read again, so findings can never be lost while the cursor moves
 * on. When the walk wraps, the cycle is complete: its findings become `lastCycle` and a new cycle starts. A concurrent
 * report run that committed first wins; this run's findings for the same orders are discarded (never counted twice).
 */
async function reportWalk(reportPath: string, walk: ServiceSweepWalk | ServiceHistoryWalk, base: Query,
  o: { limit: number; deadline: number; clock: () => number; nowMs: number },
  processOne: (d: QueryDocumentSnapshot) => Promise<void | 'halt'>, cyc: CycleCounts): Promise<ServiceWalkReport> {
  const ref = adminDb.doc(reportPath)
  const st = readReportWalk((await ref.get()).data(), walk)
  const before = { ...cyc }
  const page = await walkPage(reportPath, walk, base, { limit: o.limit, deadline: o.deadline, clock: o.clock, checkpointEvery: o.limit, persist: false, from: st.cursor }, processOne)
  if (page.processed === 0 && !page.wrapped) return page                       // nothing read (deadline): nothing to commit
  const cycle = { ...st.cycle, startedAtMs: st.cycle.startedAtMs ?? o.nowMs }
  for (const k of CYCLE_KEYS) cycle[k] += cyc[k] - before[k]
  const next = page.wrapped
    ? { cursor: null, version: st.version + 1, cycle: { ...zeroCycle(), startedAtMs: o.nowMs }, lastCycle: { ...cycle, completedAtMs: o.nowMs } }
    : { cursor: page.cursor, version: st.version + 1, cycle, lastCycle: st.lastCycle }
  await adminDb.runTransaction(async txn => {
    const cur = await txn.get(ref)
    if (readReportWalk(cur.data(), walk).version !== st.version) return       // another report run committed this page first
    txn.set(ref, { [walk]: next }, { merge: true })
  })
  return page
}

export interface ReportCoverage {
  /** Every report walk has completed at least one full pass of its population. */
  complete: boolean
  /** complete, AND no walk found anything (would-settle, unresolved, authorised, error) in its last full pass or in the
   *  pass in progress, AND no open recovery case. An incomplete report is never clean. */
  clean: boolean
  /** The oldest of the walks' last completed passes (how current "clean" is); null until complete. */
  oldestCycleCompletedAtMs: number | null
  recoveryOpen: number
  walks: Record<string, { inProgress: CycleCounts & { startedAtMs: number | null }; lastCycle: ReportWalkState['lastCycle'] }>
}

export const SERVICE_REPORT_WALKS: ReadonlyArray<ServiceSweepWalk | ServiceHistoryWalk> = [
  'pending', ...TERMINAL_WALKS, ...SERVICE_HISTORY_STATUSES.map(s => `service_history_${s}` as ServiceHistoryWalk),
]

/** READ-ONLY — the report coverage from the report state document. */
export async function readReportCoverage(reportPath: string, recoveryOpen: number): Promise<ReportCoverage> {
  const data = (await adminDb.doc(reportPath).get()).data()
  const walks: ReportCoverage['walks'] = {}
  let complete = true, dirty = recoveryOpen > 0, oldest: number | null = null
  for (const w of SERVICE_REPORT_WALKS) {
    const s = readReportWalk(data, w)
    walks[w] = { inProgress: s.cycle, lastCycle: s.lastCycle }
    if (!s.lastCycle) complete = false
    else {
      if (findings(s.lastCycle) > 0) dirty = true
      oldest = oldest === null ? s.lastCycle.completedAtMs : Math.min(oldest, s.lastCycle.completedAtMs)
    }
    if (findings(s.cycle) > 0) dirty = true
  }
  return { complete, clean: complete && !dirty, oldestCycleCompletedAtMs: complete ? oldest : null, recoveryOpen, walks }
}

/**
 * F-05 — the activation walks. In report mode READ-ONLY: every Firestore call here is a get (orders, draft stage, hold);
 * the only other calls are the gateway lookups and monitoring. In enforce mode the ONLY writes are the shared recovery's
 * (and the payment-keyed review for an untrusted document) plus this walk's lease. Paged in memory from the start each run.
 */
async function reportActivationOrders(a: {
  nowMs: number; limit: number; clock: () => number; deadline: number; lookupMs: number; statePath: string
  organizerUid?: string; graceMs: number; watchMs: number; enforce: boolean; settleMax: number; leaseMs: number; recoveryMax: number; historyMax: number
}): Promise<ActivationSweepReport> {
  const rep: ActivationSweepReport = {
    mode: a.enforce ? 'enforce' : 'report', skipped: null, activated: 0, recorded: 0, capped: false, complete: false,
    checked: 0, captured: 0, waitingAuthorized: 0, unpaid: 0, unresolved: 0, errors: 0, lookupTimeouts: 0,
    gatewayHalted: false, outcomes: Object.fromEntries(ACTIVATION_OUTCOMES.map(k => [k, 0])) as Record<ActivationOutcome, number>,
    proposed: [], unresolvedEntries: [], walks: {},
    recovery: { open: 0, examined: 0, deferred: 0, enrolled: 0, resolved: 0 },
    history: { scanned: 0, alreadyEnrolled: 0, lookups: 0, withPayment: 0, noPayment: 0, unknown: 0, archives: 0, deletedDrafts: 0, untrusted: 0, enrolled: 0, walks: {} },
  }
  const note = (list: SweepEntry[], e: SweepEntry) => { if (list.length < REPORT_ENTRIES_MAX) list.push(e) }
  let consecutiveTimeouts = 0
  let settleCalls = 0
  /** Why an order could not be concluded this run (null: concluded — settled, held, or no payment). */
  type Verdict = { unresolved: string } | { concluded: string } | null
  /** enforce: settle ONE captured payment through the shared recovery (or review an untrusted document). */
  const settle = async (o: ActivationOrderView & Record<string, unknown>, rzp: string, p: GatewayPayment, outcome: ActivationOutcome): Promise<string | null> => {
    settleCalls++
    if (outcome === 'review_order_identity') {
      await reviewUntrustedLicenceOrderPayment({
        orderDocId: o.orderId, razorpayOrderId: rzp, paymentId: p.id, amountPaise: p.amount, currency: p.currency,
        expectedAmountPaise: typeof o.razorpayAmountPaise === 'number' ? o.razorpayAmountPaise : null,
        eventId: typeof o.eventId === 'string' ? o.eventId : null, organizerUid: typeof o.organizerUid === 'string' ? o.organizerUid : null,
      })
      rep.recorded++
      return null
    }
    const result = await recoverLicensePaymentCapturedGuarded(rzp, p.id, p.amount, p.currency, 'sweep')
    if (result !== 'handled') {
      rep.unresolved++
      note(rep.unresolvedEntries, { orderId: o.orderId, razorpayOrderId: rzp, paymentId: p.id, detail: result === 'retry' ? 'settle_retry' : 'order_not_found' })
      captureFinancialError('activation_order_sweep_settle_unresolved', { scope: 'activation_orders.sweep_settle', orderId: o.orderId, razorpayOrderId: rzp, paymentId: p.id, result })
      return result === 'retry' ? 'settle_retry' : 'order_not_found'
    }
    const lic = typeof o.eventId === 'string' ? (await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(`lic_${o.eventId}`).get()).data() : undefined
    if (lic?.status === 'paid' && lic.razorpayPaymentId === p.id) rep.activated++
    else rep.recorded++
    return null
  }
  /** Examines ONE activation order (no age checks for a recovery case). halt: stop the walk. verdict: null when skipped. */
  const examine = async (id: string, data: Record<string, unknown>, window: 'pending' | 'terminal' | 'recovery'): Promise<{ halt: boolean; verdict: Verdict }> => {
    const skip = { halt: false, verdict: null }
    const o = { ...data, orderId: id } as ActivationOrderView & Record<string, unknown>
    const rzp = typeof o.razorpayOrderId === 'string' && o.razorpayOrderId ? o.razorpayOrderId : null
    if (o.purpose !== 'purchase' || !id.startsWith('lic_') || !rzp) return skip
    const created = tsMs(o.createdAt)
    if (window === 'pending' && created !== null && created + a.graceMs > a.nowMs) return skip   // confirm / webhook first
    if (window !== 'recovery' && (created === null ? window === 'terminal' : created + a.watchMs < a.nowMs)) return skip   // out of the watch window
    rep.checked++
    try {
      const found = await lookupPaymentsWithTimeout(() => fetchOrderPayments(rzp), a.lookupMs)
      if (found.state === 'timeout') {
        rep.lookupTimeouts++
        if (++consecutiveTimeouts >= MAX_CONSECUTIVE_LOOKUP_TIMEOUTS) rep.gatewayHalted = true
      } else consecutiveTimeouts = 0
      if (found.state === 'timeout' || found.state === 'unknown') {
        const why = found.state === 'timeout' ? 'lookup_timeout' : found.why
        rep.unresolved++
        note(rep.unresolvedEntries, { orderId: o.orderId, razorpayOrderId: rzp, detail: why })
        captureFinancialError('activation_order_sweep_unresolved', { scope: 'activation_orders.sweep_unresolved', orderId: o.orderId, razorpayOrderId: rzp, why })
        return { halt: rep.gatewayHalted, verdict: { unresolved: why } }
      }
      const captured = found.payments.filter(p => p.status === 'captured')
      if (captured.length === 0) {
        if (found.payments.some(p => p.status === 'authorized')) { rep.waitingAuthorized++; return { halt: false, verdict: { unresolved: 'authorized' } } }
        rep.unpaid++
        return { halt: false, verdict: { concluded: 'no_captured_payment' } }
      }
      const eventId = typeof o.eventId === 'string' ? o.eventId : ''
      const owner = typeof o.organizerUid === 'string' ? o.organizerUid : ''
      const lifecycle = o.status === 'created' && o.manualRefundHoldId == null && eventId && owner
        ? await readDraftCommerceStage(eventId, owner) : null
      const hold = typeof o.manualRefundHoldId === 'string' && o.manualRefundHoldId
        ? await adminDb.collection('failedRefunds').doc(o.manualRefundHoldId).get() : null
      const heldPaymentId = hold?.exists && typeof hold.get('paymentId') === 'string' ? hold.get('paymentId') as string : null
      let unresolvedWhy: string | null = null
      for (const p of captured) {
        rep.captured++
        const outcome = proposeActivationOutcome(o, p, { stage: lifecycle?.stage, heldPaymentId })
        rep.outcomes[outcome]++
        note(rep.proposed, { orderId: o.orderId, razorpayOrderId: rzp, paymentId: p.id, detail: `${outcome}:${String(o.status)}:${p.amount}:${p.currency}` })
        if (outcome === 'already_held' || outcome === 'already_accounted') continue
        if (!a.enforce) {
          captureFinancialError('activation_capture_unsettled', { scope: 'activation_orders.sweep_report', orderId: o.orderId, razorpayOrderId: rzp, paymentId: p.id, outcome })
          continue
        }
        if (settleCalls >= a.settleMax) { rep.capped = true; return { halt: true, verdict: { unresolved: 'settle_cap' } } }
        unresolvedWhy = (await settle(o, rzp, p, outcome)) ?? unresolvedWhy
      }
      return { halt: false, verdict: unresolvedWhy ? { unresolved: unresolvedWhy } : { concluded: a.enforce ? 'settled' : 'reported' } }
    } catch (err) {
      rep.errors++
      captureFinancialError(err, { scope: 'activation_orders.sweep', orderId: o.orderId })
      return { halt: false, verdict: { unresolved: 'error' } }
    }
  }
  const leasePath = `${a.statePath}_activation`
  // ── recovery cases (read in every mode; written only by an enforcing run) ──
  const caseCol = adminDb.collection(ACTIVATION_RECOVERY_COLLECTION)
  const openCases = new Map<string, Record<string, unknown>>()
  const examined = new Set<string>()
  /** enforce: keep the case open (new or still unresolved), or resolve it on a conclusive result. Never touches the order. */
  const bookkeep = async (orderDocId: string, data: Record<string, unknown>, verdict: Verdict) => {
    if (!a.enforce || verdict === null) return
    const existing = openCases.get(orderDocId)
    if ('concluded' in verdict) {
      if (!existing) return
      await caseCol.doc(orderDocId).set({ status: 'resolved', resolution: verdict.concluded, resolvedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      openCases.delete(orderDocId)
      rep.recovery.resolved++
      return
    }
    const attempts = (typeof existing?.attempts === 'number' ? existing.attempts : 0) + 1
    await caseCol.doc(orderDocId).set({
      orderDocId, status: 'open', lastReason: verdict.unresolved, attempts, nextAttemptAtMs: a.nowMs + recoveryBackoffMs(attempts),
      razorpayOrderId: data.razorpayOrderId ?? existing?.razorpayOrderId ?? null, eventId: data.eventId ?? null, organizerUid: data.organizerUid ?? null,
      lastSeenAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      ...(existing ? {} : { firstSeenAt: FieldValue.serverTimestamp(), createdAtMs: a.nowMs }),
    }, { merge: true })
    rep.recovery.enrolled++
  }
  const visit = async (d: QueryDocumentSnapshot, window: 'pending' | 'terminal'): Promise<void | 'halt'> => {
    if (rep.capped) return 'halt'
    if (examined.has(d.id)) return                        // already re-examined as a recovery case this run
    const data = d.data() as Record<string, unknown>
    const r = await examine(d.id, data, window)
    await bookkeep(d.id, data, r.verdict).catch(err => { rep.errors++; captureFinancialError(err, { scope: 'activation_orders.recovery_case', orderId: d.id }) })
    return r.halt ? 'halt' : undefined
  }
  /** Re-examines the open recovery cases that are due, whatever the order's age (bounded per run). */
  const recoverCases = async () => {
    const scoped = a.organizerUid ? caseCol.where('status', '==', 'open').where('organizerUid', '==', a.organizerUid) : caseCol.where('status', '==', 'open')
    const snap = await scoped.orderBy(FieldPath.documentId()).limit(ACTIVATION_RECOVERY_SCAN_MAX).get()
    for (const c of snap.docs) openCases.set(c.id, c.data())
    rep.recovery.open = snap.size
    for (const c of snap.docs) {
      if (rep.capped || rep.gatewayHalted || a.clock() >= a.deadline) break
      const due = typeof c.get('nextAttemptAtMs') === 'number' ? c.get('nextAttemptAtMs') as number : 0
      if (due > a.nowMs || rep.recovery.examined >= a.recoveryMax) { rep.recovery.deferred++; continue }
      rep.recovery.examined++
      examined.add(c.id)
      // the order, or — when it was superseded since — the archive that now carries the case's Razorpay order
      let orderSnap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(c.id).get()
      const caseRzp = c.get('razorpayOrderId')
      if (typeof caseRzp === 'string' && caseRzp && (!orderSnap.exists || orderSnap.get('razorpayOrderId') !== caseRzp)) {
        const moved = await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayOrderId', '==', caseRzp).limit(1).get()
        if (!moved.empty) orderSnap = moved.docs[0] as never
      }
      if (!orderSnap.exists) {
        rep.unresolved++
        note(rep.unresolvedEntries, { orderId: c.id, razorpayOrderId: typeof caseRzp === 'string' ? caseRzp : null, detail: 'order_missing' })
        await bookkeep(c.id, c.data(), { unresolved: 'order_missing' }).catch(() => { rep.errors++ })
        continue
      }
      examined.add(orderSnap.id)
      const r = await examine(orderSnap.id, orderSnap.data() as Record<string, unknown>, 'recovery')
      // the case is kept by the id it was opened under
      await bookkeep(c.id, orderSnap.data() as Record<string, unknown>, r.verdict ?? { concluded: 'not_an_open_activation_order' })
        .catch(err => { rep.errors++; captureFinancialError(err, { scope: 'activation_orders.recovery_case', orderId: c.id }) })
      if (r.halt) break
    }
  }
  const col = adminDb.collection(LICENSE_ORDERS_COLLECTION)
  const base = (status: string) => {
    const q = col.where('status', '==', status).where('purpose', '==', 'purchase')
    return a.organizerUid ? q.where('organizerUid', '==', a.organizerUid) : q
  }
  const walks: Array<[ActivationSweepWalk, string, 'pending' | 'terminal']> = [
    ['activation_pending', 'created', 'pending'],
    ...ACTIVATION_TERMINAL_WALKS.map(s => [`activation_${s}` as ActivationSweepWalk, s, 'terminal'] as [ActivationSweepWalk, string, 'terminal']),
  ]
  /**
   * F-05 final — ONE order older than the window: categorised, looked up (bounded), and — enforce only — enrolled as a
   * recovery case due now when the gateway shows a captured / authorised payment or cannot answer. Never settles.
   */
  const historical = async (d: QueryDocumentSnapshot): Promise<void | 'halt'> => {
    const data = d.data() as Record<string, unknown>
    const rzp = typeof data.razorpayOrderId === 'string' && data.razorpayOrderId ? data.razorpayOrderId : null
    if (data.purpose !== 'purchase' || !d.id.startsWith('lic_') || !rzp) return             // nothing payable on it
    const created = tsMs(data.createdAt)
    if (created !== null && created + a.watchMs >= a.nowMs) return                            // in the window: the walks above
    rep.history.scanned++
    if (openCases.has(d.id) || examined.has(d.id) || (await caseCol.doc(d.id).get()).exists) { rep.history.alreadyEnrolled++; return }
    const eventId = typeof data.eventId === 'string' ? data.eventId : ''
    const owner = typeof data.organizerUid === 'string' ? data.organizerUid : ''
    const archive = d.id.includes('__sup_')
    const trusted = !!eventId && (d.id === `lic_${eventId}` || d.id === supersededActivationOrderId(eventId, rzp))
    if (archive) rep.history.archives++
    if (!trusted) rep.history.untrusted++
    else if (!archive && data.status === 'created' && owner && (await readDraftCommerceStage(eventId, owner)).stage === 'deleted') rep.history.deletedDrafts++
    rep.history.lookups++
    const found = await lookupPaymentsWithTimeout(() => fetchOrderPayments(rzp), a.lookupMs)
    if (found.state === 'timeout') {
      rep.lookupTimeouts++
      if (++consecutiveTimeouts >= MAX_CONSECUTIVE_LOOKUP_TIMEOUTS) rep.gatewayHalted = true
    } else consecutiveTimeouts = 0
    let reason: string | null = null
    if (found.state === 'timeout' || found.state === 'unknown') { rep.history.unknown++; reason = `historical_${found.state === 'timeout' ? 'lookup_timeout' : found.why}` }
    else if (found.payments.some(p => p.status === 'captured' || p.status === 'authorized')) { rep.history.withPayment++; reason = 'historical_payment' }
    else rep.history.noPayment++
    if (reason && a.enforce) {
      try {
        await caseCol.doc(d.id).create({
          orderDocId: d.id, status: 'open', origin: 'historical', lastReason: reason, attempts: 0, nextAttemptAtMs: a.nowMs,
          razorpayOrderId: rzp, eventId: data.eventId ?? null, organizerUid: data.organizerUid ?? null,
          category: !trusted ? 'untrusted' : archive ? 'archive' : 'order',
          firstSeenAt: FieldValue.serverTimestamp(), createdAtMs: a.nowMs, lastSeenAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        })
        rep.history.enrolled++
      } catch (err) {
        if ((err as { code?: unknown }).code === 6) rep.history.alreadyEnrolled++   // ALREADY_EXISTS — a concurrent enrolment
        else { rep.errors++; captureFinancialError(err, { scope: 'activation_orders.history_enrol', orderId: d.id }) }
      }
    }
    return rep.gatewayHalted || rep.history.lookups >= a.historyMax ? 'halt' : undefined
  }
  const historyWalk = async () => {
    const hist: Array<[ActivationSweepWalk, string]> = [['history_created', 'created'], ...ACTIVATION_TERMINAL_WALKS.map(st => [`history_${st}` as ActivationSweepWalk, st] as [ActivationSweepWalk, string])]
    for (const [walk, status] of hist) {
      if (rep.gatewayHalted || rep.capped || rep.history.lookups >= a.historyMax || a.clock() >= a.deadline) break
      // the cursor lives beside the lease; only an enforcing run (which holds that lease) advances it
      rep.history.walks[walk] = await walkPage(leasePath, walk, base(status),
        { limit: a.limit, deadline: a.deadline, clock: a.clock, checkpointEvery: a.limit, persist: a.enforce },
        historical)
    }
  }
  // enforce: one enforcing activation run at a time (its own lease, beside the service walks' one)
  const runId = randomUUID()
  if (a.enforce && !(await acquireSweepLease(leasePath, runId, a.nowMs, a.leaseMs))) return { ...rep, skipped: 'overlap' }
  try {
  await recoverCases()
  for (const [walk, status, window] of walks) {
    if (rep.gatewayHalted || rep.capped) break
    const total: ServiceWalkReport = { processed: 0, cursor: null, wrapped: false, stoppedBy: null }
    let from: string | null = null
    for (;;) {
      const page = await walkPage(a.statePath, walk, base(status),
        { limit: a.limit, deadline: a.deadline, clock: a.clock, checkpointEvery: a.limit, persist: false, from },
        d => visit(d, window))
      total.processed += page.processed; total.cursor = page.cursor; total.wrapped = page.wrapped; total.stoppedBy = page.stoppedBy
      if (page.wrapped || page.stoppedBy || page.cursor === null || page.cursor === from) break
      from = page.cursor
    }
    rep.walks[walk] = total
  }
  rep.complete = !rep.gatewayHalted && !rep.capped && walks.every(([w]) => rep.walks[w]?.wrapped === true)
  await historyWalk()
  } finally {
    if (a.enforce) await releaseSweepLease(leasePath, runId).catch(err => captureFinancialError(err, { scope: 'activation_orders.sweep_lease_release' }))
  }
  return rep
}
