// F-07 · M3 — the HISTORICAL cancellation-exposure report. Server-only and strictly READ-ONLY.
//
// Owner decision (M3): a read-only report FIRST — no backfill, no hold, no ledger / registration / wallet change. A
// paid registration cancelled BEFORE F-07 carries no cancellation liability, so its settlement can still be released
// (or was released, maybe withdrawn). This report finds every such case so a Super Admin can review it.
//
// What it scans (equality queries + document-id pages; no composite index; only get / getAll / query reads):
//   • registrations with status 'cancelled' whose payment still stands (paid / captured / refund in flight, amount > 0);
//   • confirmed / pending registrations of events whose lifecycle is 'cancelled' (same payment test);
// excluding every registration already covered by an F-07 liability (registrationCancellationLiabilities/{id}, any
// status — an open one is protected, a resolved one was decided by a Super Admin).
//
// Each finding is classified from its settlement row (platformTransactions/ptx_{registrationId}):
//   unreleased_releasable  — completed, pending, no hold: the release job WILL release it (highest risk);
//   unreleased_held_other  — completed and held by another hold (refund review, approval, integrity, manual refund);
//   released               — released to the organizer's available balance;
//   possibly_withdrawn     — released, and the organizer has a PAID payout request at or after the release time;
//   ledger_reversed        — refunded / disputed: no organizer money remains;
//   no_ledger_row          — never credited (a deferred credit is held at credit time by F-07);
//   ledger_unknown         — any other row state.
// It is NEVER run against production by this codebase; there is no route for it. Use it on a copy or the emulator.

import { FieldPath } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { isPaidForLiability, registrationOrderId, CANCELLATION_LIABILITIES } from '@/lib/registrations/cancellationLiability'

export type ExposureCategory =
  | 'unreleased_releasable' | 'unreleased_held_other' | 'released' | 'possibly_withdrawn'
  | 'ledger_reversed' | 'no_ledger_row' | 'ledger_unknown'

export interface ExposureFinding {
  registrationId: string
  source: 'registration_cancelled' | 'event_cancelled'
  category: ExposureCategory
  eventSlug: string | null
  organizerUid: string | null
  registrationStatus: string | null
  paymentStatus: string | null
  paymentId: string | null
  orderId: string | null
  chargedPaise: number | null
  ledger: { txId: string; status: string | null; releaseStatus: string | null; netSettlementPaise: number | null; releasedAt: string | null } | null
  holds: string[]
  /** For released rows: paid payout requests of the organizer at / after the release (ids). */
  payoutsAfterRelease: string[]
}

const HOLD_FIELDS = ['releaseHold', 'approvalHold', 'integrityHold', 'manualRefundHold', 'cancellationHold'] as const
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const millis = (v: unknown): number | null => (v && typeof (v as { toMillis?: () => number }).toMillis === 'function' ? (v as { toMillis: () => number }).toMillis() : null)
const iso = (v: unknown): string | null => { const m = millis(v); return m === null ? null : new Date(m).toISOString() }

/** PURE — the category of one unprotected paid registration. */
export function classifyCancellationExposure(input: {
  ptx: Record<string, unknown> | null
  paidPayoutTimesMs: number[]
}): { category: ExposureCategory; holds: string[]; payoutsAfterRelease: number } {
  const p = input.ptx
  if (!p) return { category: 'no_ledger_row', holds: [], payoutsAfterRelease: 0 }
  const holds = HOLD_FIELDS.filter(k => !!p[k])
  if (p.status === 'refunded' || p.status === 'disputed') return { category: 'ledger_reversed', holds, payoutsAfterRelease: 0 }
  if (p.status !== 'completed') return { category: 'ledger_unknown', holds, payoutsAfterRelease: 0 }
  if (p.releaseStatus === 'released') {
    const releasedMs = millis(p.releasedAt)
    const after = releasedMs === null ? input.paidPayoutTimesMs.length : input.paidPayoutTimesMs.filter(t => t >= releasedMs).length
    return { category: after > 0 ? 'possibly_withdrawn' : 'released', holds, payoutsAfterRelease: after }
  }
  if (p.releaseStatus === 'held' || holds.length) return { category: 'unreleased_held_other', holds, payoutsAfterRelease: 0 }
  if (p.releaseStatus === 'pending' || p.releaseStatus === undefined) return { category: 'unreleased_releasable', holds, payoutsAfterRelease: 0 }
  return { category: 'ledger_unknown', holds, payoutsAfterRelease: 0 }
}

export interface ExposureReport {
  generatedAt: string
  findings: ExposureFinding[]
  totals: Record<ExposureCategory, { count: number; chargedPaise: number; netSettlementPaise: number }>
  scanned: { cancelledRegistrations: number; cancelledEvents: number; eventRegistrations: number }
}

/** READ-ONLY. Optional filters only narrow the scan (organizer / event-slug prefix). */
export async function buildCancellationExposureReport(opts: { organizerUid?: string; eventSlugPrefix?: string; pageSize?: number } = {}): Promise<ExposureReport> {
  const pageSize = Math.min(Math.max(opts.pageSize ?? 200, 1), 500)
  const findings: ExposureFinding[] = []
  const payoutCache = new Map<string, Array<{ id: string; ms: number }>>()
  const scanned = { cancelledRegistrations: 0, cancelledEvents: 0, eventRegistrations: 0 }
  const keep = (r: Record<string, unknown>) =>
    isPaidForLiability(r) && (!opts.organizerUid || r.organizerUid === opts.organizerUid)
    && (!opts.eventSlugPrefix || String(r.eventSlug ?? '').startsWith(opts.eventSlugPrefix))
  const payoutsOf = async (uid: string) => {
    if (!payoutCache.has(uid)) {
      const snap = await adminDb.collection('settlementRequests').where('organizerUid', '==', uid).where('status', '==', 'paid').get()
      payoutCache.set(uid, snap.docs.map(d => ({ id: d.id, ms: millis(d.get('paidAt')) ?? millis(d.get('updatedAt')) ?? 0 })))
    }
    return payoutCache.get(uid)!
  }
  const classify = async (docs: FirebaseFirestore.QueryDocumentSnapshot[], source: ExposureFinding['source']) => {
    const regs = docs.filter(d => keep(d.data()))
    if (!regs.length) return
    const [ptxs, liabs] = await Promise.all([
      adminDb.getAll(...regs.map(d => adminDb.collection('platformTransactions').doc(`ptx_${d.id}`))),
      adminDb.getAll(...regs.map(d => adminDb.collection(CANCELLATION_LIABILITIES).doc(d.id))),
    ])
    for (let i = 0; i < regs.length; i++) {
      if (liabs[i].exists) continue                                        // covered by F-07
      const r = regs[i].data()
      const p = ptxs[i].exists ? ptxs[i].data() as Record<string, unknown> : null
      const uid = str(r.organizerUid)
      const payouts = p?.releaseStatus === 'released' && uid ? await payoutsOf(uid) : []
      const c = classifyCancellationExposure({ ptx: p, paidPayoutTimesMs: payouts.map(x => x.ms) })
      const releasedMs = millis(p?.releasedAt)
      findings.push({
        registrationId: regs[i].id, source, category: c.category,
        eventSlug: str(r.eventSlug), organizerUid: uid, registrationStatus: str(r.status), paymentStatus: str(r.paymentStatus),
        paymentId: str(r.paymentId), orderId: registrationOrderId(r), chargedPaise: num(r.amount),
        ledger: p ? { txId: `ptx_${regs[i].id}`, status: str(p.status), releaseStatus: str(p.releaseStatus), netSettlementPaise: num(p.netSettlementPaise), releasedAt: iso(p.releasedAt) } : null,
        holds: c.holds,
        payoutsAfterRelease: c.category === 'possibly_withdrawn' ? payouts.filter(x => releasedMs === null || x.ms >= releasedMs).map(x => x.id) : [],
      })
    }
  }
  // 1. cancelled registrations, paged by document id
  let cursor: string | null = null
  for (;;) {
    let q = adminDb.collection('registrations').where('status', '==', 'cancelled').orderBy(FieldPath.documentId()).limit(pageSize)
    if (cursor) q = q.startAfter(cursor)
    const page = await q.get()
    scanned.cancelledRegistrations += page.size
    await classify(page.docs, 'registration_cancelled')
    if (page.size < pageSize) break
    cursor = page.docs[page.size - 1].id
  }
  // 2. confirmed / pending registrations of cancelled events
  let evCursor: string | null = null
  for (;;) {
    let q = adminDb.collection('events').where('lifecycleStatus', '==', 'cancelled').orderBy(FieldPath.documentId()).limit(pageSize)
    if (evCursor) q = q.startAfter(evCursor)
    const page = await q.get()
    for (const ev of page.docs) {
      if (opts.eventSlugPrefix && !ev.id.startsWith(opts.eventSlugPrefix)) continue
      if (opts.organizerUid && ev.get('uid') !== opts.organizerUid) continue
      scanned.cancelledEvents++
      let rCursor: string | null = null
      for (;;) {
        let rq = adminDb.collection('registrations').where('eventSlug', '==', ev.id).orderBy(FieldPath.documentId()).limit(pageSize)
        if (rCursor) rq = rq.startAfter(rCursor)
        const rp = await rq.get()
        scanned.eventRegistrations += rp.size
        await classify(rp.docs.filter(d => d.get('status') === 'confirmed' || d.get('status') === 'pending'), 'event_cancelled')
        if (rp.size < pageSize) break
        rCursor = rp.docs[rp.size - 1].id
      }
    }
    if (page.size < pageSize) break
    evCursor = page.docs[page.size - 1].id
  }
  const cats: ExposureCategory[] = ['unreleased_releasable', 'unreleased_held_other', 'released', 'possibly_withdrawn', 'ledger_reversed', 'no_ledger_row', 'ledger_unknown']
  const totals = Object.fromEntries(cats.map(c => [c, { count: 0, chargedPaise: 0, netSettlementPaise: 0 }])) as ExposureReport['totals']
  for (const f of findings) {
    totals[f.category].count++
    totals[f.category].chargedPaise += f.chargedPaise ?? 0
    totals[f.category].netSettlementPaise += f.ledger?.netSettlementPaise ?? 0
  }
  return { generatedAt: new Date().toISOString(), findings, totals, scanned }
}
