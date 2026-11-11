// P2.3 · WS1 — the Financial Exception Inbox: the PURE catalogue (no Admin SDK).
//
// The inbox is VISIBILITY over exceptions that already exist — it creates none and resolves none. Every persistent
// exception queue keeps its own authoritative record and its own audited Super Admin workflow; the inbox counts it,
// classifies it, and links to that workflow (or says plainly that none exists yet). The computed reconciliation
// exceptions (P2.1G) stay where they are, in the Exception queue.
//
// CLASSES (the P2.3 assessment's model):
//   A informational          — in flight or retrying automatically; nothing to do yet
//   B investigation only     — a finding to look into; no financial action is implied by it alone
//   C financial action       — a decision is needed, taken in the EXISTING workflow for that record
//   D awaiting external      — waiting on the gateway, the organizer, a dispute outcome or future revenue
//   E resolved               — never declared: DERIVED when the source no longer reports the exception

export const CLASSES = ['A', 'B', 'C', 'D', 'E'] as const
export type ExceptionClass = (typeof CLASSES)[number]
export const CLASS_LABEL: Record<ExceptionClass, string> = {
  A: 'Informational', B: 'Investigation only', C: 'Financial action required', D: 'Awaiting external confirmation', E: 'Resolved (derived from the source)',
}
export type QueueSeverity = 'high' | 'medium' | 'low'

/** Where the authoritative workflow for a queue lives (null = none exists yet — said so, never invented). */
export interface Workflow {
  href: string; label: string
  /** P2.3 · WS4-A — the workflow lives IN this inbox (the queue's listing → its detail drawer), not on another page */
  inPage?: boolean
}

export type ListingKey = 'disputes' | 'ledger_reversals' | 'hold_closures' | 'payment_cases' | 'refused_credits' | 'refund_recovery'

export interface QueueDef {
  key: string
  label: string
  cls: ExceptionClass
  severity: QueueSeverity
  /** the authoritative record, in words */
  source: string
  workflow: Workflow | null
  /** why there is no workflow / what the workflow is (shown with the count) */
  note: string
  /** a listing in the inbox, with this filter preselected */
  listing?: { key: ListingKey; filter: string }
}

const FINANCE_CONSOLE = (tab: string): Workflow => ({ href: '/admin/finance', label: `Finance Console › ${tab}` })
/** P2.3 · WS4-A — the dispute review: the disputes listing in this inbox and each dispute's detail drawer */
const DISPUTE_REVIEW: Workflow = { href: '/admin/finance/reconciliation', label: 'Dispute review (detail drawer)', inPage: true }
const NO_WORKFLOW = 'No resolution workflow exists yet — pending approval (P2.3 WS4 / WS5). Investigate and track it here; the record is unchanged.'

/** Every persistent financial exception queue (P2.3 assessment §2). Counts are read with one count() each. */
export const QUEUES: readonly QueueDef[] = [
  { key: 'disputes_review', label: 'Payment disputes under review', cls: 'C', severity: 'high', source: 'paymentDisputes reviewOpen', workflow: DISPUTE_REVIEW, note: 'Open a dispute to see its evidence. A review can be ACKNOWLEDGED (metadata only) once the outcome is final, nothing is protected and no loss is pending. A clean signed LOST recorded while in review can be confirmed as a full loss from the dispute’s Financial resolution panel (Super Admin; every condition re-checked). Contradictory or partial losses have no resolution workflow yet. Protection is kept while in review.', listing: { key: 'disputes', filter: 'review' } },
  { key: 'disputes_loss_pending', label: 'Lost disputes awaiting the ledger reversal', cls: 'C', severity: 'high', source: 'paymentDisputes status lost, lossApplied false', workflow: DISPUTE_REVIEW, note: 'The reversal did not finish, or was refused. Open the dispute: its Financial resolution panel resumes a pending loss or finalizes an already-committed one through the existing reversal (Super Admin; every condition re-checked). A refused reversal needs its underlying data fixed first.', listing: { key: 'disputes', filter: 'lost' } },
  { key: 'disputes_protected', label: 'Disputes holding / reserving funds', cls: 'D', severity: 'medium', source: 'paymentDisputes holdActive', workflow: DISPUTE_REVIEW, note: 'Awaiting the gateway outcome (won releases, lost reverses — both by webhook). The dispute detail shows the hold / reservation and the reserved net.', listing: { key: 'disputes', filter: 'protected' } },
  { key: 'captured_holds', label: 'Captured payments held for review', cls: 'C', severity: 'high', source: 'failedRefunds status review (settlement / duplicate holds)', workflow: FINANCE_CONSOLE('Failed Refunds'), note: 'Approve a refund or resolve on evidence.' },
  { key: 'failed_refunds_open', label: 'Failed refunds', cls: 'C', severity: 'high', source: 'failedRefunds status open', workflow: FINANCE_CONSOLE('Failed Refunds'), note: 'Retry, mark resolved or ignored — with a reason.' },
  { key: 'refund_holds', label: 'Settlements held for a refund review', cls: 'C', severity: 'medium', source: 'platformTransactions releaseHold.reason refund_review', workflow: FINANCE_CONSOLE('Refund Holds'), note: 'Record a review or lift on verified no-refund evidence.' },
  { key: 'refund_reversal_queued', label: 'Settlements awaiting a queued refund reversal', cls: 'A', severity: 'low', source: 'platformTransactions releaseHold.reason refund_reversal_pending', workflow: null, note: 'The reversal drain applies it automatically; escalations appear under "Refund ledger reversals needing review".' },
  { key: 'external_refunds', label: 'Refunds made outside RegisterDesk', cls: 'C', severity: 'medium', source: 'gatewayRefunds review.state open', workflow: FINANCE_CONSOLE('External Refunds'), note: 'Acknowledge, or reconcile from the gateway refund list (read only).' },
  { key: 'refund_requests_review', label: 'Organizer refund requests to decide', cls: 'C', severity: 'medium', source: 'organizerRefundRequests status pending_review', workflow: FINANCE_CONSOLE('Refund Requests'), note: 'Approve or reject.' },
  { key: 'refund_requests_unsent', label: 'Approved refund requests not confirmed sent', cls: 'D', severity: 'medium', source: 'organizerRefundRequests status approved', workflow: FINANCE_CONSOLE('Refund Requests'), note: 'Not yet sent, or the gateway outcome is unknown — retry, withdraw or conclude there.' },
  { key: 'refund_requests_processing', label: 'Refund requests awaiting gateway confirmation', cls: 'D', severity: 'low', source: 'organizerRefundRequests status processing', workflow: FINANCE_CONSOLE('Refund Requests'), note: 'Confirmed by the gateway webhook.' },
  { key: 'donation_attempts_open', label: 'Donation refund attempts with an unknown outcome', cls: 'D', severity: 'medium', source: 'donations hasOpenRefundAttempt', workflow: null, note: 'API only — /api/admin/finance/refund-attempts resolves them on read-only gateway evidence; there is no screen yet.' },
  { key: 'donation_accounting_review', label: 'Donation refund accounting needing review', cls: 'C', severity: 'medium', source: 'donationRefunds accountingRecovery.state needs_review', workflow: null, note: 'API only — /api/admin/finance/refund-reviews; there is no screen yet.' },
  { key: 'payout_reviews', label: 'Payouts on hold for review', cls: 'C', severity: 'high', source: 'settlementRequests payoutReview.status open', workflow: FINANCE_CONSOLE('Payouts'), note: 'Resume the review, record a transfer or reject — see also Payout Management.' },
  { key: 'transfer_exceptions', label: 'Transfer exceptions awaiting approval', cls: 'C', severity: 'high', source: 'settlementRequests transferException.status pending_approval', workflow: FINANCE_CONSOLE('Payouts'), note: 'Approve or decline the transfer exception.' },
  { key: 'clawbacks_outstanding', label: 'Organizer debt outstanding', cls: 'D', severity: 'medium', source: 'walletClawbacks status open / partially_recovered', workflow: { href: '/admin/clawbacks', label: 'Clawbacks' }, note: 'Recovered from future releases; waive or record an off-platform recovery there.' },
  { key: 'cancellation_liabilities', label: 'Cancellation refunds owed', cls: 'C', severity: 'medium', source: 'registrationCancellationLiabilities status open / partially_refunded', workflow: { href: '/admin/finance/holds-liabilities', label: 'Holds & Liabilities' }, note: 'Decided through the cancellation-liability API (reconcile refunds / no refund).' },
  { key: 'release_attempts_open', label: 'Release attempts still open', cls: 'B', severity: 'low', source: 'settlementReleaseAttempts status open', workflow: { href: '/admin/finance/release-management', label: 'Release Management' }, note: 'Closed by the release job or the evidence sweep — never by hand.' },
  { key: 'audit_failures_open', label: 'Audit writes that failed', cls: 'C', severity: 'medium', source: 'adminAuditFailures status open', workflow: { href: '/admin/audit', label: 'Audit › Failures' }, note: 'Replay or mark present.' },
  { key: 'ledger_reversals_review', label: 'Refund ledger reversals needing review', cls: 'C', severity: 'high', source: 'refundLedgerReconciliation status needs_review', workflow: null, note: NO_WORKFLOW, listing: { key: 'ledger_reversals', filter: 'needs_review' } },
  { key: 'ledger_reversals_pending', label: 'Refund ledger reversals being retried', cls: 'A', severity: 'low', source: 'refundLedgerReconciliation status pending', workflow: null, note: 'Retried automatically by the registration-reconciliation cron.', listing: { key: 'ledger_reversals', filter: 'pending' } },
  { key: 'hold_closures_refused', label: 'Refund hold closures refused', cls: 'C', severity: 'medium', source: 'refundHoldClosureReconciliation status refused', workflow: null, note: NO_WORKFLOW, listing: { key: 'hold_closures', filter: 'refused' } },
  { key: 'hold_closures_review', label: 'Refund hold closures needing review', cls: 'C', severity: 'medium', source: 'refundHoldClosureReconciliation status needs_review', workflow: null, note: NO_WORKFLOW, listing: { key: 'hold_closures', filter: 'needs_review' } },
  { key: 'hold_closures_pending', label: 'Refund hold closures being retried', cls: 'A', severity: 'low', source: 'refundHoldClosureReconciliation status pending', workflow: null, note: 'Retried automatically.', listing: { key: 'hold_closures', filter: 'pending' } },
  { key: 'payment_cases_review', label: 'Payment cases requiring review', cls: 'C', severity: 'high', source: 'paymentReconciliationCases status requires_review', workflow: null, note: `${NO_WORKFLOW} (also listed read-only under Finance Console › Failed Refunds.)`, listing: { key: 'payment_cases', filter: 'requires_review' } },
  { key: 'stranded_captures_review', label: 'Stranded captures in review', cls: 'C', severity: 'high', source: 'paymentReconciliationCases strandedState review', workflow: null, note: NO_WORKFLOW, listing: { key: 'payment_cases', filter: 'stranded_review' } },
  { key: 'payment_cases_actionable', label: 'Recoverable payment cases', cls: 'A', severity: 'low', source: 'paymentReconciliationCases status actionable', workflow: null, note: 'Recovered by the capture sweep.', listing: { key: 'payment_cases', filter: 'actionable' } },
  { key: 'refused_credits_review', label: 'Refused settlement credits needing review', cls: 'C', severity: 'high', source: 'registrationFinancialReconciliation status needs_review', workflow: null, note: `${NO_WORKFLOW} (also listed read-only under Finance Console › Failed Refunds.)`, listing: { key: 'refused_credits', filter: 'needs_review' } },
  { key: 'refused_credits_pending', label: 'Settlement credits being retried', cls: 'A', severity: 'low', source: 'registrationFinancialReconciliation status pending', workflow: null, note: 'Retried automatically.', listing: { key: 'refused_credits', filter: 'pending' } },
  // P2.3 · WS3 — REPORT-ONLY refund recovery evidence (refundRecoveryChecks): gateway READS for refund operations whose final result may have been missed
  { key: 'refund_recovery_inconclusive', label: 'Refund operations: gateway evidence inconclusive', cls: 'B', severity: 'high', source: 'refundRecoveryChecks queue inconclusive', workflow: null, note: 'A read-only gateway check could not establish the outcome (read failed, possibly truncated, counters disagree, or no match — which never proves that no refund exists). Investigate in the Razorpay Dashboard; the operation stays reserved and unchanged.', listing: { key: 'refund_recovery', filter: 'inconclusive' } },
  { key: 'refund_recovery_match', label: 'Refund operations: matching gateway refund found', cls: 'D', severity: 'medium', source: 'refundRecoveryChecks queue match', workflow: null, note: 'A read-only check found the gateway refund for the operation. It is NOT complete locally — only the normal webhook confirmation completes it. Investigate if it stays here.', listing: { key: 'refund_recovery', filter: 'match' } },
]

// ─── listings ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ListingFilter { key: string; label: string; field: string | null; value: unknown }
export interface ListingDef {
  key: ListingKey
  label: string
  collection: string
  filters: readonly ListingFilter[]
  /** fields returned (an ALLOWLIST: no names, e-mails, phones, payment payloads, ledger copies or secrets) */
  fields: readonly string[]
  /** PURE — does the record still represent an open exception? (the source of a case's DERIVED resolution) */
  open: (d: Record<string, unknown>) => boolean
}

const statusIn = (d: Record<string, unknown>, xs: string[]) => typeof d.status === 'string' && xs.includes(d.status)

export const LISTINGS: Record<ListingKey, ListingDef> = {
  disputes: {
    key: 'disputes', label: 'Payment disputes', collection: 'paymentDisputes',
    filters: [
      { key: 'review', label: 'Under review', field: 'reviewOpen', value: true },
      { key: 'protected', label: 'Holding / reserving funds', field: 'holdActive', value: true },
      { key: 'lost', label: 'Lost', field: 'status', value: 'lost' },
      { key: 'open', label: 'Open', field: 'status', value: 'open' },
      { key: 'won', label: 'Won', field: 'status', value: 'won' },
      { key: 'all', label: 'All', field: null, value: null },
    ],
    fields: ['status', 'paymentId', 'registrationId', 'ptxId', 'organizerUid', 'eventSlug', 'amountPaise', 'exposurePaise', 'protection', 'holdActive', 'lossApplied', 'reviewOpen', 'reviewReasons', 'phase', 'lastEventType', 'outcome', 'lossError', 'unkeyed', 'createdAt', 'updatedAt'],
    open: d => d.reviewOpen === true || d.holdActive === true || (d.status === 'lost' && d.lossApplied === false),
  },
  ledger_reversals: {
    key: 'ledger_reversals', label: 'Refund ledger reversals', collection: 'refundLedgerReconciliation',
    filters: [
      { key: 'needs_review', label: 'Needs review', field: 'status', value: 'needs_review' },
      { key: 'pending', label: 'Being retried', field: 'status', value: 'pending' },
      { key: 'resolved', label: 'Resolved', field: 'status', value: 'resolved' },
      { key: 'all', label: 'All', field: null, value: null },
    ],
    fields: ['registrationId', 'ptxId', 'organizerUid', 'status', 'attempts', 'lastError', 'escalationReason', 'firstSeenAt', 'updatedAt', 'escalatedAt', 'resolvedAt', 'nextAttemptAt'],
    open: d => statusIn(d, ['pending', 'needs_review']),
  },
  hold_closures: {
    key: 'hold_closures', label: 'Refund hold closures', collection: 'refundHoldClosureReconciliation',
    filters: [
      { key: 'refused', label: 'Refused', field: 'status', value: 'refused' },
      { key: 'needs_review', label: 'Needs review', field: 'status', value: 'needs_review' },
      { key: 'pending', label: 'Being retried', field: 'status', value: 'pending' },
      { key: 'resolved', label: 'Resolved', field: 'status', value: 'resolved' },
      { key: 'all', label: 'All', field: null, value: null },
    ],
    fields: ['registrationId', 'orderId', 'ptxId', 'refundId', 'status', 'outcome', 'attempts', 'lastError', 'updatedAt', 'resolvedAt', 'nextAttemptAt'],
    open: d => statusIn(d, ['pending', 'refused', 'needs_review']),
  },
  payment_cases: {
    key: 'payment_cases', label: 'Payment reconciliation cases', collection: 'paymentReconciliationCases',
    filters: [
      { key: 'requires_review', label: 'Requires review', field: 'status', value: 'requires_review' },
      { key: 'stranded_review', label: 'Stranded capture in review', field: 'strandedState', value: 'review' },
      { key: 'actionable', label: 'Recoverable', field: 'status', value: 'actionable' },
      { key: 'resolved', label: 'Resolved', field: 'status', value: 'resolved' },
      { key: 'all', label: 'All', field: null, value: null },
    ],
    // NOT attendeeName / attendeeEmail / attendeePhone / eventName
    fields: ['orderId', 'organizerUid', 'eventSlug', 'amountPaise', 'currency', 'paymentState', 'paymentId', 'status', 'reason', 'registrationId', 'detectedAt', 'lastCheckedAt', 'resolvedAt', 'strandedState', 'strandedEvidence', 'strandedReviewReason', 'strandedAt'],
    open: d => statusIn(d, ['actionable', 'requires_review']) || d.strandedState === 'review' || d.strandedState === 'open',
  },
  refused_credits: {
    key: 'refused_credits', label: 'Refused settlement credits', collection: 'registrationFinancialReconciliation',
    filters: [
      { key: 'needs_review', label: 'Needs review', field: 'status', value: 'needs_review' },
      { key: 'pending', label: 'Being retried', field: 'status', value: 'pending' },
      { key: 'resolved', label: 'Resolved', field: 'status', value: 'resolved' },
      { key: 'all', label: 'All', field: null, value: null },
    ],
    // NOT `ledger` (a full ledger copy, payer name / e-mail included) — the credit AMOUNTS only (credit.*Paise)
    fields: ['registrationId', 'orderId', 'paymentId', 'organizerUid', 'status', 'attempts', 'lastError', 'escalationReason', 'firstSeenAt', 'updatedAt', 'escalatedAt', 'resolvedAt', 'credit.grossAmountPaise', 'credit.feesTotalPaise', 'credit.netSettlementPaise'],
    open: d => statusIn(d, ['pending', 'needs_review']),
  },
  refund_recovery: {
    key: 'refund_recovery', label: 'Refund recovery evidence (read-only gateway checks)', collection: 'refundRecoveryChecks',
    filters: [
      { key: 'inconclusive', label: 'Inconclusive', field: 'queue', value: 'inconclusive' },
      { key: 'match', label: 'Matching refund found', field: 'queue', value: 'match' },
      { key: 'closed', label: 'No longer in flight', field: 'queue', value: 'closed' },
      { key: 'all', label: 'All', field: null, value: null },
    ],
    // evidence + identifiers only: no attendee / payer data, no raw gateway payload, no notes
    fields: ['orderId', 'operationId', 'registrationId', 'paymentId', 'candidateType', 'operationKind', 'operationAmountPaise', 'operationStatus', 'localRefundId', 'classification', 'conclusive', 'detail', 'matchedRefundId', 'matchedAmountPaise', 'matchedGatewayStatus', 'listedCount', 'possiblyTruncated', 'listedLiveRefundsPaise', 'gatewayAmountRefundedPaise', 'localCountedPaise', 'checks', 'lastCheckedAt', 'nextCheckAt'],
    // open while the LOCAL operation is still in flight (the evidence alone never closes it)
    open: d => d.queue === 'match' || d.queue === 'inconclusive',
  },
}

/** PURE — the allowlisted projection of one record (timestamps → ISO; strings capped; nested paths flattened). */
export function projectRecord(def: ListingDef, id: string, d: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { id }
  for (const path of def.fields) {
    let v: unknown = d
    for (const part of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined
    if (v === undefined) continue
    const t = v as { toMillis?: () => number } | null
    if (t && typeof t.toMillis === 'function') v = new Date(t.toMillis()).toISOString()
    else if (typeof v === 'string') v = v.slice(0, 300)
    else if (Array.isArray(v)) v = v.slice(0, 20).map(x => (typeof x === 'string' ? x.slice(0, 120) : x))
    else if (v && typeof v === 'object') continue                                  // never a nested object
    out[path] = v
  }
  return out
}

export const LISTING_PAGE_DEFAULT = 25
export const LISTING_PAGE_MAX = 100

export function parseListing(get: (k: string) => string | null): { ok: true; key: ListingKey; filter: ListingFilter; cursor: string | null; limit: number } | { ok: false; field: string; error: string } {
  const key = (get('listing') ?? '').trim() as ListingKey
  const def = LISTINGS[key]
  if (!def) return { ok: false, field: 'listing', error: `listing must be one of: ${Object.keys(LISTINGS).join(', ')}.` }
  const fk = (get('filter') ?? '').trim() || def.filters[0].key
  const filter = def.filters.find(f => f.key === fk)
  if (!filter) return { ok: false, field: 'filter', error: `filter must be one of: ${def.filters.map(f => f.key).join(', ')}.` }
  const cursor = (get('cursor') ?? '').trim() || null
  if (cursor && !/^[A-Za-z0-9_:.@-]{1,300}$/.test(cursor)) return { ok: false, field: 'cursor', error: 'The page cursor is not valid — reload the list.' }
  const lRaw = (get('limit') ?? '').trim()
  const limit = lRaw ? Number(lRaw) : LISTING_PAGE_DEFAULT
  if (!Number.isInteger(limit) || limit < 1 || limit > LISTING_PAGE_MAX) return { ok: false, field: 'limit', error: `limit must be 1–${LISTING_PAGE_MAX}.` }
  return { ok: true, key, filter, cursor, limit }
}
