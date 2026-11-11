// P2.1A · platform-wide PAYOUT REQUEST totals (settlementRequests) for the Super Admin Finance Console. READ-ONLY.
//
// Before: the console read the newest 500 requests and summed THOSE — every total was silently wrong past 500. Now the
// totals are server-side aggregates over the WHOLE collection, independent of any list page:
//   per status — count()  over status == s                                   (single-field index)
//              — count()  over status == s, amountPaise >= −MAX               (numeric amounts only — (status, amountPaise))
//              — sum(amountPaise) over status == s                             (ONE sum per query: a multi-sum
//                aggregation silently drops documents lacking any of the summed fields)
// The second count detects requests whose amountPaise is missing, null or text (P2.1F correction: it was an orderBy,
// which KEEPS null and text values, so those amounts were silently left out of an "exact" sum). A bounded projection
// scan (scanWholePaise) detects fractional amounts, which no query can filter. Either defect, or a scan that hit its
// cap, makes the figures INCOMPLETE, never exact. A failed read is FAILED, never zero.
// No stored summary (it could drift); nothing is written.

import { AggregateField, type Query } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { SettlementStatus } from '@/lib/settlements/types'
import { numericAmounts, scanWholePaise, wholePaiseIssues, type WholePaiseScan } from '@/lib/settlements/payoutAmountQuality'

export const PAYOUT_STATUSES: readonly SettlementStatus[] = ['pending', 'approved', 'paid', 'rejected']

export interface PayoutTotalsStats {
  pendingCount: number; pendingPaise: number
  approvedCount: number; approvedPaise: number
  paidCount: number; paidPaise: number
  rejectedCount: number
  /** pending + approved */
  outstandingPaise: number
}

/** exact — every figure read and complete · incomplete — read, but some requests carry no usable amount (sums are
 *  lower bounds) · failed — at least one read failed: no figures are given (never zeros) */
export type FigureState = 'exact' | 'incomplete' | 'failed'

export interface PayoutTotalsRead {
  state: FigureState
  stats: PayoutTotalsStats | null
  /** why the figures are not exact (per status) */
  issues: string[]
}

/** One status's raw reads; null = that read failed. */
export interface StatusReads {
  count: number | null
  /** requests whose amountPaise is a number */
  indexedCount: number | null
  sumPaise: number | null
  /** the whole-paise scan (null = that read failed; omitted = not run) */
  wholePaise?: WholePaiseScan | null
}

/** PURE — the totals and their state from the per-status reads. */
export function composePayoutTotals(reads: Record<SettlementStatus, StatusReads>): PayoutTotalsRead {
  const issues: string[] = []
  let failed = false, incomplete = false
  for (const s of PAYOUT_STATUSES) {
    const r = reads[s]
    const needsSum = s !== 'rejected'
    if (r.count === null || (needsSum && (r.indexedCount === null || r.sumPaise === null || r.wholePaise === null))) { failed = true; issues.push(`${s}: read failed`); continue }
    if (needsSum && r.sumPaise !== null && (!Number.isSafeInteger(r.sumPaise) || r.sumPaise < 0)) { incomplete = true; issues.push(`${s}: the amount sum is not a whole number of paise`) }
    if (needsSum && r.indexedCount !== null && r.indexedCount !== r.count) {
      incomplete = true
      issues.push(`${s}: ${r.count - r.indexedCount} request(s) carry no usable amountPaise (missing, null or not a number) — the sum excludes them`)
    }
    if (needsSum && r.wholePaise) { const w = wholePaiseIssues(r.wholePaise, s); if (w.length) { incomplete = true; issues.push(...w) } }
  }
  if (failed) return { state: 'failed', stats: null, issues }
  const n = (s: SettlementStatus) => reads[s].count as number
  const p = (s: SettlementStatus) => Math.max(0, Math.round(reads[s].sumPaise ?? 0))
  const stats: PayoutTotalsStats = {
    pendingCount: n('pending'), pendingPaise: p('pending'),
    approvedCount: n('approved'), approvedPaise: p('approved'),
    paidCount: n('paid'), paidPaise: p('paid'),
    rejectedCount: n('rejected'),
    outstandingPaise: p('pending') + p('approved'),
  }
  return { state: incomplete ? 'incomplete' : 'exact', stats, issues }
}

// async + try: a failure thrown synchronously while building the query is caught exactly like a rejected read
const count = async (q: Query): Promise<number | null> => {
  try { return (await q.count().get()).data().count } catch (err) { console.error('[payoutTotals] count failed:', err); return null }
}
const sum = async (q: Query): Promise<number | null> => {
  try { return Number((await q.aggregate({ s: AggregateField.sum('amountPaise') }).get()).data().s ?? 0) } catch (err) { console.error('[payoutTotals] sum failed:', err); return null }
}

/** READ — the platform-wide payout totals (aggregate queries, in parallel) + a bounded amountPaise-only projection per summed status. */
export async function readPayoutTotals(): Promise<PayoutTotalsRead> {
  const col = adminDb.collection('settlementRequests')
  const entries = await Promise.all(PAYOUT_STATUSES.map(async s => {
    const base = col.where('status', '==', s)
    if (s === 'rejected') return [s, { count: await count(base), indexedCount: null, sumPaise: null }] as const
    const indexed = (() => { try { return numericAmounts(base) } catch (err) { console.error('[payoutTotals] query failed:', err); return null } })()
    const whole = async (): Promise<WholePaiseScan | null> => { try { return await scanWholePaise(base) } catch (err) { console.error('[payoutTotals] whole-paise scan failed:', err); return null } }
    const [c, ic, sp, wp] = await Promise.all([count(base), indexed ? count(indexed) : Promise.resolve(null), sum(base), whole()])
    return [s, { count: c, indexedCount: ic, sumPaise: sp, wholePaise: wp }] as const
  }))
  return composePayoutTotals(Object.fromEntries(entries) as Record<SettlementStatus, StatusReads>)
}

// ─── List pages (display only — never a source of totals) ─────────────────────────────────────────

/** The open queue is read whole (bounded by this cap; over it the response says truncated). */
export const OPEN_QUEUE_CAP = 500
export const HISTORY_PAGE_MAX = 200

export type PayoutListScope = 'open' | 'all'

export interface PayoutListPage<T> { rows: T[]; nextCursor: string | null; truncated: boolean }

/**
 * READ — one list page of payout requests.
 *   open — every pending / approved request (equality `in`, no composite index), newest first, up to OPEN_QUEUE_CAP
 *          (truncated = more exist; the totals above are unaffected)
 *   all  — the whole history, newest first, cursor-paged by document id (requestedAt order; (requestedAt) single-field)
 * Throws on a read failure (the caller answers an error, never an empty page). 'INVALID_CURSOR' for an unknown cursor.
 */
export async function readPayoutListPage(input: { scope: PayoutListScope; cursor?: string | null; limit?: number }):
  Promise<PayoutListPage<FirebaseFirestore.QueryDocumentSnapshot>> {
  const col = adminDb.collection('settlementRequests')
  if (input.scope === 'open') {
    const snap = await col.where('status', 'in', ['pending', 'approved']).limit(OPEN_QUEUE_CAP + 1).get()
    const ms = (d: FirebaseFirestore.QueryDocumentSnapshot) => (d.get('requestedAt') as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
    const docs = snap.docs.slice(0, OPEN_QUEUE_CAP).sort((a, b) => ms(b) - ms(a))
    return { rows: docs, nextCursor: null, truncated: snap.size > OPEN_QUEUE_CAP }
  }
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), HISTORY_PAGE_MAX)
  let q = col.orderBy('requestedAt', 'desc')
  if (input.cursor) {
    const c = await col.doc(input.cursor).get()
    if (!c.exists) throw new Error('INVALID_CURSOR')
    q = q.startAfter(c)
  }
  const snap = await q.limit(limit + 1).get()
  const rows = snap.docs.slice(0, limit)
  return { rows, nextCursor: snap.size > limit ? rows[rows.length - 1].id : null, truncated: false }
}
