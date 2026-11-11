// P2.1D · Holds & Liabilities — the category DEFINITIONS and drill-down parameters. Dependency-free (type imports only)
// so the browser can import it; the classification that reuses the release-job amount is in holdsLiabilitiesRules.ts.

import type { HoldKind } from '@/lib/settlements/settlementQueueLabels'

export const HOLD_CATEGORIES = [
  { key: 'refund_review', kind: 'refund_review', label: 'Refund-review holds',
    definition: 'A refund of this payment needs review (partial, contradictory or failed while pending) — releaseHold reason refund_review.' },
  { key: 'pending_reversal', kind: 'refund_reversal_pending', label: 'Pending reversal holds',
    definition: 'A full refund is recorded and its ledger reversal has not been applied yet — releaseHold reason refund_reversal_pending.' },
  { key: 'manual_refund', kind: 'manual_refund', label: 'Manual refund holds',
    definition: 'A manual (outside-gateway) refund of this payment is pending or being applied — manualRefundHold.' },
  { key: 'cancellation', kind: 'cancellation', label: 'Cancellation holds',
    definition: 'A paid registration was cancelled; its F-07 liability holds the settlement until resolved — cancellationHold.' },
  { key: 'approval', kind: 'approval', label: 'Approval holds',
    definition: 'The registration awaits organizer approval — approvalHold.' },
  { key: 'integrity', kind: 'integrity', label: 'Integrity holds',
    definition: 'The registration is missing or its approval could not be verified — integrityHold.' },
  { key: 'dispute', kind: 'dispute', label: 'Dispute holds',
    definition: 'An open payment dispute protects this payment — disputeHolds (the row stays pending, or is also held by another hold).' },
  { key: 'unclassified', kind: 'unclassified', label: 'Held — reason not recorded',
    definition: 'The row is held but carries no recognised hold marker (or an unrecognised refund-hold reason).' },
] as const satisfies ReadonlyArray<{ key: string; kind: HoldKind; label: string; definition: string }>

export type HoldCategoryKey = (typeof HOLD_CATEGORIES)[number]['key']
export const HOLD_KEYS: readonly HoldCategoryKey[] = HOLD_CATEGORIES.map(c => c.key)

// ─── liabilities ──────────────────────────────────────────────────────────────────────────────────────────────────

export type LiabilityStage = 'requested' | 'approved' | 'processing' | 'failed' | 'unresolved' | 'partially_refunded' | 'outstanding' | 'potential'

export interface LiabilityDef {
  key: string
  /** potential_exposure — NOT an amount RegisterDesk currently owes (a possible future loss / recovery); never a liability */
  group: 'attendee_refunds' | 'refunds_in_progress' | 'failed_unresolved' | 'organizer_debt' | 'potential_exposure'
  label: string
  stage: LiabilityStage
  definition: string
  /** other categories that can describe the SAME underlying obligation (never added together) */
  overlaps: string[]
  /** a drill-down list exists (records category key) */
  records?: RecordsCategory
  /** a DEDUCTION already returned / recovered — shown to check the outstanding figure, never owed */
  deduction?: true
}

export const LIABILITY_GROUPS: Record<LiabilityDef['group'], string> = {
  attendee_refunds: 'Refunds owed for paid cancellations',
  refunds_in_progress: 'Refunds requested or in progress',
  failed_unresolved: 'Failed or unresolved refunds',
  organizer_debt: 'Organizer debt (clawbacks)',
  potential_exposure: 'Potential exposure — not currently owed',
}

export const LIABILITIES: readonly LiabilityDef[] = [
  { key: 'cancellationOpen', group: 'attendee_refunds', stage: 'unresolved', records: 'cancellation_open', label: 'Cancelled, nothing refunded yet',
    definition: 'F-07 liabilities status open: the charge less AUTHORITATIVE refunds (processed gateway refunds, completed manual refunds) — Σ outstandingRefundPaise as last reconciled.',
    overlaps: ['refundRequests.*', 'fullRefundsInFlight', 'manualPending', 'gatewayPendingRecorded', 'refundRequestFailed', 'failedRefunds.failed_refund', 'cancellationExposure'] },
  { key: 'cancellationPartial', group: 'attendee_refunds', stage: 'partially_refunded', records: 'cancellation_partial', label: 'Cancelled, partially refunded',
    definition: 'F-07 liabilities status partially_refunded: Σ outstandingRefundPaise (the charge less authoritative refunds).',
    overlaps: ['refundRequests.*', 'fullRefundsInFlight', 'manualPending', 'gatewayPendingRecorded', 'refundRequestFailed', 'failedRefunds.failed_refund', 'cancellationExposure'] },
  { key: 'cancellationPartialRefunded', group: 'attendee_refunds', stage: 'partially_refunded', deduction: true, label: '— refunded so far on those (not owed)',
    definition: 'Σ refundedPaise on the partially refunded liabilities — already returned; shown so the outstanding figure can be checked, never owed.', overlaps: [] },
  { key: 'cancellationExposure', group: 'potential_exposure', stage: 'potential', label: 'Organizer net released before a cancellation (potential recovery)',
    definition: 'Open / partially refunded cancellation liabilities whose organizer net was released before the cancellation: Σ platform exposure — what may have to be recovered from the organizer if the refund is paid. Not owed now; the refund itself is under “Refunds owed for paid cancellations”; a recovery that becomes due is recorded as a clawback.',
    overlaps: ['cancellationOpen', 'cancellationPartial', 'clawbackOpen', 'clawbackPartial'] },
  { key: 'refundRequested', group: 'refunds_in_progress', stage: 'requested', records: 'request_pending_review', label: 'Refund requests awaiting review',
    definition: 'Organizer refund requests pending_review: Σ requestedPaise — requested, not refunded.', overlaps: ['cancellationOpen', 'cancellationPartial'] },
  { key: 'refundApproved', group: 'refunds_in_progress', stage: 'approved', records: 'request_approved', label: 'Refund requests approved, refund starting',
    definition: 'Organizer refund requests approved: Σ requestedPaise — approved, not refunded.', overlaps: ['cancellationOpen', 'cancellationPartial'] },
  { key: 'refundProcessing', group: 'refunds_in_progress', stage: 'processing', records: 'request_processing', label: 'Refund requests processing at the gateway',
    definition: 'Organizer refund requests processing: Σ requestedPaise — sent, not confirmed.', overlaps: ['gatewayPendingRecorded', 'fullRefundsInFlight', 'cancellationOpen', 'cancellationPartial'] },
  { key: 'fullRefundsInFlight', group: 'refunds_in_progress', stage: 'processing', label: 'Full refunds in flight',
    definition: 'Registrations refund_pending (a full refund — gateway or manual — claimed and not yet confirmed): Σ claimed amount.', overlaps: ['refundProcessing', 'manualPending', 'cancellationOpen', 'cancellationPartial', 'gatewayPendingRecorded'] },
  { key: 'gatewayPendingRecorded', group: 'refunds_in_progress', stage: 'processing', records: 'gateway_pending', label: 'Accepted by the gateway, not confirmed',
    definition: 'Refund records linked, origin organizer, gateway status pending (recorded since P1-B): Σ amount. Older pending refunds carry no marker — always incomplete.', overlaps: ['refundProcessing', 'fullRefundsInFlight', 'cancellationOpen', 'cancellationPartial'] },
  { key: 'manualPending', group: 'refunds_in_progress', stage: 'processing', records: 'manual_pending', label: 'Manual refunds awaiting completion',
    definition: 'Manual (outside-gateway) refunds status pending: Σ amount — requested, not yet completed and reconciled.', overlaps: ['fullRefundsInFlight', 'cancellationOpen', 'cancellationPartial'] },
  { key: 'refundRequestFailed', group: 'failed_unresolved', stage: 'failed', records: 'request_failed', label: 'Refund requests that ended failed',
    definition: 'Organizer refund requests failed: Σ requestedPaise — the request refunded nothing; the attendee may still be owed (a new request or a failed-refund record may describe the same money).', overlaps: ['failedRefunds.failed_refund', 'cancellationOpen', 'cancellationPartial'] },
  { key: 'recordsUnderReview', group: 'failed_unresolved', stage: 'unresolved', label: 'Refund records under review',
    definition: 'Registration refund records with an open review (partial / exceeding / failed while pending / conflicting): Σ amount.', overlaps: ['failedRefunds.*'] },
  { key: 'clawbackOpen', group: 'organizer_debt', stage: 'outstanding', records: 'clawback_open', label: 'Clawbacks, nothing recovered',
    definition: 'walletClawbacks status open: Σ outstandingAmountPaise.', overlaps: ['cancellationExposure', 'disputesProtected'] },
  { key: 'clawbackPartial', group: 'organizer_debt', stage: 'outstanding', records: 'clawback_partial', label: 'Clawbacks, partially recovered — outstanding',
    definition: 'walletClawbacks status partially_recovered: Σ outstandingAmountPaise (already net of recoveries).', overlaps: ['cancellationExposure', 'disputesProtected'] },
  { key: 'clawbackRecovered', group: 'organizer_debt', stage: 'outstanding', deduction: true, label: '— recovered so far on outstanding clawbacks (deducted, not owed)',
    definition: 'Open / partially recovered clawbacks: Σ recoveredAmountPaise (from the wallet and releases) + Σ offPlatformRecoveredAmountPaise (recorded manually; absent = 0). Already deducted from the outstanding figures above — never owed.', overlaps: [] },
  { key: 'disputesProtected', group: 'potential_exposure', stage: 'potential', label: 'Dispute exposure (potential)',
    definition: 'Payment disputes with an active hold or reservation (open or in review): Σ exposurePaise — what could be lost IF the dispute is lost. Not owed now: an open dispute is "not a loss" (disputePolicy); a LOST dispute reverses the settlement and records any shortfall as a dispute clawback (counted under Clawbacks). The settlement a dispute holds is under Dispute holds — a hold, not an additional liability.', overlaps: ['clawbackOpen', 'clawbackPartial', 'disputesInReview'] },
  { key: 'disputesInReview', group: 'potential_exposure', stage: 'unresolved', label: 'Disputes awaiting Super Admin review', definition: 'Payment disputes reviewOpen: count.', overlaps: ['disputesProtected'] },
]

// ─── drill-down records ───────────────────────────────────────────────────────────────────────────────────────────

export const RECORD_CATEGORIES = [
  ...HOLD_KEYS.map(k => `hold_${k}` as const),
  'cancellation_open', 'cancellation_partial', 'request_pending_review', 'request_approved', 'request_processing', 'request_failed',
  'gateway_pending', 'manual_pending', 'clawback_open', 'clawback_partial',
  'failed_failed_refund', 'failed_settlement_hold', 'failed_duplicate_hold', 'failed_duplicate_payment_hold', 'failed_license_payment_review',
] as const
export type RecordsCategory = (typeof RECORD_CATEGORIES)[number]

export const RECORDS_PAGE_DEFAULT = 25
export const RECORDS_PAGE_MAX = 100
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/

export type RecordsQuery = { ok: true; category: RecordsCategory; cursor: string | null; limit: number } | { ok: false; field: string; error: string }

/** PURE — validate the drill-down parameters. The cursor is the last document id of the previous page. */
export function parseRecordsQuery(get: (k: string) => string | null): RecordsQuery {
  const category = (get('category') ?? '').trim()
  if (!(RECORD_CATEGORIES as readonly string[]).includes(category)) return { ok: false, field: 'category', error: 'Unknown category.' }
  const cursor = (get('cursor') ?? '').trim() || null
  if (cursor && !ID_RE.test(cursor)) return { ok: false, field: 'cursor', error: 'The page cursor is not valid — reload the list.' }
  const limRaw = (get('limit') ?? '').trim()
  const limit = limRaw ? Number(limRaw) : RECORDS_PAGE_DEFAULT
  if (!Number.isInteger(limit) || limit < 1 || limit > RECORDS_PAGE_MAX) return { ok: false, field: 'limit', error: `Page size must be 1–${RECORDS_PAGE_MAX}.` }
  return { ok: true, category: category as RecordsCategory, cursor, limit }
}

/** PURE — the hold category of a hold_* records category (null for a liability category). */
export const holdCategoryOfRecords = (c: RecordsCategory): HoldCategoryKey | null =>
  c.startsWith('hold_') ? (c.slice(5) as HoldCategoryKey) : null

/** PURE — page an in-memory id-sorted set by the last-id cursor (bounded sets only: held rows, dispute rows). */
export function pageById<T extends { id: string }>(items: readonly T[], cursor: string | null, limit: number): { page: T[]; nextCursor: string | null } {
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const after = cursor ? sorted.filter(x => x.id > cursor) : sorted
  const page = after.slice(0, limit)
  return { page, nextCursor: after.length > limit ? page[page.length - 1].id : null }
}
