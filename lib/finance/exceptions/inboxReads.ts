// P2.3 · WS1 — the Financial Exception Inbox READS. Server-only, READ-ONLY (pinned by a source-text test): one count()
// per persistent queue (each isolated — a failed read is THAT queue's failed count, never a zero), and cursor-paged,
// allowlisted listings of the five queues that had no screen. Nothing here writes, resolves or changes a record.

import type { Query } from 'firebase-admin/firestore'
import { FieldPath } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { Metric } from '@/lib/finance/metric'
import { aggregateCountMetric } from '@/lib/finance/operationsOverview'
import { QUEUES, LISTINGS, projectRecord, type QueueDef, type ListingKey, type ListingFilter } from '@/lib/finance/exceptions/inboxRules'

const col = (c: string) => adminDb.collection(c)

/** The count query of every queue (equality / `in` filters only — single-field indexes; none exempted). */
const COUNT_QUERY: Record<string, () => Query> = {
  disputes_review:            () => col('paymentDisputes').where('reviewOpen', '==', true),
  disputes_loss_pending:      () => col('paymentDisputes').where('status', '==', 'lost').where('lossApplied', '==', false),
  disputes_protected:         () => col('paymentDisputes').where('holdActive', '==', true),
  captured_holds:             () => col('failedRefunds').where('status', '==', 'review'),
  failed_refunds_open:        () => col('failedRefunds').where('status', '==', 'open'),
  refund_holds:               () => col('platformTransactions').where('releaseHold.reason', '==', 'refund_review'),
  refund_reversal_queued:     () => col('platformTransactions').where('releaseHold.reason', '==', 'refund_reversal_pending'),
  external_refunds:           () => col('gatewayRefunds').where('review.state', '==', 'open'),
  refund_requests_review:     () => col('organizerRefundRequests').where('status', '==', 'pending_review'),
  refund_requests_unsent:     () => col('organizerRefundRequests').where('status', '==', 'approved'),
  refund_requests_processing: () => col('organizerRefundRequests').where('status', '==', 'processing'),
  donation_attempts_open:     () => col('donations').where('hasOpenRefundAttempt', '==', true),
  donation_accounting_review: () => col('donationRefunds').where('accountingRecovery.state', '==', 'needs_review'),
  payout_reviews:             () => col('settlementRequests').where('payoutReview.status', '==', 'open'),
  transfer_exceptions:        () => col('settlementRequests').where('transferException.status', '==', 'pending_approval'),
  clawbacks_outstanding:      () => col('walletClawbacks').where('status', 'in', ['open', 'partially_recovered']),
  cancellation_liabilities:   () => col('registrationCancellationLiabilities').where('status', 'in', ['open', 'partially_refunded']),
  release_attempts_open:      () => col('settlementReleaseAttempts').where('status', '==', 'open'),
  audit_failures_open:        () => col('adminAuditFailures').where('status', '==', 'open'),
  ledger_reversals_review:    () => col('refundLedgerReconciliation').where('status', '==', 'needs_review'),
  ledger_reversals_pending:   () => col('refundLedgerReconciliation').where('status', '==', 'pending'),
  hold_closures_refused:      () => col('refundHoldClosureReconciliation').where('status', '==', 'refused'),
  hold_closures_review:       () => col('refundHoldClosureReconciliation').where('status', '==', 'needs_review'),
  hold_closures_pending:      () => col('refundHoldClosureReconciliation').where('status', '==', 'pending'),
  payment_cases_review:       () => col('paymentReconciliationCases').where('status', '==', 'requires_review'),
  stranded_captures_review:   () => col('paymentReconciliationCases').where('strandedState', '==', 'review'),
  payment_cases_actionable:   () => col('paymentReconciliationCases').where('status', '==', 'actionable'),
  refused_credits_review:     () => col('registrationFinancialReconciliation').where('status', '==', 'needs_review'),
  refused_credits_pending:    () => col('registrationFinancialReconciliation').where('status', '==', 'pending'),
  refund_recovery_inconclusive: () => col('refundRecoveryChecks').where('queue', '==', 'inconclusive'),
  refund_recovery_match:      () => col('refundRecoveryChecks').where('queue', '==', 'match'),
}

export interface QueueCount extends QueueDef { count: Metric }

export async function readDomainQueues(): Promise<{ calculatedAt: string; queues: QueueCount[] }> {
  const queues = await Promise.all(QUEUES.map(async q => ({ ...q, count: await aggregateCountMetric(`${q.source}: count`, COUNT_QUERY[q.key]) })))
  return { calculatedAt: new Date().toISOString(), queues }
}

/** One listing page (document-id order — equality filter + __name__ order is served by single-field indexes). */
export async function readListing(key: ListingKey, filter: ListingFilter, cursor: string | null, limit: number): Promise<{ ok: true; rows: Array<Record<string, unknown>>; nextCursor: string | null } | { ok: false; status: 400 | 500; error: string }> {
  const def = LISTINGS[key]
  try {
    let q: Query = adminDb.collection(def.collection)
    if (filter.field) q = q.where(filter.field, '==', filter.value)
    q = q.orderBy(FieldPath.documentId())
    if (cursor) q = q.startAfter(cursor)
    const snap = await q.limit(limit + 1).get()
    const docs = snap.docs.slice(0, limit)
    return { ok: true, rows: docs.map(d => ({ ...projectRecord(def, d.id, d.data()), openException: def.open(d.data()) })), nextCursor: snap.size > limit ? docs[docs.length - 1].id : null }
  } catch (err) {
    console.error('[exceptionInbox] listing failed:', key, err)
    return { ok: false, status: 500, error: err instanceof Error ? err.message.slice(0, 200) : 'read failed' }
  }
}

/** For case presence: is each record still an open exception in its source? null = the record no longer exists. */
export async function readListingPresence(items: Array<{ key: ListingKey; id: string }>): Promise<Map<string, boolean | null>> {
  const out = new Map<string, boolean | null>()
  const valid = items.filter(i => LISTINGS[i.key] && /^[A-Za-z0-9_:.@-]{1,300}$/.test(i.id))
  for (let i = 0; i < valid.length; i += 100) {
    const chunk = valid.slice(i, i + 100)
    const snaps = await adminDb.getAll(...chunk.map(c => adminDb.collection(LISTINGS[c.key].collection).doc(c.id)))
    snaps.forEach((s, k) => out.set(`${chunk[k].key}:${chunk[k].id}`, s.exists ? LISTINGS[chunk[k].key].open(s.data() as Record<string, unknown>) : null))
  }
  return out
}
