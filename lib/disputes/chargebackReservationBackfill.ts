// P2.3 · WS4-H (H2) — HISTORICAL chargeback reservation inventory + backfill. Server-only. DRY-RUN BY DEFAULT.
//
//   inventory  (dryRun: true — the default) reads and classifies (chargebackReservationBackfillRules) and writes NOTHING
//   backfill   (dryRun: false) — per dispute ONE transaction on its payment intent (the document every refund / webhook
//              reservation transaction serializes on): re-reads the dispute, its immutable LOST deliveries, the intent and the
//              settlement row, re-classifies on those fresh reads, and writes ONLY a missing entry:
//                safe_to_backfill → { state: 'pending', amountPaise, … source: 'ws4h_backfill' }
//                ambiguous        → { state: 'ambiguous', … }   (fail closed)
//              never over an existing entry (any state, a resolved one included), never for a confirmed loss, never a
//              wallet / ledger / clawback / refund / payout write, never a release. Re-running writes nothing new.
// Candidates (bounded, single-field array-contains — the automatic index): disputes whose review records a partial LOST, a LOST
// after a WON or a changed LOST amount.
//
// It is NOT wired to any schedule or route. Running it against production data needs a separate, explicit approval.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { DELIVERIES } from '@/lib/disputes/paymentDisputes'
import { DISPUTE_CHARGEBACKS_FIELD } from '@/lib/refunds/refundOperations'
import { classifyHistoricalChargeback, type HistoricalClassification, type HistoricalClass } from '@/lib/disputes/chargebackReservationBackfillRules'

type Doc = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

export const BACKFILL_CANDIDATE_REASONS = ['partial_or_mismatched_dispute_amount', 'lost_after_won', 'lost_amount_changed'] as const
export const BACKFILL_MAX = 500

export interface BackfillReport {
  dryRun: boolean
  candidates: number
  capped: boolean
  counts: Record<HistoricalClass, number>
  written: number
  items: Array<HistoricalClassification & { written: boolean }>
}

const LOST_DELIVERIES_LIMIT = 20
const readFor = async (reader: Pick<FirebaseFirestore.Transaction, 'get'> | null, disputeId: string) => {
  const g = <T extends FirebaseFirestore.DocumentReference | FirebaseFirestore.Query>(x: T) => (reader ? reader.get(x as never) : (x as unknown as { get: () => Promise<unknown> }).get()) as Promise<T extends FirebaseFirestore.Query ? FirebaseFirestore.QuerySnapshot : FirebaseFirestore.DocumentSnapshot>
  const ref = adminDb.collection(PAYMENT_DISPUTES).doc(disputeId)
  const snap = await g(ref)
  if (!snap.exists) return null
  const d = snap.data() as Doc
  const orderId = str(d.orderId), ptxId = str(d.ptxId)
  const intentRef = orderId && /^[A-Za-z0-9_-]{1,200}$/.test(orderId) ? adminDb.collection('paymentIntents').doc(orderId) : null
  const rowRef = ptxId && /^ptx_[A-Za-z0-9_-]{1,150}$/.test(ptxId) ? adminDb.collection('platformTransactions').doc(ptxId) : null
  const [intentSnap, rowSnap, delSnap] = await Promise.all([
    intentRef ? g(intentRef) : Promise.resolve(null), rowRef ? g(rowRef) : Promise.resolve(null),
    g(ref.collection(DELIVERIES).where('eventType', '==', 'payment.dispute.lost').limit(LOST_DELIVERIES_LIMIT)),
  ])
  return {
    d, intentRef, intent: intentSnap?.exists ? intentSnap.data() as Doc : null, row: rowSnap?.exists ? rowSnap.data() as Doc : null,
    deliveries: delSnap.docs.map(x => ({ id: x.id, eventType: x.get('eventType'), amountPaise: x.get('amountPaise'), amountDeductedPaise: x.get('amountDeductedPaise'), entityStatus: x.get('entityStatus') })),
  }
}

/** Inventory (dry-run, the default) or backfill (dryRun: false). `disputeIds` limits it to those disputes. */
export async function backfillChargebackReservations(opts: { dryRun?: boolean; limit?: number; disputeIds?: string[] } = {}): Promise<BackfillReport> {
  const dryRun = opts.dryRun !== false
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? BACKFILL_MAX)), BACKFILL_MAX)
  let ids: string[], capped = false
  if (opts.disputeIds?.length) ids = [...new Set(opts.disputeIds.filter(x => /^[A-Za-z0-9_-]{1,100}$/.test(x)))].slice(0, limit)
  else {
    const snaps = await Promise.all(BACKFILL_CANDIDATE_REASONS.map(r => adminDb.collection(PAYMENT_DISPUTES).where('reviewReasons', 'array-contains', r).limit(limit + 1).get()))
    capped = snaps.some(s => s.size > limit)
    ids = [...new Set(snaps.flatMap(s => s.docs.slice(0, limit).map(x => x.id)))].sort().slice(0, limit)
  }
  const counts = { safe_to_backfill: 0, already_confirmed: 0, already_reserved: 0, ambiguous: 0, insufficient_evidence: 0, no_lost_evidence: 0 } as Record<HistoricalClass, number>
  const items: BackfillReport['items'] = []
  let written = 0
  for (const disputeId of ids) {
    let item: HistoricalClassification & { written: boolean }
    if (dryRun) {
      const r = await readFor(null, disputeId)
      if (!r) continue
      item = { ...classifyHistoricalChargeback({ disputeId, dispute: r.d, deliveries: r.deliveries, intent: r.intent, row: r.row }), written: false }
    } else {
      item = await adminDb.runTransaction(async tx => {
        const r = await readFor(tx, disputeId)                                   // fresh reads, recomputed on every retry
        if (!r) return { disputeId, class: 'no_lost_evidence' as const, why: 'dispute_missing', entry: null, lostDeliveries: 0, amountPaise: null, written: false }
        const c = classifyHistoricalChargeback({ disputeId, dispute: r.d, deliveries: r.deliveries, intent: r.intent, row: r.row })
        // only a MISSING entry is ever written (the classifier returns already_reserved for any existing one)
        if (c.entry && r.intentRef && (c.class === 'safe_to_backfill' || c.class === 'ambiguous')) {
          tx.update(r.intentRef, {
            [`${DISPUTE_CHARGEBACKS_FIELD}.${disputeId}`]: { ...c.entry, recordedAt: Timestamp.now(), eventType: 'payment.dispute.lost', source: 'ws4h_backfill' },
            updatedAt: FieldValue.serverTimestamp(),
          })
          return { ...c, written: true }
        }
        return { ...c, written: false }
      })
    }
    counts[item.class]++
    if (item.written) written++
    items.push(item)
  }
  return { dryRun, candidates: ids.length, capped, counts, written, items }
}
