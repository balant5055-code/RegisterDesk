// RD-E360-P4 · Event 360 Finance — the event-scoped READ-ONLY reader. Server-only. Writes nothing.
//
// ═══ SCOPE ═══════════════════════════════════════════════════════════════════════════════════
// The owner comes from `events/{slug}.uid` (eventIdentity) — never from the caller. Every query carries
// `organizerUid == owner`, and every row returned is re-checked to carry `eventSlug == slug`. A record of another
// event or another owner is never returned, and a cursor issued for another event is refused (event360FinanceModel).
//
// ═══ INDEXES — NONE NEW ══════════════════════════════════════════════════════════════════════
//   counts      equality filters only (organizerUid + eventSlug + status) — Firestore's single-field index merging,
//               the same shape listOrganizerRefunds and the event-deletion financial guard already run in production
//   lists       paymentIntents / registrationRefunds (organizerUid, createdAt DESC) — existing composite indexes; this
//               event's rows are kept in memory over a BOUNDED scan (SCAN_CAP) that resumes from its cursor
//   holds       failedRefunds by document id (the intent's own hold pointer) — point reads
//   issues      failedRefunds (eventSlug) · registrationRefunds (organizerUid + eventSlug + reviewOpen) ·
//               paymentIntents (organizerUid + eventSlug + status) — equality only, capped
//   obligations findEventDeletionFinancialBlockers — reused as is (equality only, capped at 500 per check)
//
// ═══ PRIVACY ═════════════════════════════════════════════════════════════════════════════════
// No attendee name, email or phone is projected. Gateway references are shown as their last four characters.
// Free-text reasons are passed through scrubContact and truncated.

import { FieldPath, Timestamp } from 'firebase-admin/firestore'
import type { Query, QueryDocumentSnapshot } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { eventIdentity } from '@/lib/admin/event360Services'
import { findEventDeletionFinancialBlockers } from '@/lib/events/eventDeletionFinancialGuard'
import { refTail, scrubContact } from '@/lib/admin/event360Attendees'
import { heldPaymentPhase, type HeldPaymentPhase } from '@/lib/payments/heldPayment'
import { readEventIntents, readHolds, type HoldsByOrder, type IntentDoc } from '@/lib/admin/event360HeldPayments'
import {
  classifyPayment, classifyRefund, classifyFailedRefund, paymentMatches, refundMatches, encodeCursor,
  FAILED_REFUND_KIND_LABEL, HELD_PHASE_LABEL, OBLIGATION_LABEL, PAYMENT_STATUSES,
  type FinanceClass, type PaymentFilter, type RefundFilter, type ListParams, type CursorPos,
} from '@/lib/admin/event360FinanceModel'

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const isoOf = (v: unknown): string | null =>
  v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null
const note = (v: unknown): string | null => (str(v) ? scrubContact(String(v).split('\n')[0]).slice(0, 160) : null)
const countOf = (q: Query): Promise<number | null> => q.count().get().then(s => s.data().count, () => null)

export const PAGE_SIZE = 25
/** Documents read per list request at most; a scan that stops here says so and resumes from its cursor. */
export const SCAN_CAP = 1_000
const SCAN_BATCH = 250
/** RD-E360-P6 — one records EXPORT: at most this many rows, from at most this many documents read. Beyond it the file says so. */
export const RECORD_EXPORT_CAP = 5_000
export const RECORD_SCAN_CAP = 10_000
interface ScanCap { rows: number; scan: number; batch: number }
export const ISSUE_CAP = 50
const PAGE_CAP: ScanCap = { rows: PAGE_SIZE, scan: SCAN_CAP, batch: SCAN_BATCH }
const EXPORT_CAP: ScanCap = { rows: RECORD_EXPORT_CAP, scan: RECORD_SCAN_CAP, batch: 1_000 }
/** Holds whose payment is the intent's own capture (a duplicate_payment_hold is a SECOND payment on a paid order). */
const HELD_KINDS = new Set(['settlement_hold', 'duplicate_hold'])
const REFUND_STATUSES = ['processed', 'linked', 'recorded', 'unlinked', 'failed'] as const

export interface FinanceScope { slug: string; owner: string }

/** The event and its owner from the event document (one point read); null when missing or invalid. */
export async function financeScope(slug: string): Promise<FinanceScope | null> {
  const id = await eventIdentity(slug)
  return id ? { slug: id.slug, owner: id.owner } : null
}

// ─── Summary — counts only; the ledger money is the analytics object the page already holds ───────────────

export interface FinanceCounts {
  /** paymentIntents by status, this event. null = the count could not be read (never shown as 0). */
  payments: Record<(typeof PAYMENT_STATUSES)[number], number | null>
  /** registrationRefunds by status, this event; `reviewOpen` = refunds whose review is open. */
  refunds: Record<(typeof REFUND_STATUSES)[number] | 'reviewOpen', number | null>
}

export interface FinanceSummary extends FinanceCounts {
  obligations: { code: string; label: string; count: number; capped: boolean }[] | null
  obligationsError: string | null
  /** What the `registration_failed` payments really are (they are not all failures). null = could not be read. */
  terminal: TerminalPayments | null
  calculatedAt: string
}

/** Payments that ended without a registration, told apart by the held-payment rule. `capped` ⇒ only the first TERMINAL_CAP were read. */
export interface TerminalPayments { held: number; refundInProgress: number; refunded: number; failed: number; recovered: number; capped: boolean }
const TERMINAL_CAP = 200

async function readTerminalPayments(s: FinanceScope): Promise<TerminalPayments> {
  const snap = await adminDb.collection('paymentIntents').where('organizerUid', '==', s.owner).where('eventSlug', '==', s.slug)
    .where('status', '==', 'registration_failed').limit(TERMINAL_CAP + 1).get()
  const docs = snap.docs.slice(0, TERMINAL_CAP)
  const holds = await readHolds(docs)
  const out: TerminalPayments = { held: 0, refundInProgress: 0, refunded: 0, failed: 0, recovered: 0, capped: snap.size > TERMINAL_CAP }
  for (const d of docs) {
    const r = paymentRow(d, holds.get(d.id))
    if (r.heldPhase === 'awaiting_review') out.held++
    else if (r.heldPhase === 'refund_in_progress') out.refundInProgress++
    else if (r.heldPhase === 'refunded') out.refunded++
    else if (r.cls === 'succeeded') out.recovered++
    else out.failed++
  }
  return out
}

/** The payment and refund counts alone (RD-E360-P6: shared by the Finance summary and the event report). Ten count() aggregates. */
export async function readFinanceCounts(s: FinanceScope): Promise<FinanceCounts> {
  const intents = adminDb.collection('paymentIntents').where('organizerUid', '==', s.owner).where('eventSlug', '==', s.slug)
  const refunds = adminDb.collection('registrationRefunds').where('organizerUid', '==', s.owner).where('eventSlug', '==', s.slug)
  const [p, r, open] = await Promise.all([
    Promise.all(PAYMENT_STATUSES.map(st => countOf(intents.where('status', '==', st)))),
    Promise.all(REFUND_STATUSES.map(st => countOf(refunds.where('status', '==', st)))),
    countOf(refunds.where('reviewOpen', '==', true)),
  ])
  return {
    payments: Object.fromEntries(PAYMENT_STATUSES.map((st, i) => [st, p[i]])) as FinanceCounts['payments'],
    refunds: { ...Object.fromEntries(REFUND_STATUSES.map((st, i) => [st, r[i]])), reviewOpen: open } as FinanceCounts['refunds'],
  }
}

export async function readFinanceSummary(s: FinanceScope): Promise<FinanceSummary> {
  const [counts, terminal, blockers] = await Promise.all([
    readFinanceCounts(s),
    readTerminalPayments(s).catch(() => null),
    findEventDeletionFinancialBlockers({ eventSlug: s.slug, organizerUid: s.owner }).then(b => ({ ok: true as const, b }), (e: unknown) => ({ ok: false as const, e })),
  ])
  return {
    ...counts,
    obligations: blockers.ok ? blockers.b.map(x => ({ code: x.code, label: OBLIGATION_LABEL[x.code] ?? x.code, count: x.count, capped: x.capped })) : null,
    obligationsError: blockers.ok ? null : 'The outstanding-obligation checks could not be read — no verdict.',
    terminal,
    calculatedAt: new Date().toISOString(),
  }
}

// ─── Bounded owner-scoped scan, this event's rows kept ────────────────────────────────────────

export interface ScanPage<T> { rows: T[]; nextCursor: string | null; scanned: number; scanCapped: boolean }

async function scanEvent<T>(
  collection: 'paymentIntents' | 'registrationRefunds', view: string, s: FinanceScope, p: ListParams, pos: CursorPos | null,
  project: (d: QueryDocumentSnapshot, holds: HoldsByOrder) => T | null, cap: ScanCap = PAGE_CAP,
): Promise<ScanPage<T>> {
  let q: Query = adminDb.collection(collection).where('organizerUid', '==', s.owner)
  if (p.fromMs !== null) q = q.where('createdAt', '>=', Timestamp.fromMillis(p.fromMs))
  if (p.toMs !== null) q = q.where('createdAt', '<=', Timestamp.fromMillis(p.toMs))
  // createdAt DESC is the existing (organizerUid, createdAt DESC) index; its implicit __name__ is DESC too.
  q = q.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc')
  const rows: T[] = []
  let read = 0, last: QueryDocumentSnapshot | null = null, exhausted = false, full = false
  let after: unknown[] | null = pos ? [new Timestamp(pos.sec, pos.nanos), pos.id] : null
  scan: while (read < cap.scan) {
    const want = Math.min(cap.batch, cap.scan - read)
    const snap = await (after ? q.startAfter(...after) : q).limit(want).get()
    read += snap.size
    const mine = snap.docs.filter(d => { const x = d.data(); return x.eventSlug === s.slug && x.organizerUid === s.owner })
    const holds: HoldsByOrder = collection === 'paymentIntents' ? await readHolds(mine) : new Map()
    for (const d of snap.docs) {
      last = d
      const data = d.data()
      if (data.eventSlug === s.slug && data.organizerUid === s.owner) {
        const row = project(d, holds)
        if (row) rows.push(row)
      }
      if (rows.length >= cap.rows) { full = true; break scan }
    }
    if (snap.size < want) { exhausted = true; break }
    const ts = last!.get('createdAt') as Timestamp
    after = [ts, last!.id]
  }
  let nextCursor: string | null = null
  if (!exhausted && last) {
    const ts = last.get('createdAt')
    if (ts instanceof Timestamp) nextCursor = encodeCursor(s.slug, view, { sec: ts.seconds, nanos: ts.nanoseconds, id: last.id })
  }
  return { rows, nextCursor, scanned: read, scanCapped: !exhausted && !full }
}

// ─── Payments ─────────────────────────────────────────────────────────────────────────────────

export interface PaymentRow {
  orderRef: string | null; paymentRef: string | null; registrationId: string | null
  createdAt: string | null; paidAt: string | null; amountPaise: number | null
  status: string | null; cls: FinanceClass; provider: string | null; refundStatus: string | null; note: string | null
  /** Set only for a captured payment that was parked without a registration. */
  heldPhase: HeldPaymentPhase | null
}

export function paymentRow(d: IntentDoc, hold: Rec | null = null): PaymentRow {
  const x = d.data()
  const phase = heldPaymentPhase(x, hold)
  return {
    orderRef: refTail(d.id), paymentRef: refTail(x.paymentId), registrationId: str(x.registrationId),
    createdAt: isoOf(x.createdAt), paidAt: isoOf(x.paidAt), amountPaise: num(x.amount),
    status: str(x.status), cls: classifyPayment(x, phase), provider: str(x.provider), refundStatus: str(x.refundStatus),
    note: note(x.failureReason), heldPhase: phase,
  }
}

const paymentsFor = (p: ListParams) => (d: QueryDocumentSnapshot, holds: HoldsByOrder): PaymentRow | null => {
  const row = paymentRow(d, holds.get(d.id))
  if (!paymentMatches(row.cls, p.status as PaymentFilter | null)) return null
  if (p.provider && row.provider !== p.provider) return null
  return row
}

export function listPayments(s: FinanceScope, p: ListParams, pos: CursorPos | null): Promise<ScanPage<PaymentRow>> {
  return scanEvent('paymentIntents', 'payments', s, p, pos, paymentsFor(p))
}

/** RD-E360-P6 — the list's own rows, filters and projection, for one bounded file. nextCursor set ⇒ the cap was reached. */
export const exportPayments = (s: FinanceScope, p: ListParams): Promise<ScanPage<PaymentRow>> =>
  scanEvent('paymentIntents', 'payments', s, p, null, paymentsFor(p), EXPORT_CAP)

// ─── Refunds ──────────────────────────────────────────────────────────────────────────────────

export interface RefundRow {
  refundRef: string | null; paymentRef: string | null; registrationId: string | null; amountPaise: number | null
  status: string | null; cls: FinanceClass; origin: string | null; gatewayStatus: string | null
  createdAt: string | null; processedAt: string | null; failedAt: string | null
  failureReason: string | null; reviewReasons: string[]; reviewClosedAt: string | null
}

export function refundRow(d: QueryDocumentSnapshot | { id: string; data(): Rec }): RefundRow {
  const x = d.data()
  const reasons = Array.isArray(x.reviewReasons) ? (x.reviewReasons as unknown[]).filter((v): v is string => typeof v === 'string') : []
  return {
    refundRef: refTail(d.id), paymentRef: refTail(x.gatewayPaymentId), registrationId: str(x.registrationId),
    amountPaise: num(x.amountPaise), status: str(x.status), cls: classifyRefund(x), origin: str(x.origin),
    gatewayStatus: str(rec(x.metadata).gatewayStatus), createdAt: isoOf(x.createdAt), processedAt: isoOf(x.processedAt),
    failedAt: isoOf(x.failedAt), failureReason: note(x.failureReason),
    reviewReasons: reasons.length ? reasons.slice(0, 10) : str(x.reviewRequired) ? [x.reviewRequired as string] : [],
    reviewClosedAt: isoOf(rec(x.reviewClosed).at),
  }
}

const refundsFor = (p: ListParams) => (d: QueryDocumentSnapshot): RefundRow | null => {
  const row = refundRow(d)
  return refundMatches(row.cls, p.status as RefundFilter | null) ? row : null
}

export function listRefunds(s: FinanceScope, p: ListParams, pos: CursorPos | null): Promise<ScanPage<RefundRow>> {
  return scanEvent('registrationRefunds', 'refunds', s, p, pos, refundsFor(p))
}

export const exportRefunds = (s: FinanceScope, p: ListParams): Promise<ScanPage<RefundRow>> =>
  scanEvent('registrationRefunds', 'refunds', s, p, null, refundsFor(p), EXPORT_CAP)

// ─── Issues — failed and unresolved, each with its class ──────────────────────────────────────

export interface IssueRow {
  source: 'failedRefunds' | 'registrationRefunds' | 'paymentIntents'
  ref: string | null; registrationId: string | null; cls: FinanceClass; kind: string
  amountPaise: number | null; at: string | null; detail: string | null
}

export interface FinanceIssues {
  issues: IssueRow[]
  /** a source that could not be read — reported, never treated as "no issues" */
  failedSources: string[]
  capped: string[]
}

export async function readFinanceIssues(s: FinanceScope): Promise<FinanceIssues> {
  const failedSources: string[] = [], capped: string[] = []
  const guard = <T>(name: string, p: Promise<T>) => p.catch(() => { if (!failedSources.includes(name)) failedSources.push(name); return null })
  const intents = adminDb.collection('paymentIntents').where('organizerUid', '==', s.owner).where('eventSlug', '==', s.slug)
  const [fr, reviews, failedIntents, terminalIntents] = await Promise.all([
    guard('Failed refunds and holds', adminDb.collection('failedRefunds').where('eventSlug', '==', s.slug).limit(ISSUE_CAP + 1).get()),
    guard('Refund reviews', adminDb.collection('registrationRefunds').where('organizerUid', '==', s.owner).where('eventSlug', '==', s.slug).where('reviewOpen', '==', true).limit(ISSUE_CAP + 1).get()),
    // two plain equality queries (index merging), rather than an 'in' over a merged index
    guard('Failed payment attempts', intents.where('status', '==', 'failed').limit(ISSUE_CAP + 1).get()),
    guard('Failed payment attempts', intents.where('status', '==', 'registration_failed').limit(ISSUE_CAP + 1).get()),
  ])
  // Is each parked payment STILL held? Read from the hold records; when that fails the affected rows are left out and reported.
  const parkedDocs = [failedIntents, terminalIntents].flatMap(x => x?.docs.slice(0, ISSUE_CAP) ?? [])
  const holds = await guard('Held payments', readHolds(parkedDocs))
  // The same verdict for the hold records themselves: their payment may already have been returned in full.
  const open = (fr?.docs.slice(0, ISSUE_CAP) ?? []).filter(d => { const x = d.data(); return HELD_KINDS.has(String(x.kind)) && x.status !== 'resolved' && x.status !== 'ignored' && !!str(x.orderId) })
  const known = new Map<string, Rec>(parkedDocs.map(d => [d.id, d.data()]))
  const others = await guard('Held payments', readEventIntents(open.map(d => d.data().orderId as string).filter(id => !known.has(id)), s))
  const intentOf = new Map<string, Rec>([...known, ...(others ?? [])])
  const returned = new Set(open.filter(d => { const x = d.data(); return heldPaymentPhase(intentOf.get(x.orderId as string) ?? { status: 'paid' }, x) === 'refunded' }).map(d => d.id))
  const issues: IssueRow[] = []
  if (fr) {
    if (fr.size > ISSUE_CAP) capped.push('Failed refunds and holds')
    // failedRefunds carries organizerUid only on newer records: a record naming ANOTHER owner is excluded.
    for (const d of fr.docs.slice(0, ISSUE_CAP)) {
      const x = d.data()
      if (str(x.organizerUid) && x.organizerUid !== s.owner) continue
      const kind = str(x.kind) ?? 'failed_refund'
      issues.push({ source: 'failedRefunds', ref: refTail(d.id), registrationId: str(x.registrationId), cls: returned.has(d.id) ? 'refunded' : classifyFailedRefund(x),
        kind: returned.has(d.id) ? HELD_PHASE_LABEL.refunded : FAILED_REFUND_KIND_LABEL[kind] ?? kind, amountPaise: num(x.amountPaise), at: isoOf(x.createdAt), detail: note(x.reason) })
    }
  }
  if (reviews) {
    if (reviews.size > ISSUE_CAP) capped.push('Refund reviews')
    for (const d of reviews.docs.slice(0, ISSUE_CAP)) {
      const r = refundRow(d)
      issues.push({ source: 'registrationRefunds', ref: r.refundRef, registrationId: r.registrationId, cls: r.cls,
        kind: 'Refund under review', amountPaise: r.amountPaise, at: r.createdAt, detail: r.reviewReasons.join(', ').replace(/_/g, ' ') || null })
    }
  }
  for (const parked of [failedIntents, terminalIntents]) {
    if (!parked) continue
    if (parked.size > ISSUE_CAP && !capped.includes('Failed payment attempts')) capped.push('Failed payment attempts')
    for (const d of parked.docs.slice(0, ISSUE_CAP)) {
      // Its hold could not be read: no verdict (reported in failedSources), never a guess.
      if (!holds && (rec(d.data().capturedHold).holdId || (d.get('status') === 'registration_failed' && !str(d.get('registrationId'))))) continue
      const r = paymentRow(d, holds?.get(d.id))
      // settled after all (it carries its registration), or returned in full: neither failed nor unresolved
      if (r.cls === 'succeeded' || r.cls === 'refunded') continue
      issues.push({ source: 'paymentIntents', ref: r.orderRef, registrationId: r.registrationId, cls: r.cls,
        kind: r.heldPhase === 'refund_in_progress' ? 'Captured payment being refunded' : r.heldPhase ? 'Captured payment parked without a registration' : 'Payment attempt failed',
        amountPaise: r.amountPaise, at: r.createdAt, detail: r.note })
    }
  }
  const rank: Record<FinanceClass, number> = { confirmed_discrepancy: 0, refund_failed: 1, pending_reconciliation: 2, payment_failed: 3, unknown: 4, pending: 5, reconciled: 6, refunded: 7, closed: 8, completed: 9, succeeded: 10 }
  issues.sort((a, b) => rank[a.cls] - rank[b.cls] || (b.at ?? '').localeCompare(a.at ?? ''))
  return { issues, failedSources, capped }
}
