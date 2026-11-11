// F-09 · a PARTIAL gateway refund of a settlement ALREADY RELEASED to the organizer.
//
// Before: the refund was counted and flagged for review, but the organizer kept the whole net — nothing was debited
// and no debt was recorded, so the refunded share was paid out and never recovered.
//
// Now (inside accumulatePaymentRefund's transaction — the one that counts the refund, so it happens exactly once per
// refund id and concurrent refunds of one payment serialize on the payment intent):
//   share   = the organizer's proportional part of the ORIGINAL net — the rule manual and donation refunds already use
//             (planManualReversal → planDonationReversal): round(net × refund ÷ charged), capped at the net not yet
//             reversed; the refund that completes the charge takes EXACTLY the remainder, so the shares always sum to
//             the net (cumulative accounting on gatewayPartialRefund.{refundedGrossPaise, reversedNetPaise})
//   debit   = from AVAILABLE first (computeReversalDebit, clamped; never negative), with the payout refit that sends
//             requests the debit leaves unbacked to review (the same M1 path every refund uses)
//   debt    = the uncovered remainder → walletClawbacks/clawback_ptx_{registrationId}_partial_{refundId}
//             (writeClawbackOnShortfall: recovered from future releases by the existing release-time recovery)
//   ledger  = a NEGATIVE reversal row ptx_{registrationId}_partial_{refundId} (the manual-refund shape:
//             parentTransactionId, status 'refunded', net −share, gross 0 — the gateway refund itself is reported from
//             its registrationRefunds record, so the row never changes GMV) + the cumulative
//             gatewayPartialRefund.{reversedNetPaise, refundedGrossPaise, refundIds} on the original row.
// The original row stays 'completed'. A later FULL refund or a lost dispute reverses only what is left of the net
// (reversePlatformTransactionAndDebit subtracts gatewayPartialRefund.reversedNetPaise), so no paise is debited twice.
// The fee model, the platform fee and its accounting are untouched (the platform's fee reversal is not a wallet entry).

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { computeReversalDebit } from '@/lib/firebase/firestore/revenueWallets'
import { readOpenPayoutRequests, planPayoutRefit, stagePayoutReviews } from '@/lib/settlements/payoutReview'
import { writeClawbackOnShortfall } from '@/lib/clawbacks/clawbackService'
import { planManualReversal } from '@/lib/refunds/manualRefundRules'
import type { OrganizerRevenueWallet } from '@/lib/fees/types'
import { gatewayPartialReversedNet, disputePartialReversedNet, disputePartialLostGross } from '@/lib/finance/ledgerReversal'
import { planFeeShare } from '@/lib/refunds/refundOperations'
import type { WalletBucket } from '@/lib/firebase/firestore/revenueWallets'

/** The deterministic, refund-specific ledger row id (its clawback is clawback_{this id}). */
export function gatewayPartialRowId(registrationId: string, refundId: string): string {
  return `ptx_${registrationId}_partial_${refundId}`
}

export interface GatewayPartialRefundState { reversedNetPaise?: unknown; refundedGrossPaise?: unknown; refundIds?: unknown; platformFeeReversedPaise?: unknown }

export interface GatewayPartialAccounting {
  reversalRowId: string
  reversalNetPaise: number
  debitedPaise: number
  clawbackId: string | null
  outstandingPaise: number
  cumulativeReversedNetPaise: number
  cumulativeRefundedGrossPaise: number
  reviewedPayoutIds: string[]
  /** P1-B — the wallet bucket the share was debited from (available: released settlement; pending: unreleased). */
  bucket: WalletBucket
  /** P1-B — the platform fee's proportional share, tracked separately (informational: not a wallet entry). */
  platformFeeReversalPaise: number
  cumulativePlatformFeeReversedPaise: number
}

export type PreparedGatewayPartial =
  | { kind: 'skip'; reason: 'manual_refund_present' | 'already_applied' | 'ledger_amount_unknown' | 'organizer_unknown' | 'charge_unknown' | 'registration_missing' }
  | { kind: 'apply'; stage: (tx: FirebaseFirestore.Transaction) => GatewayPartialAccounting }

type Ptx = Record<string, unknown> & {
  netSettlementPaise?: unknown; organizerUid?: unknown; manualRefund?: unknown; gatewayPartialRefund?: GatewayPartialRefundState
}

/**
 * READS ONLY (wallet, open payout requests) — call before any write of the transaction. Returns a stage function that
 * performs every write. The caller has already established: the refund is a new, counted PARTIAL; the ledger row is
 * 'completed' and 'released'; no manual refund is recorded on the payment intent.
 *
 * P1-B — `bucket` names where THIS settlement's net sits (walletBucketForRelease): 'available' (released — F-09, the
 * default, unchanged) or 'pending' (a partial refund RegisterDesk initiated on a settlement not yet released: the share
 * leaves pending exactly as a manual refund's does, and the release job releases only what is left of the net).
 */
export async function prepareGatewayPartialReversal(tx: FirebaseFirestore.Transaction, input: {
  ptxRef: FirebaseFirestore.DocumentReference; ptx: Ptx; registrationId: string; refundId: string; refundGrossPaise: number; chargedPaise: number
  bucket?: WalletBucket
}): Promise<PreparedGatewayPartial> {
  const bucket: WalletBucket = input.bucket ?? 'available'
  const { ptx, refundId, registrationId } = input
  if (ptx.manualRefund) return { kind: 'skip', reason: 'manual_refund_present' }
  const ids = Array.isArray(ptx.gatewayPartialRefund?.refundIds) ? ptx.gatewayPartialRefund.refundIds as unknown[] : []
  if (ids.includes(refundId)) return { kind: 'skip', reason: 'already_applied' }
  const net = ptx.netSettlementPaise
  if (typeof net !== 'number' || !Number.isSafeInteger(net) || net < 0) return { kind: 'skip', reason: 'ledger_amount_unknown' }
  if (!Number.isSafeInteger(input.chargedPaise) || input.chargedPaise <= 0) return { kind: 'skip', reason: 'charge_unknown' }
  const organizerUid = typeof ptx.organizerUid === 'string' && ptx.organizerUid ? ptx.organizerUid : null
  if (!organizerUid) return { kind: 'skip', reason: 'organizer_unknown' }

  const priorGrossRaw = ptx.gatewayPartialRefund?.refundedGrossPaise
  const priorGross = typeof priorGrossRaw === 'number' && Number.isSafeInteger(priorGrossRaw) && priorGrossRaw > 0 ? priorGrossRaw : 0
  const priorNet = gatewayPartialReversedNet(ptx.gatewayPartialRefund)
  // WS4-C · C5 — ONE organizer-net cap: dispute PARTIAL losses on this row count as already reversed (gross and net); the
  // writes below keep updating ONLY gatewayPartialRefund's own cumulative fields (its refundIds / gross stay refunds only)
  const dpGross = disputePartialLostGross((ptx as { disputePartialLoss?: unknown }).disputePartialLoss)
  const dpNet = disputePartialReversedNet((ptx as { disputePartialLoss?: unknown }).disputePartialLoss)
  const plan = planManualReversal({
    chargedPaise: input.chargedPaise, netPaise: net, alreadyRefundedGrossPaise: priorGross + dpGross,
    refundGrossPaise: input.refundGrossPaise, alreadyReversedNetPaise: priorNet + dpNet,
  })

  // ── reads before writes ──
  // F-01 — a refund of a registration that no longer exists is escalated for Super Admin review (the webhook's
  // missing-registration path); its ledger is never moved here, so a later full refund cannot leave it half-applied.
  if (!(await tx.get(adminDb.collection('registrations').doc(registrationId))).exists) return { kind: 'skip', reason: 'registration_missing' }
  const walletRef = adminDb.collection('organizerRevenueWallets').doc(organizerUid)
  const walletSnap = await tx.get(walletRef)
  const wallet = walletSnap.exists ? walletSnap.data() as OrganizerRevenueWallet : null
  const d = wallet && plan.reversalNetPaise > 0 ? computeReversalDebit(wallet, plan.reversalNetPaise, bucket) : null
  const newAvailable = wallet && d ? wallet.availablePaise - d.fromAvailable : 0
  let refit: ReturnType<typeof planPayoutRefit> | null = null
  const feeRaw = (ptx as { platformFeeTotalPaise?: unknown }).platformFeeTotalPaise
  const fee = typeof feeRaw === 'number' && Number.isSafeInteger(feeRaw) && feeRaw > 0 ? feeRaw : 0
  const priorFeeRaw = ptx.gatewayPartialRefund?.platformFeeReversedPaise
  const priorFee = typeof priorFeeRaw === 'number' && Number.isSafeInteger(priorFeeRaw) && priorFeeRaw > 0 ? priorFeeRaw : 0
  const dpFeeRaw = ((ptx as { disputePartialLoss?: { platformFeeReversedPaise?: unknown } }).disputePartialLoss)?.platformFeeReversedPaise
  const dpFee = typeof dpFeeRaw === 'number' && Number.isSafeInteger(dpFeeRaw) && dpFeeRaw > 0 ? dpFeeRaw : 0
  const feeShare = planFeeShare({ chargedPaise: input.chargedPaise, feePaise: fee, alreadyRefundedGrossPaise: priorGross + dpGross, refundGrossPaise: input.refundGrossPaise, alreadyReversedFeePaise: priorFee + dpFee })
  if (wallet && d && d.fromAvailable > 0) refit = planPayoutRefit(await readOpenPayoutRequests(tx, organizerUid), newAvailable)

  return {
    kind: 'apply',
    stage: (t) => {
      const now = FieldValue.serverTimestamp()
      const rowId = gatewayPartialRowId(registrationId, refundId)
      const debited = d?.totalDebited ?? 0
      let reviewed: string[] = []
      if (wallet && d) {
        let newInTransit = Math.min(wallet.inTransitPaise ?? 0, newAvailable)   // invariant: inTransit ≤ available
        if (refit && refit.toReview.length > 0) {
          stagePayoutReviews(t, { organizerUid, availablePaise: newAvailable, trigger: { kind: 'registration_refund', ref: rowId }, plan: refit })
          newInTransit = refit.keptPaise
          reviewed = refit.toReview.map(r => r.id)
        }
        t.update(walletRef, { pendingPaise: wallet.pendingPaise - d.fromPending, availablePaise: newAvailable, inTransitPaise: newInTransit, updatedAt: now })
      }
      const claw = plan.reversalNetPaise > debited
        ? writeClawbackOnShortfall(t, {
          transactionId: rowId, organizerUid, sourceType: 'registration', sourceId: registrationId,
          reversalAmountPaise: plan.reversalNetPaise, debitedPaise: debited, reason: 'refund',
        })
        : null
      t.set(adminDb.collection('platformTransactions').doc(rowId), {
        id: rowId,
        type: ptx.type ?? 'registration', category: ptx.category ?? 'registration',
        organizerUid, entityId: ptx.entityId ?? '', entityType: 'event',
        sourceId: registrationId, sourceType: 'registration',
        payerName: ptx.payerName ?? '', payerEmail: ptx.payerEmail ?? '',
        // gross 0: the refund itself is reported from its registrationRefunds record (refundGrossPaise keeps the amount)
        grossAmountPaise: 0, refundGrossPaise: input.refundGrossPaise,
        // P1-B — the platform fee's share of this refund, tracked apart from the organizer's net (fee fields stay 0)
        platformFeeReversalPaise: feeShare,
        platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0,
        netSettlementPaise: -plan.reversalNetPaise,
        feeModel: ptx.feeModel ?? 'organizer_pays', planTier: ptx.planTier ?? 'starter', feeConfigId: ptx.feeConfigId ?? 'fallback',
        currency: 'INR', gateway: ptx.gateway ?? 'razorpay', ...(ptx.provider ? { provider: ptx.provider } : {}),
        gatewayPaymentId: ptx.gatewayPaymentId ?? '', gatewayOrderId: ptx.gatewayOrderId ?? '',
        status: 'refunded', parentTransactionId: input.ptxRef.id, refundId,
        refundMethod: 'gateway_partial',
        paidAt: now, createdAt: now, updatedAt: now,
      })
      t.update(input.ptxRef, {
        'gatewayPartialRefund.reversedNetPaise':   priorNet + plan.reversalNetPaise,
        'gatewayPartialRefund.refundedGrossPaise': priorGross + input.refundGrossPaise,
        'gatewayPartialRefund.refundIds':          FieldValue.arrayUnion(refundId),
        'gatewayPartialRefund.platformFeeReversedPaise': priorFee + feeShare,
        updatedAt: now,
      })
      return {
        reversalRowId: rowId, reversalNetPaise: plan.reversalNetPaise, debitedPaise: debited,
        clawbackId: claw?.clawbackId ?? null, outstandingPaise: claw?.outstandingPaise ?? 0,
        cumulativeReversedNetPaise: priorNet + plan.reversalNetPaise, cumulativeRefundedGrossPaise: priorGross + input.refundGrossPaise,
        reviewedPayoutIds: reviewed, bucket,
        platformFeeReversalPaise: feeShare, cumulativePlatformFeeReversedPaise: priorFee + feeShare,
      }
    },
  }
}
