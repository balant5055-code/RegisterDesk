// RD-FIN-505 · the Firestore half of the historical wallet repair (plan: ./rdFin505RepairPlan.ts). Server-only.
//
// ONE loader feeds both the dry run (plain reads) and the apply (every read INSIDE the repair transaction), so the
// apply re-verifies the whole baseline against the committed state it writes over. Writes, all in that one
// transaction or none:
//   organizerRevenueWallets/{uid}.pendingPaise  = 75,000 (exact; read in the txn as 24,500)
//   walletClawbacks/clawback_{transactionId} ×6 = create() — fails if any exists
//   adminAuditLogs/finance_repair_RD-FIN-505-2026-12 = create() — the durable idempotency marker + audit row
// Nothing else. The release itself is NOT performed here.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import type { ClawbackDocument } from '@/lib/clawbacks/types'
import {
  RD_FIN_505_BASELINE as B, RD_FIN_505_MARKER_ID, RD_FIN_505_REPAIR_ID, planRd505Repair, repairClawbackId,
  type RepairPlan, type RepairPlanResult, type RepairSnapshot,
} from './rdFin505RepairPlan'

type Reader = {
  doc:   (ref: FirebaseFirestore.DocumentReference) => Promise<FirebaseFirestore.DocumentSnapshot>
  query: (q: FirebaseFirestore.Query) => Promise<FirebaseFirestore.QuerySnapshot>
}

const plainReader: Reader = { doc: ref => ref.get(), query: q => q.get() }
const txReader = (tx: FirebaseFirestore.Transaction): Reader => ({ doc: ref => tx.get(ref), query: q => tx.get(q) })

const refs = {
  marker:   () => adminDb.collection('adminAuditLogs').doc(RD_FIN_505_MARKER_ID),
  wallet:   () => adminDb.collection('organizerRevenueWallets').doc(B.organizerUid),
  tx:       (id: string) => adminDb.collection('platformTransactions').doc(id),
  refund:   (id: string) => adminDb.collection('registrationRefunds').doc(id),
  reg:      (id: string) => adminDb.collection('registrations').doc(id),
  clawback: (id: string) => adminDb.collection('walletClawbacks').doc(id),
}

/** Every fact the plan checks. Equality-only queries (no composite index needed). */
export async function loadRd505Snapshot(r: Reader = plainReader): Promise<RepairSnapshot> {
  const txIds = [...B.affected.map(a => a.transactionId), ...B.blocked.map(b => b.transactionId)]
  const ptx = adminDb.collection('platformTransactions')
  const [marker, wallet, txSnaps, refundSnaps, regSnaps, pendingQ, heldQ, clawQ] = await Promise.all([
    r.doc(refs.marker()),
    r.doc(refs.wallet()),
    Promise.all(txIds.map(id => r.doc(refs.tx(id)))),
    Promise.all(B.affected.map(a => r.doc(refs.refund(a.refundId)))),
    Promise.all(B.affected.map(a => r.doc(refs.reg(a.registrationId)))),
    r.query(ptx.where('organizerUid', '==', B.organizerUid).where('releaseStatus', '==', 'pending')),
    r.query(ptx.where('organizerUid', '==', B.organizerUid).where('releaseStatus', '==', 'held')),
    r.query(adminDb.collection('walletClawbacks').where('organizerUid', '==', B.organizerUid)),
  ])
  return {
    markerExists:  marker.exists,
    wallet:        wallet.exists ? (wallet.data() as Record<string, unknown>) : null,
    transactions:  Object.fromEntries(txIds.map((id, i) => [id, txSnaps[i].exists ? txSnaps[i].data() as Record<string, unknown> : null])),
    refunds:       Object.fromEntries(B.affected.map((a, i) => [a.refundId, refundSnaps[i].exists ? refundSnaps[i].data() as Record<string, unknown> : null])),
    registrations: Object.fromEntries(B.affected.map((a, i) => [a.registrationId, regSnaps[i].exists ? regSnaps[i].data() as Record<string, unknown> : null])),
    unreleasedRows: [...pendingQ.docs, ...heldQ.docs].map(d => ({ id: d.id, data: d.data() as Record<string, unknown> })),
    organizerClawbacks: clawQ.docs.map(d => ({ id: d.id, status: d.get('status') })),
  }
}

/** READ-ONLY. Loads the snapshot with plain reads and returns the plan or every refusal reason. Writes nothing. */
export async function dryRunRd505Repair(): Promise<RepairPlanResult> {
  return planRd505Repair(await loadRd505Snapshot(plainReader))
}

export type ApplyResult =
  | { applied: true; plan: RepairPlan }
  | { applied: false; errors: string[] }

/**
 * Applies the repair in ONE Firestore transaction. Every baseline check is re-run on the reads of that
 * transaction; any difference — or the marker existing — aborts with no write. create() on the marker and on
 * each clawback makes a concurrent second apply fail at commit even if both passed their checks.
 */
export async function applyRd505Repair(actorUid: string, reason: string): Promise<ApplyResult> {
  if (!actorUid || typeof actorUid !== 'string') return { applied: false, errors: ['ACTOR_REQUIRED'] }
  if (!reason || reason.trim().length < 10) return { applied: false, errors: ['REASON_REQUIRED (≥ 10 characters)'] }

  return adminDb.runTransaction<ApplyResult>(async tx => {
    const result = planRd505Repair(await loadRd505Snapshot(txReader(tx)))
    if (!result.ok) return { applied: false, errors: result.errors }
    const plan = result.plan

    // 1. The wrongly-debited 50,500 goes back to pending (exact target, read as exactly 24,500 above).
    tx.update(refs.wallet(), { pendingPaise: plan.wallet.pendingAfterPaise, updatedAt: FieldValue.serverTimestamp() })

    // 2. One clawback per refunded released row — the existing model (lib/clawbacks/types.ts), recovered later by
    //    the release job. Extra fields only add traceability; no reader depends on them.
    for (const c of plan.clawbacks) {
      const doc: Record<Exclude<keyof ClawbackDocument, 'offPlatformRecoveredAmountPaise' | 'offPlatformRecoveries'>, unknown> & Record<string, unknown> = {
        clawbackId:             c.clawbackId,
        organizerUid:           plan.organizerUid,
        sourceType:             'registration',
        sourceId:               c.registrationId,
        transactionId:          c.transactionId,
        reversalAmountPaise:    c.amountPaise,
        recoveredAmountPaise:   0,
        outstandingAmountPaise: c.amountPaise,
        status:                 'open',
        reason:                 'refund',
        createdAt:              FieldValue.serverTimestamp(),
        updatedAt:              FieldValue.serverTimestamp(),
        resolvedAt:             null,
        resolvedBy:             null,
        // traceability
        refundId:               c.refundId,
        registrationId:         c.registrationId,
        eventSlug:              plan.eventSlug,
        repairId:               plan.repairId,
        origin:                 'historical_reversal_repair',
      }
      tx.create(refs.clawback(c.clawbackId), doc)
    }

    // 3. Audit row = idempotency marker (deterministic id, create()).
    stageAdminAudit(tx, {
      adminUid: actorUid, actorRole: 'super_admin', action: 'clawback.created', entityType: 'clawback', entityId: plan.repairId,
      reason: reason.trim().slice(0, 500),
      changedFields: ['organizerRevenueWallets.pendingPaise', ...plan.clawbacks.map(c => `walletClawbacks/${c.clawbackId}`)],
      before: { pendingPaise: plan.wallet.pendingBeforePaise, availablePaise: plan.wallet.availablePaise, openClawbacks: 0 },
      after:  { pendingPaise: plan.wallet.pendingAfterPaise, availablePaise: plan.wallet.availablePaise, openClawbackPaise: plan.debtPaise },
      metadata: {
        repairId: plan.repairId, organizerUid: plan.organizerUid, eventSlug: plan.eventSlug,
        debtPaise: plan.debtPaise, restoredPendingPaise: plan.debtPaise,
        clawbacks: plan.clawbacks.map(c => ({ clawbackId: c.clawbackId, transactionId: c.transactionId, refundId: c.refundId, registrationId: c.registrationId, amountPaise: c.amountPaise })),
        expectedNetPayablePaise: plan.expectedRelease.creditedAvailablePaise,
        cause: 'Pre-9673d8b reversal debited pendingPaise for refunds of already-released rows (computeWalletDebit).',
      },
      correlation: { organizerUid: plan.organizerUid, eventId: plan.eventSlug },
    }, RD_FIN_505_MARKER_ID)

    return { applied: true, plan }
  })
}

export { RD_FIN_505_REPAIR_ID, RD_FIN_505_MARKER_ID, repairClawbackId }
