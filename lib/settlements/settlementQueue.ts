// P2.1C · Settlement Queue — the READ-ONLY page and filtered totals over the authoritative ledger. Server-only.
//
//   rows    — platformTransactions (one queue row = one original ledger row), cursor-paged with a document-id
//             tie-break; the browser never receives more than one page.
//   joins   — per page only: settlementReleases by transactionId (released amount, clawback recovered at release),
//             organizer / event names. A released row WITHOUT its release record (deleting an event / organizer purges
//             them) is shown "Release record missing" — the row is incomplete, never 0.
//   totals  — server-side count() and sum(netSettlementPaise) over the SAME query the list pages, each a Metric
//             (exact / incomplete / lower_bound / failed); never summed from page rows.
//   dispute — the Dispute-hold filter reads the active dispute holds (paymentDisputes, the P2.1B source, capped at
//             QUEUE_DISPUTE_CAP) and their rows, then applies the same filters over that bounded set; beyond the cap
//             every figure is a LOWER BOUND.
// Writes nothing (no set / update / delete / transaction) — pinned by a source-text test.

import type { Query, DocumentSnapshot } from 'firebase-admin/firestore'
import { AggregateField, FieldPath, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { composeCountMetric, composeSumMetric, failedMetric, type Metric, type Read } from '@/lib/finance/metric'
import { releaseCutoff } from '@/lib/settlements/releasePreview'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import {
  LEDGER, QUEUE_DISPUTE_CAP, compareForQueue, cursorValueOf, deriveQueueStatus, encodeCursor, holdKindsOf, intOrNull,
  isAfterCursor, queueAmounts, rowMatchesPlan, tsMs,
  type HoldKind, type QueueAmounts, type QueuePlan, type QueueStatus,
} from '@/lib/settlements/settlementQueueRules'

type Row = Record<string, unknown>
type RowState = 'exact' | 'incomplete' | 'failed'

export interface QueueRow {
  id: string
  organizer: { uid: string | null; name: string | null }
  event: { id: string | null; type: string | null; name: string | null }
  sourceType: string | null
  sourceId: string | null
  gatewayPaymentId: string | null
  /** payment date (ISO) — the start of the settlement period */
  paidAt: string | null
  /** paidAt + the CURRENT hold period (labelled "under current settings") */
  earliestReleaseAt: string | null
  createdAt: string | null
  updatedAt: string | null
  status: QueueStatus
  holdKinds: HoldKind[]
  ledgerStatus: string | null
  releaseStatus: string | null
  amounts: Omit<QueueAmounts, 'issues'>
  /** settlementReleases.amountPaise — 0 before release; null when the record is missing / unreadable */
  releasedPaise: number | null
  /** settlementReleases.recoveredClawbackPaise — null before release, or when not recorded */
  clawbackPaise: number | null
  release: 'not_released' | 'joined' | 'missing' | 'failed'
  state: RowState
  issues: string[]
}

export interface SettlementQueueResult {
  list: { state: 'exact' | 'failed'; rows: QueueRow[]; nextCursor: string | null; error: string | null }
  totals: { count: Metric; net: Metric }
  /** why the list cannot show every counted row (e.g. rows without a payment date in date order) */
  listIssues: string[]
  mode: QueuePlan['mode']
  readAt: string
  /** the current settlement hold, in hours (null when the setting could not be read) */
  holdHours: number | null
  dispute: { read: number; capped: boolean; cap: number } | null
}

// ─── reads (async + try: every failure becomes a null read → a FAILED figure, never 0) ─────────────────────────────

const count = async (q: Query | null): Promise<Read> => {
  if (!q) return null
  try { return (await q.count().get()).data().count } catch (err) { console.error('[settlementQueue] count failed:', err); return null }
}
const sum = async (q: Query | null, field: string): Promise<Read> => {
  if (!q) return null
  try { return Number((await q.aggregate({ s: AggregateField.sum(field) }).get()).data().s ?? 0) } catch (err) { console.error(`[settlementQueue] sum ${field} failed:`, err); return null }
}
const build = <T>(f: () => T): T | null => { try { return f() } catch (err) { console.error('[settlementQueue] query build failed:', err); return null } }

const iso = (v: unknown): string | null => { const ms = tsMs(v); return ms === null ? null : new Date(ms).toISOString() }
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const rec = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {})
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 240)

/** The base ledger query for a plan (filters only — no order, no cursor). */
export function baseQuery(p: QueuePlan): Query {
  let q: Query = adminDb.collection(LEDGER)
  if (p.organizerUid) q = q.where('organizerUid', '==', p.organizerUid)
  if (p.eventId) q = q.where('entityId', '==', p.eventId)
  q = q.where('releaseStatus', 'in', p.releaseStates)
  if (p.rangeField === 'paidAt') {
    if (p.range.fromMs !== null) q = q.where('paidAt', '>=', Timestamp.fromMillis(p.range.fromMs))
    if (p.range.toMs !== null) q = q.where('paidAt', '<', Timestamp.fromMillis(p.range.toMs))
  } else if (p.rangeField === 'netSettlementPaise') {
    if (p.minPaise !== null) q = q.where('netSettlementPaise', '>=', p.minPaise)
    if (p.maxPaise !== null) q = q.where('netSettlementPaise', '<=', p.maxPaise)
  }
  return q
}

const NET_BASIS = 'Σ organizer net (platformTransactions.netSettlementPaise) over every row matching the filters — before refund reversals'
const COUNT_BASIS = 'Count of ledger settlement rows matching the filters (platformTransactions, releaseStatus in the selected states)'

/**
 * P2.1D review · TYPE-BOUND filters (Firestore range filters match one value type only):
 *   numericNet — rows whose netSettlementPaise is a NUMBER (the completeness check of Σ net: orderBy(net) also includes
 *                null, which sum() silently skips, and strings);
 *   listable   — the rows the list's order can page through: a date order lists only rows whose paidAt is a TIMESTAMP,
 *                an amount order only rows whose net is a NUMBER. Without it a row with a null / malformed sort value is
 *                listed but cannot carry a cursor — pagination would stop at it, silently. The rows left out are counted
 *                and named (listIssues), never dropped silently. A range on the sort field is already type-bound.
 */
const EARLIEST = Timestamp.fromMillis(-62_135_596_800_000)   // 0001-01-01 — every timestamp is ≥ it
const numericNet = (q: Query): Query => q.where('netSettlementPaise', '>=', -Number.MAX_VALUE)
function listable(q: Query, p: QueuePlan): Query {
  if (p.sortField === 'paidAt' && p.rangeField !== 'paidAt') return q.where('paidAt', '>=', EARLIEST)
  if (p.sortField === 'netSettlementPaise' && p.rangeField !== 'netSettlementPaise') return numericNet(q)
  return q
}

async function ledgerTotals(p: QueuePlan): Promise<{ count: Metric; net: Metric; listIssues: string[] }> {
  const base = build(() => baseQuery(p))
  const [c, netSum, numeric, reachable] = await Promise.all([
    // a date range: count through the list index (every row in range has a payment date)
    p.rangeField === 'paidAt' ? count(build(() => base!.orderBy('paidAt', 'desc'))) : count(base),
    sum(base, 'netSettlementPaise'),
    // completeness of Σ net: the rows whose net is a number (with a date range: a second range field, served by the
    // declared (…, releaseStatus, paidAt, netSettlementPaise) index)
    count(build(() => numericNet(base!))),
    // how many rows the list's order can reach (the same type-bound filter the list uses)
    p.rangeField === p.sortField ? Promise.resolve<Read>(null) : count(build(() => listable(base!, p).orderBy(p.sortField, 'desc'))),
  ])
  const listIssues: string[] = []
  if (typeof c === 'number' && typeof reachable === 'number' && reachable < c) {
    listIssues.push(p.sortField === 'paidAt'
      ? `${c - reachable} matching settlement(s) have no payment date, so date order cannot list them — sort by amount to see them.`
      : `${c - reachable} matching settlement(s) have no usable organizer net, so amount order cannot list them — sort by date to see them.`)
  }
  return {
    count: composeCountMetric(COUNT_BASIS, c),
    net: composeSumMetric({ basis: NET_BASIS, count: c, indexedCount: numeric, sums: [{ label: 'organizer net', value: netSum }] }),
    listIssues,
  }
}

async function ledgerPage(p: QueuePlan): Promise<{ docs: Array<{ id: string; data: Row }>; more: boolean }> {
  let q = listable(baseQuery(p), p).orderBy(p.sortField, 'desc').orderBy(FieldPath.documentId(), 'desc')
  if (p.cursor) {
    const v = typeof p.cursor.v === 'number' ? p.cursor.v : new Timestamp(p.cursor.v.s, p.cursor.v.n)
    q = q.startAfter(v, p.cursor.id)
  }
  const snap = await q.limit(p.pageSize + 1).get()
  const docs = snap.docs.map(d => ({ id: d.id, data: d.data() as Row }))
  return { docs: docs.slice(0, p.pageSize), more: docs.length > p.pageSize }
}

/** Dispute mode — the active dispute holds (capped), their rows, the plan's filters over that bounded set. */
async function disputeSet(p: QueuePlan): Promise<{ rows: Array<{ id: string; data: Row }>; read: number; capped: boolean; missingRows: number }> {
  const snap = await adminDb.collection(PAYMENT_DISPUTES).where('holdActive', '==', true).where('protection', '==', 'hold').limit(QUEUE_DISPUTE_CAP + 1).get()
  const capped = snap.size > QUEUE_DISPUTE_CAP
  const ids = [...new Set(snap.docs.slice(0, QUEUE_DISPUTE_CAP).map(d => d.get('ptxId')).filter((x): x is string => typeof x === 'string' && x.length > 0))]
  const rows: Array<{ id: string; data: Row }> = []
  let missingRows = 0
  for (let i = 0; i < ids.length; i += 100) {
    for (const s of await adminDb.getAll(...ids.slice(i, i + 100).map(id => adminDb.collection(LEDGER).doc(id)))) {
      if (!s.exists) { missingRows++; continue }
      const data = s.data() as Row
      if (rowMatchesPlan(data, p)) rows.push({ id: s.id, data })
    }
  }
  return { rows, read: Math.min(snap.size, QUEUE_DISPUTE_CAP), capped, missingRows }
}

// ─── per-page joins ───────────────────────────────────────────────────────────────────────────────────────────────

type ReleaseJoin = Map<string, Array<{ amountPaise: unknown; recoveredClawbackPaise: unknown }>> | null

async function releasesFor(ids: string[]): Promise<ReleaseJoin> {
  const out: NonNullable<ReleaseJoin> = new Map()
  if (!ids.length) return out
  try {
    for (let i = 0; i < ids.length; i += 30) {
      const snap = await adminDb.collection('settlementReleases').where('transactionId', 'in', ids.slice(i, i + 30)).get()
      for (const d of snap.docs) {
        const t = d.get('transactionId') as string
        out.set(t, [...(out.get(t) ?? []), { amountPaise: d.get('amountPaise'), recoveredClawbackPaise: d.get('recoveredClawbackPaise') }])
      }
    }
    return out
  } catch (err) { console.error('[settlementQueue] release join failed:', err); return null }
}

async function namesFor(rows: Array<{ data: Row }>): Promise<{ org: Map<string, string | null>; ent: Map<string, string | null>; ok: boolean }> {
  const org = new Map<string, string | null>(), ent = new Map<string, string | null>()
  const uids = [...new Set(rows.map(r => str(r.data.organizerUid)).filter((x): x is string => !!x))]
  const evs = [...new Set(rows.filter(r => r.data.entityType !== 'campaign').map(r => str(r.data.entityId)).filter((x): x is string => !!x))]
  const camps = [...new Set(rows.filter(r => r.data.entityType === 'campaign').map(r => str(r.data.entityId)).filter((x): x is string => !!x))]
  try {
    const get = (col: string, ids: string[]) => (ids.length ? adminDb.getAll(...ids.map(id => adminDb.collection(col).doc(id))) : Promise.resolve([] as DocumentSnapshot[]))
    const [u, e, c] = await Promise.all([get('users', uids), get('events', evs), get('donationCampaigns', camps)])
    for (const s of u) { const d = rec(s.data()); org.set(s.id, str(d.organizationName) ?? str(d.name)) }
    for (const s of e) ent.set(`event:${s.id}`, str(rec(rec(rec(s.data()).eventDetails).info).name))
    for (const s of c) ent.set(`campaign:${s.id}`, str(rec(rec(rec(s.data()).campaignDetails).basics).title))
    return { org, ent, ok: true }
  } catch (err) { console.error('[settlementQueue] names failed:', err); return { org, ent, ok: false } }
}

function toQueueRow(
  r: { id: string; data: Row }, cutoffMs: number | null, holdMs: number | null,
  releases: ReleaseJoin, names: { org: Map<string, string | null>; ent: Map<string, string | null> },
): QueueRow {
  const d = r.data
  const status = deriveQueueStatus(d, cutoffMs)
  const { issues: amountIssues, ...amounts } = queueAmounts(d, status)
  const issues = [...amountIssues]
  let state: RowState = issues.length ? 'incomplete' : 'exact'

  let release: QueueRow['release'] = 'not_released'
  let releasedPaise: number | null = 0, clawbackPaise: number | null = null
  if (d.releaseStatus === 'released') {
    const recs = releases?.get(r.id)
    if (releases === null) {
      release = 'failed'; releasedPaise = null; state = 'failed'; issues.push('Release records could not be read')
    } else if (!recs?.length) {
      release = 'missing'; releasedPaise = null; if (state === 'exact') state = 'incomplete'
      issues.push('Release record missing — deleting an event or organizer removes its release records')
    } else {
      release = 'joined'
      if (recs.length > 1) { issues.push(`${recs.length} release records exist for this row`); if (state === 'exact') state = 'incomplete' }
      const amts = recs.map(x => intOrNull(x.amountPaise)), claws = recs.map(x => intOrNull(x.recoveredClawbackPaise))
      releasedPaise = amts.every(a => a !== null) ? (amts as number[]).reduce((t, a) => t + a, 0) : null
      clawbackPaise = claws.every(a => a !== null) ? (claws as number[]).reduce((t, a) => t + a, 0) : null
      if (releasedPaise === null) { issues.push('The release record carries no usable amount'); if (state === 'exact') state = 'incomplete' }
      if (clawbackPaise === null) issues.push('This (older) release record does not record clawback recovery')
    }
  }
  const paid = tsMs(d.paidAt)
  const entityType = str(d.entityType)
  const entityId = str(d.entityId)
  return {
    id: r.id,
    organizer: { uid: str(d.organizerUid), name: str(d.organizerUid) ? names.org.get(d.organizerUid as string) ?? null : null },
    event: { id: entityId, type: entityType, name: entityId ? names.ent.get(`${entityType === 'campaign' ? 'campaign' : 'event'}:${entityId}`) ?? null : null },
    sourceType: str(d.sourceType), sourceId: str(d.sourceId), gatewayPaymentId: str(d.gatewayPaymentId),
    paidAt: iso(d.paidAt), earliestReleaseAt: paid !== null && holdMs !== null ? new Date(paid + holdMs).toISOString() : null,
    createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
    status, holdKinds: holdKindsOf(d), ledgerStatus: str(d.status), releaseStatus: str(d.releaseStatus),
    amounts, releasedPaise, clawbackPaise, release, state, issues,
  }
}

/** Per-page joins + mapping — shared by the queue page and the detail drawer's breakdown. */
async function hydrate(docs: Array<{ id: string; data: Row }>, cutoffMs: number | null, holdMs: number | null): Promise<{ rows: QueueRow[]; namesOk: boolean }> {
  const [releases, names] = await Promise.all([
    releasesFor(docs.filter(r => r.data.releaseStatus === 'released').map(r => r.id)),
    namesFor(docs),
  ])
  return { rows: docs.map(r => toQueueRow(r, cutoffMs, holdMs, releases, names)), namesOk: names.ok }
}

/** The current hold (cutoff for "Past hold period", and its length). Never throws: null when the setting is unreadable. */
export async function readHold(nowMs = Date.now()): Promise<{ cutoffMs: number | null; holdMs: number | null }> {
  try { const cutoffMs = (await releaseCutoff(nowMs)).toMillis(); return { cutoffMs, holdMs: nowMs - cutoffMs } }
  catch (err) { console.error('[settlementQueue] hold setting failed:', err); return { cutoffMs: null, holdMs: null } }
}

/** ONE ledger row as a queue row (the detail drawer's breakdown). */
export async function readQueueRow(id: string, data: Row, nowMs = Date.now()): Promise<{ row: QueueRow; holdKnown: boolean }> {
  const { cutoffMs, holdMs } = await readHold(nowMs)
  const h = await hydrate([{ id, data }], cutoffMs, holdMs)
  return { row: h.rows[0], holdKnown: cutoffMs !== null }
}

// ─── the read ─────────────────────────────────────────────────────────────────────────────────────────────────────

export async function readSettlementQueue(p: QueuePlan, nowMs = Date.now()): Promise<SettlementQueueResult> {
  const readAt = new Date(nowMs).toISOString()
  const listIssues: string[] = []
  const { cutoffMs, holdMs } = await readHold(nowMs)
  if (cutoffMs === null) listIssues.push('The settlement hold setting could not be read — "Past hold period" and earliest release dates are not shown.')

  let pageDocs: Array<{ id: string; data: Row }> = []
  let more = false
  let listError: string | null = null
  let totals: { count: Metric; net: Metric }
  let dispute: SettlementQueueResult['dispute'] = null

  if (p.mode === 'ledger') {
    const [t, page] = await Promise.all([
      ledgerTotals(p).catch(err => ({ count: failedMetric(COUNT_BASIS, `read failed: ${errText(err)}`), net: failedMetric(NET_BASIS, `read failed: ${errText(err)}`), listIssues: [] as string[] })),
      ledgerPage(p).catch(err => { console.error('[settlementQueue] list failed:', err); listError = errText(err); return { docs: [], more: false } }),
    ])
    totals = { count: t.count, net: t.net }
    listIssues.push(...t.listIssues)
    pageDocs = page.docs; more = page.more
  } else {
    try {
      const set = await disputeSet(p)
      dispute = { read: set.read, capped: set.capped, cap: QUEUE_DISPUTE_CAP }
      const sortable = set.rows.filter(r => cursorValueOf(p.sortField, r.data) !== null)
      if (sortable.length < set.rows.length) listIssues.push(`${set.rows.length - sortable.length} matching settlement(s) have no ${p.sortField === 'paidAt' ? 'payment date' : 'usable organizer net'}, so this order cannot list them.`)
      if (set.missingRows) listIssues.push(`${set.missingRows} active dispute hold(s) point at a ledger row that no longer exists.`)
      const ordered = sortable.sort(compareForQueue(p.sortField)).filter(r => !p.cursor || isAfterCursor(p.sortField, p.cursor, r))
      pageDocs = ordered.slice(0, p.pageSize); more = ordered.length > p.pageSize
      const nets = set.rows.map(r => intOrNull(r.data.netSettlementPaise))
      const missingNet = nets.filter(n => n === null).length
      const issues = [
        ...(set.capped ? [`more than ${QUEUE_DISPUTE_CAP} active dispute holds — only the first ${QUEUE_DISPUTE_CAP} were read; every figure is a lower bound`] : []),
        ...(missingNet ? [`${missingNet} record(s) carry no usable amount — the sum excludes them`] : []),
      ]
      const basisC = 'Ledger rows held by an active payment dispute (paymentDisputes holdActive, protection hold) matching the filters'
      const at = new Date().toISOString()
      totals = {
        count: { unit: 'count', valuePaise: null, count: set.rows.length, currency: 'INR', state: set.capped ? 'lower_bound' : 'exact', calculatedAt: at, basis: basisC, issues: set.capped ? [issues[0]] : [] },
        net: { valuePaise: nets.reduce<number>((t, n) => t + (n ?? 0), 0), count: set.rows.length, currency: 'INR', state: set.capped ? 'lower_bound' : missingNet ? 'incomplete' : 'exact', calculatedAt: at, basis: `${basisC} — Σ organizer net`, issues },
      }
    } catch (err) {
      console.error('[settlementQueue] dispute set failed:', err)
      listError = errText(err)
      totals = { count: { ...failedMetric(COUNT_BASIS, `read failed: ${errText(err)}`), unit: 'count' }, net: failedMetric(NET_BASIS, `read failed: ${errText(err)}`) }
    }
  }

  let rows: QueueRow[] = []
  if (!listError && pageDocs.length) {
    const h = await hydrate(pageDocs, cutoffMs, holdMs)
    if (!h.namesOk) listIssues.push('Organizer and event names could not be read — ids are shown instead.')
    rows = h.rows
  }
  const last = pageDocs[pageDocs.length - 1]
  const lastV = last ? cursorValueOf(p.sortField, last.data) : null
  const nextCursor = !listError && more && last && lastV !== null ? encodeCursor(p.hash, { v: lastV, id: last.id }) : null

  return {
    list: { state: listError ? 'failed' : 'exact', rows, nextCursor, error: listError },
    totals, listIssues, mode: p.mode, readAt,
    holdHours: holdMs === null ? null : Math.round(holdMs / 3_600_000), dispute,
  }
}
