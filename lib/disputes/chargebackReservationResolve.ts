// P2.3 · WS4-H (H1) — Super Admin RESOLUTION of one chargeback reservation. Server-only. See chargebackReservationResolveRules.ts.
//
// ONE transaction, every read before any write: the dispute, this request's audit row, the payment intent (the document every
// refund / webhook reservation transaction serializes on) and the settlement row. Writes, only when every rule holds:
//   paymentIntents/{orderId}.disputeChargebacks.{disputeId} := { state: 'resolved', resolution …, previous: the entry }
//   paymentDisputes/{id}.chargebackReservationResolutions   := + { … } (append-only history on the dispute)
//   adminAuditLogs/{dspcbr_…}                                := the immutable audit row (create — a replay can never write twice)
// Never: a wallet, a ledger row, a clawback, a refund, a payout, the dispute's status / outcome / review, another dispute's entry.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { DISPUTE_CHARGEBACKS_FIELD } from '@/lib/refunds/refundOperations'
import {
  resolveBlockers, resolveBlockerLabel, resolveFingerprint, resolveAuditId, RESOLVE_RESERVATION_AUDIT_ACTION, type ResolveRequest,
} from '@/lib/disputes/chargebackReservationResolveRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

export type ResolveResult =
  | { ok: true; replayed: boolean; disputeId: string; basis: string; previousState: string | null; previousAmountPaise: number | null }
  | { ok: false; status: number; code: string; error: string; blockers?: Array<{ code: string; label: string }> }

export async function resolveChargebackReservation(input: ResolveRequest & { adminUid: string }): Promise<ResolveResult> {
  const ref = adminDb.collection(PAYMENT_DISPUTES).doc(input.disputeId)
  const auditRef = adminDb.collection('adminAuditLogs').doc(resolveAuditId(input.disputeId, input.requestId))
  const fingerprint = resolveFingerprint(input)
  return adminDb.runTransaction<ResolveResult>(async tx => {
    const [snap, auditSnap] = await tx.getAll(ref, auditRef)
    if (auditSnap.exists) {
      const m = rec(auditSnap.get('metadata'))
      if (auditSnap.get('action') === RESOLVE_RESERVATION_AUDIT_ACTION && auditSnap.get('entityId') === input.disputeId && m.fingerprint === fingerprint) {
        return { ok: true, replayed: true, disputeId: input.disputeId, basis: String(m.basis), previousState: str(m.previousState), previousAmountPaise: typeof m.previousAmountPaise === 'number' ? m.previousAmountPaise : null }
      }
      return { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for a different request.' }
    }
    if (!snap.exists) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'No such dispute.' }
    const d = snap.data() as Doc
    const orderId = str(d.orderId), ptxId = str(d.ptxId)
    const intentRef = orderId && /^[A-Za-z0-9_-]{1,200}$/.test(orderId) ? adminDb.collection('paymentIntents').doc(orderId) : null
    const rowRef = ptxId && /^ptx_[A-Za-z0-9_-]{1,150}$/.test(ptxId) ? adminDb.collection('platformTransactions').doc(ptxId) : null
    const [intentSnap, rowSnap] = await Promise.all([intentRef ? tx.get(intentRef) : Promise.resolve(null), rowRef ? tx.get(rowRef) : Promise.resolve(null)])
    if (!intentRef || !intentSnap?.exists) return { ok: false, status: 409, code: 'NO_PAYMENT_RECORD', error: 'The dispute\'s payment record could not be read — nothing was changed.' }
    const entry = rec(rec(intentSnap.get(DISPUTE_CHARGEBACKS_FIELD))[input.disputeId])
    const row = rowSnap?.exists ? rowSnap.data() as Doc : null
    const blockers = resolveBlockers({ disputeId: input.disputeId, dispute: d, entry: Object.keys(entry).length ? entry : undefined, row, req: input })
    if (blockers.length) {
      return { ok: false, status: blockers[0] === 'not_found' ? 404 : 409, code: 'NOT_RESOLVABLE', error: 'This chargeback reservation cannot be resolved — it stays in force.', blockers: blockers.map(c => ({ code: c, label: resolveBlockerLabel(c) })) }
    }
    // ── writes (no financial document is touched) ──
    const now = Timestamp.now()
    const resolution = {
      basis: input.basis, by: input.adminUid, requestId: input.requestId, at: now, auditId: auditRef.id, reason: input.reason,
      evidenceUrl: input.evidenceUrl, justification: input.justification, dashboardVerified: true,
    }
    tx.update(intentRef, {
      [`${DISPUTE_CHARGEBACKS_FIELD}.${input.disputeId}`]: { state: 'resolved', amountPaise: null, resolution, previous: entry },
      updatedAt: FieldValue.serverTimestamp(),
    })
    tx.update(ref, {
      chargebackReservationResolutions: FieldValue.arrayUnion({ ...resolution, previousState: str(entry.state), previousAmountPaise: typeof entry.amountPaise === 'number' ? entry.amountPaise : null }),
      updatedAt: FieldValue.serverTimestamp(),
    })
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: RESOLVE_RESERVATION_AUDIT_ACTION, entityType: 'dispute', entityId: input.disputeId, reason: input.reason,
      before: { reservation: entry, status: d.status ?? null, lossApplied: d.lossApplied ?? null, rowStatus: row?.status ?? null },
      after: { reservation: { state: 'resolved' } },
      metadata: {
        fingerprint, basis: input.basis, evidenceUrl: input.evidenceUrl, justification: input.justification, dashboardVerified: true, dashboardVerifiedBy: input.adminUid,
        previousState: str(entry.state), previousAmountPaise: typeof entry.amountPaise === 'number' ? entry.amountPaise : null, previousDeliveryKey: str(entry.deliveryKey),
        moneyMoved: false, outcomeChanged: false,
      },
      correlation: { orderId: orderId ?? undefined, settlementId: ptxId ?? undefined, paymentId: str(d.paymentId) ?? undefined, registrationId: str(d.registrationId) ?? undefined },
    }, auditRef.id)
    return { ok: true, replayed: false, disputeId: input.disputeId, basis: input.basis, previousState: str(entry.state), previousAmountPaise: typeof entry.amountPaise === 'number' ? entry.amountPaise : null }
  })
}
