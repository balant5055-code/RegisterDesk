// F-01 follow-up · READ-ONLY release-eligibility evidence for REPORTS (release preview, stuck-release report,
// operations health). Server-only. Writes nothing.
//
// The release job decides approval / integrity holds inside each row's release transaction
// (lib/settlements/releaseFunds.ts). A report cannot open a transaction per row, so it reads the SAME evidence
// in batches (the registration; the payment intent only when the registration is missing) and applies the SAME
// pure rule (decideApprovalAtRelease). A report therefore never presents a row as releasable that the job would
// hold. It is a point-in-time view: the job re-decides on its own transactional reads.

import { adminDb } from '@/lib/firebase/admin'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import {
  decideApprovalAtRelease, isRegistrationSettlementRow, ledgerIntentId, heldRowKinds,
  type ApprovalReleaseDecision,
} from '@/lib/settlements/approvalHold'

const GET_ALL_CHUNK = 100

async function getAllChunked(paths: string[]): Promise<Map<string, FirebaseFirestore.DocumentSnapshot>> {
  const out = new Map<string, FirebaseFirestore.DocumentSnapshot>()
  for (let i = 0; i < paths.length; i += GET_ALL_CHUNK) {
    const snaps = await adminDb.getAll(...paths.slice(i, i + GET_ALL_CHUNK).map(p => adminDb.doc(p)))
    for (const s of snaps) out.set(s.ref.path, s)
  }
  return out
}

/** The release job's approval / integrity decision for each row (keyed by ledger row id). Read errors propagate. */
export async function decideApprovalForRows(
  rows: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
): Promise<Map<string, ApprovalReleaseDecision>> {
  // Rows already carrying a hold marker are decided by the marker alone (no read), exactly as in the job.
  const regRows = rows.filter(r => !r.data.approvalHold && !r.data.integrityHold && isRegistrationSettlementRow(r.id, r.data))
  const regs = await getAllChunked([...new Set(regRows.map(r => `registrations/${r.data.sourceId as string}`))])
  const missing = regRows.filter(r => !regs.get(`registrations/${r.data.sourceId as string}`)?.exists)
  const intentPaths = [...new Set(missing.map(r => ledgerIntentId(r.data)).filter((id): id is string => !!id).map(id => `paymentIntents/${id}`))]
  const intents = await getAllChunked(intentPaths)

  const out = new Map<string, ApprovalReleaseDecision>()
  for (const r of rows) {
    const reg = isRegistrationSettlementRow(r.id, r.data) ? regs.get(`registrations/${r.data.sourceId as string}`) : undefined
    const intentId = reg && !reg.exists ? ledgerIntentId(r.data) : null
    const intent = intentId ? intents.get(`paymentIntents/${intentId}`) : undefined
    out.set(r.id, decideApprovalAtRelease({
      docId: r.id, row: r.data,
      registration: reg ? { exists: reg.exists, status: reg.get('status') } : null,
      intent: intent ? { exists: intent.exists, data: intent.data() } : null,
    }))
  }
  return out
}

/** Held completed settlement rows read for the breakdown below; beyond this the counts are lower bounds. */
export const HELD_BREAKDOWN_SCAN_CAP = 2_000

export interface HeldSettlementBreakdown {
  /** Rows carrying a refund-review hold (releaseHold.reason 'refund_review'). */
  refundReview:     number
  /** Rows awaiting organizer approval (approvalHold). */
  awaitingApproval: number
  /** Rows held for integrity review (integrityHold: registration missing, approval unverified). */
  integrity:        number
  /** Held rows carrying none of the three (manual-refund holds, refund-reversal-pending holds, legacy). */
  other:            number
  scanned:          number
  /** More held rows exist than were read: every count is a lower bound. */
  capped:           boolean
}

/**
 * READ-ONLY — the held COMPLETED settlement rows by kind. A row with several holds counts in each of them
 * (e.g. awaiting approval AND under refund review); `other` counts only rows with none of the three. Reversed
 * rows are excluded: they are never releasable, whatever hold marker they keep as history.
 */
/** PURE — F-10: is this ledger row held by an open payment dispute (F-09 disputeHolds; its releaseStatus stays 'pending')? */
export const isDisputeHeldRow = (row: Record<string, unknown> | undefined | null): boolean =>
  !!row && Object.keys(((row.disputeHolds ?? {}) as object)).length > 0

/**
 * F-10 — settlements held by an open payment dispute (F-09: paymentDisputes with an active HOLD — the row itself stays
 * 'pending', so the held-row scan below never sees it). Server-side count; -1 when the count cannot be read.
 */
export async function countDisputeHeldSettlements(): Promise<number> {
  try {
    const s = await adminDb.collection(PAYMENT_DISPUTES).where('holdActive', '==', true).where('protection', '==', 'hold').count().get()
    return s.data().count
  } catch { return -1 }
}

export async function readHeldSettlementBreakdown(cap = HELD_BREAKDOWN_SCAN_CAP): Promise<HeldSettlementBreakdown> {
  const snap = await adminDb.collection('platformTransactions')
    .where('releaseStatus', '==', 'held').where('status', '==', 'completed')
    .select('releaseHold', 'approvalHold', 'integrityHold')
    .limit(cap + 1).get()
  const docs = snap.docs.slice(0, cap)
  const b: HeldSettlementBreakdown = { refundReview: 0, awaitingApproval: 0, integrity: 0, other: 0, scanned: docs.length, capped: snap.size > cap }
  for (const d of docs) {
    const k = heldRowKinds(d.data())
    if (k.refundReview) b.refundReview++
    if (k.awaitingApproval) b.awaitingApproval++
    if (k.integrity) b.integrity++
    if (k.other) b.other++
  }
  return b
}
