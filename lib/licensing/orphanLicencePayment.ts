// Orphaned-payment backstop — a CAPTURED Razorpay payment whose order matches no registration intent and no licence
// order (`licenseOrders.razorpayOrderId`) is recorded durably for Super Admin review when the Razorpay order is one
// of OURS from the licence family (activation `lic_`, add-on `add_`, capacity `cap_`, ID badges `bdg_`).
//
// How such an order arises: the Razorpay order is created OUTSIDE the transaction that persists the licence order
// (activation / add-on: before the F-04 lifecycle transaction; capacity / badge: before the id is attached). When that
// transaction refuses — the draft was submitted meanwhile, a racing request won the add-on slot, the attach failed —
// no document references the Razorpay order and its id is never returned to the browser. It is not payable through
// the product, but if it is ever paid out of band the webhook used to acknowledge it with only a log line.
//
// The ONE rule here: a licence-family captured payment is never acknowledged until it is durably recorded.
//   1. fetch the Razorpay order (server-side client, bounded) — unknown ⇒ RETRY (the webhook answers 500);
//   2. the fetched order must BE the payment's order — otherwise RETRY, and its notes / receipt are never read;
//   3. only then classify it from its receipt + notes (ours alone: registrations use `rd_…`, donations carry
//      `donationId` notes) — not licence-family ⇒ the caller's existing behaviour, unchanged;
//   4. verify the claimed organizer / event against authoritative documents: ownership is recorded only when proven;
//      otherwise the verified fields are null and only TRUNCATED claimed values are kept as evidence;
//   5. record the payment-keyed review (recordLicensePaymentReview — one document per payment, created in a
//      transaction, one suspicious-payment flag by its creator only). An existing record keeps its reason and evidence;
//      the orphan detection is added once as additional evidence.
// Nothing is granted, applied or refunded here. A Super Admin approves a refund (Review → open → Retry) or resolves it.

import { adminDb } from '@/lib/firebase/admin'
import { razorpay } from '@/lib/razorpay/client'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { recordLicensePaymentReview, type LicensePaymentReviewReason } from './manualRefundHold'
import { draftDocRef, eventsForDraftQuery, deletionGatesForDraftQuery } from './draftSubmission'
import { EVENT_DELETION_GATES } from '@/lib/events/eventDeletionGate'

/** One Razorpay order lookup may take at most this long (then: unknown ⇒ retry). Same bound as the service sweep. */
export const ORDER_LOOKUP_TIMEOUT_MS = 8_000
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const CLAIM_MAX = 128

export type LicenceOrderPurpose = 'activation' | 'addon' | 'capacity' | 'badge' | 'unknown'
const PREFIX: Record<Exclude<LicenceOrderPurpose, 'unknown'>, string> = { activation: 'lic_', addon: 'add_', capacity: 'cap_', badge: 'bdg_' }

export interface FetchedRazorpayOrder {
  id: string; amount: number; currency: string; receipt: string | null; notes: Record<string, unknown>; status: string | null
}

/**
 * Razorpay's documented answer for an entity id that does not exist (HTTP 400):
 *   { "error": { "code": "BAD_REQUEST_ERROR", "description": "The id provided does not exist", "reason": "input_validation_failed", "field": "id" } }
 * The SDK (razorpay 2.x, dist/api.js normalizeError) rejects with { statusCode: response.status, error: response.data.error }.
 * BAD_REQUEST_ERROR alone is NOT a not-found answer — Razorpay uses that code for every rejected request — so only this
 * exact description (and, when present, `field: 'id'`) counts.
 */
const RAZORPAY_ID_NOT_FOUND_DESCRIPTION = 'The id provided does not exist'

/** PURE — is this rejection Razorpay's definite "this order id does not exist"? Anything else is not. */
export function isRazorpayOrderNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { statusCode?: unknown; error?: unknown }
  if (e.statusCode !== 400 || !e.error || typeof e.error !== 'object') return false
  const body = e.error as { code?: unknown; description?: unknown; field?: unknown }
  if (body.code !== 'BAD_REQUEST_ERROR' || typeof body.description !== 'string') return false
  if (body.field !== undefined && body.field !== null && body.field !== 'id') return false
  return body.description.trim() === RAZORPAY_ID_NOT_FOUND_DESCRIPTION
}

/**
 * The order as Razorpay holds it. Never throws: anything it cannot trust is 'unknown' (retryable — the webhook answers
 * 500). Only Razorpay's DEFINITE "this id does not exist" (isRazorpayOrderNotFound) is 'not_found': every licence-family
 * order was created at Razorpay by this platform, so such a payment is not ours to record (existing behaviour kept).
 * Authentication (401), rate limits (429), server / gateway errors (5xx), 404s, other 400s, timeouts, network failures
 * and malformed error bodies are all 'unknown'.
 */
export async function fetchRazorpayOrder(orderId: string, timeoutMs = ORDER_LOOKUP_TIMEOUT_MS): Promise<{ state: 'ok'; order: FetchedRazorpayOrder } | { state: 'not_found' } | { state: 'unknown'; why: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const raw = await Promise.race([
      (razorpay.orders.fetch(orderId) as Promise<unknown>),
      new Promise<'timeout'>(r => { timer = setTimeout(() => r('timeout'), timeoutMs) }),
    ])
    if (raw === 'timeout') return { state: 'unknown', why: 'lookup_timeout' }
    const o = raw as Record<string, unknown> | null
    if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !o.id
        || typeof o.amount !== 'number' || !Number.isInteger(o.amount) || typeof o.currency !== 'string') {
      return { state: 'unknown', why: 'malformed_order' }
    }
    const notes = o.notes && typeof o.notes === 'object' && !Array.isArray(o.notes) ? o.notes as Record<string, unknown> : {}
    return { state: 'ok', order: {
      id: o.id, amount: o.amount, currency: o.currency,
      receipt: typeof o.receipt === 'string' ? o.receipt : null, notes, status: typeof o.status === 'string' ? o.status : null,
    } }
  } catch (err) {
    // A network failure has no response (the SDK's normalizeError then throws a TypeError): 'unknown', like every other
    // rejection that is not Razorpay's exact not-found answer.
    if (isRazorpayOrderNotFound(err)) return { state: 'not_found' }
    const status = (err as { statusCode?: unknown } | null)?.statusCode
    return { state: 'unknown', why: typeof status === 'number' ? `lookup_failed_http_${status}` : 'lookup_failed' }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const clip = (v: unknown): string | null => { const s = str(v); return s === null ? null : s.slice(0, CLAIM_MAX) }

export interface LicenceOrderClassification {
  family: true
  purpose: LicenceOrderPurpose
  /** The order's own claims, from its notes / receipt — NOT verified. */
  claimed: { orderId: string | null; eventId: string | null; organizerUid: string | null }
  /** What the notes / receipt contradict about themselves (never resolved by guessing). */
  conflicts: string[]
  /** No `kind` in the notes: classified from the receipt prefix alone. */
  notesAbsent: boolean
  /** Claimed values longer than the stored limit (kept truncated): never treated as a usable identity. */
  oversized: string[]
}

/**
 * PURE — is this Razorpay order one of the licence family's, and what does it claim? Read only AFTER the fetched order
 * was proven to be the payment's order. Not licence-family ⇒ `{ family: false }` (the caller's behaviour is unchanged).
 */
export function classifyLicenceOrder(order: { receipt: string | null; notes: Record<string, unknown> }): LicenceOrderClassification | { family: false } {
  const receipt = order.receipt ?? ''
  const prefixPurpose = (Object.keys(PREFIX) as Array<keyof typeof PREFIX>).find(k => receipt.startsWith(PREFIX[k])) ?? null
  const kind = str(order.notes.kind)
  const notePurpose = str(order.notes.purpose)
  let purpose: LicenceOrderPurpose
  if (kind === 'license_capacity') purpose = 'capacity'
  else if (kind === 'license') {
    purpose = notePurpose === 'addon' ? 'addon' : notePurpose === 'print_badges' ? 'badge'
      : notePurpose === null && prefixPurpose === 'activation' ? 'activation' : 'unknown'
  } else if (kind === null && prefixPurpose) purpose = prefixPurpose
  else return { family: false }

  const conflicts: string[] = []
  if (kind !== null && prefixPurpose && purpose !== 'unknown' && prefixPurpose !== purpose) conflicts.push('receipt_purpose_conflict')
  if (purpose === 'unknown') conflicts.push('purpose_unrecognised')
  const eventId = clip(order.notes.eventId), organizerUid = clip(order.notes.organizerUid)
  // The order id it claims: the notes' orderId (activation orders carry none: their id IS `lic_{draftId}`).
  const claimedOrderId = clip(order.notes.orderId) ?? (purpose === 'activation' && eventId ? `lic_${eventId}` : null) ?? (receipt ? receipt.slice(0, CLAIM_MAX) : null)
  if (claimedOrderId && purpose !== 'unknown') {
    if (!claimedOrderId.startsWith(PREFIX[purpose])) conflicts.push('order_id_prefix_conflict')
    if (receipt && receipt !== claimedOrderId.slice(0, 40)) conflicts.push('receipt_order_conflict')
    // activation / add-on / capacity ids embed the event they belong to; a badge id is a hash.
    if (eventId && purpose === 'activation' && claimedOrderId !== `lic_${eventId}`) conflicts.push('order_event_conflict')
    if (eventId && (purpose === 'addon' || purpose === 'capacity') && !claimedOrderId.startsWith(`${PREFIX[purpose]}${eventId}_`)) conflicts.push('order_event_conflict')
    if (purpose === 'badge' && !/^bdg_[a-f0-9]{32}$/.test(claimedOrderId)) conflicts.push('order_id_format_conflict')
  }
  const oversized = (['eventId', 'organizerUid', 'orderId'] as const).filter(k => (str(order.notes[k])?.length ?? 0) > CLAIM_MAX)
  return { family: true, purpose, claimed: { orderId: claimedOrderId, eventId, organizerUid }, conflicts, notesAbsent: kind === null, oversized }
}

export type OwnershipStatus = 'verified' | 'unverified' | 'conflicting' | 'absent' | 'malformed'

/**
 * The claimed organizer / event, checked against AUTHORITATIVE documents. A related document existing is not enough:
 * its owner must be the claimed organizer. Draft-keyed purposes (activation, add-on, badge): the draft under
 * users/{uid} (the path is the ownership), an `events/{slug}` bound to the draft whose `uid` matches, or a deletion gate
 * for the draft whose `organizerUid` matches. Capacity: `events/{slug}.uid`, or the slug's deletion gate.
 */
export async function verifyOrphanOwnership(c: LicenceOrderClassification): Promise<{ status: OwnershipStatus; organizerUid: string | null; eventId: string | null; eventSlug: string | null }> {
  const none = (status: OwnershipStatus) => ({ status, organizerUid: null, eventId: null, eventSlug: null })
  const { eventId, organizerUid } = c.claimed
  if (!eventId || !organizerUid) return none('absent')
  if (c.oversized.length || !ID_RE.test(eventId) || !ID_RE.test(organizerUid)) return none('malformed')
  if (c.conflicts.length || c.purpose === 'unknown') return none('conflicting')
  if (c.purpose === 'capacity') {
    const [ev, gate] = await Promise.all([adminDb.collection('events').doc(eventId).get(), adminDb.collection(EVENT_DELETION_GATES).doc(eventId).get()])
    if (ev.exists) return ev.get('uid') === organizerUid ? { status: 'verified', organizerUid, eventId, eventSlug: eventId } : none('conflicting')
    if (gate.exists && gate.get('organizerUid') === organizerUid) return { status: 'verified', organizerUid, eventId, eventSlug: eventId }
    return none('unverified')
  }
  const [draft, events, gates] = await Promise.all([draftDocRef(organizerUid, eventId).get(), eventsForDraftQuery(eventId).get(), deletionGatesForDraftQuery(eventId).get()])
  // An event bound to this draft that belongs to SOMEONE ELSE contradicts the claim outright.
  if (events.docs.some(d => d.get('uid') !== organizerUid)) return none('conflicting')
  const owned = events.docs.find(d => d.get('uid') === organizerUid)
  if (draft.exists || owned) return { status: 'verified', organizerUid, eventId, eventSlug: owned?.id ?? null }
  const gate = gates.docs.find(g => g.get('organizerUid') === organizerUid)
  if (gate) return { status: 'verified', organizerUid, eventId, eventSlug: typeof gate.get('eventSlug') === 'string' ? gate.get('eventSlug') as string : null }
  return none('unverified')
}

export type OrphanPaymentOutcome =
  | { kind: 'not_licence' }
  | { kind: 'recorded'; holdId: string; created: boolean; evidenceAdded: boolean; reason: LicensePaymentReviewReason }
  | { kind: 'retry'; why: string }

/**
 * The webhook's backstop for a captured payment whose Razorpay order matches no registration intent and no licence
 * order. 'retry' ⇒ the caller answers non-2xx (nothing is acknowledged); 'recorded' ⇒ durably held; 'not_licence' ⇒
 * not ours to record (the caller keeps its existing behaviour). Throws nothing: a recording failure is 'retry'.
 */
export async function recordOrphanLicencePayment(input: {
  orderId: string; paymentId: string; amountPaise: number | undefined; currency: string | undefined
  detectedBy?: 'webhook' | 'sweep'
}): Promise<OrphanPaymentOutcome> {
  const fetched = await fetchRazorpayOrder(input.orderId)
  if (fetched.state === 'not_found') return { kind: 'not_licence' }
  if (fetched.state === 'unknown') {
    captureFinancialError(`orphan_order_lookup_${fetched.why}`, { scope: 'razorpay.orphan_lookup', orderId: input.orderId, paymentId: input.paymentId })
    return { kind: 'retry', why: fetched.why }
  }
  const order = fetched.order
  // The order Razorpay returned must BE the payment's order; otherwise none of it (notes, receipt) is trusted.
  if (order.id !== input.orderId) {
    captureFinancialError('orphan_order_identity_mismatch', { scope: 'razorpay.orphan_lookup', detail: 'CRITICAL: fetched Razorpay order is not the payment\'s order', orderId: input.orderId, fetchedOrderId: order.id, paymentId: input.paymentId })
    return { kind: 'retry', why: 'order_identity_mismatch' }
  }
  const cls = classifyLicenceOrder(order)
  if (!cls.family) return { kind: 'not_licence' }

  const paidAmount = typeof input.amountPaise === 'number' && Number.isFinite(input.amountPaise) ? input.amountPaise : 0
  const paidCurrency = typeof input.currency === 'string' && input.currency ? input.currency : 'unknown'
  const reason: LicensePaymentReviewReason =
    paidCurrency !== order.currency || paidCurrency !== 'INR' ? 'currency_mismatch'
      : paidAmount !== order.amount ? 'amount_mismatch'
      : 'order_missing'
  let own: Awaited<ReturnType<typeof verifyOrphanOwnership>>
  try { own = await verifyOrphanOwnership(cls) } catch (err) {
    captureFinancialError(err, { scope: 'razorpay.orphan_ownership', orderId: input.orderId, paymentId: input.paymentId })
    return { kind: 'retry', why: 'ownership_read_failed' }
  }
  const orphanEvidence = {
    kind: 'orphaned_razorpay_order', classification: cls.purpose, notesAbsent: cls.notesAbsent, conflicts: cls.conflicts,
    ownership: own.status,
    razorpayOrder: { id: order.id, amountPaise: order.amount, currency: order.currency, receipt: order.receipt ? order.receipt.slice(0, 40) : null, status: order.status },
    capturedPayment: { amountPaise: paidAmount, currency: paidCurrency },
    claimed: cls.claimed,
  }
  try {
    const held = await recordLicensePaymentReview({
      orderDocId: null,   // no licence order references this Razorpay order — the claimed id is evidence only
      razorpayOrderId: input.orderId, paymentId: input.paymentId,
      amountPaise: paidAmount, currency: paidCurrency,
      expectedAmountPaise: order.amount, expectedCurrency: order.currency, expectedRazorpayOrderId: order.id,
      purpose: cls.purpose, eventId: own.eventId, organizerUid: own.organizerUid, eventSlug: own.eventSlug,
      reason, detectedBy: input.detectedBy ?? 'webhook', orphanEvidence,
    })
    if (held.created) {
      captureFinancialError(`license_orphan_${reason}`, { scope: 'razorpay.orphan_recorded', orderId: input.orderId, paymentId: input.paymentId, purpose: cls.purpose, ownership: own.status })
    }
    return { kind: 'recorded', holdId: held.holdId, created: held.created, evidenceAdded: held.evidenceAdded === true, reason }
  } catch (err) {
    captureFinancialError(err, { scope: 'razorpay.orphan_record_failed', detail: 'captured licence-family payment NOT recorded — asking Razorpay to redeliver', orderId: input.orderId, paymentId: input.paymentId })
    return { kind: 'retry', why: 'record_failed' }
  }
}
