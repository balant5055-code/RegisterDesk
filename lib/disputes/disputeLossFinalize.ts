// P2.3 · WS4-B step 2 — `finalize_loss_summary`: the SERVER action. Server-only. METADATA ONLY.
//
// When a dispute reversal ALREADY COMMITTED (the settlement row is 'disputed') but the dispute's loss summary was never
// finalized (lossApplied false — e.g. Razorpay stopped retrying after a crash) or is a legacy understated one, a Super Admin
// records the summary RECONSTRUCTED from the authoritative evidence (WS4-D3 reconstructLossSummary). This module NEVER calls
// applyDisputeLoss, the reversal, a wallet / clawback / payout / refund helper — it cannot move money (pinned by tests).
//
// ONE transaction: reads (all before any write) the dispute, the deterministic audit row, the dispute's OWN settlement row
// (its recorded ptxId — never a client value), the row's canonical clawback, and the bounded attribution query (other
// disputes holding this row's reversal); re-evaluates every condition (disputeLossFinalizeRules.finalizeBlockers); then writes
// ONLY the dispute's summary + finalization metadata, the deletion of THIS dispute's hold (if present), and one audit row
// (stageAdminAudit, create(), id from the dispute + requestId). A replay of the same request returns its first result; a
// requestId reused for anything else is refused.

import { createHash } from 'node:crypto'
import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { reconstructLossSummary } from '@/lib/disputes/disputeLossSummary'
import { finalizeBlockers, finalizeBlockerLabel, recordedPtxId, isLegacyUnderstated, FINALIZE_LOSS_ACTION, type FinalizeMode } from '@/lib/disputes/disputeLossFinalizeRules'

type Doc = Record<string, unknown>
export const FINALIZE_AUDIT_ACTION = 'dispute.loss_summary_finalized' as const
/** the deterministic audit id of one finalization request (the existing WS2 / WS4-A convention) */
export const lossFinalizeAuditId = (disputeId: string, requestId: string) => `dsploss_${createHash('sha256').update(disputeId).digest('hex').slice(0, 24)}_${requestId}`

export type FinalizeResult =
  | { ok: true; replayed: boolean; mode: FinalizeMode; debitKnown: boolean; debitedPaise: number | null }
  | { ok: false; status: number; code: string; error: string; blockers?: Array<{ code: string; label: string }> }

export async function finalizeLossSummary(input: { disputeId: string; adminUid: string; reason: string; requestId: string }): Promise<FinalizeResult> {
  const ref = adminDb.collection(PAYMENT_DISPUTES).doc(input.disputeId)
  const auditRef = adminDb.collection('adminAuditLogs').doc(lossFinalizeAuditId(input.disputeId, input.requestId))
  return adminDb.runTransaction<FinalizeResult>(async tx => {
    // ── reads (every one before any write) ──
    const [snap, auditSnap] = await tx.getAll(ref, auditRef)
    if (auditSnap.exists) {
      const m = (auditSnap.get('metadata') ?? {}) as Doc
      const same = auditSnap.get('action') === FINALIZE_AUDIT_ACTION && auditSnap.get('entityId') === input.disputeId && auditSnap.get('reason') === input.reason && m.requestId === input.requestId
      if (!same) return { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for a different request.' }
      return { ok: true, replayed: true, mode: m.mode as FinalizeMode, debitKnown: m.debitKnown === true, debitedPaise: typeof m.debitedPaise === 'number' ? m.debitedPaise : null }
    }
    const d = snap.exists ? snap.data() as Doc : null
    const ptxId = recordedPtxId(d)
    const ptxRef = ptxId ? adminDb.collection('platformTransactions').doc(ptxId) : null
    const clawRef = ptxId ? adminDb.collection('walletClawbacks').doc(`clawback_${ptxId}`) : null      // = clawbackService.clawbackId
    const [rowSnap, clawSnap] = ptxRef && clawRef ? await tx.getAll(ptxRef, clawRef) : [null, null]
    const others = ptxId
      ? (await tx.get(adminDb.collection(PAYMENT_DISPUTES).where('ptxId', '==', ptxId).where('lossApplied', '==', true).limit(2))).docs.filter(x => x.id !== input.disputeId)
      : []
    const row = rowSnap?.exists ? rowSnap.data() as Doc : null
    const rebuilt = row && ptxId ? reconstructLossSummary({ ptxId, row, clawback: clawSnap?.exists ? clawSnap.data() as Doc : null }) : null

    // ── every condition, re-evaluated on what was just read ──
    const blockers = finalizeBlockers({ disputeId: input.disputeId, dispute: d, ptxId, row, othersHoldingReversal: others.length, rebuilt })
    if (blockers.length || !d || !rebuilt?.ok || !rowSnap || !row) {
      const code = blockers[0] === 'not_found' ? 'NOT_FOUND' : 'NOT_FINALIZABLE'
      return { ok: false, status: code === 'NOT_FOUND' ? 404 : 409, code, error: code === 'NOT_FOUND' ? 'No such dispute.' : 'The loss summary cannot be finalized: the reversal is not proven to be this dispute\'s committed reversal.', blockers: (blockers.length ? blockers : ['reversal_amount_unreconstructible']).map(c => ({ code: c, label: finalizeBlockerLabel(c) })) }
    }
    const mode: FinalizeMode = d.lossApplied === true && isLegacyUnderstated(d, row) ? 'legacy_understated' : 'unfinalized'
    const now = Timestamp.now()
    const s = rebuilt.summary
    // the reconstructed summary, marked as finalized administratively (this request did NOT perform the reversal)
    const loss = { ...s, at: now, finalizedVia: 'super_admin', finalization: { adminUid: input.adminUid, requestId: input.requestId, mode, at: now } }

    // ── writes: the dispute's summary, THIS dispute's hold, the audit row — nothing else ──
    tx.update(ref, { lossApplied: true, holdActive: false, loss, updatedAt: FieldValue.serverTimestamp() })
    if ((row.disputeHolds as Doc | undefined)?.[input.disputeId]) {
      tx.update(rowSnap.ref, { [`disputeHolds.${input.disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
    }
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: FINALIZE_AUDIT_ACTION, entityType: 'dispute', entityId: input.disputeId, reason: input.reason,
      changedFields: ['lossApplied', 'holdActive', 'loss'],
      before: { lossApplied: d.lossApplied ?? null, holdActive: d.holdActive ?? null, loss: d.loss ?? null },
      after: { lossApplied: true, holdActive: false, loss: { ...s, finalizedVia: 'super_admin' } },
      metadata: {
        action: FINALIZE_LOSS_ACTION, requestId: input.requestId, mode, ptxId, metadataOnly: true,
        evidence: s.evidence, debitKnown: s.debitKnown, debitedPaise: s.debitedPaise, reversedNetPaise: s.reversedNetPaise, insolvent: s.insolvent,
      },
      correlation: { settlementId: ptxId, paymentId: typeof d.paymentId === 'string' ? d.paymentId : undefined, registrationId: typeof d.registrationId === 'string' ? d.registrationId : undefined },
    }, auditRef.id)
    return { ok: true, replayed: false, mode, debitKnown: s.debitKnown, debitedPaise: s.debitedPaise }
  })
}
