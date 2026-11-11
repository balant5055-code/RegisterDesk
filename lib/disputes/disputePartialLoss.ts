// P2.3 · WS4-C — the PARTIAL dispute loss: ONE atomic ledger transaction (server-only). Run ONLY by the Super Admin
// confirm_partial_loss pipeline (lib/disputes/disputeLossResume.ts, mode 'partial'), always with its execution fence; the
// webhook never calls it (a partial LOST stays review evidence: partial_or_mismatched_dispute_amount).
//
// In ONE transaction (every read before any write; the fence first, right after the dispute and the row are read):
//   plan    = disputePartialLossRules.planPartialLoss — the existing proportional rule (planDonationReversal: round(net ×
//             lost ÷ charged), positive paise, the completing event takes exactly the remaining net) under the ONE
//             cumulative cap shared with manual refunds and gateway partial refunds (C4 / C5)
//   debit   = from AVAILABLE (a released settlement — the only kind accepted here), computeReversalDebit, clamped; the payout
//             refit sends requests it leaves unbacked to review (the M1 path every refund uses; trigger registration_refund,
//             ref = the new negative row)
//   debt    = the uncovered remainder → walletClawbacks/clawback_{negative row id} (writeClawbackOnShortfall, reason 'dispute')
//   ledger  = a NEGATIVE row ptx_{registrationId}_dsppartial_{disputeId} (parentTransactionId, status 'disputed', net −share,
//             gross 0, lossGrossPaise, the platform fee share for information — C8) + the row's cumulative
//             disputePartialLoss.{lostGrossPaise, reversedNetPaise, disputeIds, platformFeeReversedPaise}. The original row
//             stays 'completed'.
//   dispute = status / outcome 'lost', lossApplied true, holdActive false, loss { kind 'partial', partial: {…}, debit … } and
//             the deletion of THIS dispute's own row hold if one exists (no other protection is touched — C3).
// Idempotent: a row whose disputePartialLoss.disputeIds already names the dispute writes nothing (alreadyApplied). Any
// condition that no longer holds aborts BEFORE a write (ExecutionFenceError 'ineligible'), exactly like the fence.
// No organizer credit is ever written; nothing here touches clawbacks/* code, the Communication Wallet or a refund record.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { computeReversalDebit } from '@/lib/firebase/firestore/revenueWallets'
import { readOpenPayoutRequests, planPayoutRefit, stagePayoutReviews } from '@/lib/settlements/payoutReview'
import { writeClawbackOnShortfall, logClawbackEvent } from '@/lib/clawbacks/clawbackService'
import type { OrganizerRevenueWallet } from '@/lib/fees/types'
import type { ReversalFence, ReversalFenceReader } from '@/lib/firebase/firestore/platformTransactions'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { ExecutionFenceError, resumeCanonical } from '@/lib/disputes/disputeLossResumeRules'
import { partialLossRowId, partialLossDisputeIds, rowHasPartialLoss, partialLossEvidence, DISPUTE_PARTIAL_LOSS_FIELD } from '@/lib/disputes/disputePartialLossRules'
import { disputePartialReversedNet, disputePartialLostGross } from '@/lib/finance/ledgerReversal'
import { DISPUTE_CHARGEBACKS_FIELD } from '@/lib/refunds/refundOperations'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const posInt = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)

export interface PartialLossResult {
  /** THIS call wrote the partial loss */
  applied: boolean
  /** the row already names this dispute — nothing was written */
  alreadyApplied: boolean
  partialRowId: string
  lossGrossPaise: number | null
  reversalNetPaise: number | null
  debitedPaise: number | null
  insolvent: boolean | null
  feeSharePaise: number | null
  clawbackId: string | null
  reviewedPayoutIds: string[]
}

/** the lost-delivery records the C1 evidence rule compares (the same query readEligibility uses) */
async function lostDeliveries(tx: ReversalFenceReader, disputeId: string) {
  const s = await tx.get(adminDb.collection(PAYMENT_DISPUTES).doc(disputeId).collection('deliveries').where('eventType', '==', 'payment.dispute.lost').limit(20))
  return s.docs.map(x => ({ amountPaise: x.get('amountPaise'), amountDeductedPaise: x.get('amountDeductedPaise') }))
}

/**
 * The partial dispute loss of `disputeId` on its settlement row `ptxId` — atomic, fenced, idempotent. The fence is REQUIRED
 * (the only caller is the fenced Super Admin pipeline): it runs inside this transaction after the dispute and the row are
 * read and before any other read or write, and throws to abort with nothing written.
 */
export async function applyDisputePartialLoss(disputeId: string, ptxId: string, opts: { fence: ReversalFence }): Promise<PartialLossResult> {
  if (!opts?.fence) throw new Error('PARTIAL_LOSS_FENCE_REQUIRED')
  const disputeRef = adminDb.collection(PAYMENT_DISPUTES).doc(disputeId)
  const rowRef = adminDb.collection('platformTransactions').doc(ptxId)
  let clawbackInfo: { clawbackId: string; outstandingPaise: number } | null = null

  const result = await adminDb.runTransaction<PartialLossResult>(async tx => {
    clawbackInfo = null   // reset per attempt (transactions may retry)
    const [dSnap, rowSnap] = await tx.getAll(disputeRef, rowRef)
    const reader: ReversalFenceReader = { get: tx.get.bind(tx) as ReversalFenceReader['get'], getAll: tx.getAll.bind(tx) as ReversalFenceReader['getAll'] }
    await opts.fence(reader)

    const d = dSnap.exists ? dSnap.data() as Doc : null
    const row = rowSnap.exists ? rowSnap.data() as Doc : null
    const reg = str(d?.registrationId)
    const partialRowId = reg ? partialLossRowId(reg, disputeId) : ''
    const none = (alreadyApplied: boolean): PartialLossResult => ({ applied: false, alreadyApplied, partialRowId, lossGrossPaise: null, reversalNetPaise: null, debitedPaise: null, insolvent: null, feeSharePaise: null, clawbackId: null, reviewedPayoutIds: [] })
    const refuse = (...codes: string[]) => { throw new ExecutionFenceError('ineligible', codes) }
    if (!d) refuse('not_found')
    if (!row) refuse('row_missing')
    const dd = d as Doc, r = row as Doc
    if (!reg || ptxId !== `ptx_${reg}`) refuse('identity_mismatch')
    // idempotent: THIS dispute's partial loss is already on the row (written with the dispute's own summary, atomically)
    if (partialLossDisputeIds(r).includes(disputeId)) return none(true)

    // ── defensive re-check of every money condition on what THIS transaction read (the fence proved them too) ──
    const organizerUid = str(r.organizerUid)
    if (!organizerUid || organizerUid !== str(dd.organizerUid)) refuse('identity_mismatch')
    if (dd.lossApplied === true) refuse('loss_already_applied')
    if (dd.status !== 'open' && dd.status !== 'review') refuse('status_not_open_or_review')
    if (r.status !== 'completed') refuse('row_not_completed')
    if (r.releaseStatus !== 'released') refuse('settlement_not_released')
    if (r.manualRefund) refuse('manual_refund_present')
    if (rowHasPartialLoss(r)) refuse('dispute_partial_loss_present')                       // C7 (first release)

    // ── reads before writes ──
    const intentId = str(dd.orderId) && /^[A-Za-z0-9_-]{1,200}$/.test(String(dd.orderId)) ? String(dd.orderId) : null
    const partialRef = adminDb.collection('platformTransactions').doc(partialRowId)
    const [intentSnap, partialSnap] = await tx.getAll(...(intentId ? [adminDb.collection('paymentIntents').doc(intentId)] : []), partialRef)
      .then(xs => (intentId ? xs : [null, ...xs]) as [FirebaseFirestore.DocumentSnapshot | null, FirebaseFirestore.DocumentSnapshot])
    const intent = intentSnap?.exists ? intentSnap.data() as Doc : null
    if (!intent) refuse('intent_missing')
    if (partialSnap.exists) refuse('partial_row_exists')                                    // never overwrite a ledger row
    const canonical = resumeCanonical(dd, intent, r, 'partial', disputeId)
    if (canonical.chargebackBlocked) refuse('dispute_chargeback_ambiguous')                // WS4-G — ambiguous LOST evidence: fail closed
    const ev = partialLossEvidence({ dispute: dd, remainingChargePaise: canonical.remainingChargePaise, lostDeliveries: await lostDeliveries(reader, disputeId), ownReservedPaise: canonical.ownReservedPaise })
    if (ev.problems.length) refuse(...ev.problems)
    const plan = canonical.partial
    if (!plan || ev.lossGrossPaise === null) refuse('reversed_net_unknown')
    const p = plan as NonNullable<typeof plan>, lossGross = ev.lossGrossPaise as number
    if (p.reversalNetPaise <= 0) refuse('nothing_left_to_reverse')

    const walletRef = adminDb.collection('organizerRevenueWallets').doc(organizerUid as string)
    const walletSnap = await tx.get(walletRef)
    const wallet = walletSnap.exists ? walletSnap.data() as OrganizerRevenueWallet : null
    const debit = wallet ? computeReversalDebit(wallet, p.reversalNetPaise, 'available') : null
    const newAvailable = wallet && debit ? wallet.availablePaise - debit.fromAvailable : 0
    const refit = wallet && debit && debit.fromAvailable > 0 ? planPayoutRefit(await readOpenPayoutRequests(tx, organizerUid as string), newAvailable) : null

    // ── writes ──
    const now = FieldValue.serverTimestamp()
    const debited = debit?.totalDebited ?? 0
    const insolvent = debited < p.reversalNetPaise
    let reviewed: string[] = []
    if (wallet && debit) {
      let newInTransit = Math.min(wallet.inTransitPaise ?? 0, newAvailable)                // invariant: inTransit ≤ available
      if (refit && refit.toReview.length > 0) {
        stagePayoutReviews(tx, { organizerUid: organizerUid as string, availablePaise: newAvailable, trigger: { kind: 'registration_refund', ref: partialRowId }, plan: refit })
        newInTransit = refit.keptPaise
        reviewed = refit.toReview.map(x => x.id)
      }
      tx.update(walletRef, { pendingPaise: wallet.pendingPaise - debit.fromPending, availablePaise: newAvailable, inTransitPaise: newInTransit, updatedAt: now })
    }
    if (insolvent) {
      clawbackInfo = writeClawbackOnShortfall(tx, {
        transactionId: partialRowId, organizerUid: organizerUid as string, sourceType: 'registration', sourceId: reg as string,
        reversalAmountPaise: p.reversalNetPaise, debitedPaise: debited, reason: 'dispute',
      })
    }
    tx.set(partialRef, {
      id: partialRowId,
      type: r.type ?? 'registration', category: r.category ?? 'registration',
      organizerUid, entityId: r.entityId ?? '', entityType: 'event',
      sourceId: reg, sourceType: 'registration',
      payerName: r.payerName ?? '', payerEmail: r.payerEmail ?? '',
      // gross 0: the loss is the dispute's (lossGrossPaise keeps the amount the gateway took back); the original row's GMV stands
      grossAmountPaise: 0, lossGrossPaise: lossGross,
      // C8 — the platform fee's proportional share, information only (never a wallet entry; fee fields stay 0)
      platformFeeReversalPaise: p.feeSharePaise,
      platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0,
      netSettlementPaise: -p.reversalNetPaise,
      feeModel: r.feeModel ?? 'organizer_pays', planTier: r.planTier ?? 'starter', feeConfigId: r.feeConfigId ?? 'fallback',
      currency: 'INR', gateway: r.gateway ?? 'razorpay', ...(r.provider ? { provider: r.provider } : {}),
      gatewayPaymentId: r.gatewayPaymentId ?? '', gatewayOrderId: r.gatewayOrderId ?? '',
      status: 'disputed', parentTransactionId: ptxId, disputeId, reversalMethod: 'dispute_partial_loss',
      paidAt: now, createdAt: now, updatedAt: now,
    })
    const dp = rec(r[DISPUTE_PARTIAL_LOSS_FIELD])
    tx.update(rowRef, {
      [`${DISPUTE_PARTIAL_LOSS_FIELD}.lostGrossPaise`]: disputePartialLostGross(dp) + lossGross,
      [`${DISPUTE_PARTIAL_LOSS_FIELD}.reversedNetPaise`]: disputePartialReversedNet(dp) + p.reversalNetPaise,
      [`${DISPUTE_PARTIAL_LOSS_FIELD}.disputeIds`]: FieldValue.arrayUnion(disputeId),
      [`${DISPUTE_PARTIAL_LOSS_FIELD}.platformFeeReversedPaise`]: posInt(dp.platformFeeReversedPaise) + p.feeSharePaise,
      // C3 — only THIS dispute's own row hold (a released row normally carries none: its protection is a reservation)
      ...(rec(r.disputeHolds)[disputeId] ? { [`disputeHolds.${disputeId}`]: FieldValue.delete() } : {}),
      updatedAt: now,
    })
    // WS4-G — this dispute's PENDING gross reservation becomes the CONFIRMED gross recorded on the row above, atomically: the
    // same dispute is never both pending and confirmed (no other dispute's entry is touched)
    if (intentId && Object.prototype.hasOwnProperty.call(rec((intent as Doc)[DISPUTE_CHARGEBACKS_FIELD]), disputeId)) {
      tx.update(adminDb.collection('paymentIntents').doc(intentId), { [`${DISPUTE_CHARGEBACKS_FIELD}.${disputeId}`]: FieldValue.delete(), updatedAt: now })
    }
    tx.update(disputeRef, {
      status: 'lost', outcome: 'lost', lossApplied: true, holdActive: false,
      loss: {
        kind: 'partial', reversed: true, rowStatus: 'completed', debitedPaise: debited, insolvent, debitKnown: true,
        reversedByThisDelivery: false, source: 'super_admin_partial', at: Timestamp.now(),
        partial: {
          partialRowId, lossGrossPaise: lossGross, reversalNetPaise: p.reversalNetPaise, feeSharePaise: p.feeSharePaise,
          completesGross: p.completesGross, chargedPaise: canonical.chargedPaise, netPaise: p.netPaise,
          priorReversedNetPaise: p.priorReversedNetPaise, remainingNetBeforePaise: p.remainingNetBeforePaise, priorGrossPaise: p.priorGrossPaise,
          clawbackId: clawbackInfo?.clawbackId ?? null, outstandingPaise: clawbackInfo?.outstandingPaise ?? 0, reviewedPayoutIds: reviewed,
        },
      },
      updatedAt: now,
    })
    return {
      applied: true, alreadyApplied: false, partialRowId, lossGrossPaise: lossGross, reversalNetPaise: p.reversalNetPaise,
      debitedPaise: debited, insolvent, feeSharePaise: p.feeSharePaise, clawbackId: clawbackInfo?.clawbackId ?? null, reviewedPayoutIds: reviewed,
    }
  })

  if (result.applied && result.insolvent) {
    captureFinancialError('wallet_under_debit', { scope: 'applyDisputePartialLoss.under_debit', detail: 'WALLET UNDER-DEBIT — clawback recorded', txId: result.partialRowId, debited: result.debitedPaise ?? 0 })
  }
  if (result.applied && clawbackInfo) {
    const info = clawbackInfo as { clawbackId: string; outstandingPaise: number }
    await logClawbackEvent('system', 'clawback.created', info.clawbackId, { txId: result.partialRowId, outstandingPaise: info.outstandingPaise, debited: result.debitedPaise ?? 0 })
  }
  if (result.applied && result.reviewedPayoutIds.length > 0) {
    captureFinancialError(new Error(`payout request(s) held for review after dispute partial loss ${result.partialRowId}`), {
      scope: 'applyDisputePartialLoss.payout_review_opened', txId: result.partialRowId, settlementIds: result.reviewedPayoutIds.join(','),
    })
  }
  return result
}
