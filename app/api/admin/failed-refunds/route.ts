// GET /api/admin/failed-refunds
//
// Returns all failed refund records with per-page filtering and global open stats.
// Fetches the entire collection in-memory (small admin-only collection) to avoid
// composite index requirements and serve stats independently of the status filter.
//
// Query params:
//   status   — open | retried | resolved | ignored | review | all  (default: open)
//              'review' = RD-PAY-DUP-HOLD duplicate holds: captured payments deliberately
//              NOT auto-refunded. They are excluded from the open stats on purpose — they
//              are not refunds awaiting retry, they are decisions awaiting a human.
//              F-01 follow-up — settlement holds (kind 'settlement_hold') carry their own kind, are never
//              counted as open failed refunds (even once approved for refund), and every outstanding one is
//              returned on EVERY call (`settlementHoldsAwaitingReview`), so the review list shows it by default.
//   event    — RD-E360-P7: one event's records only (an event slug). The owner is read from the event document on the
//              server — never from the caller — and a record naming another organizer is excluded. Without it: unchanged.
//   page    — 1-based page number  (default: 1)
//   pageSize — records per page     (default: 20, max: 50)

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { adminDb }                   from '@/lib/firebase/admin'
import { FieldPath }                 from 'firebase-admin/firestore'
import { eventIdentity }             from '@/lib/admin/event360Services'
import { EVENT_PARAM_RE }            from '@/lib/admin/financeDeepLink'

// ─── Response types (imported by admin finance page) ─────────────────────────

export interface FailedRefundSummary {
  id:             string
  orderId:        string
  paymentId:      string
  amountPaise:    number
  reason:         string
  eventSlug:      string
  attendeeEmail:  string
  registrationId: string | null
  status:         'open' | 'retried' | 'resolved' | 'ignored' | 'review'
  /**
   * RD-PAY-DUP-HOLD — 'duplicate_hold' is a captured payment deliberately NOT refunded,
   * parked for manual settlement. Records written before this field existed carry no `kind`
   * and are reported as 'failed_refund', so nothing had to be migrated.
   */
  // RD-FIN-02 · 'duplicate_payment_hold' — a SECOND captured payment on an already-paid order.
  // F-01 follow-up · 'settlement_hold' — a captured payment whose settlement was REFUSED (event full, closed, being
  // deleted, …): no registration, not refunded, awaiting a Super Admin decision. Never an ordinary failed refund.
  kind:           'failed_refund' | 'duplicate_hold' | 'duplicate_payment_hold' | 'settlement_hold'
  /** F-01 follow-up — the organizer whose event the payment was for (holds written before this field: null). */
  organizerUid:   string | null
  createdAt:      string | null
  updatedAt:      string | null
}

export interface FailedRefundsStats {
  /** Open failed refunds — settlement holds are NOT counted here (they are not refunds; see settlementHolds). */
  openCount:           number
  openAmountPaise:     number
  oldestOpenCreatedAt: string | null
  /**
   * F-01 follow-up — captured payments whose settlement was refused: awaiting a Super Admin decision ('review'),
   * and those a Super Admin approved for refund that still await the refund (open / retrying).
   */
  settlementHolds?: {
    awaitingReview:    { count: number; amountPaise: number; oldestCreatedAt: string | null }
    approvedForRefund: { count: number; amountPaise: number }
  }
  /** F-01 follow-up — duplicate-payment holds awaiting review (kinds duplicate_hold + duplicate_payment_hold). */
  duplicateHolds?: { awaitingReview: { count: number; amountPaise: number } }
}

export interface FailedRefundsResponse {
  refunds:  FailedRefundSummary[]
  total:    number
  page:     number
  pageSize: number
  stats:    FailedRefundsStats
  /** RD-E360-P7 — the event every list and figure in this response is limited to; null = the whole platform. */
  event:    string | null
  /**
   * F-01 follow-up — EVERY outstanding settlement hold (status 'review'), oldest first, whatever the status filter:
   * the Super Admin review list shows them by default. Capped at SETTLEMENT_HOLD_LIST_CAP (the count is in stats).
   */
  settlementHoldsAwaitingReview?: FailedRefundSummary[]
  /**
   * F-01 follow-up — captured payments with NO registration and NO hold that the late recovery pass handed to a
   * Super Admin (paymentReconciliationCases strandedState 'review'): recovery blocked by the event/lifecycle gate,
   * a verified capture the gateway no longer shows, or a missing intent. Read-only here: nothing is settled,
   * held or refunded automatically, and no resolution action exists yet.
   */
  strandedCaptureReviews?: StrandedCaptureReview[]
  /** F-01 follow-up — pass as `reviewCursor` for the next page of strandedCaptureReviews (null ⇒ none left). */
  strandedCaptureReviewsNextCursor?: string | null
  /**
   * F-01 follow-up — deferred credits refused because the registration was deleted with its event and the payment
   * is not conclusively refunded (registrationFinancialReconciliation 'needs_review'). Read-only here.
   */
  refusedCreditReviews?: RefusedCreditReview[]
  /** Pass as `refusedCursor` for the next page of refusedCreditReviews (null ⇒ none left). */
  refusedCreditReviewsNextCursor?: string | null
}

export interface RefusedCreditReview {
  registrationId: string; eventSlug: string; organizerUid: string; orderId: string; paymentId: string
  amountPaise: number; reason: string; escalatedAt: string | null
}

export interface StrandedCaptureReview {
  orderId: string; paymentId: string | null; amountPaise: number; eventSlug: string; eventName: string
  organizerUid: string; reviewReason: string; detectedAt: string | null; reviewedAt: string | null
}
const STRANDED_REVIEW_LIST_CAP = 100
const REVIEW_PAGE_MAX = 100
/** One page of an equality-filtered review list in document-id order (no composite index), after `cursor`. */
async function reviewPage(collection: string, field: string, value: string, cursor: string | null, size: number, event: { field: string; slug: string } | null) {
  // Equality filters in document-id order: no composite index, with or without the event.
  let base: FirebaseFirestore.Query = adminDb.collection(collection).where(field, '==', value)
  if (event) base = base.where(event.field, '==', event.slug)
  let q = base.orderBy(FieldPath.documentId()).limit(size + 1)
  if (cursor) q = q.startAfter(cursor)
  const snap = await q.get()
  const docs = snap.docs.slice(0, size)
  return { docs, nextCursor: snap.size > size && docs.length ? docs[docs.length - 1].id : null }
}

/** The captured-payment hold kinds (lib/payments/settleCapturedRegistration.ts CapturedHoldKind). */
const HOLD_KINDS = new Set(['duplicate_hold', 'duplicate_payment_hold', 'settlement_hold'])
const SETTLEMENT_HOLD_LIST_CAP = 100

// ─── Internal doc shape ───────────────────────────────────────────────────────

interface FailedRefundDoc {
  orderId:        string
  paymentId:      string
  amountPaise:    number
  reason:         string
  eventSlug:      string
  attendeeEmail:  string
  registrationId: string | null
  status:         string
  kind?:          string   // absent on every pre-RD-PAY-DUP-HOLD record ⇒ 'failed_refund'
  organizerUid?:  string
  createdAt:      unknown
  updatedAt?:     unknown
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tsToISO(ts: unknown): string | null {
  if (!ts) return null
  if (typeof (ts as { toDate?: () => Date }).toDate === 'function')
    return (ts as { toDate: () => Date }).toDate().toISOString()
  return null
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest): Promise<NextResponse> {
  // RD-CLOSE — a financial read: Super Admin only (ADMIN_UIDS). A legacy `admin: true` claim
  // alone gets 403 SUPER_ADMIN_REQUIRED (lib/admin/financialGuard.ts).
  const superGate = await requireSuperAdmin(req)
  if (superGate.response) return superGate.response

  const { searchParams } = new URL(req.url)
  const statusFilter = searchParams.get('status') ?? 'open'
  const page     = Math.max(1, Number(searchParams.get('page'))     || 1)
  const pageSize = Math.min(50, Math.max(1, Number(searchParams.get('pageSize')) || 20))

  const eventRaw = searchParams.get('event')
  if (eventRaw !== null && !EVENT_PARAM_RE.test(eventRaw)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400 })
  const event = eventRaw === null ? null : await eventIdentity(eventRaw)
  if (eventRaw !== null && !event) return NextResponse.json({ error: 'Event not found.' }, { status: 404 })
  /** Older records carry no organizer: the slug alone places them. A record naming ANOTHER organizer is not this event's. */
  const owned = (organizerUid: unknown): boolean => !event || !organizerUid || organizerUid === event.owner

  // Fetch all docs ordered by createdAt desc (single-field index, auto-created by Firestore). One event: an equality
  // query (no composite index), put in the same order here.
  const allSnap = event
    ? await adminDb.collection('failedRefunds').where('eventSlug', '==', event.slug).get()
    : await adminDb.collection('failedRefunds').orderBy('createdAt', 'desc').get()
  const sourceDocs = event
    ? allSnap.docs.filter(d => owned(d.data().organizerUid)).sort((a, b) => (tsToISO(b.data().createdAt) ?? '').localeCompare(tsToISO(a.data().createdAt) ?? ''))
    : allSnap.docs

  // RD-EVENT-COMMERCE-02 — licensing wrote its failed refunds (coupon-exhausted remainder,
  // stale capacity change) with status 'pending', a value this queue never listed or counted,
  // so they were invisible in the default view and the "require attention" stats. They are open
  // failed refunds; they are READ as 'open' here. Stored records are not rewritten.
  const allDocs = sourceDocs.map(doc => {
    const d = doc.data() as FailedRefundDoc
    return { id: doc.id, ...d, status: d.status === 'pending' ? 'open' : d.status }
  })

  // Compute stats from open docs only (regardless of the status filter; the whole platform unless one event was asked for). F-01 follow-up — a settlement hold
  // approved for refund is 'open' too, but it is not a failed refund: it is counted under settlementHolds instead.
  const isSettlementHold = (d: { kind?: string }) => d.kind === 'settlement_hold'
  const openDocs = allDocs.filter(d => d.status === 'open' && !isSettlementHold(d))
  const openAmountPaise = openDocs.reduce((sum, d) => sum + (d.amountPaise ?? 0), 0)
  // allDocs is sorted desc — last open element is the oldest
  const oldestOpenCreatedAt = openDocs.length > 0
    ? tsToISO(openDocs[openDocs.length - 1].createdAt)
    : null

  const sum = (docs: Array<{ amountPaise?: number }>) => docs.reduce((t, d) => t + (d.amountPaise ?? 0), 0)
  // allDocs is sorted desc ⇒ reversed = oldest first
  const settlementReview = allDocs.filter(d => isSettlementHold(d) && d.status === 'review').reverse()
  const settlementApproved = allDocs.filter(d => isSettlementHold(d) && (d.status === 'open' || d.status === 'retrying'))
  const duplicateReview = allDocs.filter(d => (d.kind === 'duplicate_hold' || d.kind === 'duplicate_payment_hold') && d.status === 'review')

  const stats: FailedRefundsStats = {
    openCount:           openDocs.length,
    openAmountPaise,
    oldestOpenCreatedAt,
    settlementHolds: {
      awaitingReview:    { count: settlementReview.length, amountPaise: sum(settlementReview), oldestCreatedAt: settlementReview.length ? tsToISO(settlementReview[0].createdAt) : null },
      approvedForRefund: { count: settlementApproved.length, amountPaise: sum(settlementApproved) },
    },
    duplicateHolds: { awaitingReview: { count: duplicateReview.length, amountPaise: sum(duplicateReview) } },
  }

  // Filter and paginate in memory
  const filtered  = statusFilter === 'all' ? allDocs : allDocs.filter(d => d.status === statusFilter)
  const total     = filtered.length
  const paginated = filtered.slice((page - 1) * pageSize, page * pageSize)

  const summarize = (d: (typeof allDocs)[number]): FailedRefundSummary => ({
    id:             d.id,
    orderId:        d.orderId        ?? '',
    paymentId:      d.paymentId      ?? '',
    amountPaise:    d.amountPaise    ?? 0,
    reason:         d.reason         ?? '',
    eventSlug:      d.eventSlug      ?? '',
    attendeeEmail:  d.attendeeEmail  ?? '',
    registrationId: d.registrationId ?? null,
    status:         (d.status as FailedRefundSummary['status']) ?? 'open',
    kind:           d.kind && HOLD_KINDS.has(d.kind) ? d.kind as FailedRefundSummary['kind'] : 'failed_refund',
    organizerUid:   d.organizerUid ?? null,
    createdAt:      tsToISO(d.createdAt),
    updatedAt:      tsToISO(d.updatedAt),
  })
  const refunds = paginated.map(summarize)
  const settlementHoldsAwaitingReview = settlementReview.slice(0, SETTLEMENT_HOLD_LIST_CAP).map(summarize)

  // F-01 follow-up — the stranded captures and refused credits awaiting a Super Admin (every call, any filter), each
  // PAGINATED by document id (`reviewCursor` / `refusedCursor`, `reviewPageSize` ≤ 100), so every one is reachable.
  const reviewSize = Math.min(REVIEW_PAGE_MAX, Math.max(1, Number(searchParams.get('reviewPageSize')) || STRANDED_REVIEW_LIST_CAP))
  const optional = async <T>(f: () => Promise<T>): Promise<T | null> => { try { return await f() } catch { return null } }   // never fails the list
  const strandedPage = await optional(() => reviewPage('paymentReconciliationCases', 'strandedState', 'review', searchParams.get('reviewCursor'), reviewSize, event && { field: 'eventSlug', slug: event.slug }))
  const refusedPage = await optional(() => reviewPage('registrationFinancialReconciliation', 'status', 'needs_review', searchParams.get('refusedCursor'), reviewSize, event && { field: 'ledger.entityId', slug: event.slug }))
  const strandedCaptureReviews: StrandedCaptureReview[] = (strandedPage?.docs ?? []).filter(d => owned(d.data().organizerUid)).map(d => {
    const c = d.data() as Record<string, unknown>
    return {
      orderId: String(c.orderId ?? d.id), paymentId: typeof c.paymentId === 'string' ? c.paymentId : null,
      amountPaise: typeof c.amountPaise === 'number' ? c.amountPaise : 0, eventSlug: String(c.eventSlug ?? ''), eventName: String(c.eventName ?? ''),
      organizerUid: String(c.organizerUid ?? ''), reviewReason: String(c.strandedReviewReason ?? ''),
      detectedAt: tsToISO(c.detectedAt), reviewedAt: tsToISO(c.strandedClosedAt),
    }
  })

  const refusedCreditReviews: RefusedCreditReview[] = (refusedPage?.docs ?? []).filter(d => owned(d.data().organizerUid ?? (d.data().ledger as { organizerUid?: unknown } | undefined)?.organizerUid)).map(d => {
    const c = d.data() as { ledger?: Record<string, unknown>; refusalEvidence?: { chargedPaise?: unknown }; reviewReason?: unknown; orderId?: unknown; paymentId?: unknown; organizerUid?: unknown; escalatedAt?: unknown }
    const charged = typeof c.refusalEvidence?.chargedPaise === 'number' ? c.refusalEvidence.chargedPaise : null
    const gross = typeof c.ledger?.grossAmountPaise === 'number' ? c.ledger.grossAmountPaise : 0
    return {
      registrationId: d.id, eventSlug: String(c.ledger?.entityId ?? ''), organizerUid: String(c.organizerUid ?? c.ledger?.organizerUid ?? ''),
      orderId: String(c.orderId ?? c.ledger?.gatewayOrderId ?? ''), paymentId: String(c.paymentId ?? c.ledger?.gatewayPaymentId ?? ''),
      amountPaise: charged ?? gross, reason: String(c.reviewReason ?? ''), escalatedAt: tsToISO(c.escalatedAt),
    }
  })

  return NextResponse.json({
    refunds, total, page, pageSize, stats, event: event?.slug ?? null, settlementHoldsAwaitingReview,
    strandedCaptureReviews, strandedCaptureReviewsNextCursor: strandedPage?.nextCursor ?? null,
    refusedCreditReviews, refusedCreditReviewsNextCursor: refusedPage?.nextCursor ?? null,
  } satisfies FailedRefundsResponse)
}
