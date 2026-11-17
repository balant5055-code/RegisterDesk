// M2-4 — an attendee's REFUND HISTORY for one of their registrations. Pure (no server imports): the M2-1 service reads
// the two refund collections for an OWNED registration and hands the raw records here; the M2-2 response copies the
// entries field by field.
//
// Sources (the records the existing refund accounting writes — never the registration's paymentStatus alone):
//   • registrationRefunds/{gatewayRefundId} — one record per GATEWAY refund (the gateway refund id is the document id,
//     so the same refund can never be two records). Its `status` is RegisterDesk's processing state, NOT the gateway's:
//       processed            — the refund.processed event was applied                                → COMPLETED
//       failed               — the gateway reported the refund failed (no money moved)               → FAILED
//       linked / recorded    — created from a refund.processed delivery (origin 'webhook')            → COMPLETED
//                              created by the organizer route: Razorpay's own answer at creation,
//                              metadata.gatewayStatus — 'processed' → COMPLETED, else                 → PROCESSING
//                              created by an admin retry (no gateway answer recorded)                 → PROCESSING
//     A refund whose OUTCOME a review questions (a contradiction between gateway events, a mismatched payment or
//     currency, more refunded than charged) is shown as UNDER REVIEW — never as completed. Internal accounting reviews
//     (a partial refund awaiting ledger treatment, a manual-refund conflict) do not change what the attendee was paid.
//   • manualRegistrationRefunds/{id} — money returned OUTSIDE the gateway: pending → REQUESTED, completed → COMPLETED;
//     a cancelled request moved no money and is not shown. (A completed manual refund projected into the gateway
//     collection with origin 'manual' is skipped there, so it is never listed twice.)
// Dates only from the record's own timestamps (completed: processedAt / completedAt; requested / processing / review:
// createdAt / requestedAt; failed: failedAt) — never invented; an unreadable one is omitted.
// Never: refund / payment / order ids, recipient details, transfer references, reasons, review notes, gateway text.

import { toISO } from '@/lib/reports/format'

export type RefundEntryType = 'gateway' | 'manual'
export type RefundEntryState = 'requested' | 'processing' | 'completed' | 'failed' | 'under_review'
export type RefundDateKind = 'requested' | 'completed' | 'failed'

export interface AttendeeRefundEntry {
  type:        RefundEntryType
  state:       RefundEntryState
  /** this refund's amount, paise; null when the stored amount is missing / invalid */
  amountPaise: number | null
  currency:    'INR' | null
  /** the date that belongs to the state (see above); null when no reliable timestamp exists */
  date:        string | null
  dateKind:    RefundDateKind | null
}

/** Review reasons that put the refund's OUTCOME in doubt (vs internal accounting reviews). */
const OUTCOME_IN_DOUBT = new Set([
  'processed_after_failed', 'failed_after_processed', 'failed_after_side_effects', 'payment_mismatch', 'currency_mismatch',
  'refund_exceeds_charge', 'refund_after_full',
])

export interface GatewayRefundInput {
  id?: unknown; status?: unknown; origin?: unknown; amountPaise?: unknown; metadata?: unknown
  createdAt?: unknown; processedAt?: unknown; failedAt?: unknown
  reviewRequired?: unknown; reviewReasons?: unknown; reviewOpen?: unknown
}
export interface ManualRefundInput { id?: unknown; status?: unknown; amountPaise?: unknown; requestedAt?: unknown; completedAt?: unknown }

const amountOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null)
const iso = (v: unknown): string | null => toISO(v)

function reviewInDoubt(r: GatewayRefundInput): boolean {
  if (r.reviewOpen === false) return false                       // the review was explicitly closed
  const reasons = [r.reviewRequired, ...(Array.isArray(r.reviewReasons) ? r.reviewReasons : [])]
  return reasons.some(x => typeof x === 'string' && OUTCOME_IN_DOUBT.has(x))
}

/** PURE — one gateway refund record → its attendee entry, or null when it is not an attendee-visible gateway refund. */
export function gatewayRefundEntry(r: GatewayRefundInput): (AttendeeRefundEntry & { sortMs: number; key: string }) | null {
  if (r.origin === 'manual') return null                         // listed from the manual collection instead
  const status = typeof r.status === 'string' ? r.status : ''
  const gatewayStatus = (r.metadata as { gatewayStatus?: unknown } | null | undefined)?.gatewayStatus
  let state: RefundEntryState
  if (status === 'failed') state = 'failed'
  else if (status === 'processed') state = 'completed'
  else if (status === 'linked' || status === 'recorded') {
    state = r.origin === 'webhook' || gatewayStatus === 'processed' ? 'completed' : 'processing'
  } else return null                                             // 'unlinked' or anything unknown is not this registration's
  if (state !== 'failed' && reviewInDoubt(r)) state = 'under_review'
  const amountPaise = amountOf(r.amountPaise)
  const created = iso(r.createdAt)
  const [date, dateKind]: [string | null, RefundDateKind | null] =
    state === 'completed' ? [iso(r.processedAt) ?? created, (iso(r.processedAt) ?? created) ? 'completed' : null]
    : state === 'failed'  ? [iso(r.failedAt), iso(r.failedAt) ? 'failed' : null]
    : [created, created ? 'requested' : null]
  return { type: 'gateway', state, amountPaise, currency: amountPaise !== null ? 'INR' : null, date, dateKind,
    sortMs: created ? Date.parse(created) : Number.MAX_SAFE_INTEGER, key: `g:${String(r.id ?? '')}` }
}

/** PURE — one manual refund record → its attendee entry, or null (a cancelled request moved no money). */
export function manualRefundEntry(m: ManualRefundInput): (AttendeeRefundEntry & { sortMs: number; key: string }) | null {
  const state: RefundEntryState | null = m.status === 'completed' ? 'completed' : m.status === 'pending' ? 'requested' : null
  if (!state) return null
  const amountPaise = amountOf(m.amountPaise)
  const requested = iso(m.requestedAt)
  const date = state === 'completed' ? iso(m.completedAt) : requested
  return { type: 'manual', state, amountPaise, currency: amountPaise !== null ? 'INR' : null, date, dateKind: date ? (state === 'completed' ? 'completed' : 'requested') : null,
    sortMs: requested ? Date.parse(requested) : Number.MAX_SAFE_INTEGER, key: `m:${String(m.id ?? '')}` }
}

/**
 * PURE — the registration's refund history: every attendee-visible refund once (de-duplicated by its record id),
 * oldest first (by when it was requested / recorded; undated last; ties by record id), with no id left in the output.
 */
export function attendeeRefundHistory(gateway: GatewayRefundInput[], manual: ManualRefundInput[]): AttendeeRefundEntry[] {
  const seen = new Set<string>()
  const all = [...gateway.map(gatewayRefundEntry), ...manual.map(manualRefundEntry)]
    .filter((e): e is NonNullable<typeof e> => e !== null)
    .filter(e => (seen.has(e.key) ? false : (seen.add(e.key), true)))
  all.sort((a, b) => a.sortMs - b.sortMs || a.key.localeCompare(b.key))
  return all.map(e => ({ type: e.type, state: e.state, amountPaise: e.amountPaise, currency: e.currency, date: e.date, dateKind: e.dateKind }))
}
