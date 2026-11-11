// Financial remediation · Phase 1 (P2-8) — the per-event SERVICE-REFUND GUARD. Server only.
//
//   walletServiceRequestGuards/{draftId} {
//     refundRequestIds: string[]                       — open / approved / processed refund requests
//     licenceRefund?: { eventId, orderId, attemptId }  — the latest licence-refund claim on this event
//     updatedAt
//   }
//
// A licence refund returns the WHOLE activation order; an event-service refund returns money for some
// of that order's units, and a carry-forward moves some of them to another event. A licence refund
// must never overlap either, so they exclude each other.
//
// Why a guard document (and not only a query): a Firestore transaction protects the documents it
// READS. A licence-refund claim that QUERIES the event's refund requests cannot see — or lock — a
// request a concurrent submission is about to CREATE. So both sides meet on documents each reads and
// the other writes:
//   • a refund SUBMISSION adds its request ids here (arrayUnion) in its own transaction, and that same
//     transaction reads this guard (and the licence / ledger) and refuses while a licence refund is in
//     flight;
//   • a REJECTION removes its id (arrayRemove) — approved / processed requests keep blocking, exactly
//     as the existing pre-check in refundLicense already treats them;
//   • the licence-refund CLAIM reads this document in its transaction and refuses while it lists any
//     request; it also queries the event's existing refund requests (requests submitted before this
//     guard existed are not listed here — for EXISTING documents a transactional query read is sound);
//     and it WRITES `licenceRefund` here;
//   • every APPROVAL (refund or carry-forward, for the source AND a carry-forward's destination) reads
//     this document in its transaction and refuses while `licenceRefund` names a licence whose own
//     refundHold is set.
// Whichever of {claim, submission / approval} commits second has read a document the first one
// wrote, so Firestore re-runs it against the committed state, where it refuses.
//
// The guard is keyed by the canonical DRAFT id — never the URL slug — so an event that has no slug
// recorded on its draft is protected the same way. Every side derives that id with ONE function
// (resolveGuardKey) and refuses when the records disagree (fail closed). `licenceRefund` needs no
// clean-up: whether a refund is in flight is always the LICENCE's own refundHold, read in the same
// transaction, so a finished, failed, released or reviewed refund stops blocking by itself.
//
// Server-only collection: no client rule exists for it, and firestore.rules has no catch-all allow.

import { adminDb } from '@/lib/firebase/admin'
import { EVENT_LICENSES_COLLECTION } from '@/lib/licensing/schema'

export const SERVICE_REFUND_GUARDS = 'walletServiceRequestGuards'

export const serviceRefundGuardRef = (draftId: string) => adminDb.collection(SERVICE_REFUND_GUARDS).doc(draftId)

const KEY = /^[A-Za-z0-9_-]{1,128}$/

/** The refund request ids a guard document lists (tolerant of a missing or malformed field). */
export function guardedRefundRequestIds(data: unknown): string[] {
  const v = (data as { refundRequestIds?: unknown } | undefined)?.refundRequestIds
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
}

/** The licence (eventLicenses id) of the latest licence-refund claim a guard document records. */
export function guardedLicenceEventId(data: unknown): string | null {
  const v = (data as { licenceRefund?: { eventId?: unknown } } | undefined)?.licenceRefund?.eventId
  return typeof v === 'string' && KEY.test(v) ? v : null
}

/**
 * THE canonical draft id of one event — the key its guard lives under — used identically by the
 * licence-refund claim and by every service-request submission / approval (source and carry-forward
 * destination). From server-written records only, never a client-writable draft:
 *   the activation order's draft (`lic_<draftId>`), and the live event's `draftId`
 *     — both present and DIFFERENT ⇒ null (unresolvable: callers refuse, fail closed);
 *   else whichever is present; else the event id itself (events published before drafts recorded a
 *   slug use the draft id as their slug).
 * null also when the event id is unusable and nothing else names the draft.
 */
export function resolveGuardKey(args: { orderId: unknown; liveDraftId: unknown; eventId: string }): string | null {
  const fromOrder = typeof args.orderId === 'string' && args.orderId.startsWith('lic_') && KEY.test(args.orderId.slice(4)) ? args.orderId.slice(4) : null
  const fromLive = typeof args.liveDraftId === 'string' && KEY.test(args.liveDraftId) ? args.liveDraftId : null
  if (fromOrder && fromLive && fromOrder !== fromLive) return null
  return fromOrder ?? fromLive ?? (KEY.test(args.eventId) ? args.eventId : null)
}

/**
 * Request side: does `draftId` — the draft a request is keyed by — fail to be the canonical draft of
 * the live event / licence it acts on? `slug` is the event the request side resolved (null: no live
 * event or licence of its own — nothing a licence refund could claim). A licence at that slug owned by
 * another account, or an event whose canonical draft cannot be resolved, is a mismatch.
 */
export function requestIdentityMismatch(args: { draftId: string; slug: string | null; liveDraftId: unknown; licenceOrderId: unknown; licenceForeign: boolean }): boolean {
  if (!args.slug) return false
  if (args.licenceForeign) return true
  return resolveGuardKey({ orderId: args.licenceOrderId, liveDraftId: args.liveDraftId, eventId: args.slug }) !== args.draftId
}

export const IDENTITY_MISMATCH_MESSAGE = 'This event’s records do not agree on which event they belong to (draft, live event and licence). Nothing was changed — this needs Super Admin review.'

/**
 * Inside a transaction (reads only — call before any write): is a licence refund in flight for the
 * event whose draft is `draftId`? Reads the draft's guard and, when it names a licence, that licence.
 */
export async function txnLicenceRefundInFlight(txn: FirebaseFirestore.Transaction, draftId: string): Promise<boolean> {
  if (!KEY.test(draftId)) return false
  const eventId = guardedLicenceEventId((await txn.get(serviceRefundGuardRef(draftId))).data())
  if (!eventId) return false
  const lic = await txn.get(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(eventId))
  return lic.exists && (lic.data() as { refundHold?: unknown }).refundHold != null
}
