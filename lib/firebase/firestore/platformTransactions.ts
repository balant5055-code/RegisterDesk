// Shadow ledger for every completed payment on the platform.
// Document ID pattern: ptx_${sourceId} — deterministic for idempotent writes.

import { FieldValue }  from 'firebase-admin/firestore'
import { adminDb }     from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { computeReversalDebit, walletBucketForRelease, buildRevenueCreditUpdate } from '@/lib/firebase/firestore/revenueWallets'
import { readOpenPayoutRequests, planPayoutRefit, stagePayoutReviews } from '@/lib/settlements/payoutReview'
import { writeClawbackOnShortfall, logClawbackEvent } from '@/lib/clawbacks/clawbackService'
import { partialReversedNet } from '@/lib/finance/ledgerReversal'
import {
  resolveWalletSettlementPure,
  recordWalletSettlementMetric,
  recordWalletCreditMetric,
  type WalletSettlementSource,
} from '@/lib/platform/pricing'
import type {
  PlatformTransactionDocument,
  PlatformTransactionStatus,
  OrganizerRevenueWallet,
} from '@/lib/fees/types'
import { decideRegistrationCredit } from '@/lib/payments/registrationCreditGuard'
import { registrationAwaitsApproval, integrityHoldAtCredit, type ApprovalHold, type IntegrityHold } from '@/lib/settlements/approvalHold'
import { deletionGateRef, creditRefusedByDeletionGate, EventDeletionCreditRefusedError } from '@/lib/events/eventDeletionGate'
import { cancellationHoldAtCredit, liabilityRef, stageLiabilityForHeldCredit } from '@/lib/registrations/cancellationLiability'

function txnsCol() {
  return adminDb.collection('platformTransactions')
}

// Ledger payload minus the fields the writer always controls (lifecycle +
// timestamps). All primitive — safe to persist verbatim in a reconciliation
// record and replay later.
export type PlatformTransactionData = Omit<
  PlatformTransactionDocument,
  'status' | 'releaseStatus' | 'releasedAt' | 'gatewayFeeActualPaise' | 'settlementId' | 'paidAt' | 'createdAt' | 'updatedAt'
>

/** F-02 — refund records read per registration credit; more than this is held, never guessed. */
const REFUND_EVIDENCE_CAP = 50

export interface RevenueCreditInput {
  organizerUid:       string
  grossAmountPaise:   number
  feesTotalPaise:     number   // platformFeeTotal + gatewayFeeEstimate
  netSettlementPaise: number
}

/**
 * Atomically writes the platform-transaction ledger entry AND credits the
 * organizer revenue wallet in ONE Firestore transaction. Idempotent on the
 * ledger doc id (`ptx_${sourceId}`): if it already exists, NEITHER write repeats
 * — so the browser-verify path, the webhook recovery path, and the
 * reconciliation retry can run in any order/overlap and the wallet is credited
 * EXACTLY ONCE. Replaces the previous non-atomic
 * `Promise.all(createPlatformTransaction, creditRevenueWallet)`, which could
 * credit without a ledger row (or vice-versa) on partial failure.
 *
 * Returns `{ created }` — false when the entry already existed (already credited).
 *
 * F-02 — for a REGISTRATION, the refund evidence (the registration, its payment intent and its
 * registrationRefunds records) is read INSIDE this transaction (decideRegistrationCredit): a refund
 * already accounted is never credited (`skipped`), and any other refund evidence credits the row HELD
 * for the existing refund review (`held`). Every refund path writes the registration and/or the intent,
 * so a refund and this credit serialize. Donations are unchanged.
 *
 * F-01 — the same in-transaction registration read decides the APPROVAL hold: a registration still
 * awaiting approval ('pending') is credited to pending as usual but its row is written 'held' +
 * `approvalHold` (lib/settlements/approvalHold.ts). approveRegistration writes the registration and
 * reads this row, so a credit and an approval serialize: a credit after the approval sees 'confirmed'.
 * When the registration is MISSING, the intent read here (F-02) decides: only approvalMode 'auto' keeps the
 * row ordinary; anything else writes it 'held' + `integrityHold` (never overwriting the other holds).
 *
 * Event deletion — the same transaction reads `eventDeletionGates/{entityId}`. When its event's deletion has
 * started (or completed) and the registration is gone, NOTHING is written and EventDeletionCreditRefusedError is
 * thrown; every caller records it as a pending registrationFinancialReconciliation (lib/events/eventDeletionGate.ts).
 */
export async function recordPlatformTransactionAndCredit(
  data:   PlatformTransactionData,
  credit: RevenueCreditInput,
): Promise<{ created: boolean; skipped?: 'registration_refunded'; held?: boolean; approvalHeld?: boolean; integrityHeld?: boolean; cancellationHeld?: boolean }> {
  const txRef     = txnsCol().doc(data.id)
  const walletRef = adminDb.collection('organizerRevenueWallets').doc(credit.organizerUid)
  const isRegistration = data.sourceType === 'registration' && !!data.sourceId

  const result = await adminDb.runTransaction(async tx => {
    const existing = await tx.get(txRef)
    if (existing.exists) return { created: false }

    // F-02 — the registration's refund evidence, read before any write: the registration, its payment
    // intent and its refund records (one more than the cap, so an overflowing set is detected and held).
    let hold: { reason: string; refundIds: string[] } | null = null
    // F-01 — a registration still awaiting organizer approval is credited to pending but written
    // approval-held: never released until approveRegistration removes the hold (same rule on every
    // credit path — settlement, the reconciliation drain and the uncredited sweep all come through here).
    let awaitingApproval = false
    let integrity: ReturnType<typeof integrityHoldAtCredit> = null
    // F-07 — a paid registration that is cancelled, carries an open cancellation liability, or whose event is cancelled
    // is credited HELD (cancellationHold), never as releasable money; its liability records the ledger row.
    let cancelHold: ReturnType<typeof cancellationHoldAtCredit> = { hold: false }
    let liabilityStage: Parameters<typeof stageLiabilityForHeldCredit>[1] | null = null
    if (isRegistration) {
      const orderId = typeof data.gatewayOrderId === 'string' && data.gatewayOrderId ? data.gatewayOrderId : null
      const gateRef = deletionGateRef(data.entityId)
      // S-02 — also the refund records of the ledger row's PAYMENT: a refund processed before settlement is recorded
      // unlinked (registrationId null), so the registrationId query alone never sees it. Same cap; merged by id below.
      const ledgerPaymentId = typeof data.gatewayPaymentId === 'string' && data.gatewayPaymentId ? data.gatewayPaymentId : null
      const [regSnap, intentSnap, refundSnap, gateSnap, paymentRefundSnap, liabilitySnap, eventSnap] = await Promise.all([
        tx.get(adminDb.collection('registrations').doc(data.sourceId)),
        orderId ? tx.get(adminDb.collection('paymentIntents').doc(orderId)) : Promise.resolve(null),
        tx.get(adminDb.collection('registrationRefunds').where('registrationId', '==', data.sourceId).limit(REFUND_EVIDENCE_CAP + 1)),
        gateRef ? tx.get(gateRef) : Promise.resolve(null),
        ledgerPaymentId ? tx.get(adminDb.collection('registrationRefunds').where('gatewayPaymentId', '==', ledgerPaymentId).limit(REFUND_EVIDENCE_CAP + 1)) : Promise.resolve(null),
        tx.get(liabilityRef(data.sourceId)),
        typeof data.entityId === 'string' && data.entityId ? tx.get(adminDb.collection('events').doc(data.entityId)) : Promise.resolve(null),
      ])
      const refundDocs = [...refundSnap.docs]
      for (const d of paymentRefundSnap?.docs ?? []) if (!refundDocs.some(x => x.id === d.id)) refundDocs.push(d)
      const decision = decideRegistrationCredit({
        paymentId: typeof data.gatewayPaymentId === 'string' ? data.gatewayPaymentId : null,
        registration: regSnap.exists ? {
          exists: true, paymentStatus: regSnap.get('paymentStatus'), refundId: regSnap.get('refundId'),
          refundAmount: regSnap.get('refundAmount'), refundMethod: regSnap.get('refundMethod'), manualRefunds: regSnap.get('manualRefunds'),
        } : { exists: false },
        intent: intentSnap?.exists ? { exists: true, ...(intentSnap.data() as Record<string, unknown>) } : null,
        refundRecords: refundDocs.slice(0, REFUND_EVIDENCE_CAP).map(d => ({
          id: d.id, status: d.get('status'), amountPaise: d.get('amountPaise'), gatewayPaymentId: d.get('gatewayPaymentId'),
        })),
        refundRecordsComplete: refundSnap.size <= REFUND_EVIDENCE_CAP && (paymentRefundSnap?.size ?? 0) <= REFUND_EVIDENCE_CAP && refundDocs.length <= REFUND_EVIDENCE_CAP,
      })
      if (decision.action === 'skip') return { created: false, skipped: decision.reason }
      // F-01 follow-up — the event-deletion gate (lib/events/eventDeletionGate.ts): a registration its event's
      // deletion removed is never credited (nothing is written; the caller records a pending reconciliation).
      // A registration that still exists is credited as usual: the deletion's verified page reads this
      // registration and this ledger row, so the two serialize on those documents.
      if (creditRefusedByDeletionGate(gateSnap?.data(), regSnap.exists)) {
        throw new EventDeletionCreditRefusedError(String(data.entityId), data.sourceId)
      }
      if (decision.action === 'hold') hold = { reason: decision.reason, refundIds: decision.refundIds }
      awaitingApproval = registrationAwaitsApproval({ exists: regSnap.exists, status: regSnap.get('status') })
      // F-01 follow-up — the registration is MISSING (e.g. a deferred credit replayed after its event was deleted):
      // the approval state is unknown, so only the intent's 'auto' snapshot keeps the row ordinary (approvalHold.ts).
      integrity = integrityHoldAtCredit({
        docId: data.id, row: data as unknown as Record<string, unknown>, registrationExists: regSnap.exists,
        intent: intentSnap ? { exists: intentSnap.exists, data: intentSnap.data() } : null,
      })
      cancelHold = cancellationHoldAtCredit({
        registration: regSnap.exists ? regSnap.data() as Record<string, unknown> : null,
        liability: liabilitySnap.exists ? liabilitySnap.data() as Record<string, unknown> : null,
        event: eventSnap?.exists ? eventSnap.data() as Record<string, unknown> : null,
      })
      if (cancelHold.hold) {
        liabilityStage = {
          registrationId: data.sourceId, liabilitySnap, reg: regSnap.data() as Record<string, unknown>,
          intent: intentSnap?.exists ? intentSnap.data() as Record<string, unknown> : null,
          ledger: data as unknown as Record<string, unknown>, source: cancelHold.source, why: cancelHold.why,
        }
      }
    }

    tx.set(txRef, {
      ...data,
      status:        'completed' as PlatformTransactionStatus,
      releaseStatus: hold || awaitingApproval || integrity ? 'held' : 'pending',
      ...(hold ? { releaseHold: { reason: 'refund_review', refundIds: hold.refundIds, heldAt: FieldValue.serverTimestamp(), creditHoldReason: hold.reason } } : {}),
      ...(awaitingApproval ? { approvalHold: { registrationId: data.sourceId, heldAt: FieldValue.serverTimestamp() } satisfies ApprovalHold } : {}),
      ...(integrity ? { integrityHold: { ...integrity, detectedAt: FieldValue.serverTimestamp(), detectedBy: 'credit' } satisfies IntegrityHold } : {}),
      // F-07 — a cancellation hold (overrides the release state above: the row is never written releasable)
      ...(cancelHold.hold ? { releaseStatus: 'held', cancellationHold: { liabilityId: data.sourceId, source: cancelHold.source, reason: null, why: cancelHold.why, heldAt: FieldValue.serverTimestamp() } } : {}),
      paidAt:        FieldValue.serverTimestamp(),
      createdAt:     FieldValue.serverTimestamp(),
      updatedAt:     FieldValue.serverTimestamp(),
    })
    tx.set(
      walletRef,
      buildRevenueCreditUpdate(credit.organizerUid, credit.grossAmountPaise, credit.feesTotalPaise, credit.netSettlementPaise) as unknown as OrganizerRevenueWallet,
      { merge: true },
    )
    if (liabilityStage) stageLiabilityForHeldCredit(tx, liabilityStage)
    return {
      created: true,
      ...(hold ? { held: true } : {}),
      ...(awaitingApproval ? { approvalHeld: true } : {}),
      ...(integrity ? { integrityHeld: true } : {}),
      ...(cancelHold.hold ? { cancellationHeld: true } : {}),
    }
  })

  // Phase 3 (Option C) — clawback debt is NOT recovered here any more: recovering from pendingPaise at
  // credit time left this transaction fully releasable while its pending backing had been spent (its
  // release then failed INSUFFICIENT). Debt is recovered when the transaction is RELEASED, inside the
  // release transaction (lib/settlements/releaseFunds.ts).
  if (result.created) {
    // RD-PRICING-02D: wallet-credit diagnostics. The credited value is already
    // resolved snapshot-first at order time (02C · data.pricingSource); this only
    // records which source fed the wallet. Metrics only — no value change.
    recordWalletCreditMetric(data)
  }
  return result
}

// Idempotent — uses a Firestore transaction to no-op if the document already
// exists. Handles browser verify + webhook race without double-writing.
export async function createPlatformTransaction(
  doc: PlatformTransactionDocument,
): Promise<void> {
  const ref = txnsCol().doc(doc.id)
  await adminDb.runTransaction(async txn => {
    const existing = await txn.get(ref)
    if (existing.exists) return
    txn.set(ref, {
      ...doc,
      releaseStatus: 'pending',   // always starts pending; released by release-funds route
      createdAt:     FieldValue.serverTimestamp(),
      updatedAt:     FieldValue.serverTimestamp(),
    })
  })
}

export async function getPlatformTransaction(
  txId: string,
): Promise<PlatformTransactionDocument | null> {
  const snap = await txnsCol().doc(txId).get()
  if (!snap.exists) return null
  return snap.data() as PlatformTransactionDocument
}

export interface ReverseAndDebitResult {
  found:     boolean   // the platform transaction (ledger entry) existed
  reversed:  boolean   // THIS call flipped the status and applied the wallet debit
  debited:   number    // paise debited from the organizer's revenue wallet (0 if not reversed)
  insolvent: boolean   // wallet could not fully cover the debit (flag for reconciliation)
}

/** P2.3 · WS4-B — what an execution fence may do inside the reversal transaction: READ only (no write method exists). */
export type ReversalFenceReader = Pick<FirebaseFirestore.Transaction, 'get' | 'getAll'>
/**
 * P2.3 · WS4-B — an optional EXECUTION FENCE, run INSIDE the reversal transaction right after the ledger row is read and
 * before any other read or any write. It reads whatever it needs through `reader` and THROWS to abort the whole transaction
 * (nothing is written). It must have no side effects: a transaction retry runs it again. Only the Super Admin dispute-loss
 * resume supplies one; every other caller passes nothing and this function behaves exactly as before.
 */
export type ReversalFence = (reader: ReversalFenceReader) => Promise<void>
export interface ReverseAndDebitOptions { fence?: ReversalFence }

/**
 * Atomically reverses a platform-transaction ledger entry AND debits the
 * organizer's revenue wallet in a SINGLE Firestore transaction.
 *
 * Idempotency / double-debit protection: the status check and flip happen inside
 * the transaction, so concurrent or duplicate refund signals are serialized on
 * the ledger document. Exactly one call observes a non-terminal status, flips it
 * to `refunded`/`disputed`, and performs the debit (`reversed: true`); every
 * other call observes the terminal status and no-ops (`reversed: false`, no
 * debit). The status flip and the wallet debit can never be split across
 * processes — they commit together or not at all.
 *
 * Insolvency is handled by clamping (debit what's available) and flagging
 * `insolvent`, NOT by throwing: the refund has already happened at the gateway,
 * so the ledger MUST reflect it; rolling back would either lose the reversal or
 * loop on retries. An insolvent reversal is logged for manual reconciliation.
 *
 * Returns `{ found: false }` when the ledger entry doesn't exist (e.g. a refund
 * for a payment that predates the ledger) — safe no-op.
 */
export async function reversePlatformTransactionAndDebit(
  txId:      string,
  newStatus: Extract<PlatformTransactionStatus, 'refunded' | 'disputed'> = 'refunded',
  opts?:     ReverseAndDebitOptions,
): Promise<ReverseAndDebitResult> {
  const txRef = txnsCol().doc(txId)

  // M1 — payout requests this reversal sent to review (in the transaction; reported after commit).
  let reviewed: string[] = []
  // Clawback recorded atomically inside the txn; audited after commit.
  let clawbackInfo: { clawbackId: string; outstandingPaise: number } | null = null
  // RD-PRICING-02D: which source produced the reversal settlement (metric, post-commit).
  let settlementSource: WalletSettlementSource = 'fallback'

  const result = await adminDb.runTransaction<ReverseAndDebitResult>(async tx => {
    reviewed = []         // reset per attempt (transactions may retry)
    clawbackInfo = null
    settlementSource = 'fallback'

    const snap = await tx.get(txRef)
    // P2.3 · WS4-B — the caller's execution fence (absent for every caller but the dispute-loss resume): reads only; a
    // throw aborts this transaction before ANY write. Read-only by type: the reader exposes get / getAll and nothing else.
    if (opts?.fence) {
      const reader: ReversalFenceReader = { get: tx.get.bind(tx) as ReversalFenceReader['get'], getAll: tx.getAll.bind(tx) as ReversalFenceReader['getAll'] }
      await opts.fence(reader)
    }
    if (!snap.exists) {
      return { found: false, reversed: false, debited: 0, insolvent: false }
    }

    const data = snap.data() as PlatformTransactionDocument

    // Idempotent: already reversed (refunded/disputed) → no second debit.
    if (data.status === 'refunded' || data.status === 'disputed') {
      return { found: true, reversed: false, debited: 0, insolvent: false }
    }

    // RD-REFUND-MANUAL-01 — part (or all) of this net was already reversed by MANUAL refunds (negative reversal rows,
    // lib/refunds/manualRefunds.ts). Reversing the full net in place would debit the organizer twice and double-count
    // it in every payable / reconciliation figure. Every caller of this function is a gateway refund, a dispute or a
    // queued retry of one — all are refused before any write; the callers' durable reconciliation queue escalates it
    // to a human (needs_review). The webhook already holds such a refund for review before reaching here.
    if ((data as { manualRefund?: unknown }).manualRefund) {
      throw new Error(`MANUAL_REFUND_PRESENT:${txId}`)
    }

    // RD-PRICING-02D: reverse EXACTLY what was credited, snapshot-first. The resolver
    // guarantees `reversalNetPaise === data.netSettlementPaise` (the credited amount),
    // so the debit is byte-identical to production; it only records WHERE the value
    // came from. Pure (metric-free) so a transaction retry cannot double-count.
    const settlement    = resolveWalletSettlementPure(data)
    settlementSource    = settlement.source
    // F-09 — partial gateway refunds already reversed part of this net (negative rows ptx_{id}_partial_{refundId});
    // WS4-C — and dispute PARTIAL losses (negative rows ptx_{id}_dsppartial_{disputeId}): the ONE shared cap.
    // only the remainder is reversed here, so a later full refund / lost dispute never debits a paise twice.
    const reversalNetPaise = Math.max(0, settlement.netSettlementPaise - partialReversedNet(data as { gatewayPartialRefund?: unknown; disputePartialLoss?: unknown }))

    // The bucket holding THIS transaction's net, from its releaseStatus read in this transaction (the
    // release job flips it in the same transaction that moves the net, so the two cannot disagree). An
    // unknown status fails closed BEFORE any write: the caller's durable ledger-reversal retry keeps it.
    const bucket = walletBucketForRelease(data.releaseStatus)
    if (!bucket) throw new Error(`REVERSAL_BUCKET_UNKNOWN:${txId}:${String(data.releaseStatus)}`)

    // ── reads before writes ──
    const walletRef  = adminDb.collection('organizerRevenueWallets').doc(data.organizerUid)
    const walletSnap = await tx.get(walletRef)

    let debited   = 0
    let insolvent = false

    if (walletSnap.exists) {
      const wallet = walletSnap.data() as OrganizerRevenueWallet
      const plan   = computeReversalDebit(wallet, reversalNetPaise, bucket)
      debited      = plan.totalDebited
      insolvent    = plan.totalDebited < reversalNetPaise

      const newAvailable = wallet.availablePaise - plan.fromAvailable
      // INVARIANT: inTransitPaise must never exceed availablePaise (freeBalance = available − inTransit ≥ 0).
      // M1 — when this refund leaves payout reservations unbacked, the requests that no longer fit go to REVIEW
      // in THIS transaction (never auto-rejected, never reduced); inTransit becomes exactly the reservations
      // kept. Read before any write. Otherwise the existing clamp applies unchanged.
      // M1.1 — checked whenever the refund takes money from AVAILABLE (not only when the clamp bites): a stored
      // inTransit that already drifted below its reservations (pre-M1 donation refunds left it so) must not hide
      // requests this refund leaves unbacked.
      const oldInTransit = wallet.inTransitPaise ?? 0
      let newInTransit = Math.min(oldInTransit, newAvailable)
      if (plan.fromAvailable > 0) {
        const requests = await readOpenPayoutRequests(tx, data.organizerUid)
        const refit = planPayoutRefit(requests, newAvailable)
        if (refit.toReview.length > 0) {
          stagePayoutReviews(tx, { organizerUid: data.organizerUid, availablePaise: newAvailable, trigger: { kind: 'registration_refund', ref: txId }, plan: refit })
          newInTransit = refit.keptPaise
          reviewed = refit.toReview.map(r => r.id)
        }
      }

      tx.update(walletRef, {
        pendingPaise:   wallet.pendingPaise - plan.fromPending,
        availablePaise: newAvailable,
        inTransitPaise: newInTransit,
        updatedAt:      FieldValue.serverTimestamp(),
      })
    } else {
      insolvent = reversalNetPaise > 0   // no wallet to debit against
    }

    // Durable clawback for the under-debit (atomic with the wallet debit + status
    // flip). The shortfall is persisted as a recoverable debt — never lost to logs.
    if (insolvent) {
      clawbackInfo = writeClawbackOnShortfall(tx, {
        transactionId:       txId,
        organizerUid:        data.organizerUid,
        sourceType:          data.sourceType,
        sourceId:            data.sourceId,
        reversalAmountPaise: reversalNetPaise,
        debitedPaise:        debited,
        reason:              newStatus === 'disputed' ? 'dispute' : 'refund',
      })
    }

    // ── status flip commits atomically with the wallet debit ──
    tx.update(txRef, { status: newStatus, updatedAt: FieldValue.serverTimestamp() })

    return { found: true, reversed: true, debited, insolvent }
  })

  // RD-PRICING-02D: record the reversal's settlement source ONCE, post-commit (only on
  // a real reversal, so a retried/idempotent no-op never inflates the counters).
  if (result.reversed) recordWalletSettlementMetric(settlementSource)

  if (result.reversed && result.insolvent) {
    captureFinancialError('wallet_under_debit', {
      scope: 'reversePlatformTransactionAndDebit.under_debit',
      detail: 'WALLET UNDER-DEBIT — clawback recorded',
      txId, debited: result.debited,
    })
  }
  // Audit the clawback creation (system actor) once the txn has committed.
  if (result.reversed && clawbackInfo) {
    const info = clawbackInfo as { clawbackId: string; outstandingPaise: number }
    // RD-PHASE4-S4 — awaited (never throws; a failed write is recorded for reconciliation).
    await logClawbackEvent('system', 'clawback.created', info.clawbackId, {
      txId, outstandingPaise: info.outstandingPaise, debited: result.debited,
    })
  }

  // M1 — the reviews, their audit rows and the organizer notifications committed WITH the reversal (nothing is
  // left to a best-effort follow-up). Surfaced for operations: payouts now wait on a Super Admin.
  if (result.reversed && reviewed.length > 0) {
    captureFinancialError(new Error(`payout request(s) held for review after refund ${txId}`), {
      scope: 'reversePlatformTransactionAndDebit.payout_review_opened', txId, settlementIds: reviewed.join(','),
    })
  }

  return result
}
