// P2.1C · Settlement Queue — the PURE rules: filter parsing / validation, the query plan and its required composite
// indexes, the cursor, and each row's derived status / hold kinds / amounts. No Admin SDK (unit-tested directly).
//
// One queue row = one ORIGINAL ledger row (platformTransactions/ptx_{sourceId}). The base query is always
// `releaseStatus in [...]`: every original credit row is written with a releaseStatus (createPlatformTransaction), and
// the reversal / compensation children (…_partial_…, manual and donation reversals) are written WITHOUT one — so they
// are excluded by construction, never by a guess. Amounts are integer paise; a missing or non-integer stored amount is
// shown as missing (null + a named issue), never as 0.
//
// Firestore allows a range on ONE field here, and that field must lead the order: a date range orders by payment
// date, an amount range by organizer net. A date range together with an amount range is refused with a clear message.

import { createHash } from 'crypto'
import { resolveRange, type ResolvedRange } from '@/lib/finance/dateRange'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'
import { readFinanceFromLedger } from '@/lib/platform/pricing/financeSnapshot'
import { RELEASE_STATE_PARAM, type HoldKind, type QueueStatus } from '@/lib/settlements/settlementQueueLabels'

export type { HoldKind, QueueStatus }
export { HOLD_LABEL, STATUS_LABEL } from '@/lib/settlements/settlementQueueLabels'

export const QUEUE_PAGE_DEFAULT = 25
export const QUEUE_PAGE_MAX = 100
/** Active dispute holds read for the Dispute-hold filter — the SAME cap as the P2.1B overview (DISPUTE_SCAN_CAP). */
export const QUEUE_DISPUTE_CAP = 500
/** ₹1,000 crore — far above any single settlement; bounds the amount filter. */
export const MAX_AMOUNT_PAISE = 1_000_000_000_000
/** Collection names this module plans queries for. */
export const LEDGER = 'platformTransactions'

export const RELEASE_STATES = ['pending', 'held', 'released'] as const
export type ReleaseState = (typeof RELEASE_STATES)[number]
export type SortField = 'paidAt' | 'netSettlementPaise'

export interface QueuePlan {
  organizerUid: string | null
  eventId: string | null
  /** the effective releaseStatus set: Settlement status ∩ Held filter ∩ Released filter (canonical order) */
  releaseStates: ReleaseState[]
  /** 'dispute' — rows come from the active dispute holds (bounded by QUEUE_DISPUTE_CAP), not the ledger query */
  mode: 'ledger' | 'dispute'
  range: ResolvedRange
  minPaise: number | null
  maxPaise: number | null
  sortField: SortField
  rangeField: SortField | null
  pageSize: number
  /** short hash of everything that selects or orders rows — a cursor is valid only for the same hash */
  hash: string
  cursor: QueueCursor | null
}

export interface QueueCursor {
  /** the sort value of the last row on the previous page: paise, or a Firestore timestamp split into seconds + nanos */
  v: number | { s: number; n: number }
  id: string
}

export type ParseResult = { ok: true; plan: QueuePlan } | { ok: false; error: string; field: string }

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/
const RUPEES_RE = /^\d{1,10}(\.\d{1,2})?$/

/** PURE — rupees text ("1250", "1250.5", "1250.05") → integer paise, or null when not a valid amount. No floats. */
export function rupeesToPaise(text: string): number | null {
  const t = text.trim()
  if (!RUPEES_RE.test(t)) return null
  const [r, p = ''] = t.split('.')
  const paise = Number(r) * 100 + Number((p + '00').slice(0, 2))
  return Number.isSafeInteger(paise) && paise <= MAX_AMOUNT_PAISE ? paise : null
}

const fail = (field: string, error: string): ParseResult => ({ ok: false, field, error })

export function filterHash(p: Pick<QueuePlan, 'organizerUid' | 'eventId' | 'releaseStates' | 'mode' | 'range' | 'minPaise' | 'maxPaise' | 'sortField'>): string {
  const canonical = JSON.stringify([p.organizerUid, p.eventId, p.releaseStates, p.mode, p.range.fromMs, p.range.toMs, p.minPaise, p.maxPaise, p.sortField])
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

export function encodeCursor(hash: string, c: QueueCursor): string {
  return Buffer.from(JSON.stringify({ h: hash, v: c.v, id: c.id }), 'utf8').toString('base64url')
}

/** PURE — decode a cursor; refuses a malformed one, and one minted for a different filter / order. */
export function decodeCursor(raw: string, hash: string): { ok: true; cursor: QueueCursor } | { ok: false; error: string } {
  let o: unknown
  try { o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) } catch { return { ok: false, error: 'The page cursor is not valid — reload the queue.' } }
  const c = o as { h?: unknown; v?: unknown; id?: unknown }
  if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id) return { ok: false, error: 'The page cursor is not valid — reload the queue.' }
  if (c.h !== hash) return { ok: false, error: 'The page cursor belongs to different filters — reload the queue from the first page.' }
  const v = c.v as unknown
  const okNum = typeof v === 'number' && Number.isSafeInteger(v)
  const okTs = !!v && typeof v === 'object' && Number.isSafeInteger((v as { s?: unknown }).s) && Number.isSafeInteger((v as { n?: unknown }).n)
  if (!okNum && !okTs) return { ok: false, error: 'The page cursor is not valid — reload the queue.' }
  return { ok: true, cursor: { v: v as QueueCursor['v'], id: c.id } }
}

/**
 * PURE — parse and validate the queue's query string. Every filter is validated here, server-side; nothing is
 * defaulted silently except the documented defaults (all statuses, all time, date order, 25 rows).
 */
export function parseQueueQuery(get: (k: string) => string | null, nowMs = Date.now()): ParseResult {
  const s = (k: string) => { const v = get(k); return v === null ? '' : v.trim() }

  const organizerUid = s('organizer') || null
  if (organizerUid && !UID_RE.test(organizerUid)) return fail('organizer', 'The organizer is not valid.')
  const eventId = s('event') || null
  if (eventId && !SLUG_RE.test(eventId)) return fail('event', 'The event is not valid.')

  // the "Release state" filter — the STORED releaseStatus only (not the derived status the table shows). The former
  // `status` parameter is refused, never silently ignored (an old link would otherwise return unfiltered rows).
  if (get('status') !== null) return fail('status', `The "status" filter is now "${RELEASE_STATE_PARAM}" (the stored release state: ${RELEASE_STATES.join(', ')}).`)
  const stateRaw = s(RELEASE_STATE_PARAM)
  const statusSet = new Set<ReleaseState>()
  if (stateRaw) {
    for (const t of stateRaw.split(',').map(x => x.trim()).filter(Boolean)) {
      if (!(RELEASE_STATES as readonly string[]).includes(t)) return fail(RELEASE_STATE_PARAM, `Unknown release state "${t.slice(0, 20)}" — use ${RELEASE_STATES.join(', ')}.`)
      statusSet.add(t as ReleaseState)
    }
  } else RELEASE_STATES.forEach(x => statusSet.add(x))

  const held = s('held') || 'any'
  if (!['any', 'held', 'not_held'].includes(held)) return fail('held', 'Held must be any, held or not_held.')
  const released = s('released') || 'any'
  if (!['any', 'released', 'not_released'].includes(released)) return fail('released', 'Released must be any, released or not_released.')
  const dispute = s('dispute') || 'any'
  if (!['any', 'only'].includes(dispute)) return fail('dispute', 'Dispute hold must be any or only.')

  const releaseStates = RELEASE_STATES.filter(st =>
    statusSet.has(st) &&
    (held === 'any' || (held === 'held' ? st === 'held' : st !== 'held')) &&
    (released === 'any' || (released === 'released' ? st === 'released' : st !== 'released')))
  if (!releaseStates.length) return fail(RELEASE_STATE_PARAM, 'These filters cannot match any settlement (for example Held together with Released). Change one of them.')

  const rr = resolveRange({ preset: s('range') || 'all', from: s('from') || null, to: s('to') || null, nowMs })
  if (!rr.ok) return fail('range', rr.error)

  const minRaw = s('min'), maxRaw = s('max')
  const minPaise = minRaw ? rupeesToPaise(minRaw) : null
  if (minRaw && minPaise === null) return fail('min', 'Minimum amount must be rupees with at most two decimals.')
  const maxPaise = maxRaw ? rupeesToPaise(maxRaw) : null
  if (maxRaw && maxPaise === null) return fail('max', 'Maximum amount must be rupees with at most two decimals.')
  if (minPaise !== null && maxPaise !== null && minPaise > maxPaise) return fail('min', 'Minimum amount is above the maximum amount.')

  const hasDate = rr.range.fromMs !== null
  const hasAmount = minPaise !== null || maxPaise !== null
  if (hasDate && hasAmount) return fail('range', 'Choose either a date range or an amount range — both together are not supported. Clear one of them.')

  const sortRaw = s('sort') || 'date'
  if (!['date', 'amount'].includes(sortRaw)) return fail('sort', 'Sort must be date or amount.')
  if (hasDate && sortRaw === 'amount') return fail('sort', 'Amount order is not available with a date range — sort by date or clear the date range.')
  if (hasAmount && sortRaw === 'date' && s('sort')) return fail('sort', 'Date order is not available with an amount range — sort by amount or clear the amount range.')
  const sortField: SortField = hasAmount || sortRaw === 'amount' ? 'netSettlementPaise' : 'paidAt'
  const rangeField: SortField | null = hasDate ? 'paidAt' : hasAmount ? 'netSettlementPaise' : null

  const limRaw = s('limit')
  const pageSize = limRaw ? Number(limRaw) : QUEUE_PAGE_DEFAULT
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > QUEUE_PAGE_MAX) return fail('limit', `Page size must be 1–${QUEUE_PAGE_MAX}.`)

  const base = { organizerUid, eventId, releaseStates, mode: (dispute === 'only' ? 'dispute' : 'ledger') as QueuePlan['mode'], range: rr.range, minPaise, maxPaise, sortField }
  const hash = filterHash(base)
  let cursor: QueueCursor | null = null
  const cRaw = s('cursor')
  if (cRaw) {
    const d = decodeCursor(cRaw, hash)
    if (!d.ok) return fail('cursor', d.error)
    // the hash already binds the order; the value's shape must match it too (timestamp for date, paise for amount)
    if ((sortField === 'paidAt') !== (typeof d.cursor.v === 'object')) return fail('cursor', 'The page cursor is not valid — reload the queue.')
    cursor = d.cursor
  }
  return { ok: true, plan: { ...base, rangeField, pageSize, hash, cursor } }
}

// ─── required composite indexes (the static coverage test maps every query shape to firestore.indexes.json) ─────────

export type IndexField = [path: string, order: 'ASCENDING' | 'DESCENDING']
export interface QueueQueryShape { purpose: string; fields: IndexField[] }

/** PURE — every composite index a ledger-mode plan's queries need (list page, totals, completeness, list coverage). */
export function queueQueryShapes(p: Pick<QueuePlan, 'organizerUid' | 'eventId' | 'rangeField' | 'sortField'>): QueueQueryShape[] {
  const eq: IndexField[] = [
    ...(p.organizerUid ? [['organizerUid', 'ASCENDING'] as IndexField] : []),
    ...(p.eventId ? [['entityId', 'ASCENDING'] as IndexField] : []),
    ['releaseStatus', 'ASCENDING'],
  ]
  const shapes: QueueQueryShape[] = [
    { purpose: 'list page (newest / largest first, document-id tie-break)', fields: [...eq, [p.sortField, 'DESCENDING']] },
  ]
  if (p.rangeField === 'paidAt') {
    // Σ net and its completeness count over a payment-date range (count itself uses the list index)
    shapes.push({ purpose: 'Σ organizer net + completeness over a date range', fields: [...eq, ['paidAt', 'ASCENDING'], ['netSettlementPaise', 'ASCENDING']] })
  } else {
    // Σ net, its completeness count, and (amount range) the count — all ordered by net ascending
    shapes.push({ purpose: 'Σ organizer net + completeness (and the count under an amount range)', fields: [...eq, ['netSettlementPaise', 'ASCENDING']] })
    // date order without a date range: how many rows the date order can reach (rows without a payment date cannot be listed)
    if (p.sortField === 'paidAt') shapes.push({ purpose: 'rows reachable in date order', fields: [...eq, ['paidAt', 'DESCENDING']] })
  }
  return shapes
}

/** PURE — every distinct index the queue can ever need (all scope × order × range combinations). */
export function allQueueIndexes(): IndexField[][] {
  const out = new Map<string, IndexField[]>()
  for (const org of [false, true]) for (const ev of [false, true]) {
    for (const [rangeField, sortField] of [[null, 'paidAt'], [null, 'netSettlementPaise'], ['paidAt', 'paidAt'], ['netSettlementPaise', 'netSettlementPaise']] as Array<[SortField | null, SortField]>) {
      for (const sh of queueQueryShapes({ organizerUid: org ? 'o' : null, eventId: ev ? 'e' : null, rangeField, sortField })) out.set(JSON.stringify(sh.fields), sh.fields)
    }
  }
  return [...out.values()]
}

// ─── row derivation ───────────────────────────────────────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>
const obj = (v: unknown): Row | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : null)
export const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null)

/** PURE — every hold marker the row carries (a row can carry several). */
export function holdKindsOf(row: Row): HoldKind[] {
  const k: HoldKind[] = []
  const reason = obj(row.releaseHold)?.reason
  if (reason === 'refund_review') k.push('refund_review')
  else if (reason === 'refund_reversal_pending') k.push('refund_reversal_pending')
  else if (row.releaseHold) k.push('unclassified')
  if (row.manualRefundHold) k.push('manual_refund')
  if (row.approvalHold) k.push('approval')
  if (row.integrityHold) k.push('integrity')
  if (row.cancellationHold) k.push('cancellation')
  if (Object.keys(obj(row.disputeHolds) ?? {}).length > 0) k.push('dispute')
  if (row.releaseStatus === 'held' && !k.some(x => x !== 'dispute')) k.push('unclassified')
  return k
}

/** Firestore Timestamp-like → epoch ms (null when absent / not a timestamp). */
export function tsMs(v: unknown): number | null {
  const t = v as { toMillis?: () => number; seconds?: unknown; _seconds?: unknown } | null
  if (t && typeof t.toMillis === 'function') return t.toMillis()
  return null
}

/** PURE — the settlement status shown for a row. `cutoffMs`: rows paid at or before it are past the hold period. */
export function deriveQueueStatus(row: Row, cutoffMs: number | null): QueueStatus {
  if (row.status === 'refunded') return 'refunded'
  if (row.status === 'disputed') return 'dispute_lost'
  if (row.status !== 'completed') return 'unknown'
  if (row.releaseStatus === 'released') return 'released'
  if (row.releaseStatus === 'held') return 'held'
  if (row.releaseStatus !== 'pending') return 'unknown'
  if (Object.keys(obj(row.disputeHolds) ?? {}).length > 0) return 'dispute_hold'
  const paid = tsMs(row.paidAt)
  if (cutoffMs !== null && paid !== null && paid <= cutoffMs) return 'past_hold_period'
  return 'pending'
}

export type Remaining = { kind: 'paise'; paise: number | null } | { kind: 'organizer_level' } | { kind: 'not_payable' }

export interface QueueAmounts {
  grossPaise: number | null
  platformFeePaise: number | null
  gatewayFeePaise: number | null
  /** 'estimated' — the gateway's actual charge was never recorded on the row; the recorded estimate is shown, labelled */
  gatewayFeeBasis: 'actual' | 'estimated' | null
  /** manual-refund reversals + partial gateway-refund reversals already deducted from this row's net */
  refundDeductionsPaise: number | null
  netPaise: number | null
  /** the release job's own amount (releasableAmountPaise): net − reversals, never negative */
  releasablePaise: number | null
  heldPaise: number | null
  remaining: Remaining
  issues: string[]
}

/** PURE — the row's money, from the row alone (reusing readFinanceFromLedger and releasableAmountPaise). */
export function queueAmounts(row: Row, status: QueueStatus): QueueAmounts {
  const issues: string[] = []
  const field = (name: string, label: string) => { const v = intOrNull(row[name]); if (v === null) issues.push(`${label} is missing or not a whole number of paise`); return v }
  const gross = field('grossAmountPaise', 'Gross amount')
  const net = field('netSettlementPaise', 'Organizer net')
  const feeTotal = intOrNull(row.platformFeeTotalPaise)
  const base = intOrNull(row.platformFeeBasePaise), gst = intOrNull(row.platformFeeGstPaise), est = intOrNull(row.gatewayFeeEstimatePaise)

  let platformFee: number | null = feeTotal
  let gatewayFee: number | null = null
  let gatewayBasis: QueueAmounts['gatewayFeeBasis'] = null
  if (gross !== null && net !== null && feeTotal !== null && base !== null && gst !== null && est !== null) {
    const f = readFinanceFromLedger({
      grossAmountPaise: gross, platformFeeBasePaise: base, platformFeeGstPaise: gst, platformFeeTotalPaise: feeTotal,
      gatewayFeeEstimatePaise: est, netSettlementPaise: net,
      ...(typeof row.gatewayFeeActualPaise === 'number' ? { gatewayFeeActualPaise: row.gatewayFeeActualPaise } : {}),
      ...(typeof row.gatewayTaxPaise === 'number' ? { gatewayTaxPaise: row.gatewayTaxPaise } : {}),
    })
    platformFee = f.platformFeeTotalPaise
    gatewayFee = f.gatewayFeePaise
    gatewayBasis = f.gatewayFeeBasis
  } else {
    const actual = intOrNull(row.gatewayFeeActualPaise)
    gatewayFee = actual ?? est
    gatewayBasis = actual !== null ? 'actual' : est !== null ? 'estimated' : null
  }
  if (platformFee === null) issues.push('Platform fee is missing or not a whole number of paise')
  if (gatewayFee === null) issues.push('Gateway fee is not recorded')

  // a reversal block that is ABSENT means no reversal (0, as the release job reads it); PRESENT but unreadable is an issue
  const reversal = (key: 'manualRefund' | 'gatewayPartialRefund', label: string): number | null => {
    const b = obj(row[key])
    if (!b || b.reversedNetPaise === undefined) return 0
    const v = intOrNull(b.reversedNetPaise)
    if (v === null) issues.push(`${label} reversal amount is not a whole number of paise`)
    return v
  }
  const manual = reversal('manualRefund', 'Manual refund'), partial = reversal('gatewayPartialRefund', 'Partial refund')
  const refundDeductions = manual === null || partial === null ? null : manual + partial

  const releasable = net === null || refundDeductions === null ? null : releasableAmountPaise(row)
  const reversed = status === 'refunded' || status === 'dispute_lost'
  const heldPaise = reversed || status === 'released' ? 0 : status === 'held' || status === 'dispute_hold' ? releasable : 0
  const remaining: Remaining = status === 'released' ? { kind: 'organizer_level' } : reversed ? { kind: 'not_payable' } : { kind: 'paise', paise: releasable }
  return {
    grossPaise: gross, platformFeePaise: platformFee, gatewayFeePaise: gatewayFee, gatewayFeeBasis: gatewayBasis,
    refundDeductionsPaise: refundDeductions, netPaise: net, releasablePaise: releasable, heldPaise, remaining, issues,
  }
}

/** PURE — does a row (already read) satisfy the plan's filters? Used ONLY over the bounded dispute set. */
export function rowMatchesPlan(row: Row, p: Pick<QueuePlan, 'organizerUid' | 'eventId' | 'releaseStates' | 'range' | 'minPaise' | 'maxPaise'>): boolean {
  if (p.organizerUid && row.organizerUid !== p.organizerUid) return false
  if (p.eventId && row.entityId !== p.eventId) return false
  if (!(p.releaseStates as readonly unknown[]).includes(row.releaseStatus)) return false
  if (p.range.fromMs !== null) {
    const paid = tsMs(row.paidAt)
    if (paid === null || paid < p.range.fromMs || (p.range.toMs !== null && paid >= p.range.toMs)) return false
  }
  if (p.minPaise !== null || p.maxPaise !== null) {
    const net = intOrNull(row.netSettlementPaise)
    if (net === null || (p.minPaise !== null && net < p.minPaise) || (p.maxPaise !== null && net > p.maxPaise)) return false
  }
  return true
}

/** PURE — the queue order over an in-memory set: sort value descending, then document id descending (Firestore's order). */
export function compareForQueue(sortField: SortField) {
  const val = (r: { id: string; data: Row }) => (sortField === 'paidAt' ? tsNanos(r.data.paidAt) : intOrNull(r.data.netSettlementPaise))
  return (a: { id: string; data: Row }, b: { id: string; data: Row }): number => {
    const va = val(a), vb = val(b)
    if (va === null && vb === null) return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
    if (va === null) return 1
    if (vb === null) return -1
    if (va !== vb) return va < vb ? 1 : -1
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  }
}

const NANOS_PER_SECOND = BigInt(1_000_000_000)

/** a timestamp as BigInt nanoseconds (full precision — a ms value would skip rows inside the same millisecond) */
export function tsNanos(v: unknown): bigint | null {
  const t = v as { seconds?: unknown; nanoseconds?: unknown } | null
  if (t && typeof t.seconds === 'number' && typeof t.nanoseconds === 'number') return BigInt(t.seconds) * NANOS_PER_SECOND + BigInt(t.nanoseconds)
  return null
}

/** PURE — is this in-memory row strictly after the cursor in queue order? */
export function isAfterCursor(sortField: SortField, cur: QueueCursor, r: { id: string; data: Row }): boolean {
  const curRow = { id: cur.id, data: typeof cur.v === 'number' ? { netSettlementPaise: cur.v } : { paidAt: { seconds: cur.v.s, nanoseconds: cur.v.n } } }
  return compareForQueue(sortField)(curRow, r) < 0
}

/** PURE — the cursor value of a row for the plan's order (null when the row has no sort value). */
export function cursorValueOf(sortField: SortField, row: Row): QueueCursor['v'] | null {
  if (sortField === 'netSettlementPaise') return intOrNull(row.netSettlementPaise)
  const t = row.paidAt as { seconds?: unknown; nanoseconds?: unknown } | null
  return t && typeof t.seconds === 'number' && typeof t.nanoseconds === 'number' ? { s: t.seconds, n: t.nanoseconds } : null
}
