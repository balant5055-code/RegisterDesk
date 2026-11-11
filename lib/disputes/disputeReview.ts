// P2.3 · WS4-A — Super Admin dispute REVIEW: a read-only detail view and the review ACKNOWLEDGEMENT. Server-only.
//
// The acknowledgement changes REVIEW METADATA ONLY: paymentDisputes/{id}.reviewOpen → false, plus the
// reviewAcknowledgement / reviewAcknowledgements trail, committed in ONE transaction with its audit row
// (stageAdminAudit, deterministic id from the dispute id and the request id). It never touches a settlement row, a hold,
// a reservation, a wallet, a clawback, the dispute's status, outcome, lossApplied or its review reasons (kept as evidence).
// A later webhook that finds a new problem re-opens the review exactly as before (the webhook is unchanged).
//
// It is allowed ONLY when nothing financial is left to decide (acknowledgementBlockers, re-checked inside the transaction
// against the dispute record AND its settlement row):
//   • the outcome is final (won / lost) — not open, not review;
//   • no protection is active: the record holds nothing (holdActive false) and the settlement row carries no hold for it;
//   • a lost dispute's loss IS applied (lossApplied true, the row reversed as 'disputed', no refused reversal) — or, for a
//     PARTIAL loss (WS4-F · F1), the row stays 'completed' and names ONLY this dispute in disputePartialLoss, with a summary
//     share equal to the row's and to the dispute's own negative row (partialLossAckBlockers);
//   • a won dispute never had a loss applied (that would be contradictory);
//   • every review reason is one that records evidence only (ACKNOWLEDGEABLE_REASONS — today: a `closed` event with
//     no stated outcome arriving after a final outcome). Contradictory, identity, partial-loss, refused-reversal and
//     every other reason stay unresolved (WS4-B / D / E) — they are refused here, by name.

import { createHash } from 'node:crypto'
import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { remainingReleasedNet } from '@/lib/settlements/payoutExposure'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { acknowledgementBlockers, blockerLabel, parseAcknowledgeInput, clawbackIdForRow, DISPUTE_ID_RE, ACK_HISTORY_CAP } from '@/lib/disputes/disputeReviewRules'
export { acknowledgementBlockers, blockerLabel, parseAcknowledgeInput, clawbackIdForRow, ACKNOWLEDGEABLE_REASONS } from '@/lib/disputes/disputeReviewRules'
import { partialLossRowId } from '@/lib/disputes/disputePartialLossRules'

type Doc = Record<string, unknown>

/** WS4-F (F1) — the dispute's OWN partial-loss ledger row, read only for a dispute whose loss summary is partial (else null) */
const partialRowRefOf = (disputeId: string, d: Doc) => {
  const reg = typeof d.registrationId === 'string' && /^[A-Za-z0-9_-]{1,150}$/.test(d.registrationId) ? d.registrationId : null
  return rec(d.loss).kind === 'partial' && reg ? adminDb.collection('platformTransactions').doc(partialLossRowId(reg, disputeId)) : null
}
/** undefined = not a partial loss (not read); null = read and missing */
const partialRowOf = (snap: FirebaseFirestore.DocumentSnapshot | null): Doc | null | undefined => (snap ? (snap.exists ? snap.data() as Doc : null) : undefined)

const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const iso = (v: unknown): string | null => { const t = v as { toMillis?: () => number } | null; return t && typeof t.toMillis === 'function' ? new Date(t.toMillis()).toISOString() : null }

// ─── read: the dispute detail (Super Admin) ────────────────────────────────────────────────────────────────────────

export interface DisputeDetail {
  disputeId: string
  status: string | null; outcome: string | null; phase: string | null; reasonCode: string | null
  lastEventType: string | null; lastEntityStatus: string | null
  /** as REPORTED BY THE GATEWAY — sizes the protection only, never a debit */
  disputedAmountPaise: number | null
  /** the amount the gateway's `lost` event stated (and its amount_deducted) — UNVERIFIED evidence */
  gatewayLostAmountPaise: number | null; gatewayAmountDeductedPaise: number | null
  /** RegisterDesk's own ledger: what the reversal actually debited from the organizer (authoritative) */
  organizerDebitedPaise: number | null
  exposurePaise: number | null
  protection: string | null; holdActive: boolean
  lossApplied: boolean | null; loss: { reversed: boolean | null; insolvent: boolean | null; rowStatus: string | null; at: string | null } | null; lossError: string | null
  reviewOpen: boolean; reviewReasons: string[]
  ids: { paymentId: string | null; orderId: string | null; registrationId: string | null; ptxId: string | null; organizerUid: string | null; eventSlug: string | null }
  settlement: { exists: boolean; status: string | null; releaseStatus: string | null; netSettlementPaise: number | null; holdOnRowForThisDispute: boolean; otherDisputeHolds: number; otherHolds: string[]; reservedNetPaise: number } | null
  clawback: { id: string; exists: boolean; status: string | null; reason: string | null; outstandingPaise: number | null } | null
  events: Array<{ type: string; at: string | null; entityStatus: string | null; amountPaise: number | null; phase: string | null; amountDeductedPaise: number | null }>
  acknowledgement: { eligible: boolean; blockers: Array<{ code: string; label: string }> }
  acknowledgements: Array<{ at: string | null; by: string; reason: string; requestId: string }>
  createdAt: string | null; updatedAt: string | null
}

const OTHER_HOLDS = ['releaseHold', 'approvalHold', 'integrityHold', 'cancellationHold', 'manualRefundHold'] as const

export async function readDisputeDetail(disputeId: string): Promise<DisputeDetail | null> {
  if (!DISPUTE_ID_RE.test(disputeId)) return null
  const snap = await adminDb.collection(PAYMENT_DISPUTES).doc(disputeId).get()
  if (!snap.exists) return null
  const d = snap.data() as Doc
  const ptxId = str(d.ptxId)
  const [ptxSnap, cbSnap] = ptxId
    ? await adminDb.getAll(adminDb.collection('platformTransactions').doc(ptxId), adminDb.collection('walletClawbacks').doc(clawbackIdForRow(ptxId)))
    : [null, null]
  const ptx = ptxSnap?.exists ? ptxSnap.data() as Doc : null
  const holds = rec(ptx?.disputeHolds)
  const events = Object.entries(rec(d.events)).map(([type, v]) => {
    const e = rec(v)
    return { type, at: iso(e.at), entityStatus: str(e.entityStatus), amountPaise: num(e.amountPaise), phase: str(e.phase), amountDeductedPaise: num(e.amountDeductedPaise) }
  }).sort((a, b) => String(a.at).localeCompare(String(b.at)))
  const lostEv = rec(rec(d.events).payment_dispute_lost)
  const loss = d.loss ? rec(d.loss) : null
  const pRef = partialRowRefOf(disputeId, d)
  const blockers = acknowledgementBlockers(disputeId, d, ptxId ? ptx : null, partialRowOf(pRef ? await pRef.get() : null))
  return {
    disputeId, status: str(d.status), outcome: str(d.outcome), phase: str(d.phase), reasonCode: str(d.reasonCode),
    lastEventType: str(d.lastEventType), lastEntityStatus: str(d.lastEntityStatus),
    disputedAmountPaise: num(d.amountPaise), gatewayLostAmountPaise: num(lostEv.amountPaise), gatewayAmountDeductedPaise: num(lostEv.amountDeductedPaise),
    organizerDebitedPaise: loss ? num(loss.debitedPaise) : null, exposurePaise: num(d.exposurePaise),
    protection: str(d.protection), holdActive: d.holdActive === true,
    lossApplied: typeof d.lossApplied === 'boolean' ? d.lossApplied : null,
    loss: loss ? { reversed: typeof loss.reversed === 'boolean' ? loss.reversed : null, insolvent: typeof loss.insolvent === 'boolean' ? loss.insolvent : null, rowStatus: str(loss.rowStatus), at: iso(loss.at) } : null,
    lossError: str(d.lossError),
    reviewOpen: d.reviewOpen === true, reviewReasons: Array.isArray(d.reviewReasons) ? d.reviewReasons.map(String) : [],
    ids: { paymentId: str(d.paymentId), orderId: str(d.orderId), registrationId: str(d.registrationId), ptxId, organizerUid: str(d.organizerUid), eventSlug: str(d.eventSlug) },
    settlement: ptxId ? {
      exists: !!ptx, status: str(ptx?.status), releaseStatus: str(ptx?.releaseStatus), netSettlementPaise: num(ptx?.netSettlementPaise),
      holdOnRowForThisDispute: Object.prototype.hasOwnProperty.call(holds, disputeId), otherDisputeHolds: Object.keys(holds).filter(k => k !== disputeId).length,
      otherHolds: OTHER_HOLDS.filter(k => !!ptx?.[k]),
      // what payouts currently hold back for THIS dispute (the payoutExposure rule: a reservation on a released row)
      reservedNetPaise: d.holdActive === true && d.protection === 'reservation' ? Math.min(remainingReleasedNet(ptx), Math.max(0, num(d.exposurePaise) ?? 0)) : 0,
    } : null,
    clawback: ptxId ? { id: clawbackIdForRow(ptxId), exists: !!cbSnap?.exists, status: str(cbSnap?.get('status')), reason: str(cbSnap?.get('reason')), outstandingPaise: num(cbSnap?.get('outstandingAmountPaise')) } : null,
    events,
    acknowledgement: { eligible: blockers.length === 0, blockers: blockers.map(code => ({ code, label: blockerLabel(code) })) },
    acknowledgements: (Array.isArray(d.reviewAcknowledgements) ? d.reviewAcknowledgements as Doc[] : []).map(a => ({ at: iso(a.at), by: String(a.by ?? ''), reason: String(a.reason ?? ''), requestId: String(a.requestId ?? '') })),
    createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
  }
}

// ─── write: the acknowledgement ────────────────────────────────────────────────────────────────────────────────────

export const disputeAckAuditId = (disputeId: string, requestId: string) => `dspack_${createHash('sha256').update(disputeId).digest('hex').slice(0, 24)}_${requestId}`

export type AcknowledgeInput = { disputeId: string; adminUid: string; reason: unknown; requestId: unknown }
export type AcknowledgeResult =
  | { ok: true; replayed: boolean; disputeId: string; acknowledgedReasons: string[] }
  | { ok: false; status: number; code: string; error: string; field?: string; blockers?: Array<{ code: string; label: string }> }

/** ONE transaction: re-validate the dispute AND its settlement row, then write the review metadata + its audit row. */
export async function acknowledgeDisputeReview(input: AcknowledgeInput): Promise<AcknowledgeResult> {
  const p = parseAcknowledgeInput(input)
  if (!p.ok) return { ok: false, status: 400, code: 'INVALID_INPUT', error: p.error, field: p.field }
  const ref = adminDb.collection(PAYMENT_DISPUTES).doc(p.disputeId)
  const auditRef = adminDb.collection('adminAuditLogs').doc(disputeAckAuditId(p.disputeId, p.requestId))
  return adminDb.runTransaction<AcknowledgeResult>(async tx => {
    const [snap, auditSnap] = await tx.getAll(ref, auditRef)
    if (auditSnap.exists) {
      if (auditSnap.get('action') === 'dispute.review_acknowledged' && auditSnap.get('entityId') === p.disputeId) {
        const m = rec(auditSnap.get('metadata'))
        return { ok: true, replayed: true, disputeId: p.disputeId, acknowledgedReasons: Array.isArray(m.acknowledgedReasons) ? m.acknowledgedReasons.map(String) : [] }
      }
      return { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for something else.' }
    }
    if (!snap.exists) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'No such dispute.' }
    const d = snap.data() as Doc
    const ptxId = str(d.ptxId)
    const ptxSnap = ptxId ? await tx.get(adminDb.collection('platformTransactions').doc(ptxId)) : null
    const pRef = partialRowRefOf(p.disputeId, d)
    const partialSnap = pRef ? await tx.get(pRef) : null                 // WS4-F (F1) — read before any write, in THIS transaction
    const blockers = acknowledgementBlockers(p.disputeId, d, ptxSnap?.exists ? ptxSnap.data() as Doc : null, partialRowOf(partialSnap))
    if (blockers.length) {
      return { ok: false, status: 409, code: 'NOT_ACKNOWLEDGEABLE', error: 'This dispute’s review cannot be acknowledged: something financial is still open or unresolved.', blockers: blockers.map(code => ({ code, label: blockerLabel(code) })) }
    }
    const reasons = Array.isArray(d.reviewReasons) ? d.reviewReasons.map(String) : []
    const now = Timestamp.now()
    const entry = { at: now, by: input.adminUid, reason: p.reason, requestId: p.requestId, acknowledgedReasons: reasons }
    const history = [...(Array.isArray(d.reviewAcknowledgements) ? d.reviewAcknowledgements as Doc[] : []), entry].slice(-ACK_HISTORY_CAP)
    // REVIEW METADATA ONLY — status, outcome, protection, holdActive, lossApplied and reviewReasons are left as they are
    tx.update(ref, { reviewOpen: false, reviewAcknowledgement: entry, reviewAcknowledgements: history, updatedAt: FieldValue.serverTimestamp() })
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: 'dispute.review_acknowledged', entityType: 'dispute', entityId: p.disputeId, reason: p.reason,
      before: { reviewOpen: true }, after: { reviewOpen: false },
      metadata: { requestId: p.requestId, acknowledgedReasons: reasons, status: d.status ?? null, outcome: d.outcome ?? null, lossApplied: d.lossApplied ?? null, metadataOnly: true },
      correlation: { paymentId: str(d.paymentId), orderId: str(d.orderId), registrationId: str(d.registrationId), settlementId: ptxId },
    }, auditRef.id)
    return { ok: true, replayed: false, disputeId: p.disputeId, acknowledgedReasons: reasons }
  })
}
