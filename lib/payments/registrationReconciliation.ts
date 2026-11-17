// Durable reconciliation for a registration's POST-COMMIT financial side effects.
// Server-only.
//
// When a registration transaction has already committed (registration + counters
// + claims durable, payment captured), the wallet credit + platform-ledger write
// must NOT be allowed to fail the request or trigger a refund — the attendee is
// validly registered. If recordPlatformTransactionAndCredit throws (transient
// Firestore error), we persist a `registrationFinancialReconciliation` record so
// the credit can be retried out of band. Retry is idempotent because
// recordPlatformTransactionAndCredit is keyed on the ledger doc id.

import { createHash } from 'crypto'
import { FieldValue, FieldPath, Timestamp } from 'firebase-admin/firestore'
import type { Query, QueryDocumentSnapshot, DocumentData } from 'firebase-admin/firestore'
import { adminDb }    from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { withTimeout, readTimeoutMs, GatewayTimeoutError } from '@/lib/cron/executionBudget'
import {
  recordPlatformTransactionAndCredit,
  reversePlatformTransactionAndDebit,
  type PlatformTransactionData,
  type RevenueCreditInput,
} from '@/lib/firebase/firestore/platformTransactions'
import { buildRegistrationLedgerAndCredit } from '@/lib/payments/registrationLedger'
import type { PaymentIntentRecord } from '@/lib/firebase/firestore/paymentIntents'
// RD-PAY-P0-3 — orphaned-capture recovery. The SAME settlement the webhook uses.
import { settleCapturedRegistration, parkRefundedAtGateway } from '@/lib/payments/settleCapturedRegistration'
import { REFUND_PENDING_AT_GATEWAY, pendingPreSettlementRefunds } from '@/lib/payments/preSettlementRefund'
import { closeRefundHoldAfterFullRefund } from '@/lib/refunds/registrationRefunds'
import { upsertReconciliationCase, RECONCILIATION_CASES, type CasePaymentState, type CaseStatus, type StrandedState } from '@/lib/payments/reconciliationCases'
import { EventDeletionCreditRefusedError } from '@/lib/events/eventDeletionGate'
import { resolvePaymentProvider, readProvider } from '@/lib/payments/providers'
import { stageOutboxMessage, scheduleOutboxDelivery, istNow } from '@/lib/notifications/outbox'
import { refundAttentionAlert } from '@/lib/notifications/actionAlerts'
import { readCursor, compareAndSetCursor } from '@/lib/reconciliation/cursor'

const COLLECTION = 'registrationFinancialReconciliation'
const REFUND_REVERSAL_COLLECTION = 'refundLedgerReconciliation'

/**
 * A payment intent materialized from a RAW Firestore snapshot.
 *
 * ═══ WHY THIS EXISTS, AND WHY THE CAST ALONE WAS A BUG ═══════════════════════
 * `doc.data() as PaymentIntentRecord` is accurate for every field except one. `provider` is
 * NON-OPTIONAL on the type — every write site must name its gateway — but it is ABSENT on
 * every document written before the discriminator existed. The cast made the compiler
 * believe the field was there, so nothing flagged the gap.
 *
 * `getPaymentIntent` normalizes it on read (paymentIntents.ts: absent → 'razorpay', a
 * statement of fact about history). These sweeps query the collection directly and so bypass
 * that reader — which means they have to do the same normalization themselves.
 *
 * Without it, `resolvePaymentProvider(undefined)` THROWS for every legacy intent, and the
 * captured-payment sweep files the failure as `razorpay_unreachable` — a reason that is not
 * true, because Razorpay was never called. The effect was that RD-PAY-P0-3 recovery, the
 * safety net for an attendee who paid and whose browser then vanished, silently recovered
 * nothing at all.
 */
function intentFromSnapshot(d: QueryDocumentSnapshot<DocumentData>): PaymentIntentRecord {
  const data = d.data()
  return { ...data, provider: readProvider(data.provider) } as PaymentIntentRecord
}

export interface RecordReconciliationInput {
  registrationId: string
  orderId:        string
  paymentId:      string
  ledger:         PlatformTransactionData
  credit:         RevenueCreditInput
  error:          string
}

/**
 * Persists (idempotently, keyed by registrationId) that a registration's
 * post-commit financial side effects failed. Never throws into the caller — the
 * registration must succeed regardless. `ledger` + `credit` are stored verbatim
 * (pure primitives) so the retry can replay them exactly.
 */
export async function recordRegistrationFinancialReconciliation(
  input: RecordReconciliationInput,
): Promise<void> {
  try {
    await adminDb.collection(COLLECTION).doc(input.registrationId).set(
      {
        registrationId: input.registrationId,
        orderId:        input.orderId,
        paymentId:      input.paymentId,
        organizerUid:   input.credit.organizerUid,
        ledger:         input.ledger,
        credit:         input.credit,
        status:         'pending',
        attempts:       FieldValue.increment(1),
        lastError:      input.error.slice(0, 500),
        updatedAt:      FieldValue.serverTimestamp(),
        firstSeenAt:    FieldValue.serverTimestamp(),   // merge keeps re-stamping; harmless
      },
      { merge: true },
    )
    captureFinancialError(input.error, {
      scope: 'registrationReconciliation.recorded',
      detail: 'wallet/ledger credit deferred for retry',
      registrationId: input.registrationId, orderId: input.orderId,
    })
  } catch (e) {
    // Last-resort: even the reconciliation write failed. Alert loudly; the
    // registration still stands and the daily reconciliation sweep can re-derive
    // uncredited registrations from successful payment intents if needed.
    captureFinancialError(e, {
      scope: 'registrationReconciliation.persist_failed',
      detail: 'CRITICAL: failed to persist reconciliation record',
      registrationId: input.registrationId,
    })
  }
}

// ─── Refund ledger reversal reconciliation ─────────────────────────────────────
//
// After a Razorpay refund succeeds, the registration is durably 'refunded' and
// the platform ledger reversal + wallet debit must NOT be allowed to leave the
// two inconsistent. If reversePlatformTransactionAndDebit throws (transient
// Firestore error), we persist a `refundLedgerReconciliation` record so the
// reversal can be retried out of band. Retry is idempotent because the reversal
// is keyed on the ledger doc id and no-ops once already reversed.

export interface RecordRefundReversalInput {
  registrationId: string
  ptxId:          string   // platform transaction id, e.g. `ptx_<registrationId>`
  organizerUid?:  string
  error:          string
}

/**
 * Persists (idempotently, keyed by registrationId) that a refund's ledger
 * reversal + wallet debit failed. Never throws into the caller — the Razorpay
 * refund already succeeded and the registration is validly 'refunded'.
 */
/**
 * F-01 follow-up — a PROCESSED refund (the money has left) whose registration no longer exists. Its ledger
 * reversal is never silently skipped, and it is not run automatically either: no registration-side claim can be
 * taken, and which wallet/bucket to debit for a vanished registration is a person's decision. The case is
 * recorded in the refund-ledger reversal queue as `needs_review` (escalationReason 'registration_missing') with
 * every identifier a Super Admin needs, and alerted in the SAME transaction (Operations health already counts
 * this queue's needs_review records as critical). The drain never retries a needs_review record.
 *
 * EVERY refund is kept: one record per registration carries the complete history — `missingRegistrationRefunds`
 * (refund id → amount, kind, when; deep-merged, so an earlier refund is never overwritten), the id list and the
 * running total refunded. Idempotent per REFUND id (a redelivery changes nothing). A partial refund is recorded the
 * same way (it is reviewed elsewhere too; nothing is reversed for a partial). A record that is a normal queued
 * reversal ('pending') keeps its status — it still runs — and only gains the history.
 */
export type MissingRegistrationRefundKind = 'full' | 'partial' | 'exceeds' | 'already_full' | 'manual_conflict'
export async function escalateRefundReversalForMissingRegistration(input: {
  registrationId: string; refundId: string; orderId: string; organizerUid: string | null; eventSlug: string | null; amountPaise: number
  kind: MissingRegistrationRefundKind
}): Promise<'escalated' | 'appended' | 'already' | 'nothing_owed'> {
  const ref = adminDb.collection(REFUND_REVERSAL_COLLECTION).doc(input.registrationId)
  const ptxRef = adminDb.collection('platformTransactions').doc(`ptx_${input.registrationId}`)
  let alertId: string | null = null
  const out = await adminDb.runTransaction(async tx => {
    alertId = null
    const [snap, ptx] = await Promise.all([tx.get(ref), tx.get(ptxRef)])
    const history = (snap.get('missingRegistrationRefunds') ?? {}) as Record<string, { amountPaise?: unknown }>
    if (history[input.refundId]) return 'already' as const                   // this refund is already recorded
    // only a ledger row that is still COMPLETED owes a reversal: none was ever credited (e.g. F-02 skipped the credit
    // of a registration refunded first), or it was already reversed — then nothing is owed (unless a history exists)
    const owed = ptx.exists && ptx.get('status') === 'completed'
    if (!owed && (!snap.exists || !Object.keys(history).length)) return 'nothing_owed' as const
    const prior = Object.values(history).reduce<number>((t, r) => t + (typeof r?.amountPaise === 'number' ? r.amountPaise : 0), 0)
    const keepQueued = snap.exists && snap.get('status') === 'pending'      // a normal queued reversal still runs
    tx.set(ref, {
      registrationId: input.registrationId, ptxId: ptxRef.id, orderId: input.orderId,
      ...(input.organizerUid ? { organizerUid: input.organizerUid } : {}), ...(input.eventSlug ? { eventSlug: input.eventSlug } : {}),
      // the complete history: deep-merged, so every earlier refund stays exactly as recorded
      missingRegistrationRefunds: { [input.refundId]: { amountPaise: input.amountPaise, kind: input.kind, recordedAt: FieldValue.serverTimestamp() } },
      missingRegistrationRefundIds: FieldValue.arrayUnion(input.refundId),
      missingRegistrationRefundedPaise: prior + input.amountPaise,
      lastRefundId: input.refundId,
      ledgerExists: ptx.exists, ledgerStatus: ptx.exists ? (ptx.get('status') ?? null) : null,
      ledgerNetSettlementPaise: ptx.exists && typeof ptx.get('netSettlementPaise') === 'number' ? ptx.get('netSettlementPaise') : null,
      ...(keepQueued ? {} : {
        status: 'needs_review', escalationReason: 'registration_missing', nextAttemptAt: FieldValue.delete(),
        ...(snap.get('escalatedAt') ? {} : { escalatedAt: FieldValue.serverTimestamp() }),
      }),
      lastError: 'refund processed after its registration was deleted — ledger reversal not run automatically',
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    if (keepQueued) return 'appended' as const
    const alert = refundAttentionAlert({
      // one alert per REFUND: a short stable hash (the alert id is cut at 80 characters — a long key would drop the
      // refund id and make a second refund's alert collide with the first, failing this transaction)
      attention: 'queue_escalated', key: `rrm-${createHash('sha256').update(`${input.registrationId}|${input.refundId}`).digest('hex').slice(0, 40)}`,
      registrationId: input.registrationId, eventSlug: input.eventSlug, amountPaise: input.amountPaise,
      reason: 'the refund was processed after the registration was deleted — the ledger reversal was NOT run', when: istNow(),
    })
    alertId = alert.id
    stageOutboxMessage(tx, alert)
    return Object.keys(history).length ? 'appended' as const : 'escalated' as const
  })
  if (out === 'escalated' || out === 'appended') {
    captureFinancialError(new Error('refund processed for a missing registration — ledger reversal escalated for review'), {
      scope: 'refundReversalReconciliation.registration_missing', registrationId: input.registrationId, refundId: input.refundId, orderId: input.orderId,
    })
    if (alertId) scheduleOutboxDelivery(alertId)
  }
  return out
}

export async function recordRefundLedgerReconciliation(
  input: RecordRefundReversalInput,
): Promise<void> {
  try {
    await adminDb.collection(REFUND_REVERSAL_COLLECTION).doc(input.registrationId).set(
      {
        registrationId: input.registrationId,
        ptxId:          input.ptxId,
        ...(input.organizerUid ? { organizerUid: input.organizerUid } : {}),
        status:         'pending',
        attempts:       FieldValue.increment(1),
        lastError:      input.error.slice(0, 500),
        updatedAt:      FieldValue.serverTimestamp(),
        firstSeenAt:    FieldValue.serverTimestamp(),   // merge keeps re-stamping; harmless
      },
      { merge: true },
    )
    captureFinancialError(input.error, {
      scope: 'refundReversalReconciliation.recorded',
      detail: 'ledger reversal + wallet debit deferred for retry',
      registrationId: input.registrationId,
    })
  } catch (e) {
    captureFinancialError(e, {
      scope: 'refundReversalReconciliation.persist_failed',
      detail: 'CRITICAL: failed to persist refund reversal reconciliation record',
      registrationId: input.registrationId,
    })
  }
}

export interface RetryResult {
  scanned: number; resolved: number; stillPending: number; deferred?: number; needsReview?: number
  /** Batch 7.1 (M-5) — records taken this run but not attempted because the cron's deadline was reached (still due). */
  deferredForNextRun?: number
  /** Batch 7.1 — the deadline stopped this drain before its window was done. */
  stoppedByDeadline?: boolean
}

/** Batch 7.1 (M-5) — the cron's elapsed-time deadline for a drain: no new record is STARTED at or after it. */
export interface DrainDeadline { deadlineAtMs?: number | null }
const pastDeadline = (opts: DrainDeadline) => opts.deadlineAtMs != null && Date.now() >= opts.deadlineAtMs

/**
 * Drains pending reconciliation records by replaying the atomic, idempotent
 * ledger+credit. Safe to run repeatedly and concurrently: a record already
 * credited (ledger doc exists) is a no-op credit and is marked resolved.
 */
export async function retryPendingRegistrationFinancials(limitN = 100, opts: DrainDeadline = {}): Promise<RetryResult> {
  // F-01 follow-up — GENUINELY FAIR, over the WHOLE queue: a persistent round-robin cursor (the document id of the last
  // record this drain took). Each run takes the next limitN pending records after it, in document-id order
  // (equality + id order: no composite index), wrapping to the start when it reaches the end — so every pending
  // record is attempted within ceil(pending / limitN) runs, however many there are and however often the others
  // fail; a failing record can never occupy a fixed window. One run reads limitN records + the cursor document.
  const due = await nextCreditDrainWindow(limitN)
  const claim = windowClaims.get(due)   // Batch 7.1 — the cursor values this window was claimed with

  let resolved = 0
  let stillPending = 0
  // Batch 7.1 — the last record of the claimed window this run actually took (the rewind point if it stops early)
  let lastTaken: string | null = null

  for (const [i, doc] of due.entries()) {
    // Batch 7.1 (M-5) — never START a record at or past the cron's deadline. The rest of the claimed window stays
    // pending; the cursor is handed back to the last record taken (compare-and-set from the value THIS run claimed, so
    // a concurrent run that moved it meanwhile is never overridden) and the next run resumes there — none is skipped.
    if (pastDeadline(opts)) {
      if (claim) await compareAndSetCursor(CREDIT_DRAIN_CURSOR_KEY, claim.next, lastTaken ?? claim.after).catch(() => false)
      return { scanned: due.length, resolved, stillPending, deferredForNextRun: due.length - i, stoppedByDeadline: true }
    }
    lastTaken = doc.id
    const d = doc.data() as { ledger?: PlatformTransactionData; credit?: RevenueCreditInput }
    if (!d.ledger || !d.credit) {
      // Malformed record — mark resolved-skipped so it stops being scanned.
      await doc.ref.set({ status: 'skipped', updatedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {})
      continue
    }
    try {
      const r = await recordPlatformTransactionAndCredit(d.ledger, d.credit)   // idempotent
      // F-02 — a credit for a registration already refunded is never applied; the record is resolved with why.
      await doc.ref.set(
        { status: 'resolved', resolvedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
          ...(r.skipped ? { resolution: r.skipped } : r.held ? { resolution: 'credited_held_for_refund_review' } : {}),
          // F-01 follow-up — the registration was missing and its approval unverified: credited, held for integrity review.
          ...(r.integrityHeld ? { integrityHeld: true } : {}) },
        { merge: true },
      )
      resolved++
    } catch (e) {
      // F-01 follow-up — a credit refused because its registration was deleted with its event can never apply:
      // it gets its terminal state now (resolved on conclusive refund evidence, else Super Admin review).
      if (e instanceof EventDeletionCreditRefusedError) {
        const v = await settleRefusedCredit(doc.ref, d.ledger, e.message).catch(() => null)
        if (v === 'resolved') { resolved++; continue }
        if (v === 'needs_review') continue
      }
      await doc.ref.set(
        {
          attempts:  FieldValue.increment(1),
          lastError: (e instanceof Error ? e.message : 'retry_failed').slice(0, 500),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      ).catch(() => {})
      stillPending++
    }
  }

  return { scanned: due.length, resolved, stillPending }
}

/**
 * The credit drain's resume cursor — the project's durable reconciler cursor (lib/reconciliation/cursor.ts:
 * reconciliationCursors/{key}.after = the last record id taken). Concurrent drains are safe: the replay is idempotent.
 */
export const CREDIT_DRAIN_CURSOR_KEY = 'recon:registration-credit-drain'

/** Claim attempts per run: a lost claim re-reads the (advanced) cursor and claims the NEXT window. */
const CREDIT_DRAIN_CLAIM_ATTEMPTS = 3

/**
 * The next fair window of pending credit records, CLAIMED before it is processed: the cursor moves past it by an
 * atomic compare-and-set (lib/reconciliation/cursor.ts compareAndSetCursor) from the value this run read. If another
 * run moved the cursor meanwhile, the claim fails, this run re-reads the cursor and claims the next window instead —
 * so overlapping runs take DIFFERENT windows, a delayed run never writes an older cursor (it never writes after
 * processing at all), and the cursor only ever moves forward round the queue. Batch 7.1 — the one exception: a run its
 * deadline stops mid-window hands the UNWORKED part back (cursor → the last record it took), by compare-and-set from the
 * very value it claimed — applied only if no other run has moved the cursor since. A run that cannot claim within
 * CREDIT_DRAIN_CLAIM_ATTEMPTS processes nothing (the others are advancing it).
 */
async function nextCreditDrainWindow(limitN: number): Promise<QueryDocumentSnapshot<DocumentData>[]> {
  if (limitN <= 0) return []
  for (let attempt = 0; attempt < CREDIT_DRAIN_CLAIM_ATTEMPTS; attempt++) {
    const after = await readCursor(CREDIT_DRAIN_CURSOR_KEY)
    const { window, next } = await creditDrainWindowAfter(after, limitN)
    // Batch 7.1 — the cursor values this window is claimed with travel with it (a deadline stop hands the unworked part
    // back); recorded per window object, so concurrent drains in one process never see each other's
    windowClaims.set(window, { after, next })
    if (await compareAndSetCursor(CREDIT_DRAIN_CURSOR_KEY, after, next)) return window
  }
  return []
}

/** Batch 7.1 — the cursor values each claimed credit window was taken with, keyed by the window returned. */
const windowClaims = new WeakMap<object, { after: string | null; next: string | null }>()

/** Reads the window after `after` (wrapping at the end of the queue) and the cursor value that follows it. */
async function creditDrainWindowAfter(after: string | null, limitN: number): Promise<{ window: QueryDocumentSnapshot<DocumentData>[]; next: string | null }> {
  const base = () => adminDb.collection(COLLECTION).where('status', '==', 'pending').orderBy(FieldPath.documentId())
  const tail = (await (after ? base().startAfter(after) : base()).limit(limitN).get()).docs
  let window = tail
  if (after && tail.length < limitN) {
    // the end of the queue: continue from its start, up to the records already taken (ids <= the cursor)
    const head = (await base().limit(limitN - tail.length).get()).docs.filter(d => d.id <= after)
    window = [...tail, ...head]
  }
  const last = window.length ? window[window.length - 1].id : null
  // a window that ended the queue without wrapping (no cursor before) starts over next run
  const next = !after && tail.length < limitN ? null : last
  return { window, next }
}

// ─── Post-commit ledger self-heal (RD-PAY-GA-01A) ──────────────────────────────
//
// The retry drainer above handles the case where the post-commit credit failed with a
// TRANSIENT error (a reconciliation record was written). It does NOT cover the residual
// hard-kill window: if the process dies between the registration commit and the credit —
// AND before the catch writes the reconciliation record — there is no record to drain, so
// a paid registration is left uncredited and invisible (wallet reconciliation compares the
// wallet against Σ platformTransactions, and BOTH are absent, so it detects no mismatch).
//
// This forward, cursor-bounded sweep is the promised re-derivation (see the header note
// above): it walks paymentIntents in createdAt order and repairs ONLY a `paid` intent whose
// deterministic ptx_<registrationId> is missing, reusing the SAME shared ledger build and
// the SAME idempotent recordPlatformTransactionAndCredit. It writes NOTHING else — no
// ticket, registration, receipt, counter, or duplicate ledger/credit is ever created.

// Sweep window: re-scan intents created in the last LOOKBACK, skipping the most recent
// GRACE so an in-flight post-commit credit is never mistaken for a gap. A recency-window
// RE-SCAN (NOT a forward cursor) is deliberate: a forward cursor advancing over a
// still-`created` intent would permanently skip it if it settled AND gapped later. Re-
// scanning re-examines every intent while it stays in the window, so a late-settled gap is
// always caught. Cost stays bounded by the window + limit; the daily global-reconciliation
// wallet audit is the final backstop for anything beyond the window at extreme volume.
const LEDGER_SWEEP_LOOKBACK_MS = 48 * 60 * 60 * 1000
const LEDGER_SWEEP_GRACE_MS    = 5 * 60 * 1000

export interface LedgerSweepResult {
  scanned:    number   // intents read this page
  candidates: number   // paid, positive-amount registrations examined
  recovered:  number   // missing ledgers credited directly
  enqueued:   number   // credit deferred to the retry drainer on transient failure
  alreadyOk:  number   // candidates whose ptx_ already existed
  /** Batch 7.1 (M-5) — missing ledgers not attempted because the cron's deadline was reached (re-found next run). */
  deferredForNextRun?: number
  stoppedByDeadline?:  boolean
}

/**
 * Detects & repairs paid registrations missing their platform-transaction ledger.
 * Idempotent and safe to run repeatedly/concurrently: the existence pre-check + the
 * idempotent recordPlatformTransactionAndCredit (ptx_<registrationId> gate) guarantee no
 * double credit; a transient failure is handed to the existing reconciliation drainer.
 */
export async function recoverUncreditedRegistrations(limitN = 500, opts: DrainDeadline = {}): Promise<LedgerSweepResult> {
  const now = Date.now()
  // Newest-first range on the single (auto-indexed) createdAt field — no composite index,
  // no persisted cursor. Re-examined every run so a gap on a late-settled intent is caught.
  const snap = await adminDb.collection('paymentIntents')
    .where('createdAt', '>=', Timestamp.fromMillis(now - LEDGER_SWEEP_LOOKBACK_MS))
    .where('createdAt', '<=', Timestamp.fromMillis(now - LEDGER_SWEEP_GRACE_MS))
    .orderBy('createdAt', 'desc')
    .limit(limitN)
    .get()
  if (snap.empty) return { scanned: 0, candidates: 0, recovered: 0, enqueued: 0, alreadyOk: 0 }

  // Only PAID registrations with a positive amount post a ledger (free events do not).
  const candidates = snap.docs
    .map(intentFromSnapshot)
    .filter(i => i.status === 'paid' && typeof i.registrationId === 'string' && !!i.registrationId && (i.amount ?? 0) > 0)

  let recovered = 0, enqueued = 0, alreadyOk = 0

  if (candidates.length > 0) {
    // Cheap batch existence check — only the missing ones are recovered.
    const ptxRefs  = candidates.map(i => adminDb.collection('platformTransactions').doc(`ptx_${i.registrationId}`))
    const ptxSnaps = await adminDb.getAll(...ptxRefs)
    const missing  = candidates.filter((_, idx) => !ptxSnaps[idx].exists)
    alreadyOk = candidates.length - missing.length

    // F-01 follow-up — a credit already refused because its registration was deleted with its event has its terminal
    // record: it is not attempted (or re-queued) again on every run.
    const recSnaps = missing.length ? await adminDb.getAll(...missing.map(i => adminDb.collection(COLLECTION).doc(i.registrationId as string))) : []
    const refusedTerminal = new Set(recSnaps.filter(r => r.exists && (r.get('status') === 'needs_review'
      || (r.get('status') === 'resolved' && r.get('resolution') === 'refunded_registration_deleted'))).map(r => r.id))
    for (const [i, intent] of missing.entries()) {
      // Batch 7.1 (M-5) — no recovery is STARTED at or past the deadline. Nothing is lost: the sweep re-scans its window
      // every run, so a ledger still missing is found again (the ones repaired here drop out as alreadyOk).
      if (pastDeadline(opts)) return { scanned: snap.size, candidates: candidates.length, recovered, enqueued, alreadyOk, deferredForNextRun: missing.length - i, stoppedByDeadline: true }
      const registrationId = intent.registrationId as string
      if (refusedTerminal.has(registrationId)) continue
      let bundle
      try {
        bundle = await buildRegistrationLedgerAndCredit({
          registrationId,
          organizerUid:     intent.organizerUid,
          eventSlug:        intent.eventSlug,
          attendeeName:     intent.attendee?.name ?? '',
          attendeeEmail:    intent.attendee?.email ?? '',
          grossAmountPaise: intent.amount,
          paymentId:        intent.paymentId ?? '',
          orderId:          intent.orderId,
          // RD-EVENT-COMMERCE-05E — the intent's OWN fee snapshot, exactly as settlement passes it
          // (settleCapturedRegistration). Without it a recovered ledger was re-derived and could
          // disagree with what the attendee was charged; the event's current fee model is never read.
          financials:       intent.financials,
          // RD-PHASE4-S2 — and its checkout-time fee inputs, exactly as settlement passes them.
          feeInputs:        intent.feeInputs,
        })
      } catch (buildErr) {
        captureFinancialError(buildErr, { scope: 'ledgerSweep.build_failed', registrationId, orderId: intent.orderId })
        continue   // daily global-reconciliation wallet audit remains the final backstop
      }
      try {
        const r = await recordPlatformTransactionAndCredit(bundle.ledger, bundle.credit)   // idempotent
        // F-02 — a refunded registration is not "missing" its credit: nothing is written, nothing counted.
        if (r.skipped) continue
        recovered++
        captureFinancialError('registration_ledger_self_healed', {
          scope:  'ledgerSweep.recovered',
          detail: 'paid registration was missing its ptx_ ledger + credit — recovered',
          registrationId, orderId: intent.orderId,
        })
      } catch (recordErr) {
        // F-01 follow-up — refused (the registration was deleted with its event): recorded once, then given its
        // terminal state at once — never left pending for the drain to retry for ever.
        if (recordErr instanceof EventDeletionCreditRefusedError) {
          await recordRegistrationFinancialReconciliation({
            registrationId, orderId: intent.orderId, paymentId: intent.paymentId ?? '',
            ledger: bundle.ledger, credit: bundle.credit, error: recordErr.message,
          })
          await settleRefusedCredit(adminDb.collection(COLLECTION).doc(registrationId), bundle.ledger, recordErr.message)
            .catch(err => captureFinancialError(err, { scope: 'ledgerSweep.refused_credit_classify_failed', registrationId }))
          continue
        }
        // Transient — hand off to the existing idempotent drainer (retryPendingRegistrationFinancials).
        await recordRegistrationFinancialReconciliation({
          registrationId,
          orderId:   intent.orderId,
          paymentId: intent.paymentId ?? '',
          ledger:    bundle.ledger,
          credit:    bundle.credit,
          error:     recordErr instanceof Error ? recordErr.message : 'ledger_sweep_credit_failed',
        })
        enqueued++
      }
    }
  }

  return { scanned: snap.size, candidates: candidates.length, recovered, enqueued, alreadyOk }
}

// ─── Orphaned-capture recovery (RD-PAY-P0-3) ───────────────────────────────────
//
// THE GAP THIS CLOSES. A payment is captured the moment Razorpay's checkout handler fires.
// Everything after that — the verify-payment request, its response, the browser staying
// alive — is best effort. Until now the `payment.captured` webhook was the ONLY thing that
// could notice an orphaned capture, which made a single point of failure out of a
// third-party delivery to an endpoint whose dashboard registration nobody can verify from
// inside the app (LAUNCH_CHECKLIST 2.5/2.6). If that webhook is unregistered, misconfigured,
// or simply dropped, the attendee's money is taken and no registration ever exists.
//
// This sweep is the second, independent observer. It asks Razorpay directly about intents
// that are still `created`, and settles anything Razorpay says was paid — through the SAME
// settleCapturedRegistration the webhook uses, so the two can never diverge.
//
// WHAT IT WILL NOT DO. It never marks an intent failed and never refunds on its own
// initiative. An unpaid order is left exactly as it is: `created` is not evidence of
// failure, only of silence, and a late payment against a still-open order must remain
// settleable. Razorpay being unreachable is likewise never read as "unpaid" — the intent
// stays untouched and the next run looks again.

// Recovery window. The GRACE keeps the sweep away from in-flight checkouts: an attendee
// staring at the Razorpay modal has a `created` intent and no payment yet, and asking about
// them would be pure noise. The LOOKBACK bounds cost; anything older is a manual/finance
// concern, not an automated one.
const CAPTURE_SWEEP_LOOKBACK_MS = 24 * 60 * 60 * 1000
const CAPTURE_SWEEP_GRACE_MS    = 10 * 60 * 1000

export interface CaptureSweepResult {
  scanned:    number   // intents read in the window — now the WHOLE window, not one page
  candidates: number   // eligible: `created`, or terminal with no registration
  recovered:  number   // captured at Razorpay → registration created by this sweep
  alreadyOk:  number   // raced to settled by the webhook / browser between read and settle
  /** RD-PAYMENT-REFUND-AUTHORITY-02 — captured but refused, and PARKED for review. Was
   *  `refunded`; the sweep never refunded and now nothing in settlement does either. */
  held:       number
  unpaid:     number   // Razorpay holds nothing — left untouched, still open
  uncertain:  number   // Razorpay unreachable or settlement deferred — left recoverable
  /**
   * Eligible candidates this run did NOT contact Razorpay about, because the per-run
   * gateway-call budget was reached.
   *
   * Reported rather than silent. A sweep that quietly stops short reads as "all clear",
   * which is exactly how six captures went unnoticed for four days. Non-zero here means
   * the next tick (10 min later) picks them up — candidates are processed OLDEST FIRST,
   * so nothing can be starved indefinitely.
   */
  deferredForNextRun: number
  /** True when the window held more pages than `MAX_SCAN_PAGES` allowed. Should be false. */
  scanTruncated: boolean
  /** R-B — candidates skipped this run because they were checked within CAPTURE_RECHECK_MS (their turn comes later). */
  deferredRecheck: number
  /** R-B — gateway reads that timed out (handled as unreachable: inconclusive, re-checked next run). */
  timeouts: number
  /** R-B — the cron's deadline stopped the run before every due candidate was contacted (the rest: deferredForNextRun). */
  stoppedByDeadline: boolean
}

/** R-B — one capture-sweep gateway read may take at most this long (then: a timeout, inconclusive). */
export const CAPTURE_GATEWAY_TIMEOUT_MS = 8_000
/** R-B — a candidate checked conclusively is re-checked only after this (fairness: its slot goes to others meanwhile). */
export const CAPTURE_RECHECK_MS = 30 * 60 * 1000
/** R-B — within this of leaving the 24 h window a candidate is ALWAYS due (the back-off never lets one age out unchecked). */
export const CAPTURE_NEAR_EXPIRY_MS = 2 * 60 * 60 * 1000

export interface CaptureLastCheck { lastCheckedAtMs: number | null; paymentState: string | null; reason: string | null }

/**
 * R-B · PURE — is this capture-sweep candidate due on this run? The back-off applies ONLY to a candidate whose last
 * check found NO matching payment at all (paymentState not_captured — an abandoned checkout, the source of the
 * starvation): it is re-checked after CAPTURE_RECHECK_MS, or always within CAPTURE_NEAR_EXPIRY_MS of leaving the window.
 * Everything else is due on EVERY run, exactly as before — never checked, an inconclusive read (Razorpay unreachable /
 * timed out), money in flight (authorized, refunded-at-gateway, a deferred settlement): a recovery is never delayed.
 */
export function captureCandidateDue(c: { createdAtMs: number | null; lastCheck: CaptureLastCheck | null }, nowMs: number): boolean {
  const last = c.lastCheck
  if (!last || last.lastCheckedAtMs === null) return true
  if (last.paymentState !== 'not_captured') return true
  if (c.createdAtMs !== null && nowMs - c.createdAtMs >= CAPTURE_SWEEP_LOOKBACK_MS - CAPTURE_NEAR_EXPIRY_MS) return true
  return nowMs - last.lastCheckedAtMs >= CAPTURE_RECHECK_MS
}

const tsMillis = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number } | null | undefined
  return typeof t?.toMillis === 'function' ? t.toMillis() : (typeof v === 'number' ? v : null)
}

/** R-B — the last check of each candidate, from its reconciliation case (doc id = orderId), read in batches. */
async function lastCaptureChecks(orderIds: string[]): Promise<Map<string, CaptureLastCheck>> {
  const out = new Map<string, CaptureLastCheck>()
  const ids = orderIds.filter(id => /^[A-Za-z0-9_-]{1,120}$/.test(id))
  for (let i = 0; i < ids.length; i += 300) {
    const snaps = await adminDb.getAll(...ids.slice(i, i + 300).map(id => adminDb.collection(RECONCILIATION_CASES).doc(id)))
    for (const s of snaps) {
      if (!s.exists) continue
      out.set(s.id, { lastCheckedAtMs: tsMillis(s.get('lastCheckedAt')), paymentState: (s.get('paymentState') as string) ?? null, reason: (s.get('reason') as string) ?? null })
    }
  }
  return out
}

/**
 * Finds payment intents stuck in `created`, asks Razorpay whether money was actually taken,
 * and settles the ones that were.
 *
 * Idempotent and safe to run repeatedly and concurrently with the webhook: settlement reads
 * the intent INSIDE its transaction, so whichever caller commits first wins and every other
 * observes `paid` and no-ops. No duplicate registration, ticket, email, counter increment or
 * wallet credit is possible.
 */
/**
 * Adapts one swept intent + its verdict into a durable case row.
 *
 * Every organizer-visible field comes from the INTENT — server data written at order
 * creation — never from Razorpay's payload and never from a request. The paymentId is the
 * only Razorpay-derived value, and it is stored for the recovery path, not for display.
 */
async function recordCase(
  intent: PaymentIntentRecord,
  v: { paymentState: CasePaymentState; paymentId: string | null; status: CaseStatus; reason: string; registrationId?: string | null },
): Promise<void> {
  await upsertReconciliationCase({
    orderId:       intent.orderId,
    organizerUid:  intent.organizerUid ?? '',
    eventSlug:     intent.eventSlug ?? '',
    eventName:     intent.eventName ?? '',
    attendeeName:  intent.attendee?.name ?? '',
    attendeePhone: intent.attendee?.phone ?? '',
    amountPaise:   intent.amount ?? 0,
    currency:      intent.currency ?? 'INR',
    ...v,
  })
}

export async function recoverCapturedPaymentIntents(
  limitN = 200,
  /**
   * R-B — `deadlineAtMs`: the cron's elapsed-time budget. No gateway call STARTS after it (the rest is
   * deferredForNextRun, still due), and every call's timeout stops at it. Only a deadline: the sweep still takes no
   * payment id from any caller. Absent ⇒ the per-call timeout alone bounds each read.
   */
  opts: { deadlineAtMs?: number | null } = {},
): Promise<CaptureSweepResult> {
  const now = Date.now()
  const out: CaptureSweepResult = {
    scanned: 0, candidates: 0, recovered: 0, alreadyOk: 0, held: 0, unpaid: 0, uncertain: 0,
    deferredForNextRun: 0, scanTruncated: false, deferredRecheck: 0, timeouts: 0, stoppedByDeadline: false,
  }

  // ═══ RD-FIN-04A · WHY THIS PAGINATES, AND WHY IT IS OLDEST-FIRST ═══════════
  //
  // It used to be a single `.orderBy('createdAt','desc').limit(limitN)`. Two faults, and
  // together they lost six captures:
  //
  //   • ONE PAGE. The window is 24h; the limit was 200. This event created 209 intents on
  //     20 Aug and 411 on 21 Aug, so the window simply did not fit. Everything past the
  //     newest 200 was never read — no case row, no log, no signal.
  //   • NEWEST FIRST — backwards. The newest candidates have a full 24h of retries left;
  //     the oldest are minutes from ageing out of the window forever. Sorting `desc` gave
  //     the budget to exactly the records that needed it least. Five of the six had
  //     229–436 newer intents inside their own window and were pushed out on every tick
  //     until they expired.
  //
  // Now: page through the ENTIRE window with a cursor, ascending, so the candidates
  // closest to expiry are contacted first and the queue drains from the front.
  //
  // The Firestore scan is cheap and bounded by the window. The expensive resource is the
  // per-candidate Razorpay call, so `limitN` now bounds GATEWAY CALLS rather than
  // silently bounding coverage — and any surplus is reported in `deferredForNextRun`
  // instead of vanishing. At a 10-minute cadence the drain rate is 144 × limitN per day.
  const base = adminDb.collection('paymentIntents')
    .where('createdAt', '>=', Timestamp.fromMillis(now - CAPTURE_SWEEP_LOOKBACK_MS))
    .where('createdAt', '<=', Timestamp.fromMillis(now - CAPTURE_SWEEP_GRACE_MS))
    .orderBy('createdAt', 'asc')

  const SCAN_PAGE_SIZE = 500
  // A backstop against an unbounded loop, never against coverage: 200 pages × 500 = 100k
  // intents in a 24h window, far beyond any real volume. If it ever trips, `scanTruncated`
  // says so out loud rather than the sweep pretending it finished.
  const MAX_SCAN_PAGES = 200

  const eligible: PaymentIntentRecord[] = []
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null

  for (let page = 0; page < MAX_SCAN_PAGES; page++) {
    const q: Query<DocumentData> = cursor
      ? base.startAfter(cursor).limit(SCAN_PAGE_SIZE)
      : base.limit(SCAN_PAGE_SIZE)
    const snap = await q.get()
    if (snap.empty) break
    out.scanned += snap.size
    eligible.push(...snap.docs.map(intentFromSnapshot))
    cursor = snap.docs[snap.docs.length - 1]
    if (snap.size < SCAN_PAGE_SIZE) break
    if (page === MAX_SCAN_PAGES - 1) out.scanTruncated = true
  }

  if (out.scanned === 0) return out

  // ═══ RD-PAY-RECON-01 · WHY `registration_failed` IS NOW A CANDIDATE ══════════
  //
  // A Razorpay ORDER accepts multiple payment ATTEMPTS. The trap that produced silent
  // orphans is four steps long, and every step is individually correct:
  //
  //   1. Attempt 1 fails → `payment.failed` → the webhook's failure handler writes
  //      `registration_failed` (a misnomer: registration was never attempted — the PAYMENT
  //      attempt failed).
  //   2. The attendee retries THE SAME ORDER and succeeds → `payment.captured`.
  //   3. The webhook sees a terminal intent and skips, returning 200 — so Razorpay treats
  //      delivery as successful and never retries it.
  //   4. This sweep only looked at `created`, so it could not see the case either.
  //
  // Money captured, no registration, no refund, no alert. Nothing in the system was left
  // watching, which is why the first one was found by hand.
  //
  // A terminal intent is included ONLY when it has no registrationId. One that already
  // carries one is settled by definition, and re-examining it would just spend a Razorpay
  // call to reach `already_settled`.
  const allCandidates = eligible
    .filter(i =>
      (i.status === 'created' || (i.status === 'registration_failed' && !i.registrationId))
      && (i.amount ?? 0) > 0 && typeof i.orderId === 'string' && !!i.orderId)
  out.candidates = allCandidates.length

  // ═══ R-B · FAIRNESS — A CHECKED CANDIDATE WAITS ITS TURN ══════════════════════
  //
  // An abandoned checkout stays `created` for the whole 24 h window. Oldest-first with a per-run cap re-checked the
  // SAME oldest abandoned intents every 10 minutes while newer ones — where a lost capture is likelier — waited until
  // the old ones aged out. Now a candidate whose case was checked within CAPTURE_RECHECK_MS is skipped this run
  // (`deferredRecheck`), freeing its slot, EXCEPT: never checked yet; last read inconclusive (Razorpay unreachable /
  // timed out — retried next run); or within CAPTURE_NEAR_EXPIRY_MS of leaving the window (always due, so nothing ages
  // out unchecked on account of the back-off). Among the due ones the order stays oldest-first. Every check writes the
  // case's lastCheckedAt (recordCase), so the rotation needs no state of its own.
  const lastChecks = await lastCaptureChecks(allCandidates.map(i => i.orderId))
  const due = allCandidates.filter(i => captureCandidateDue(
    { createdAtMs: tsMillis(i.createdAt), lastCheck: lastChecks.get(i.orderId) ?? null }, now))
  out.deferredRecheck = allCandidates.length - due.length

  // `limitN` bounds Razorpay calls, not coverage. The list is already oldest-first, so the
  // slice keeps the records nearest to ageing out of the window and defers the youngest —
  // which still have hours of ticks ahead of them.
  const candidates = due.slice(0, limitN)
  out.deferredForNextRun = due.length - candidates.length
  if (out.deferredForNextRun > 0 || out.scanTruncated) {
    // Loud on purpose. A silently truncated sweep is indistinguishable from a clean one.
    console.warn('[captureSweep] budget reached — candidates deferred to the next run:', {
      candidates: out.candidates, processed: candidates.length,
      deferred: out.deferredForNextRun, scanned: out.scanned, scanTruncated: out.scanTruncated,
    })
  }

  for (const [idx, intent] of candidates.entries()) {
    // R-B — no gateway call STARTS past the cron's deadline: the rest stays due for the next run (deferred, never
    // marked failed, nothing written for them).
    if (opts.deadlineAtMs != null && Date.now() >= opts.deadlineAtMs) {
      out.stoppedByDeadline = true
      out.deferredForNextRun += candidates.length - idx
      break
    }
    // Ask the authority. Only a payment matching the intent's OWN amount and currency
    // counts — the same defence-in-depth check the webhook applies to its payload, so a
    // mismatched or foreign payment can never settle this registration.
    let payment: { id?: string; status?: string } | undefined
    let refundedPaymentId: string | undefined
    try {
      // RD-PAYMENT-PROVIDER-CONTRACT-04 — asked of the intent's OWN provider, so a sweep
      // over mixed-provider intents contacts the right gateway for each one. The predicate
      // is unchanged: same statuses, same amount, same currency.
      // R-B — time-bounded (≤ CAPTURE_GATEWAY_TIMEOUT_MS, never past the deadline): a stalled read is a TIMEOUT, handled
      // exactly like an unreachable gateway below (inconclusive — re-checked next run, never "unpaid", never failed).
      const payments = await withTimeout(resolvePaymentProvider(intent.provider).fetchOrderPayments(intent.orderId),
        readTimeoutMs(CAPTURE_GATEWAY_TIMEOUT_MS, opts.deadlineAtMs), 'captureSweep.fetchOrderPayments')
      const hit = payments.find(p =>
        (p.status === 'captured' || p.status === 'authorized') &&
        p.currency === 'INR' && p.amountPaise === intent.amount)
      payment = hit ? { id: hit.providerPaymentId, status: hit.status } : undefined
      // S-02b — no live capture, but a payment of the intent's own amount the gateway reports REFUNDED (a full refund)
      // AND reports captured (its own flag). `refunded` alone is not proof of capture — a late authorization Razorpay
      // refunded without capturing reads `refunded`, captured false — so without the flag the old no_matching_payment
      // path applies (no hold that could block a later valid payment on this order).
      refundedPaymentId = hit ? undefined : payments.find(p => p.currency === 'INR' && p.amountPaise === intent.amount && p.status === 'refunded' && p.captured === true)?.providerPaymentId
    } catch (err) {
      // FAIL-CLOSED: unreachable is NOT unpaid. Leave the intent alone and look again.
      if (err instanceof GatewayTimeoutError) out.timeouts++
      captureFinancialError(err, { scope: 'captureSweep.fetch_payments_failed', detail: 'left recoverable', orderId: intent.orderId })
      out.uncertain++
      // RD-PAY-RECON-02 — indeterminate, and it must READ as indeterminate. Recording this
      // as `not_captured` would be the same mistake as treating an unreachable gateway as
      // "unpaid": it hides a possible orphan behind a network blip.
      await recordCase(intent, { paymentState: 'unverified', paymentId: null, status: 'requires_review', reason: 'razorpay_unreachable' })
      continue
    }

    // S-02b — captured (the gateway's own flag), then fully refunded, never settled: never settled or credited — parked for Super Admin review
    // (or deferred while a refund on the intent is still pending at the gateway). Never refunded here.
    if (!payment?.id && refundedPaymentId) {
      const outcome = await parkRefundedAtGateway({ orderId: intent.orderId, paymentId: refundedPaymentId, intent, source: 'sweep' })
      if (outcome.kind === 'held') out.held++
      else if (outcome.kind === 'already_settled') out.alreadyOk++
      else out.uncertain++
      const settledId = outcome.kind === 'already_settled' ? outcome.registrationId : null
      await recordCase(intent, {
        paymentState: 'captured', paymentId: refundedPaymentId,
        status: settledId ? 'resolved' : (outcome.kind === 'deferred' ? 'actionable' : 'requires_review'),
        reason: settledId ? 'recovered' : `${outcome.kind}:${'reason' in outcome ? outcome.reason : 'unknown'}`,
        registrationId: settledId,
      })
      continue
    }

    if (!payment?.id) {
      out.unpaid++
      // RD-PAY-RECON-02 — Razorpay holds nothing matching this order. Recorded so a later
      // run can see it was checked, but `not_captured` is never surfaced to an organizer:
      // a declined card is not a payment issue, and listing it would bury the real ones.
      await recordCase(intent, { paymentState: 'not_captured', paymentId: null, status: 'requires_review', reason: 'no_matching_payment' })
      continue
    }

    // ═══ RD-FIN-02 · R2 — AUTHORIZED IS NOT MONEY YET ══════════════════════════
    // The same rule licensing (RD-F1) and top-ups (W1.1) already apply. Orders are created without a
    // capture instruction, so capture is Razorpay's ACCOUNT-LEVEL auto-capture (a production
    // prerequisite — docs/LAUNCH_CHECKLIST.md). After this sweep's 10-minute grace an auto-captured
    // payment reads `captured`; one still `authorized` means capture is not happening, and settling it
    // would confirm a registration (and credit a wallet) for money that may be released. Never settle
    // it, never mark it failed — record it for review and look again next run.
    if (payment.status === 'authorized') {
      out.uncertain++
      await recordCase(intent, { paymentState: 'unverified', paymentId: payment.id, status: 'requires_review', reason: 'authorized_not_captured' })
      continue
    }

    // ═══ RECOVERY AUTHORIZATION — TERMINAL INTENTS ONLY ════════════════════════
    //
    // `settleCapturedRegistration` refuses a terminal intent outright (`intent_terminal`).
    // That guard is correct and stays: it is what stops every skipped capture settling
    // itself unverified. The recovery option lifts it for exactly one caller — one that has
    // just proved, against Razorpay, that THIS payment on THIS order was accepted for THIS
    // amount and currency.
    //
    // The token is the paymentId itself, and the settlement re-checks
    // `recovery.verifiedCapturedPaymentId === paymentId`, so it cannot authorise a different
    // payment than the one verified here. It is attached ONLY for a terminal intent: a
    // `created` intent takes the byte-identical path it took before this change, refund
    // policy and all.
    //
    // What the recovery flag does NOT do is widen the gates. Timing-only refusals
    // (registration/pass window closed) proceed — the money was taken while the window was
    // open. Every SUBSTANTIVE refusal — capacity, cancelled event, inactive pass, duplicate —
    // still stops, and stops WITHOUT refunding: handing back a legitimate capture is an
    // operator decision, and Phase 2's reconciliation queue is where it belongs.
    const isTerminalRecovery = intent.status === 'registration_failed'

    const outcome = await settleCapturedRegistration({
      orderId:   intent.orderId,
      paymentId: payment.id,
      intent,
      source:    'sweep',
      ...(isTerminalRecovery ? { recovery: { verifiedCapturedPaymentId: payment.id } } : {}),
    })

    if (outcome.kind === 'settled') {
      out.recovered++
      captureFinancialError('orphaned_capture_recovered', {
        scope:  'captureSweep.recovered',
        detail: 'payment was captured at Razorpay but never settled by the browser or webhook',
        orderId: intent.orderId, paymentId: payment.id, registrationId: outcome.registrationId,
      })
    } else if (outcome.kind === 'already_settled') {
      out.alreadyOk++
    } else if (outcome.kind === 'held') {
      out.held++
    } else {
      out.uncertain++
    }

    // ═══ RD-PAY-RECON-02 · PERSIST THE VERDICT ═════════════════════════════════
    //
    // Written HERE because this is the only place that holds all three facts at once: the
    // intent, what Razorpay said, and what the settlement decided. Deriving any of them
    // again later would mean a second Razorpay call per row on page load.
    //
    // `settled`/`already_settled` ⇒ resolved: a registration exists, so there is nothing for
    // an organizer to do. Everything else keeps `captured` — money is real — and lands in
    // `requires_review` UNLESS the settlement said `deferred`, which is the one outcome that
    // means "nothing was written and it is safe to try again".
    const settledId =
      outcome.kind === 'settled' || outcome.kind === 'already_settled' ? outcome.registrationId : null

    await recordCase(intent, {
      paymentState:   'captured',
      paymentId:      payment.id,
      status:         settledId ? 'resolved' : (outcome.kind === 'deferred' ? 'actionable' : 'requires_review'),
      reason:         settledId ? 'recovered' : `${outcome.kind}:${'reason' in outcome ? outcome.reason : 'unknown'}`,
      registrationId: settledId,
    })
  }

  return out
}

// ─── Phase 3.3 · bounded retry for the registration refund queues ────────────────────────────────────────
// Both refund queues (refundLedgerReconciliation, refundHoldClosureReconciliation) used to retry every
// pending record on every run, forever, in no order — a few permanently failing records could fill every
// batch forever. Now:
//   • attempts are capped (REFUND_QUEUE_MAX_ATTEMPTS). A failed record is retried on the NEXT run, as before
//     (no time backoff — a fixed cause is picked up at once); at the cap it leaves the batch;
//   • a permanent failure, or the cap, ESCALATES the record to `needs_review` (attempts, lastError,
//     escalatedAt, escalationReason kept as evidence; alerted; counted in operations health). It is never
//     dropped and never forced — a human decides;
//   • the drain pages `pending` records in document-id order (equality + __name__: no composite index) and
//     takes up to limitN DUE ones, so records held by another drain's lease never consume the batch;
//   • each record is CLAIMED (a short lease on nextAttemptAt, in a transaction) before its work runs, so
//     concurrent drains run it once; a drain that dies mid-record leaves it due again when the lease ends.
// The work each record replays is unchanged and idempotent.

export const REFUND_QUEUE_MAX_ATTEMPTS = 8
const REFUND_QUEUE_PAGE = 100
const REFUND_QUEUE_SCAN_CAP = 2_000
const REFUND_QUEUE_LEASE_MS = 2 * 60_000
/** Failures no retry can fix (the reversal cannot tell which wallet bucket holds the funds). */
export function isPermanentRefundQueueError(message: string): boolean {
  return /^REVERSAL_BUCKET_UNKNOWN/.test(message)
}

const dueAt = (doc: { get(field: string): unknown }): number | null => {
  const next = doc.get('nextAttemptAt') as { toMillis?: () => number } | undefined
  return typeof next?.toMillis === 'function' ? next.toMillis() : null
}

/** Up to limitN DUE `pending` records of a queue, in document-id order (bounded scan). */
async function dueRefundQueueRecords(collection: string, limitN: number): Promise<{ due: QueryDocumentSnapshot<DocumentData>[]; scanned: number; deferred: number }> {
  const due: QueryDocumentSnapshot<DocumentData>[] = []
  let scanned = 0, deferred = 0
  let cursor: string | null = null
  const now = Date.now()
  while (due.length < limitN && scanned < REFUND_QUEUE_SCAN_CAP) {
    let q = adminDb.collection(collection).where('status', '==', 'pending').orderBy(FieldPath.documentId())
    if (cursor) q = q.startAfter(cursor)
    const page = await q.limit(REFUND_QUEUE_PAGE).get()
    for (const doc of page.docs) {
      scanned++
      const at = dueAt(doc)
      if (at !== null && at > now) deferred++
      else if (due.length < limitN) due.push(doc)
    }
    if (page.size < REFUND_QUEUE_PAGE) break
    cursor = page.docs[page.docs.length - 1].id
  }
  return { due, scanned, deferred }
}

/** Claims a due record for THIS drain (lease on nextAttemptAt). False ⇒ another drain has it, or it is no longer pending. */
async function claimRefundQueueRecord(ref: FirebaseFirestore.DocumentReference): Promise<boolean> {
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists || snap.get('status') !== 'pending') return false
    const at = dueAt(snap)
    if (at !== null && at > Date.now()) return false
    tx.update(ref, { nextAttemptAt: Timestamp.fromMillis(Date.now() + REFUND_QUEUE_LEASE_MS), lastAttemptAt: FieldValue.serverTimestamp() })
    return true
  })
}

/** One failed run of a claimed record: count it (due again next run — the lease is released), or escalate to needs_review (alerted). */
async function recordRefundQueueFailure(ref: FirebaseFirestore.DocumentReference, error: string, scope: string): Promise<'retry' | 'needs_review' | 'gone'> {
  let alertId: string | null = null
  const out = await adminDb.runTransaction(async tx => {
    alertId = null
    const snap = await tx.get(ref)
    if (!snap.exists || snap.get('status') !== 'pending') return 'gone' as const
    const prev = snap.get('attempts')
    const attempts = (typeof prev === 'number' && Number.isFinite(prev) ? prev : 0) + 1
    const permanent = isPermanentRefundQueueError(error)
    const escalate = permanent || attempts >= REFUND_QUEUE_MAX_ATTEMPTS
    tx.update(ref, {
      attempts, lastError: error.slice(0, 500), lastAttemptAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      ...(escalate
        ? { status: 'needs_review', escalatedAt: FieldValue.serverTimestamp(), escalationReason: permanent ? 'permanent_error' : 'max_attempts', nextAttemptAt: FieldValue.delete() }
        : { nextAttemptAt: FieldValue.delete() }),
    })
    // RD-NOTIFY-01 — the escalation also alerts the Super Admins (email + admin feed), staged in THIS
    // transaction so it exists exactly when the record moved to needs_review. Unique per escalation.
    if (escalate) {
      const m = refundAttentionAlert({
        attention: 'queue_escalated', key: `${ref.parent.id}-${ref.id}-${attempts}`, registrationId: ref.id,
        eventSlug: typeof snap.get('eventSlug') === 'string' ? snap.get('eventSlug') : null, amountPaise: null,
        reason: permanent ? 'permanent error' : `gave up after ${attempts} attempts`, when: istNow(),
      })
      alertId = m.id
      stageOutboxMessage(tx, m)
    }
    return escalate ? 'needs_review' as const : 'retry' as const
  })
  if (out === 'needs_review') {
    captureFinancialError(new Error(`refund queue record NEEDS REVIEW: ${error}`.slice(0, 500)), { scope: `${scope}.needs_review`, recordId: ref.id })
    if (alertId) scheduleOutboxDelivery(alertId)
  }
  return out
}

/**
 * Drains pending refund-reversal records by replaying the atomic, idempotent
 * ledger reversal + wallet debit. Safe to run repeatedly and concurrently: a
 * ledger entry already reversed is a no-op and is marked resolved. Phase 3.3:
 * bounded (backoff, attempt cap → needs_review) and paged past backed-off records.
 */
export async function retryPendingRefundLedgerReversals(limitN = 100, opts: DrainDeadline = {}): Promise<RetryResult> {
  const { due, scanned, deferred } = await dueRefundQueueRecords(REFUND_REVERSAL_COLLECTION, limitN)

  let resolved = 0
  let stillPending = 0
  let needsReview = 0

  for (const [i, doc] of due.entries()) {
    // Batch 7.1 (M-5) — nothing is claimed at or past the deadline: the rest stay pending and due (no lease taken), and
    // the next run reads them first (document-id order)
    if (pastDeadline(opts)) return { scanned, resolved, stillPending, deferred, needsReview, deferredForNextRun: due.length - i, stoppedByDeadline: true }
    const d = doc.data() as { ptxId?: string }
    if (!d.ptxId) {
      await doc.ref.set({ status: 'skipped', updatedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {})
      continue
    }
    if (!(await claimRefundQueueRecord(doc.ref).catch(() => false))) continue   // another drain has it
    try {
      await reversePlatformTransactionAndDebit(d.ptxId)   // idempotent
      await doc.ref.set(
        { status: 'resolved', resolvedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), nextAttemptAt: FieldValue.delete() },
        { merge: true },
      )
      resolved++
    } catch (e) {
      const r = await recordRefundQueueFailure(doc.ref, e instanceof Error ? e.message : 'retry_failed', 'refundReversalReconciliation')
        .catch(() => 'retry' as const)
      if (r === 'needs_review') needsReview++
      else stillPending++
    }
  }

  return { scanned, resolved, stillPending, deferred, needsReview }
}

// ─── M1 follow-up · durable retry of a refund-hold CLOSURE ─────────────────────────────────────────

const HOLD_CLOSURE_COLLECTION = 'refundHoldClosureReconciliation'

/**
 * M1 — the closure of a settlement refund hold (closeRefundHoldAfterFullRefund) could not run or failed
 * (transaction / audit-write failure, or the ledger reversal it depends on was deferred). Persist a
 * durable, idempotent retry record keyed by registration — the hold itself stays in place and visible.
 * Returns whether the record was persisted: a caller that cannot persist it must fail loudly (non-2xx)
 * so the provider redelivers.
 */
export async function recordRefundHoldClosureRetry(input: {
  registrationId: string; orderId: string; refundId: string; error: string
}): Promise<boolean> {
  try {
    await adminDb.collection(HOLD_CLOSURE_COLLECTION).doc(input.registrationId).set({
      registrationId: input.registrationId,
      orderId:        input.orderId,
      ptxId:          `ptx_${input.registrationId}`,
      refundId:       input.refundId,
      status:         'pending',
      attempts:       FieldValue.increment(1),
      lastError:      input.error.slice(0, 500),
      updatedAt:      FieldValue.serverTimestamp(),
    }, { merge: true })
    captureFinancialError(new Error(`refund hold closure deferred for retry: ${input.error}`.slice(0, 500)), {
      scope: 'refundHoldClosureReconciliation.recorded', registrationId: input.registrationId, orderId: input.orderId,
    })
    return true
  } catch (e) {
    captureFinancialError(e, {
      scope: 'refundHoldClosureReconciliation.persist_failed',
      detail: 'CRITICAL: failed to persist refund hold closure retry record', registrationId: input.registrationId,
    })
    return false
  }
}

/**
 * M1 — close the settlement refund hold of a payment that is now FULLY refunded and reversed, or queue it. The closure
 * (closeRefundHoldAfterFullRefund: one transaction, audit row included) re-checks all evidence and moves no money. A
 * closure the evidence REFUSES (an open contradiction) is alerted and left for the Super Admin review. A closure that
 * FAILED, or cannot run yet (ledger reversal not landed), is queued durably (refundHoldClosureReconciliation) — the hold
 * stays in place meanwhile. Returns false only when that queue record could not be written either (the caller must then
 * fail loudly so the work is retried).
 * R-D — shared by the refund.processed webhook and (new) the Super Admin full-refund route, so a full refund the gateway
 * processed at once closes its hold even when its webhook never arrives (before: only the webhook ever called this).
 */
export async function closeRefundHoldOrQueue(orderId: string, registrationId: string, refundId: string): Promise<boolean> {
  try {
    const closed = await closeRefundHoldAfterFullRefund({ orderId, registrationId })
    if (closed.closed || closed.why === 'no_hold') return true
    if (closed.why === 'not_reversed') return recordRefundHoldClosureRetry({ registrationId, orderId, refundId, error: 'not_reversed' })
    captureFinancialError(new Error(`refund hold not closed after full refund: ${closed.why}`), { scope: 'razorpay.refund_processed.hold_not_closed', why: closed.why, registrationId, orderId })
    return true
  } catch (err) {
    captureFinancialError(err, { scope: 'razorpay.refund_processed.hold_close_failed', registrationId, orderId })
    return recordRefundHoldClosureRetry({ registrationId, orderId, refundId, error: err instanceof Error ? err.message : 'hold closure failed' })
  }
}

/** Closure outcomes that end a retry record: the hold is closed (or was already closed / never held). */
const CLOSURE_DONE = new Set(['no_hold'])
/** Outcomes that must WAIT: the ledger reversal is itself still pending reconciliation. */
const CLOSURE_WAIT = new Set(['not_reversed'])

export interface HoldClosureRetryResult {
  scanned: number; closed: number; refused: number; stillPending: number; deferred: number; needsReview: number
  /** Batch 7.1 (M-5) — due records not claimed because the cron's deadline was reached (still pending and due). */
  deferredForNextRun?: number
  stoppedByDeadline?: boolean
}

/**
 * Drains pending closure records by re-running closeRefundHoldAfterFullRefund — one transaction that
 * re-checks ALL evidence and writes its audit row in the same commit; it moves no money and is safe to
 * repeat or run concurrently (a second run finds no hold). A closure the evidence refuses (an open
 * contradiction) is NOT forced: the record becomes `refused` with the reason, alerted, and the hold
 * stays for the Super Admin review. Run after the refund-ledger reversal retry (a deferred reversal
 * must land first). Phase 3.3: waiting on the reversal and failures both count bounded attempts (backoff;
 * the cap escalates to needs_review), and the drain pages past backed-off records.
 */
export async function retryPendingRefundHoldClosures(limitN = 100, opts: DrainDeadline = {}): Promise<HoldClosureRetryResult> {
  const { due, scanned, deferred } = await dueRefundQueueRecords(HOLD_CLOSURE_COLLECTION, limitN)
  const out: HoldClosureRetryResult = { scanned, closed: 0, refused: 0, stillPending: 0, deferred, needsReview: 0 }
  const failed = async (ref: FirebaseFirestore.DocumentReference, error: string) => {
    const r = await recordRefundQueueFailure(ref, error, 'refundHoldClosureReconciliation').catch(() => 'retry' as const)
    if (r === 'needs_review') out.needsReview++
    else out.stillPending++
  }
  for (const [i, doc] of due.entries()) {
    // Batch 7.1 (M-5) — nothing is claimed at or past the deadline (the rest stay pending and due for the next run)
    if (pastDeadline(opts)) return { ...out, deferredForNextRun: due.length - i, stoppedByDeadline: true }
    const d = doc.data() as { registrationId?: unknown; orderId?: unknown }
    if (typeof d.registrationId !== 'string' || typeof d.orderId !== 'string') {
      await doc.ref.set({ status: 'skipped', updatedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {})
      continue
    }
    if (!(await claimRefundQueueRecord(doc.ref).catch(() => false))) continue   // another drain has it
    try {
      const r = await closeRefundHoldAfterFullRefund({ orderId: d.orderId, registrationId: d.registrationId })
      if (r.closed || CLOSURE_DONE.has(r.why)) {
        await doc.ref.set({ status: 'resolved', outcome: r.closed ? 'closed' : r.why, resolvedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), nextAttemptAt: FieldValue.delete() }, { merge: true })
        out.closed++
      } else if (CLOSURE_WAIT.has(r.why)) {
        await failed(doc.ref, `waiting: ${r.why}`)
      } else {
        await doc.ref.set({ status: 'refused', outcome: r.why, updatedAt: FieldValue.serverTimestamp(), nextAttemptAt: FieldValue.delete() }, { merge: true })
        captureFinancialError(new Error(`refund hold not closed on retry: ${r.why}`), {
          scope: 'refundHoldClosureReconciliation.refused', why: r.why, registrationId: d.registrationId, orderId: d.orderId,
        })
        out.refused++
      }
    } catch (e) {
      captureFinancialError(e, { scope: 'refundHoldClosureReconciliation.retry_failed', registrationId: d.registrationId })
      await failed(doc.ref, e instanceof Error ? e.message : 'retry_failed')
    }
  }
  return out
}

// ─── F-01 follow-up · the LATE capture pass — captures older than the sweep's 24 h window ─────────────────
//
// The capture sweep above only scans intents created in the last 24 h. A captured payment that every observer
// failed to settle or park inside that window — a long outage, a stuck cron — would age out of it with nothing
// left watching. Scanning every old `created` intent is not an option: abandoned checkouts stay `created` for ever.
//
// The signal is the reconciliation case's STRANDED marker (reconciliationCases.ts strandedFieldsFor): opened the
// first time any observer records a possibly-captured payment with no registration, and owned from then on by
// this pass alone — the sweep and the organizer recover route rewrite the case's VERDICT (status, paymentState,
// reason) but never the marker, so a stranded capture cannot fall out of this pass's view. Only a resolution (a
// registration exists) closes it elsewhere.
//
//   • due strands only: `strandedNextCheckAt <= now`, oldest first (single-field range + order: no composite
//     index). Each verdict re-schedules or closes the strand, so nothing is re-read every run and nothing starves;
//   • a strand is a POINTER, never proof. Before acting, the capture is re-verified at the gateway through the same
//     provider contract and the same predicate as the sweep (captured, INR, the intent's own amount); an
//     unverified payment is never settled or credited;
//   • no gateway call when the local record already answers: a PAID intent with a registration → resolved; an
//     existing hold record → held (Super Admin, Finance › Failed refunds); a missing intent → review;
//   • at most `limitN` gateway calls per run; the rest stay due and come first next run;
//   • settlement only through settleCapturedRegistration, exactly as the sweep calls it (the recovery token for a
//     terminal intent): one registration, one credit, or one atomic park — never a refund, a release or a
//     terminal-marking of its own;
//   • OWNER DECISION (P2-5) — a recovery blocked by the event / lifecycle gate goes to SUPER ADMIN REVIEW: the case
//     is classified `review` (gate_blocked:<reason>), alerted, shown in Finance and Operations health, and no longer
//     re-checked (no more gateway calls). No hold, registration, credit, refund or release is created for it;
//   • every case is isolated: a throw is recorded on the case (strandedLastError, strandedAttempts, re-scheduled)
//     and the run continues;
//   • every verdict is written to the case (strandedState / strandedReviewReason / lastCheckedAt): the audit trail.
export const STRANDED_RECHECK_MS = 6 * 60 * 60 * 1000
/** Re-checks (≈ 3 days at 6 h) after which an unresolvable strand goes to Super Admin review — never retried for ever. */
export const STRANDED_MAX_CHECKS = 12
/**
 * S-02b — a strand whose payment has a refund still pending at the gateway, past the cap: Super Admin review AND
 * re-checked daily (`strandedRefundWatch`). Once watched, a RETRYABLE result (gateway unreachable, authorized only,
 * a deferred settlement, a case that threw) re-schedules it daily instead of closing it; only a decided verdict
 * (resolved, held, not captured, review for a non-retryable reason) ends the watch.
 */
export const STRANDED_REFUND_WATCH_MS = 24 * 60 * 60 * 1000
const REFUND_PENDING_NOTE = `deferred:${REFUND_PENDING_AT_GATEWAY}`
const STRANDED_DUE_PAGE = 100
const STRANDED_ADOPT_PAGE = 500
const STRANDED_ADOPT_SCAN_CAP = 2_000

export interface StrandedCaptureResult {
  adopted:            number   // legacy actionable cases (written before the marker) given one
  scanned:            number   // due strands read
  inWindow:           number   // still inside the capture sweep's window: re-scheduled to its end
  alreadySettled:     number   // the intent is paid with a registration: resolved, no gateway call
  alreadyHeld:        number   // a hold record exists: held, no gateway call
  gatewayCalls:       number
  recovered:          number   // re-verified captured → registration created now
  held:               number   // re-verified captured → refused and parked (atomic) now
  gateBlocked:        number   // re-verified captured, recovery blocked by the gate → Super Admin review
  notCaptured:        number   // no capture now and none ever verified: closed
  needsReview:        number   // a verified capture the gateway no longer shows, or a missing intent: review
  retryLater:         number   // gateway unreachable / authorized only / settlement deferred: re-scheduled
  failures:           number   // a case threw: recorded on it and re-scheduled; the run continued
  deferredForNextRun: number   // due, but this run's gateway budget was spent (stay due)
  scanCapped:         boolean
  /** A verdict NOT applied: another process changed the case meanwhile (resolved, held, decided or re-scheduled it). */
  superseded:         number
  /** R-B — the cron's deadline stopped the run before every due strand was read (the rest: deferredForNextRun). */
  stoppedByDeadline?: boolean
}

/** The case verdict a strand's outcome writes — applied together with the strand, in the same transaction. */
type CaseVerdict = { paymentState: CasePaymentState; paymentId: string | null; status: CaseStatus; reason: string; registrationId?: string | null }

/** What one strand's check reports back to the run: the case verdict, and (S-02b) whether a refund is pending at the gateway. */
type StrandSink = { case?: CaseVerdict; refundPending?: boolean }

type StrandVerdict =
  | { close: Exclude<StrandedState, 'open'>; reviewReason?: string }
  | { retryAtMs: number; note: string }

export async function recoverStrandedCaptures(
  limitN = 25, nowMs = Date.now(),
  /** R-B — the cron's elapsed-time deadline (see recoverOneStrand); absent ⇒ the per-call timeout alone bounds a read. */
  opts: { deadlineAtMs?: number | null } = {},
): Promise<StrandedCaptureResult> {
  const out: StrandedCaptureResult = {
    adopted: 0, scanned: 0, inWindow: 0, alreadySettled: 0, alreadyHeld: 0, gatewayCalls: 0, recovered: 0, held: 0,
    gateBlocked: 0, notCaptured: 0, needsReview: 0, retryLater: 0, failures: 0, deferredForNextRun: 0, scanCapped: false, superseded: 0,
  }
  const cases = adminDb.collection(RECONCILIATION_CASES)

  // 0. Backward compatibility: an actionable case written before the marker existed is adopted. Paged by document id
  //    (equality + id order: no composite index), so already-adopted cases never hide later legacy ones; bounded.
  let adoptCursor: QueryDocumentSnapshot<DocumentData> | null = null
  for (let scanned = 0; scanned < STRANDED_ADOPT_SCAN_CAP;) {
    let q = cases.where('status', '==', 'actionable').orderBy(FieldPath.documentId()).limit(STRANDED_ADOPT_PAGE)
    if (adoptCursor) q = q.startAfter(adoptCursor)
    const page = await q.get()
    scanned += page.size
    for (const d of page.docs) {
      if (d.get('strandedAt')) continue
      await d.ref.set({ strandedAt: FieldValue.serverTimestamp(), strandedNextCheckAt: FieldValue.serverTimestamp(), strandedState: 'open',
        strandedEvidence: d.get('paymentState') === 'captured' ? 'captured' : 'unverified' }, { merge: true })
        .then(() => { out.adopted++ }, () => {})
    }
    if (page.size < STRANDED_ADOPT_PAGE) break
    adoptCursor = page.docs[page.docs.length - 1]
  }

  // 1. The due strands, oldest first.
  const snap = await cases.where('strandedNextCheckAt', '<=', Timestamp.fromMillis(nowMs))
    .orderBy('strandedNextCheckAt', 'asc').limit(STRANDED_DUE_PAGE + 1).get()
  out.scanCapped = snap.size > STRANDED_DUE_PAGE
  const due = snap.docs.slice(0, STRANDED_DUE_PAGE)
  out.scanned = due.length

  const at = (ms: number) => Timestamp.fromMillis(ms)
  /**
   * Applies a verdict — the strand AND the case verdict — in ONE transaction that re-reads the case and writes only if
   * it is still the SAME open strand this pass scanned (state 'open', strandedNextCheckAt unchanged, not resolved).
   * Otherwise another process decided it meanwhile (a webhook / sweep / recover-route resolution, a hold, another
   * run): nothing is written, so an older verdict can never overwrite a resolved or held case. False ⇒ superseded.
   */
  const applyGuarded = async (doc: QueryDocumentSnapshot<DocumentData>, fields: (cur: FirebaseFirestore.DocumentSnapshot) => Record<string, unknown>): Promise<boolean> => {
    const was = doc.get('strandedNextCheckAt') as Timestamp | undefined
    const applied = await adminDb.runTransaction(async tx => {
      const cur = await tx.get(doc.ref)
      const now = cur.get('strandedNextCheckAt') as Timestamp | undefined
      if (!cur.exists || cur.get('strandedState') !== 'open' || cur.get('status') === 'resolved' || !now || !was || !now.isEqual(was)) return false
      tx.set(doc.ref, fields(cur), { merge: true })
      return true
    })
    if (!applied) out.superseded++
    return applied
  }
  const caseFields = (cv: CaseVerdict, cur: FirebaseFirestore.DocumentSnapshot): Record<string, unknown> => ({
    paymentState: cv.paymentState, paymentId: cv.paymentId, status: cv.status, reason: cv.reason,
    ...(cv.registrationId !== undefined ? { registrationId: cv.registrationId } : {}),
    ...(cv.paymentState === 'captured' ? { strandedEvidence: 'captured' } : {}),
    lastCheckedAt: FieldValue.serverTimestamp(),
    resolvedAt: cv.status === 'resolved' ? (cur.get('status') === 'resolved' ? cur.get('resolvedAt') : FieldValue.serverTimestamp()) : null,
  })
  const apply = async (doc: QueryDocumentSnapshot<DocumentData>, v0: StrandVerdict, checks: number, sink: StrandSink) => {
    const cv0 = sink.case
    const watchEligible = !!sink.refundPending || doc.get('strandedRefundWatch') === true
    const exhausting = 'retryAtMs' in v0 && v0.note !== 'in_sweep_window' && checks + 1 >= STRANDED_MAX_CHECKS
    // S-02b — a payment with a refund still pending at the gateway (or already watched) is NOT closed at the cap by a
    // RETRYABLE result: its refund's outcome decides it (a failed refund must still settle it). It goes to Super Admin
    // review (alerted once, on entry) and stays watched daily whatever the retryable note — gateway unreachable,
    // authorized only, a deferred settlement; a failed refund also reopens it at once (preSettlementRefund).
    const watch = exhausting && 'retryAtMs' in v0 && watchEligible
    const cv: CaseVerdict | undefined = watch
      ? { ...(cv0 ?? { paymentState: 'captured', paymentId: null }), status: 'requires_review', reason: `late_recovery:${REFUND_PENDING_AT_GATEWAY}:review` }
      : cv0
    // a re-check that would exceed the cap goes to Super Admin review instead (with why) — never retried for ever
    const v: StrandVerdict = watch && 'retryAtMs' in v0
      ? { retryAtMs: nowMs + STRANDED_REFUND_WATCH_MS, note: v0.note }
      : exhausting && 'retryAtMs' in v0 ? { close: 'review', reviewReason: `retry_exhausted:${v0.note}` } : v0
    const strand = 'close' in v
      ? { strandedState: v.close, strandedNextCheckAt: FieldValue.delete(), strandedClosedAt: FieldValue.serverTimestamp(),
          ...('retryAtMs' in v0 ? { strandedChecks: FieldValue.increment(1) } : {}),   // the exhausting check is counted too
          ...(v.reviewReason ? { strandedReviewReason: v.reviewReason } : {}), strandedLastCheckedAt: FieldValue.serverTimestamp() }
      : { strandedState: 'open', strandedNextCheckAt: at(v.retryAtMs), strandedNote: v.note, strandedLastCheckedAt: FieldValue.serverTimestamp(),
          ...(v.note === 'in_sweep_window' ? {} : { strandedChecks: FieldValue.increment(1) }),
          ...(watch ? { strandedReviewReason: `retry_exhausted:${REFUND_PENDING_NOTE}`, strandedRefundWatch: true } : {}) }
    const applied = await applyGuarded(doc, cur => ({ ...(cv ? caseFields(cv, cur) : {}), ...strand }))
    if (applied && watch && doc.get('strandedRefundWatch') !== true) {             // alerted once, when the watch starts
      out.needsReview++
      captureFinancialError('stranded_capture_refund_pending_review', { scope: 'strandedCaptures.review', caseId: doc.id, reason: `retry_exhausted:${REFUND_PENDING_NOTE}` })
    }
    if (applied && 'close' in v && v.close === 'review' && v.reviewReason?.startsWith('retry_exhausted:')) {
      out.needsReview++
      captureFinancialError('stranded_capture_retry_exhausted', { scope: 'strandedCaptures.review', caseId: doc.id, reason: v.reviewReason })
    }
  }

  for (const [idx, doc] of due.entries()) {
    // R-B — past the cron's deadline no further strand is started: they stay due (nothing written for them)
    if (opts.deadlineAtMs != null && Date.now() >= opts.deadlineAtMs) {
      out.deferredForNextRun += due.length - idx
      out.stoppedByDeadline = true
      break
    }
    try {
      const c = doc.data() as { orderId?: unknown; strandedEvidence?: unknown }
      const sink: StrandSink = {}
      const v = await recoverOneStrand(doc, c, nowMs, limitN, out, sink, opts.deadlineAtMs ?? null)
      if (v) await apply(doc, v, checksOf(doc), sink)
    } catch (err) {
      out.failures++
      captureFinancialError(err, { scope: 'strandedCaptures.case_failed', detail: 'recorded on the case and re-scheduled; the run continued', caseId: doc.id })
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500)
      const exhausted = checksOf(doc) + 1 >= STRANDED_MAX_CHECKS
      // S-02b — a watched strand (or one whose last verdict was a pending-refund deferral) is re-checked daily: one
      // transient throw never ends the watch
      const watched = doc.get('strandedRefundWatch') === true || doc.get('strandedNote') === REFUND_PENDING_NOTE
      await applyGuarded(doc, () => ({
        strandedAttempts: FieldValue.increment(1), strandedChecks: FieldValue.increment(1), strandedLastError: message, strandedLastCheckedAt: FieldValue.serverTimestamp(),
        ...(exhausted && watched
          ? { strandedNextCheckAt: at(nowMs + STRANDED_REFUND_WATCH_MS), strandedRefundWatch: true, strandedReviewReason: `retry_exhausted:${REFUND_PENDING_NOTE}`, status: 'requires_review' }
          : exhausted
          ? { strandedState: 'review', strandedReviewReason: 'retry_exhausted:case_failed', strandedNextCheckAt: FieldValue.delete(), strandedClosedAt: FieldValue.serverTimestamp() }
          : { strandedNextCheckAt: at(nowMs + STRANDED_RECHECK_MS) }),
      })).catch(() => false)
    }
  }
  return out
}

const checksOf = (doc: QueryDocumentSnapshot<DocumentData>) => {
  const n = doc.get('strandedChecks')
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

/** One due strand → its verdict (null ⇒ leave it due: the gateway budget is spent). Throws are isolated by the caller. */
async function recoverOneStrand(
  doc: QueryDocumentSnapshot<DocumentData>,
  c: { orderId?: unknown; strandedEvidence?: unknown },
  nowMs: number, limitN: number, out: StrandedCaptureResult,
  /** Receives the case verdict, which the caller applies with the strand in one guarded transaction (never written here). */
  sink: StrandSink,
  /** R-B — the cron's deadline: no gateway call starts after it; each read's timeout stops at it. */
  deadlineAtMs: number | null = null,
): Promise<StrandVerdict | null> {
  const orderId = typeof c.orderId === 'string' && c.orderId ? c.orderId : doc.id
  const intentSnap = await adminDb.collection('paymentIntents').doc(orderId).get()
  if (!intentSnap.exists) {                                                 // never act without the server-side intent
    out.needsReview++
    captureFinancialError('stranded_capture_intent_missing', { scope: 'strandedCaptures.review', orderId })
    return { close: 'review', reviewReason: 'intent_missing' }
  }
  const intent = intentFromSnapshot(intentSnap as QueryDocumentSnapshot<DocumentData>)
  // S-02b — a refund still pending at the gateway keeps this strand watched past the cap (apply)
  sink.refundPending = pendingPreSettlementRefunds(intentSnap.data() ?? {}).length > 0
  const createdMs = (intent.createdAt as { toMillis?: () => number } | null)?.toMillis?.() ?? 0
  if (createdMs >= nowMs - CAPTURE_SWEEP_LOOKBACK_MS) {                       // the sweep owns it until its window ends
    out.inWindow++
    return { retryAtMs: createdMs + CAPTURE_SWEEP_LOOKBACK_MS, note: 'in_sweep_window' }
  }
  if (intent.status === 'paid' && intent.registrationId) {
    out.alreadySettled++
    sink.case = ({ paymentState: 'captured', paymentId: intent.paymentId ?? null, status: 'resolved', reason: 'recovered', registrationId: intent.registrationId })
    return { close: 'resolved' }
  }
  const holdSnaps = await adminDb.getAll(
    adminDb.collection('failedRefunds').doc(`settlement_hold_${intent.orderId}`),
    adminDb.collection('failedRefunds').doc(`duplicate_hold_${intent.orderId}`),
  )
  const hold = holdSnaps.find(s => s.exists)
  if (hold) {                                                               // a Super Admin decides it — never settled from here
    out.alreadyHeld++
    sink.case = ({ paymentState: 'captured', paymentId: (hold.get('paymentId') as string | undefined) ?? null, status: 'requires_review', reason: `held:${hold.id.startsWith('duplicate') ? 'duplicate_hold' : 'settlement_hold'}` })
    return { close: 'held' }
  }
  if (out.gatewayCalls >= limitN) { out.deferredForNextRun++; return null }
  // R-B — past the cron's deadline nothing is read: the strand stays due (no verdict ⇒ nothing written), next run.
  if (deadlineAtMs != null && Date.now() >= deadlineAtMs) { out.deferredForNextRun++; out.stoppedByDeadline = true; return null }

  // Re-verify at the gateway: the sweep's provider contract and predicate, unchanged.
  out.gatewayCalls++
  let payment: { id?: string; status?: string } | undefined
  let refundedPaymentId: string | undefined
  try {
    // R-B — time-bounded: a timeout lands in the catch below (inconclusive: nothing settled; re-checked later).
    const payments = await withTimeout(resolvePaymentProvider(intent.provider).fetchOrderPayments(intent.orderId),
      readTimeoutMs(CAPTURE_GATEWAY_TIMEOUT_MS, deadlineAtMs), 'strandedCaptures.fetchOrderPayments')
    const hit = payments.find(p =>
      (p.status === 'captured' || p.status === 'authorized') &&
      p.currency === 'INR' && p.amountPaise === intent.amount)
    payment = hit ? { id: hit.providerPaymentId, status: hit.status } : undefined
    // S-02b — no live capture, but a payment of the intent's own amount the gateway reports REFUNDED (a full refund)
    // AND reports captured (its own flag); `refunded` alone is not proof of capture (see the capture sweep).
    refundedPaymentId = hit ? undefined : payments.find(p => p.currency === 'INR' && p.amountPaise === intent.amount && p.status === 'refunded' && p.captured === true)?.providerPaymentId
  } catch (err) {
    captureFinancialError(err, { scope: 'strandedCaptures.fetch_payments_failed', detail: 'inconclusive: nothing settled; re-checked later', orderId: intent.orderId })
    out.retryLater++
    // the verdict says only what is KNOWN: a strand whose capture was never verified stays 'unverified'
    sink.case = ({ paymentState: c.strandedEvidence === 'captured' ? 'captured' : 'unverified', paymentId: null, status: 'actionable', reason: 'late_recovery:razorpay_unreachable' })
    return { retryAtMs: nowMs + STRANDED_RECHECK_MS, note: 'gateway_unreachable' }
  }
  // S-02b — captured (the gateway's own flag), then fully refunded, never settled: parked for Super Admin review (never settled, credited or
  // refunded), or deferred while a refund on the intent is still pending at the gateway.
  if (!payment?.id && refundedPaymentId) {
    const outcome = await parkRefundedAtGateway({ orderId: intent.orderId, paymentId: refundedPaymentId, intent, source: 'sweep' })
    if (outcome.kind === 'held') {
      out.held++
      sink.case = ({ paymentState: 'captured', paymentId: refundedPaymentId, status: 'requires_review', reason: `late_recovery:held:${outcome.reason}` })
      return { close: 'held' }
    }
    if (outcome.kind === 'already_settled') {
      out.alreadySettled++
      sink.case = ({ paymentState: 'captured', paymentId: refundedPaymentId, status: 'resolved', reason: 'recovered', registrationId: outcome.registrationId })
      return { close: 'resolved' }
    }
    out.retryLater++
    const reason = 'reason' in outcome ? outcome.reason : 'unknown'
    sink.case = ({ paymentState: 'captured', paymentId: refundedPaymentId, status: 'actionable', reason: `late_recovery:deferred:${reason}` })
    return { retryAtMs: nowMs + STRANDED_RECHECK_MS, note: `deferred:${reason}` }
  }
  if (!payment?.id) {
    if (c.strandedEvidence === 'captured') {
      // an observer verified a capture that the gateway no longer shows: a person reconciles it
      out.needsReview++
      captureFinancialError('stranded_capture_not_found_at_gateway', { scope: 'strandedCaptures.review', orderId: intent.orderId })
      sink.case = ({ paymentState: 'not_captured', paymentId: null, status: 'requires_review', reason: 'late_recovery:no_matching_payment' })
      return { close: 'review', reviewReason: 'no_matching_payment' }
    }
    out.notCaptured++
    sink.case = ({ paymentState: 'not_captured', paymentId: null, status: 'requires_review', reason: 'no_matching_payment' })
    return { close: 'not_captured' }
  }
  if (payment.status === 'authorized') {                                    // not money yet: never settled
    out.retryLater++
    return { retryAtMs: nowMs + STRANDED_RECHECK_MS, note: 'authorized_not_captured' }
  }

  const isTerminalRecovery = intent.status === 'registration_failed'
  const outcome = await settleCapturedRegistration({
    orderId: intent.orderId, paymentId: payment.id, intent, source: 'sweep',
    ...(isTerminalRecovery ? { recovery: { verifiedCapturedPaymentId: payment.id } } : {}),
  })
  if (outcome.kind === 'settled' || outcome.kind === 'already_settled') {
    if (outcome.kind === 'settled') {
      out.recovered++
      captureFinancialError('stranded_capture_recovered', {
        scope: 'strandedCaptures.recovered', detail: 'captured payment found after the capture sweep window and settled',
        orderId: intent.orderId, paymentId: payment.id, registrationId: outcome.registrationId,
      })
    } else {
      out.alreadySettled++
    }
    sink.case = ({ paymentState: 'captured', paymentId: payment.id, status: 'resolved', reason: 'recovered', registrationId: outcome.registrationId })
    return { close: 'resolved' }
  }
  if (outcome.kind === 'held') {
    out.held++
    sink.case = ({ paymentState: 'captured', paymentId: payment.id, status: 'requires_review', reason: `late_recovery:held:${outcome.reason}` })
    return { close: 'held' }
  }
  if (outcome.reason.startsWith('recovery_blocked:')) {
    // OWNER DECISION (P2-5): Super Admin review — no hold, no registration, no credit, no refund; no more gateway calls.
    out.gateBlocked++
    const gateReason = outcome.reason.slice('recovery_blocked:'.length)
    sink.case = ({ paymentState: 'captured', paymentId: payment.id, status: 'requires_review', reason: `gate_blocked:${gateReason}` })
    captureFinancialError('stranded_capture_gate_blocked', {
      scope: 'strandedCaptures.gate_blocked', detail: 'captured payment whose recovery the event/lifecycle gate blocks — Super Admin review',
      orderId: intent.orderId, paymentId: payment.id, amountPaise: intent.amount, eventSlug: intent.eventSlug, organizerUid: intent.organizerUid, gateReason,
    })
    return { close: 'review', reviewReason: `gate_blocked:${gateReason}` }
  }
  if (outcome.reason === 'intent_paid_without_registration') {
    // a data inconsistency (paid, no registration): waiting cannot fix it — a person reconciles it
    out.needsReview++
    sink.case = ({ paymentState: 'captured', paymentId: payment.id, status: 'requires_review', reason: 'late_recovery:intent_paid_without_registration' })
    captureFinancialError('stranded_capture_paid_without_registration', { scope: 'strandedCaptures.review', orderId: intent.orderId })
    return { close: 'review', reviewReason: 'intent_paid_without_registration' }
  }
  out.retryLater++
  sink.case = ({ paymentState: 'captured', paymentId: payment.id, status: 'actionable', reason: `late_recovery:deferred:${outcome.reason}` })
  return { retryAtMs: nowMs + STRANDED_RECHECK_MS, note: `deferred:${outcome.reason}` }
}

// ─── F-01 follow-up · a deferred credit REFUSED because its registration was deleted with its event ────────────
//
// recordPlatformTransactionAndCredit refuses (EventDeletionCreditRefusedError, nothing written) a credit whose
// registration its event's deletion removed. Such a record can never be applied, so it is never left `pending`
// (where it was retried for ever, re-queued by the uncredited sweep, counted by the deletion guard and could starve
// the drain). It gets ONE terminal state, decided on the retained refund evidence — nothing is discarded (the
// ledger + credit payload stay on the record) and no amount is ever marked paid, credited or released:
//   • resolved (resolution 'refunded_registration_deleted') — the payment is CONCLUSIVELY refunded in full at the
//     gateway: the intent's full-refund marker names a live refund record of this payment and the gateway refund
//     total equals the charge, with no manual refund involved. Nothing was owed to the organizer;
//   • needs_review (reviewReason 'credit_refused_registration_deleted') — anything else. Alerted (Super Admin feed)
//     and counted in Operations health; not counted by the deletion guard (which reads only 'pending').
const REFUSED_CREDIT_REVIEW = 'credit_refused_registration_deleted'

export interface RefusedCreditEvidence {
  /** The payment intent's charge. */
  chargedPaise:   number | null
  /** The intent names the ledger row's payment. */
  paymentMatches: boolean
  manualRefunds:  boolean
  /** The intent's full-refund marker (the refund that brought the gateway total to the charge). */
  fullBy:         string | null
  /** EVERY gateway refund the intent counts for this payment, with its own registration-refund record. */
  refunds: Array<{
    id: string; countedPaise: number | null
    record: { status: string | null; paymentMatches: boolean; registrationMatches: boolean; amountPaise: number | null } | null
  }>
  /** The refund set is complete (the intent's map was read in full). */
  complete:       boolean
}

/**
 * The ONE successful terminal status of a registration refund (lib/refunds/types.ts RegistrationRefundStatus):
 * 'processed' — the registration was updated, the ledger reversed and the wallet debited. 'recorded' and 'linked'
 * (side effects still pending), 'unlinked' (not attributed), 'failed', a missing record and anything unknown are NOT
 * conclusive.
 */
export const REFUND_RECORD_SUCCESS = 'processed'

/**
 * PURE — is the payment conclusively refunded in full at the gateway? Every refund the intent counts must be a
 * PROCESSED record of THIS payment and THIS registration for exactly the counted amount; the full-refund marker
 * must be one of them; the counted total must equal the charge; no manual refund may be involved.
 */
export function refusedCreditRefundedInFull(e: RefusedCreditEvidence): boolean {
  if (e.chargedPaise === null || e.chargedPaise <= 0 || !e.paymentMatches || e.manualRefunds || !e.complete) return false
  if (!e.fullBy || e.refunds.length === 0 || !e.refunds.some(r => r.id === e.fullBy)) return false
  let total = 0
  for (const r of e.refunds) {
    if (r.countedPaise === null || r.countedPaise <= 0 || !r.record) return false
    if (r.record.status !== REFUND_RECORD_SUCCESS || !r.record.paymentMatches || !r.record.registrationMatches) return false
    if (r.record.amountPaise !== r.countedPaise) return false
    total += r.countedPaise
  }
  return total === e.chargedPaise
}

const REFUSED_EVIDENCE_REFUND_CAP = 50

async function refusedCreditEvidence(ledger: PlatformTransactionData): Promise<RefusedCreditEvidence> {
  const orderId = typeof ledger.gatewayOrderId === 'string' && ledger.gatewayOrderId ? ledger.gatewayOrderId : null
  const paymentId = typeof ledger.gatewayPaymentId === 'string' && ledger.gatewayPaymentId ? ledger.gatewayPaymentId : null
  const registrationId = typeof ledger.sourceId === 'string' && ledger.sourceId ? ledger.sourceId : null
  const intent = orderId ? (await adminDb.collection('paymentIntents').doc(orderId).get()).data() : undefined
  const charged = typeof intent?.amount === 'number' && Number.isInteger(intent.amount) && intent.amount > 0 ? intent.amount : null
  const map = intent?.gatewayRefundsPaise && typeof intent.gatewayRefundsPaise === 'object' && !Array.isArray(intent.gatewayRefundsPaise)
    ? Object.entries(intent.gatewayRefundsPaise as Record<string, unknown>) : []
  const counted = map.slice(0, REFUSED_EVIDENCE_REFUND_CAP)
  const snaps = counted.length ? await adminDb.getAll(...counted.map(([id]) => adminDb.collection('registrationRefunds').doc(id))) : []
  const posInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null)
  const refunds = counted.map(([id, amount], i) => {
    const rec = snaps[i]
    return {
      id, countedPaise: posInt(amount),
      record: rec?.exists ? {
        status: typeof rec.get('status') === 'string' ? rec.get('status') as string : null,
        paymentMatches: !!paymentId && rec.get('gatewayPaymentId') === paymentId,
        registrationMatches: !!registrationId && rec.get('registrationId') === registrationId,
        amountPaise: posInt(rec.get('amountPaise')),
      } : null,
    }
  })
  const manual = !!intent?.manualRefundsPaise && typeof intent.manualRefundsPaise === 'object' && Object.keys(intent.manualRefundsPaise).length > 0
  return {
    chargedPaise: charged, paymentMatches: !!paymentId && intent?.paymentId === paymentId, manualRefunds: manual,
    fullBy: typeof intent?.gatewayRefundFullBy === 'string' && intent.gatewayRefundFullBy ? intent.gatewayRefundFullBy : null,
    refunds, complete: map.length <= REFUSED_EVIDENCE_REFUND_CAP,
  }
}

/** Gives a refused credit's reconciliation record its terminal state (see above). Idempotent; never throws past the caller's catch. */
export async function settleRefusedCredit(ref: FirebaseFirestore.DocumentReference, ledger: PlatformTransactionData, error: string): Promise<'resolved' | 'needs_review'> {
  const evidence = await refusedCreditEvidence(ledger)
  if (refusedCreditRefundedInFull(evidence)) {
    await ref.set({
      status: 'resolved', resolution: 'refunded_registration_deleted', refusalEvidence: evidence,
      lastError: error.slice(0, 500), resolvedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    return 'resolved'
  }
  let alertId: string | null = null
  await adminDb.runTransaction(async tx => {
    alertId = null
    const snap = await tx.get(ref)
    if (snap.get('status') === 'needs_review' && snap.get('reviewReason') === REFUSED_CREDIT_REVIEW) return
    tx.set(ref, {
      status: 'needs_review', reviewReason: REFUSED_CREDIT_REVIEW, refusalEvidence: evidence,
      lastError: error.slice(0, 500), escalatedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    const m = refundAttentionAlert({
      attention: 'queue_escalated', key: `${COLLECTION}-${ref.id}-refused`, registrationId: ref.id,
      eventSlug: typeof ledger.entityId === 'string' ? ledger.entityId : null, amountPaise: evidence.chargedPaise,
      reason: 'a deferred credit was refused because its registration was deleted with its event, and the payment is not conclusively refunded — reconcile it', when: istNow(),
    })
    alertId = m.id
    stageOutboxMessage(tx, m)
  })
  captureFinancialError(new Error('refused credit needs review: registration deleted with its event'), { scope: 'registrationReconciliation.refused_credit_review', registrationId: ref.id })
  if (alertId) scheduleOutboxDelivery(alertId)
  return 'needs_review'
}
