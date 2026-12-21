// lib/wallet/serviceRequests.ts
// RD-WALLET-REQ — the event-wise Wallet's server side: each service's state for one event, organizer
// refund / carry-forward requests for unused units, and the Super Admin decisions on them.
// Server-only. The rules and the valuation are documented in lib/wallet/serviceRequestRules.ts.
//
// RECORDS (all pre-existing — nothing here is a parallel ledger or balance)
//   walletServiceRequests/{id}   the request: kind, status, server-derived quantity, cap + the lines
//                                it was valued from, history, decision, external reference.
//   eventServiceAllowances/{id}  the canonical allowance ledger (WhatsApp, certificates, photos). An
//                                approval changes it in the same transaction as the request + audit:
//                                  refund        source.refunded   += quantity
//                                  carry-forward source.carriedOut += quantity, destination.carriedIn += quantity
//   events/{slug}.totalCapacity  the enforced registration capacity (+ its eventLicenses mirror): an
//                                approved CAPACITY refund lowers it by the refunded units, in the same
//                                transaction, never below registrations taken or the free allowance.
//   `purchased` / `consumed` and every order are never touched, and no money moves.
//
// SAFETY
//   • Everything is derived from the workspace's own records; the organizer submits only the event,
//     the service(s), the kind, the destination (its own event) and a note.
//   • One undecided request per (event, service): a lock document, created in the submit transaction.
//   • Submission and approval both rebuild the service state from the records INSIDE their
//     transaction and refuse (409) if the units or the cap changed.
//   • A repeated decision on a request already in that state changes nothing (`already: true`).

import { AggregateField, FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { serviceRefundGuardRef, txnLicenceRefundInFlight, requestIdentityMismatch, IDENTITY_MISMATCH_MESSAGE } from './serviceRefundGuard'
import { licenceRegistrationBlock } from '@/lib/licensing/licenceRegistrationBlock'
import { reversalBlocksServiceRequests } from '@/lib/licensing/paymentReversalRules'

/** OP-A3 · LIC-1 — a licence-family payment of this event was refunded / charged back outside RegisterDesk. */
const PAYMENT_REVERSAL_REFUSAL = 'A payment for this event was refunded or disputed at the payment gateway. A Super Admin must review it before any units of this event can be refunded or moved.'
import { isReviewClosed } from '@/lib/events/lifecycleStateMachine'
// Type only — the module itself loads the Razorpay client, which this module never needs.
import type { RefundLink } from '@/lib/payments/gatewayRefunds'
/** Phase 6 — the Phase 4 gateway-refund records (lib/payments/gatewayRefunds GATEWAY_REFUNDS). */
const GATEWAY_REFUNDS = 'gatewayRefunds'
import { stageAdminAudit } from '@/lib/admin/audit'
import type { AdminAuditAction } from '@/lib/admin/auditConstants'
import { LICENSE_ORDERS_COLLECTION, EVENT_LICENSES_COLLECTION } from '@/lib/licensing/schema'
import {
  ledgerRef, ledgerLine, availableUnits, ALLOWANCE_USAGE_SUBCOLLECTION, type ServiceLedgerDoc,
} from '@/lib/licensing/serviceAllowanceLedger'
import type { ServiceChargeItem } from '@/lib/licensing/serviceAllowances'
import { retainedServiceLines } from '@/lib/licensing/allowanceReconciliation'
import type { CapacityChargeSnapshot } from '@/lib/licensing/schema'
import { currentCapacityFromEvent, soldFromCounter } from '@/lib/licensing/capacityChange'
import { photoCapacityUsageQuery } from '@/features/media-studio/repositories/assetRepo'
import { txnReadPhotoCapacity, txnTouchPhotoLock } from '@/features/media-studio/services/photoCapacityGate'
import {
  readPhotoConsumption, txnReadPhotoConsumption, txnDeliveryInit, type PhotoConsumption,
} from '@/features/media-studio/repositories/photoDeliveryLedger'
import { checkPhotoPurchase, paidPhotoCapacity } from '@/lib/licensing/photoCapacity'
import { draftFacts, type DraftFacts } from './eventWalletService'
import { effectiveLifecycleStatus } from '@/lib/events/listingTabs'
import { liveEventBelongsTo } from '@/lib/events/liveEventRef'
import { isConsistentBadgeSnapshot, type BadgePurchaseSnapshot } from '@/lib/licensing/printBadgePurchase/pricing'
import { badgeOrderRef, badgeOrderRefundsRef, BADGE_COUPON_RELEASES_SUBCOLLECTION } from '@/lib/licensing/printBadgePurchase/orderDoc'
import { badgeCouponRef, badgeCouponOrganizerCounterRef } from '@/lib/licensing/badgeCoupons/store'
import { netLineTotalPaise } from '@/lib/licensing/coupons/pricedOrder'
import type { PricedLineKind } from '@/lib/licensing/coupons/combinedPricing'
import { stageOutboxMessage, scheduleOutboxDelivery, istNow } from '@/lib/notifications/outbox'
import { serviceRequestAlert, serviceRequestDecisionNotice, type ServiceRequestDecision } from '@/lib/notifications/actionAlerts'
import { resolveOrganizerEmailIdentity } from '@/lib/organizer/emailIdentity'
import {
  SERVICE_REQUESTS_COLLECTION, REQUESTABLE_SERVICES, isLedgerService,
  requestEligibility, valuationFor, destinationProblem, decisionTransition, targetStatus,
  isClosedLifecycle, withinRefundWindow, refundWindowSnapshot, refundedAmountProblem,
  type RefundWindowInputs, type RefundWindowSource,
  // Financial remediation Phase 6
  unitsRetiredStatus, REFUND_UNITS_RETIRED_STATUSES, isPayoutMethod, RAZORPAY_REFUND_ID, reversalProblem, type PayoutMethod,
  type RefundWindowSnapshot, type CapacityRefundRecord,
  // UCR-1
  refundDeductionPaise, allocateProportionally, type RefundDeduction, type ServiceRefundGatewayEntry,
  type RequestableService, type LedgerService, type ServiceRequestKind, type ServiceRequestStatus, type ServiceRequestAction,
  type ServiceRequestView, type ServiceRequestHistoryEntry, type EventRequestsView, type EventServiceView,
  type ServiceState, type PurchaseLot, type ValuationPart, type Eligibility,
} from './serviceRequestRules'
// RD-RRW — the ONE reader of an event's refund window (closure, locked hours, policy, Super Admin override)
import { refundWindowFactsOf, isAutoCancelled, type RefundWindowFacts } from '@/lib/events/refundRequestWindow'

type Rec = Record<string, unknown>
const col = () => adminDb.collection(SERVICE_REQUESTS_COLLECTION)
/**
 * One lock document per (event, service) names its undecided request. Two concurrent submits both
 * read it inside their transactions, so one of them retries, sees the lock and is refused — a query
 * alone could not guarantee that. Cleared when the request is decided.
 */
const lockRef = (draftId: string, service: RequestableService) =>
  adminDb.collection(`${SERVICE_REQUESTS_COLLECTION}Locks`).doc(`${draftId}__${service}`)
/** CERT-P1 — is a refund / carry-forward request for this service still undecided? Its quantity and value were fixed on the
 *  units bought so far, so nothing more of that service is sold until it is decided. */
export async function hasOpenServiceRequest(draftId: string, service: RequestableService): Promise<boolean> {
  return (await lockRef(draftId, service).get()).exists
}
const draftRef = (uid: string, draftId: string) => adminDb.doc(`users/${uid}/eventDrafts/${draftId}`)
const ID = /^[A-Za-z0-9_-]{1,128}$/
export const isRequestId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
const isoOf = (v: unknown): string | null =>
  v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null
const tsMs = (v: unknown): number | null =>
  v && typeof (v as { toMillis?: () => number }).toMillis === 'function' ? (v as { toMillis: () => number }).toMillis() : null
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const int = (v: unknown) => Math.max(0, Math.trunc(num(v)))

export class ServiceRequestError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

/** The request document as stored. */
interface RequestDoc {
  kind: ServiceRequestKind; status: ServiceRequestStatus
  organizerUid: string; submittedBy: string
  service: RequestableService; quantity: number
  sourceDraftId: string; sourceName: string; sourceSlug?: string | null
  destinationDraftId: string | null; destinationName: string | null
  groupId?: string | null
  refundUpperBoundPaise: number | null; valuation?: ValuationPart[]
  approvedAmountPaise: number | null; externalReference: string | null
  organizerNote: string
  history: ServiceRequestHistoryEntry[]
  decision?: { action: 'approved' | 'rejected'; by: string; reason: string; at: unknown }
  processed?: { by: string; reason: string; externalReference: string; at: unknown; refundedAmountPaise?: number }
  /** S1 — refunds only, written once at submission. Absent on older requests. */
  window?: RefundWindowSnapshot
  /** S2 — written once when the refund is recorded. Absent until then (and on older processed requests). */
  refundedAmountPaise?: number | null
  /** S4 — registration-capacity refunds, written once in the approval transaction. */
  capacity?: CapacityRefundRecord
  /** RD-PRINT-BILL-P4 — badge refunds only, written once at approval: the exact per-order parts the
   *  approved amount was capped by, and that cap. Processing attributes the refunded money to them. */
  badgeAllocation?: ValuationPart[]
  badgeCapPaise?: number
  /** Phase 6 — the payout (method + reference), every recorded failure, the reversal / a refused reversal's review. */
  payout?: { method: PayoutMethod; reference: string | null; by: string; at: unknown }
  /** Phase 6 — a Razorpay payout's refund id (the gateway callback finds the request by it). */
  gatewayRefundId?: string | null
  payoutFailures?: Array<{ at: string; by: string; reason: string; source: 'super_admin' | 'gateway'; gatewayRefundId: string | null }>
  /** UCR-1 — the 2% deduction frozen at submission (WhatsApp / certificates / photos, from 2026-11-10). */
  deduction?: RefundDeduction | null
  /** UCR-1 — written once at approval: the per-purchase-line parts behind the cap and the approved (net) money on each. */
  gatewayAllocation?: Array<{ lineId: string; orderId: string; units: number; grossPaise: number; netPaise: number }>
  /** UCR-1 — a server-side Razorpay payout: one refund per original payment (lib/wallet/serviceRefundGateway.ts). */
  gateway?: { attempt: number; entries: ServiceRefundGatewayEntry[] }
  /** UCR-1 — every Razorpay refund id of the server-side payout (the gateway callback finds the request by it). */
  gatewayRefundIds?: string[]
  reversal?: { by: string; reason: string; at: unknown; unitsRestored: number | null; capacityBefore: number | null; capacityAfter: number | null }
  restorationReview?: { by: string; reason: string; problem: string; at: unknown }
  createdAt?: unknown; updatedAt?: unknown
}

/**
 * The organizer's copy of a request: the facts about THEIR request (status, amounts, reference,
 * historical window) without Super Admin identities — who decided is shown as "RegisterDesk".
 */
export function toOrganizerView(v: ServiceRequestView): ServiceRequestView {
  return {
    ...v,
    decision: v.decision ? { ...v.decision, by: '' } : v.decision,
    processed: v.processed ? { ...v.processed, by: '' } : v.processed,
    payout: v.payout ? { ...v.payout, by: '' } : v.payout,
    payoutFailures: v.payoutFailures?.map(f => ({ ...f, by: '' })),
    reversal: v.reversal ? { ...v.reversal, by: '' } : v.reversal,
    restorationReview: v.restorationReview ? { ...v.restorationReview, by: '' } : v.restorationReview,
    history: v.history.map(h => (h.role === 'super_admin' ? { ...h, by: '' } : h)),
  }
}

export function toView(id: string, d: RequestDoc): ServiceRequestView {
  return {
    id, kind: d.kind, status: d.status, organizerUid: d.organizerUid, service: d.service, quantity: d.quantity,
    source: { draftId: d.sourceDraftId, name: d.sourceName, slug: d.sourceSlug ?? null },
    destination: d.destinationDraftId ? { draftId: d.destinationDraftId, name: d.destinationName ?? 'Event' } : null,
    groupId: d.groupId ?? null,
    refundUpperBoundPaise: d.kind === 'refund' ? d.refundUpperBoundPaise ?? null : null,
    valuation: Array.isArray(d.valuation) ? d.valuation : [],
    approvedAmountPaise: d.approvedAmountPaise ?? null,
    externalReference: d.externalReference ?? null,
    organizerNote: d.organizerNote ?? '',
    createdAt: isoOf(d.createdAt), updatedAt: isoOf(d.updatedAt),
    history: Array.isArray(d.history) ? d.history : [],
    // RD-INTEG — who decided and who recorded the money movement, as structured fields (the
    // history carries the same facts as prose). Approval is NOT money moved: only `processed` is.
    decision: d.decision ? { action: d.decision.action, by: d.decision.by, reason: d.decision.reason, at: isoOf(d.decision.at) } : null,
    processed: d.processed ? { by: d.processed.by, reason: d.processed.reason, externalReference: d.processed.externalReference, at: isoOf(d.processed.at), refundedAmountPaise: typeof d.processed.refundedAmountPaise === 'number' ? d.processed.refundedAmountPaise : null } : null,
    window: d.window && typeof d.window.submittedAt === 'string' ? d.window : null,
    refundedAmountPaise: typeof d.refundedAmountPaise === 'number' ? d.refundedAmountPaise : null,
    capacity: d.capacity && typeof d.capacity.before === 'number' ? d.capacity : null,
    payout: d.payout ? { method: d.payout.method, reference: d.payout.reference ?? null, by: d.payout.by, at: isoOf(d.payout.at) } : null,
    payoutFailures: Array.isArray(d.payoutFailures) ? d.payoutFailures : [],
    reversal: d.reversal ? { ...d.reversal, at: isoOf(d.reversal.at) } : null,
    restorationReview: d.restorationReview ? { ...d.restorationReview, at: isoOf(d.restorationReview.at) } : null,
    deduction: d.deduction && typeof d.deduction.netPaise === 'number' ? d.deduction : null,
    gateway: d.gateway && Array.isArray(d.gateway.entries) ? { attempt: d.gateway.attempt, entries: d.gateway.entries } : null,
  }
}

// ═══ Reading one event's records (plain reads, or inside a transaction) ═══════════════════════════
type Reader = {
  doc: (ref: FirebaseFirestore.DocumentReference) => Promise<FirebaseFirestore.DocumentSnapshot>
  query: (q: FirebaseFirestore.Query) => Promise<FirebaseFirestore.QuerySnapshot>
}
const plain: Reader = { doc: r => r.get(), query: q => q.get() }
const inTxn = (txn: Transaction): Reader => ({ doc: r => txn.get(r), query: q => txn.get(q) })

const requestsForEventQuery = (draftId: string) => col().where('sourceDraftId', '==', draftId).limit(200)

/** Aggregates are read once before the transaction (the transaction re-checks the rest; a photo
 *  refund also re-counts stored photos inside it — see approve). */
interface Aggregates {
  usage: Record<'whatsapp' | 'certificates' | 'print_badges', number | null>; storedPhotos: number | null
  /** Financial remediation Phase 8 — delivered photos stay used after deletion (photoDeliveryLedger). */
  photoConsumption?: PhotoConsumption | null
}

async function usageConsumed(draftId: string, service: 'whatsapp' | 'certificates' | 'print_badges'): Promise<number | null> {
  try {
    const snap = await ledgerRef(draftId).collection(ALLOWANCE_USAGE_SUBCOLLECTION)
      .where('service', '==', service).aggregate({ q: AggregateField.sum('quantity') }).get()
    return Math.trunc(Number(snap.data().q ?? 0))
  } catch { return null }
}
// RD-PHOTO-01 — the upload gate's own count: photos occupying this event's paid capacity (stored +
// in-flight uploads). The same query the gate re-counts inside its transaction.
const storedPhotosQuery = (uid: string, draftId: string) => photoCapacityUsageQuery(uid, draftId).count()
async function readAggregates(uid: string, draftId: string): Promise<Aggregates> {
  const [wa, cert, badges, stored, photoConsumption] = await Promise.all([
    usageConsumed(draftId, 'whatsapp'), usageConsumed(draftId, 'certificates'), usageConsumed(draftId, 'print_badges'),
    storedPhotosQuery(uid, draftId).get().then(s => s.data().count).catch(() => null),
    readPhotoConsumption(uid, draftId).catch(() => null),
  ])
  return { usage: { whatsapp: wa, certificates: cert, print_badges: badges }, storedPhotos: stored, photoConsumption }
}

interface EventRecords {
  uid: string
  draft: DraftFacts & { closedAtMs: number | null; closedAutomatically: boolean; window: RefundWindowInputs; windowFacts: RefundWindowFacts | null }
  /** The live event's slug, only once events/{slug} confirms this organizer AND this draft. */
  slug: string | null
  eventDoc: Rec | null
  licence: Rec | null
  /** A licence exists at the verified slug but belongs to another account (identity unresolvable). */
  licenceForeign: boolean
  sold: number | null
  ledger: ServiceLedgerDoc | undefined
  ledgerOwnerProblem: boolean
  orders: (Rec & { orderId: string })[]
  requests: (RequestDoc & { id: string })[]
  agg: Aggregates
}


async function readRecords(rd: Reader, uid: string, draftId: string, agg: Aggregates): Promise<EventRecords | null> {
  if (!ID.test(draftId)) return null
  const dSnap = await rd.doc(draftRef(uid, draftId))
  if (!dSnap.exists) return null
  const d = dSnap.data() as Rec
  const facts = draftFacts(dSnap.id, d)
  const claimed = facts.claimedSlug && ID.test(facts.claimedSlug) ? facts.claimedSlug : null
  const [evSnap, licSnap, counterSnap, ledgerSnap, reqSnap] = await Promise.all([
    claimed ? rd.doc(adminDb.doc(`events/${claimed}`)) : Promise.resolve(null),
    claimed ? rd.doc(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(claimed)) : Promise.resolve(null),
    claimed ? rd.doc(adminDb.doc(`registrationCounters/${claimed}`)) : Promise.resolve(null),
    rd.doc(ledgerRef(draftId)),
    rd.query(requestsForEventQuery(draftId)),
  ])
  const ev = evSnap?.exists ? evSnap.data() as Rec : null
  const slug = claimed && ev && ev.uid === uid && (ev.draftId === undefined || ev.draftId === draftId) ? claimed : null
  // RD-CE-FIX M2 · lifecycle and closure stamps decide refund eligibility and the 24-hour window, so
  // they come from the SERVER-written live document (publish + lifecycle transitions mirror them
  // there), never from the draft a client may have written. A draft with no live event of its own
  // was never published and can never read as closed, whatever it claims.
  // RD-RRW — the window (recorded first closure, locked hours, policy, Super Admin override) is read from the SAME
  // live document, through the one shared reader; a draft-only event has none.
  const windowFacts = slug && ev ? refundWindowFactsOf(ev) : null
  const draft = slug && ev
    ? { ...facts, lifecycle: effectiveLifecycleStatus(ev), closedAtMs: windowFacts!.closedAtMs, closedAutomatically: effectiveLifecycleStatus(ev) === 'cancelled' && isAutoCancelled(ev), window: windowFacts!.inputs, windowFacts }
    : { ...facts, lifecycle: isClosedLifecycle(facts.lifecycle) ? 'draft' as const : facts.lifecycle, closedAtMs: null, closedAutomatically: false, window: {}, windowFacts: null }
  const lic = slug && licSnap?.exists && (licSnap.data() as Rec).organizerUid === uid ? licSnap.data() as Rec : null
  // Activation / add-on orders key the draft id; capacity orders key the slug.
  const ordersSnap = await rd.query(adminDb.collection(LICENSE_ORDERS_COLLECTION)
    .where('organizerUid', '==', uid).where('eventId', 'in', slug ? [draftId, slug] : [draftId]).limit(300))
  let ledger: ServiceLedgerDoc | undefined
  let ledgerOwnerProblem = false
  if (ledgerSnap.exists) {
    const l = ledgerSnap.data() as ServiceLedgerDoc
    if (l.organizerUid === uid) ledger = l; else ledgerOwnerProblem = true
  }
  return {
    uid, draft, slug, eventDoc: slug ? ev : null, licence: lic,
    licenceForeign: !!(slug && licSnap?.exists && (licSnap.data() as Rec).organizerUid !== uid),
    sold: slug && counterSnap ? soldFromCounter(counterSnap.exists ? counterSnap.data() as Rec : undefined) : null,
    ledger, ledgerOwnerProblem,
    orders: ordersSnap.docs.map(o => ({ ...(o.data() as Rec), orderId: o.id }) as Rec & { orderId: string }).filter(o => o.organizerUid === uid),
    requests: reqSnap.docs.map(r => ({ ...(r.data() as RequestDoc), id: r.id })).filter(r => r.organizerUid === uid),
    agg,
  }
}

// ═══ RD-CLOSE · carry-forward destinations use the LIVE event's lifecycle ══════════════════════════
// The destination draft is client-writable, so its lifecycle fields cannot decide anything. A
// destination with a live event of its own (events/{slug} owned by this organizer AND pointing back
// at this draft) takes the live lifecycle; one without (never published, or a forged slug) is an
// unpublished draft — open, whatever it claims.
// The live document is looked for at the draft's own slug, else at the draft id (events published
// before urlSlug existed); destinationFacts then checks it belongs to THIS organizer and draft.
const destSlugOf = (draft: Rec, draftId: string): string | null => {
  const slug = draftFacts('x', draft).claimedSlug ?? draftId
  return slug && ID.test(slug) ? slug : null
}
/**
 * Financial remediation P1 — a carry-forward destination's canonical identity, read through `rd`
 * (inside a transaction when `rd` is). The same rule as the licence-refund claim (resolveGuardKey):
 * when this organizer has a live event or licence at the destination's slug, the destination draft
 * must be that event's canonical draft — otherwise a licence refund on it could not see this move.
 */
async function destinationIdentityMismatch(rd: Reader, uid: string, destDraftId: string): Promise<boolean> {
  const dSnap = await rd.doc(draftRef(uid, destDraftId))
  const slug = dSnap.exists ? destSlugOf(dSnap.data() as Rec, destDraftId) : null
  if (!slug) return false
  const [live, lic] = await Promise.all([
    rd.doc(adminDb.collection('events').doc(slug)), rd.doc(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(slug)),
  ])
  const liveOwn = live.exists && (live.data() as Rec).uid === uid ? live.data() as Rec : null
  const licOwn = lic.exists && (lic.data() as Rec).organizerUid === uid ? lic.data() as Rec : null
  if (!liveOwn && !licOwn) return false          // not this organizer's event: nothing of theirs a licence refund could claim
  return requestIdentityMismatch({ draftId: destDraftId, slug, liveDraftId: liveOwn?.draftId, licenceOrderId: licOwn?.orderId, licenceForeign: !!liveOwn && lic.exists && !licOwn })
}
function destinationFacts(uid: string, draftId: string, draft: Rec, live: Rec | null): DraftFacts {
  const f = draftFacts(draftId, draft)
  if (live && liveEventBelongsTo(live, uid, draftId)) return { ...f, lifecycle: effectiveLifecycleStatus(live) }
  return { ...f, lifecycle: 'draft' }
}

// ═══ Service states ═══════════════════════════════════════════════════════════════════════════════
const paidOrders = (rec: EventRecords) => rec.orders.filter(o => o.status === 'paid')
const orderAt = (o: Rec) => tsMs(o.paidAt) ?? tsMs(o.createdAt) ?? 0
// RD-INTEG · D1 — paid orders, plus refunded orders whose units the admin licence refund retired
// (their consumed units stay as zero-value lots, so FIFO and `purchased` still line up).
// RD-COUPON-COMBINED — a PAID version-2 (combined-coupon) order's line is valued at its stored NET total (what was
// actually paid for it, after the discount), exactly; a v1 line keeps its list total and the per-part floor.
const lineNet = (o: Rec, service: LedgerService): number | null =>
  o.status === 'paid' ? netLineTotalPaise(o as never, service as PricedLineKind) : null
const lineLots = (rec: EventRecords, service: LedgerService): (PurchaseLot & { item: ServiceChargeItem })[] =>
  rec.orders.filter(o => o.status === 'paid' || (o.status === 'refunded' && !!o.servicesRetiredOnRefund)).flatMap(o => retainedServiceLines(o)
    .filter(i => i && i.service === service && int(i.quantity) > 0)
    .map((i, n) => {
      const net = lineNet(o, service)
      return { orderId: n === 0 ? o.orderId : `${o.orderId}#${n}`, at: orderAt(o), quantity: int(i.quantity),
        totalPaise: net ?? int(i.totalPaise), ...(net !== null ? { exact: true } : {}), item: i }
    }))

const approvedRequests = (rec: EventRecords, service: RequestableService, exceptId?: string) => rec.requests
  .filter(r => r.id !== exceptId && r.kind === 'refund' && r.service === service && unitsRetiredStatus(r.status))
const approvedPaiseOf = (rec: EventRecords, service: RequestableService, exceptId?: string) =>
  approvedRequests(rec, service, exceptId).reduce((n, r) => n + num(r.approvedAmountPaise), 0)
const hasOpen = (rec: EventRecords, service: RequestableService, exceptId?: string) =>
  rec.requests.some(r => r.id !== exceptId && r.service === service && r.status === 'submitted')

const base = (service: RequestableService): ServiceState => ({
  service, applicable: false, notApplicableReason: null, purchased: 0, used: null, carriedIn: 0, carriedOut: 0, refunded: 0,
  remaining: 0, ownUnused: 0, paidPaise: 0, lots: [], usedFront: 0, removedBack: 0, problem: null, facts: {},
})
const strip = (lots: (PurchaseLot & { item?: unknown })[]): PurchaseLot[] => lots.map(({ orderId, at, quantity, totalPaise, exact }) => ({ orderId, at, quantity, totalPaise, ...(exact ? { exact: true } : {}) }))
const OWNER_PROBLEM = { code: 'LEDGER_UNRECONCILED' as const, reason: 'This event’s allowance does not match its owner — requires Super Admin review.' }

function messagingState(rec: EventRecords, service: 'whatsapp' | 'certificates'): ServiceState {
  const l = ledgerLine(rec.ledger, service)
  const lots = lineLots(rec, service)
  const s = base(service)
  s.lots = strip(lots); s.paidPaise = lots.reduce((n, x) => n + x.totalPaise, 0)
  s.purchased = l.purchased; s.carriedIn = l.carriedIn; s.carriedOut = l.carriedOut; s.refunded = l.refunded
  s.used = l.consumed; s.remaining = availableUnits(l)
  s.applicable = l.purchased > 0 || l.carriedIn > 0 || lots.length > 0
  if (!s.applicable) { s.notApplicableReason = 'No prepaid units were bought for this event — usage is charged pay-as-you-go.'; return s }
  s.ownUnused = Math.max(0, Math.trunc(l.purchased - l.consumed - l.carriedOut - l.refunded))
  s.usedFront = Math.min(l.consumed, l.purchased); s.removedBack = l.carriedOut + l.refunded
  const usage = rec.agg.usage[service]
  if (rec.ledgerOwnerProblem) s.problem = OWNER_PROBLEM
  else if (lots.reduce((n, x) => n + x.quantity, 0) !== l.purchased) s.problem = { code: 'LEDGER_UNRECONCILED', reason: 'The purchased units do not match the paid orders — requires Super Admin review.' }
  else if (usage === null) s.problem = { code: 'USAGE_UNVERIFIABLE', reason: 'Usage could not be verified right now. Try again later.' }
  else if (usage !== l.consumed) s.problem = { code: 'LEDGER_UNRECONCILED', reason: 'The used units do not match the usage records — requires Super Admin review.' }
  return s
}

function photoState(rec: EventRecords): ServiceState {
  const l = ledgerLine(rec.ledger, 'media')
  const lots = lineLots(rec, 'media')
  const s = base('media')
  s.lots = strip(lots); s.paidPaise = lots.reduce((n, x) => n + x.totalPaise, 0)
  s.purchased = l.purchased; s.carriedIn = l.carriedIn; s.carriedOut = l.carriedOut; s.refunded = l.refunded
  s.applicable = l.purchased > 0 || l.carriedIn > 0 || lots.length > 0
  // Financial remediation Phase 8 — `held` (stored + uploading) is what the upload gate counts; a
  // refund counts every unit ever DELIVERED as used too, even if the photo was deleted since
  // (consumed = held + delivered-then-deleted). Unknown history is never read as unused.
  const held = rec.agg.storedPhotos
  const pc = rec.agg.photoConsumption ?? null
  const used = held === null ? null : pc?.status === 'verified' ? Math.max(held, pc.consumed) : held
  s.facts = {
    storedPhotos: held, baseCapAtPurchase: null,
    deliveredThenDeleted: pc?.releasedDelivered ?? null, photoUnitsConsumed: pc?.status === 'verified' ? pc.consumed : null,
  }
  const net = paidPhotoCapacity(l)
  if (!s.applicable) { s.notApplicableReason = 'No photo capacity was bought for this event.'; return s }
  // RD-PHOTO-01 — there is NO free photo base: every photo the event holds (stored or uploading)
  // uses a PAID unit. This event's own purchased units are counted as used first, so only unused
  // units it paid for are ever refundable or carryable — never a used photo.
  if (used !== null) {
    s.used = Math.min(l.purchased + l.carriedIn, used)
    const ownUsed = Math.min(l.purchased, used)
    s.usedFront = ownUsed; s.removedBack = l.carriedOut + l.refunded
    s.ownUnused = Math.max(0, l.purchased - ownUsed - l.carriedOut - l.refunded)
    s.remaining = Math.max(0, net - (held ?? used))
  } else {
    // The photo count is unreadable: what remains is unknown — showing the full net would silently
    // claim nothing was used.
    s.remaining = null
  }
  if (rec.ledgerOwnerProblem) s.problem = OWNER_PROBLEM
  else if (lots.reduce((n, x) => n + x.quantity, 0) !== l.purchased) s.problem = { code: 'LEDGER_UNRECONCILED', reason: 'The purchased photo units do not match the paid orders — requires Super Admin review.' }
  else if (used === null) s.problem = { code: 'USAGE_UNVERIFIABLE', reason: 'The photo count could not be read right now. Try again later.' }
  else if (!pc) s.problem = { code: 'USAGE_UNVERIFIABLE', reason: 'The photo delivery history could not be read right now. Try again later.' }
  else if (pc.status === 'incomplete') s.problem = { code: 'PHOTO_HISTORY_INCOMPLETE', reason: `${pc.reason} Requires Super Admin review.` }
  else if (pc.status === 'contradictory') s.problem = { code: 'PHOTO_HISTORY_CONTRADICTORY', reason: `${pc.reason} Requires Super Admin review.` }
  return s
}

/** A capacity order's PAID capacity units, valued at what was actually collected for them. */
function capacityLots(rec: EventRecords): { lots: PurchaseLot[]; free: Set<number> } {
  const lots: PurchaseLot[] = [], free = new Set<number>()
  for (const o of paidOrders(rec)) {
    const c = o.capacityChange as CapacityChargeSnapshot | undefined
    if (!c || (c.operation !== 'activation' && c.operation !== 'increase')) continue
    const f = int(c.freeCapacity); free.add(f)
    const units = Math.max(0, int(c.capacity) - f) - Math.max(0, int(c.previousCapacity ?? 0) - f)
    if (units <= 0) continue
    // RD-COUPON-COMBINED — a version-2 order: what was collected for the capacity is its stored NET capacity line
    // (the combined coupon discounted the service lines too, so the v1 subtraction below would be wrong); exact.
    const net = netLineTotalPaise(o as never, 'capacity')
    if (net !== null) { lots.push({ orderId: o.orderId, at: orderAt(o), quantity: units, totalPaise: net, exact: true }); continue }
    // What was collected for the capacity: the order total minus its (never-discounted) service
    // lines, never more than the snapshot's own capacity total (Option A: an activation coupon
    // reduced exactly this part).
    const collected = Math.max(0, Math.min(int(c.totalPaise), int(o.amountPaise) - int(o.servicesTotalPaise)))
    lots.push({ orderId: o.orderId, at: orderAt(o), quantity: units, totalPaise: collected })
  }
  return { lots, free }
}

function capacityState(rec: EventRecords): ServiceState {
  const s = base('registrations')
  const refundedUnits = approvedRequests(rec, 'registrations').reduce((n, r) => n + int(r.quantity), 0)
  s.refunded = refundedUnits
  if (rec.draft.campaignType === 'donation_only') { s.notApplicableReason = 'Donation campaigns have no registration capacity.'; return s }
  if (!rec.slug || !rec.eventDoc) { s.notApplicableReason = 'Capacity applies once the event is live.'; return s }
  if (rec.licence?.commercialModel !== 'capacity') { s.notApplicableReason = 'This event uses a licence tier, not per-registration capacity.'; return s }
  const cap = currentCapacityFromEvent(rec.eventDoc)
  if (cap === null) { s.notApplicableReason = 'This event has unlimited capacity.'; return s }
  const sold = rec.sold ?? 0
  const { lots, free } = capacityLots(rec)
  const freeCap = free.size === 1 ? [...free][0] : free.size === 0 ? null : -1
  s.facts = { capacity: cap, registrations: sold, freeCapacity: freeCap !== null && freeCap >= 0 ? freeCap : null }
  s.used = sold
  s.remaining = Math.max(0, cap - sold)
  s.lots = lots; s.paidPaise = lots.reduce((n, l) => n + l.totalPaise, 0)
  const bought = lots.reduce((n, l) => n + l.quantity, 0)
  s.purchased = bought
  s.applicable = bought > 0
  if (!s.applicable) { s.notApplicableReason = 'No paid capacity on record — only the free allowance applies.'; return s }
  if (freeCap === -1) {
    s.problem = { code: 'CAPACITY_TERMS_CHANGED', reason: 'The capacity was bought under different free allowances — requires Super Admin review.' }
    return s
  }
  const f = freeCap as number
  const chargeableNow = Math.max(0, cap - f)
  const removed = bought - chargeableNow
  if (removed < 0) {
    s.problem = { code: 'LEDGER_UNRECONCILED', reason: 'The event’s capacity is higher than the paid capacity orders — requires Super Admin review.' }
    return s
  }
  s.usedFront = Math.min(chargeableNow, Math.max(0, sold - f))
  s.removedBack = removed
  s.ownUnused = Math.max(0, chargeableNow - s.usedFront)
  // The capacity invariant, in PAID units: purchased = paidUsed + ownUnused + refunded + reduced
  // (reduced = removed by a charged capacity decrease rather than by an approved refund).
  s.facts.paidUsed = s.usedFront
  s.facts.reducedCapacity = Math.max(0, removed - refundedUnits)
  return s
}

// ═══ RD-PRINT-BILL-P4 · ID badges ═══════════════════════════════════════════════════════════════
// Lots come ONLY from PAID badge purchase orders (purpose 'print_badges'), each valued at the NET
// amount actually paid after its coupon — never the gross. They are kept apart from lineLots (badge
// orders carry no serviceItems), and valued with valueUnitsExact (valuationFor), so other services'
// valuation is unchanged. Usage must agree between the ledger and the usage records, as for messaging.
const badgeOrdersOf = (rec: EventRecords) => rec.orders.filter(o => o.status === 'paid' && o.purpose === 'print_badges')
function badgeState(rec: EventRecords): ServiceState {
  const l = ledgerLine(rec.ledger, 'print_badges')
  const orders = badgeOrdersOf(rec)
  const lots: PurchaseLot[] = orders.filter(o => isConsistentBadgeSnapshot(o.badgePurchase)).map(o => {
    const bp = o.badgePurchase as BadgePurchaseSnapshot
    return { orderId: o.orderId, at: orderAt(o), quantity: bp.quantity, totalPaise: bp.netPaise }
  })
  const s = base('print_badges')
  s.lots = lots; s.paidPaise = lots.reduce((n, x) => n + x.totalPaise, 0)
  s.purchased = l.purchased; s.carriedIn = l.carriedIn; s.carriedOut = l.carriedOut; s.refunded = l.refunded
  s.used = l.consumed; s.remaining = availableUnits(l)
  s.applicable = l.purchased > 0 || l.carriedIn > 0 || orders.length > 0
  if (!s.applicable) { s.notApplicableReason = 'No ID badges were bought for this event.'; return s }
  s.ownUnused = Math.max(0, Math.trunc(l.purchased - l.consumed - l.carriedOut - l.refunded))
  s.usedFront = Math.min(l.consumed, l.purchased); s.removedBack = l.carriedOut + l.refunded
  const usage = rec.agg.usage.print_badges
  if (rec.ledgerOwnerProblem) s.problem = OWNER_PROBLEM
  else if (lots.length !== orders.length || lots.reduce((n, x) => n + x.quantity, 0) !== l.purchased) s.problem = { code: 'LEDGER_UNRECONCILED', reason: 'The purchased badges do not match the paid badge orders — requires Super Admin review.' }
  else if (usage === null) s.problem = { code: 'USAGE_UNVERIFIABLE', reason: 'Usage could not be verified right now. Try again later.' }
  else if (usage !== l.consumed) s.problem = { code: 'LEDGER_UNRECONCILED', reason: 'The used badges do not match the usage records — requires Super Admin review.' }
  return s
}

function stateOf(rec: EventRecords, service: RequestableService): ServiceState {
  if (service === 'registrations') return capacityState(rec)
  if (service === 'media') return photoState(rec)
  if (service === 'print_badges') return badgeState(rec)
  return messagingState(rec, service)
}

function eligibilityOf(rec: EventRecords, kind: ServiceRequestKind, s: ServiceState, opts: { windowAt?: number; exceptId?: string }): Eligibility {
  return requestEligibility(kind, s, {
    lifecycle: rec.draft.lifecycle, campaignType: rec.draft.campaignType,
    openRequest: hasOpen(rec, s.service, opts.exceptId), closedAtMs: rec.draft.closedAtMs,
    windowAt: opts.windowAt, approvedPaise: approvedPaiseOf(rec, s.service, opts.exceptId),
    closedAutomatically: rec.draft.closedAutomatically,
    window: rec.draft.window,
  })
}

// ═══ Organizer: one event's services, eligibility and requests ════════════════════════════════════
export async function getEventRequests(uid: string, draftId: string, nowMs: number = Date.now()): Promise<EventRequestsView | null> {
  if (!ID.test(draftId)) return null
  const rec = await readRecords(plain, uid, draftId, await readAggregates(uid, draftId))
  if (!rec) return null
  const closed = isClosedLifecycle(rec.draft.lifecycle)
  const services: EventServiceView[] = REQUESTABLE_SERVICES.map(service => {
    const state = stateOf(rec, service)
    return {
      state,
      refund: eligibilityOf(rec, 'refund', state, { windowAt: nowMs }),
      carryForward: eligibilityOf(rec, 'carry_forward', state, {}),
    }
  // RD-PRINT-BILL-P4 — ID badges appear only on an event that actually has badge units (no empty
  // row on every event while badge purchases are unreleased; the organizer UI is Phase 6).
  }).filter(v => v.state.service !== 'print_badges' || v.state.applicable)
  // Destinations: the workspace's own events that can still use units (bounded: newest 200 drafts).
  let destinations: { draftId: string; name: string }[] = []
  if (closed) {
    const ds = await adminDb.collection(`users/${uid}/eventDrafts`).orderBy('updatedAt', 'desc').limit(200).get()
    const slugs = ds.docs.map(d => destSlugOf(d.data() as Rec, d.id))
    const lives = slugs.some(Boolean)
      ? await adminDb.getAll(...slugs.map(s => adminDb.collection('events').doc(s ?? '__none__')))
      : []
    destinations = ds.docs.map((d, i) => destinationFacts(uid, d.id, d.data() as Rec, slugs[i] && lives[i]?.exists ? lives[i].data() as Rec : null))
      .filter(x => destinationProblem(x, draftId) === null)
      .slice(0, 50)
      .map(x => ({ draftId: x.draftId, name: x.name }))
  }
  const closedAtMs = rec.draft.closedAtMs
  // RD-RRW — the deadline the submission check uses (same live document, same shared rule), never re-derived here.
  const eff = rec.draft.windowFacts?.effective ?? null
  const deadlineMs = closed ? eff?.deadlineMs ?? null : null
  return {
    draftId, name: rec.draft.name, closed, services,
    closedAt: closed && closedAtMs !== null ? new Date(closedAtMs).toISOString() : null,
    refundDeadline: deadlineMs !== null ? new Date(deadlineMs).toISOString() : null,
    refundWindowOpen: closed ? withinRefundWindow(nowMs, closedAtMs, rec.draft.window) : null,
    refundWindow: {
      hours: eff?.hours ?? null,
      source: (eff?.source ?? null) as RefundWindowSource | null,
      overridden: eff?.overridden === true,
    },
    destinations,
    requests: rec.requests.map(r => toOrganizerView(toView(r.id, r))).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')),
  }
}

// ═══ Organizer: submit (one service, or "refund all eligible") ════════════════════════════════════
export async function submitServiceRequests(args: {
  uid: string; callerUid: string; kind: ServiceRequestKind; draftId: string
  /** One service, or `'all'` — every service whose refund is eligible now (refunds only). */
  services: RequestableService[] | 'all'
  destinationDraftId?: string | null; note: string; nowMs?: number
}): Promise<ServiceRequestView[]> {
  const { uid, draftId, kind } = args
  const nowMs = args.nowMs ?? Date.now()
  if (args.services === 'all' && kind !== 'refund') throw new ServiceRequestError(400, 'ALL_REFUND_ONLY', '"All services" is available for refunds only.')
  const agg = await readAggregates(uid, draftId)
  const pre = await readRecords(plain, uid, draftId, agg)
  if (!pre) throw new ServiceRequestError(404, 'EVENT_NOT_FOUND', 'Event not found.')

  const wanted: RequestableService[] = args.services === 'all'
    ? REQUESTABLE_SERVICES.filter(s => eligibilityOf(pre, 'refund', stateOf(pre, s), { windowAt: nowMs }).eligible)
    : [...new Set(args.services)]
  if (wanted.length === 0) throw new ServiceRequestError(409, 'NOTHING_ELIGIBLE', 'No service of this event has unused units that can be refunded now.')
  // Every service must be eligible on its own; one refusal refuses the whole submission.
  const preElig = new Map<RequestableService, Extract<Eligibility, { eligible: true }>>()
  for (const s of wanted) {
    const e = eligibilityOf(pre, kind, stateOf(pre, s), kind === 'refund' ? { windowAt: nowMs } : {})
    if (!e.eligible) throw new ServiceRequestError(409, e.code, wanted.length > 1 ? `${s}: ${e.reason}` : e.reason)
    preElig.set(s, e)
  }

  let dest: (DraftFacts & { closedAtMs: number | null }) | null = null
  if (kind === 'carry_forward') {
    if (wanted.length !== 1) throw new ServiceRequestError(400, 'ONE_SERVICE', 'Carry forward one service at a time.')
    const dSnap = args.destinationDraftId && ID.test(args.destinationDraftId) ? await draftRef(uid, args.destinationDraftId).get() : null
    const dSlug = dSnap?.exists ? destSlugOf(dSnap.data() as Rec, dSnap.id) : null
    const dLive = dSlug ? await adminDb.collection('events').doc(dSlug).get() : null
    dest = dSnap?.exists ? { ...destinationFacts(uid, dSnap.id, dSnap.data() as Rec, dLive?.exists ? dLive.data() as Rec : null), closedAtMs: null } : null
    if (!dest) throw new ServiceRequestError(400, 'DESTINATION_REQUIRED', 'Choose one of your events to carry the units into.')
    const p = destinationProblem(dest, draftId)
    if (p) throw new ServiceRequestError(409, 'DESTINATION_INVALID', p)
  }

  const refs = wanted.map(() => col().doc())
  const groupId = wanted.length > 1 ? refs[0].id : null
  const at = new Date(nowMs).toISOString()
  // RD-NOTIFY-01 — the Super Admins are alerted to the new request, staged in the SAME transaction
  // (one alert per submission, however many services it covers; none if the submit is refused).
  const identity = await resolveOrganizerEmailIdentity(uid).catch(() => ({ name: '', email: '' }))
  const alert = serviceRequestAlert({
    requestIds: refs.map(r => r.id), kind, services: wanted.map(s => ({ service: s, quantity: preElig.get(s)!.quantity })),
    eventName: pre.draft.name, draftId, organizer: { uid, name: identity.name, email: identity.email }, when: istNow(new Date(nowMs)),
  })
  await adminDb.runTransaction(async txn => {
    // Re-read the records and the locks INSIDE the transaction; anything changed → refuse.
    const rec = await readRecords(inTxn(txn), uid, draftId, agg)
    if (!rec) throw new ServiceRequestError(404, 'EVENT_NOT_FOUND', 'Event not found.')
    const locks = await Promise.all(wanted.map(s => txn.get(lockRef(draftId, s))))
    // Financial remediation P2-8 — no request (refund or carry-forward) while a licence refund for this
    // event is in flight, nor a carry-forward INTO an event whose licence refund is. Read in THIS
    // transaction: the ledger and licence (readRecords) and the draft-keyed guard the claim writes —
    // the guard needs no URL slug. A claim that commits after these reads makes this transaction
    // re-run and refuse here.
    if (rec.ledger?.refundHold || rec.licence?.refundHold || await txnLicenceRefundInFlight(txn, draftId)) {
      throw new ServiceRequestError(409, 'LICENCE_REFUND_IN_PROGRESS', 'A licence refund for this event is in progress. Submit this request after it has finished.')
    }
    // OP-A3 · LIC-1 — an external refund / chargeback is active or awaiting review: the money already left once
    if (reversalBlocksServiceRequests(rec.ledger) || reversalBlocksServiceRequests(rec.licence)) {
      throw new ServiceRequestError(409, 'PAYMENT_REVERSAL_REVIEW', PAYMENT_REVERSAL_REFUSAL)
    }
    if (dest && await txnLicenceRefundInFlight(txn, dest.draftId)) {
      throw new ServiceRequestError(409, 'LICENCE_REFUND_IN_PROGRESS', 'A licence refund for the destination event is in progress. Choose another event or try again after it has finished.')
    }
    // P1 — ONE canonical identity with the licence-refund claim (resolveGuardKey): the guard this
    // request is keyed by must be the one a claim on this event (or the destination) reads. Fail closed.
    if (requestIdentityMismatch({ draftId, slug: rec.slug, liveDraftId: rec.eventDoc?.draftId, licenceOrderId: rec.licence?.orderId, licenceForeign: rec.licenceForeign })
        || (dest && await destinationIdentityMismatch(inTxn(txn), uid, dest.draftId))) {
      throw new ServiceRequestError(409, 'EVENT_IDENTITY_MISMATCH', IDENTITY_MISMATCH_MESSAGE)
    }
    wanted.forEach((service, n) => {
      if (locks[n].exists) throw new ServiceRequestError(409, 'REQUEST_OPEN', 'A request for this service is already awaiting a decision.')
      const e = eligibilityOf(rec, kind, stateOf(rec, service), kind === 'refund' ? { windowAt: nowMs } : {})
      const before = preElig.get(service)!
      if (!e.eligible) throw new ServiceRequestError(409, e.code, e.reason)
      if (e.quantity !== before.quantity || e.upperBoundPaise !== before.upperBoundPaise) {
        throw new ServiceRequestError(409, 'UNITS_CHANGED', 'The unused units changed while you were submitting. Reload and try again.')
      }
    })
    wanted.forEach((service, n) => {
      const e = preElig.get(service)!
      const doc: RequestDoc = {
        kind, status: 'submitted', organizerUid: uid, submittedBy: args.callerUid, service, quantity: e.quantity,
        sourceDraftId: draftId, sourceName: rec.draft.name, sourceSlug: rec.slug,
        destinationDraftId: dest?.draftId ?? null, destinationName: dest?.name ?? null,
        groupId,
        refundUpperBoundPaise: kind === 'refund' ? e.upperBoundPaise ?? null : null,
        valuation: kind === 'refund' ? e.valuation ?? [] : [],
        // UCR-1 — the 2% deduction, computed once on this request's gross and frozen (WhatsApp / certificates / photos).
        ...(kind === 'refund' && e.deduction ? { deduction: e.deduction } : {}),
        approvedAmountPaise: null, externalReference: null,
        // S1 — the window evidence as accepted, from the SAME closure instant the eligibility check
        // just used inside this transaction. Refunds only (carry-forward has no window).
        ...(kind === 'refund' ? { window: refundWindowSnapshot(rec.draft.closedAtMs, nowMs, rec.draft.window) } : {}),
        organizerNote: args.note,
        history: [{ at, by: args.callerUid, role: 'organizer', action: 'submitted', note: args.note }],
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      }
      txn.create(refs[n], doc as unknown as FirebaseFirestore.DocumentData)
      txn.create(lockRef(draftId, service), { requestId: refs[n].id, organizerUid: uid, createdAt: FieldValue.serverTimestamp() })
    })
    // P2-8 — the guard a licence-refund claim reads in ITS transaction (lib/wallet/serviceRefundGuard).
    if (kind === 'refund') {
      txn.set(serviceRefundGuardRef(draftId), {
        draftId, refundRequestIds: FieldValue.arrayUnion(...refs.map(r => r.id)), updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    }
    stageOutboxMessage(txn, alert)
  })
  scheduleOutboxDelivery(alert.id)
  const saved = await Promise.all(refs.map(r => r.get()))
  return saved.map(s => toView(s.id, s.data() as RequestDoc))
}

/** Back-compatible single-service submit. */
export async function submitServiceRequest(args: {
  uid: string; callerUid: string; kind: ServiceRequestKind; draftId: string; service: RequestableService
  destinationDraftId?: string | null; note: string
}): Promise<ServiceRequestView> {
  const [r] = await submitServiceRequests({ ...args, services: [args.service] })
  return r
}

// ═══ Listing ═════════════════════════════════════════════════════════════════════════════════════
export const REQUESTS_PAGE = 20

export async function listOrganizerRequests(uid: string, opts: { cursor?: string | null } = {}) {
  let q = col().where('organizerUid', '==', uid).orderBy('createdAt', 'desc').limit(REQUESTS_PAGE + 1)
  if (opts.cursor && isRequestId(opts.cursor)) {
    const c = await col().doc(opts.cursor).get()
    if (c.exists && (c.data() as RequestDoc).organizerUid === uid) q = q.startAfter(c)
  }
  const snap = await q.get()
  const docs = snap.docs.slice(0, REQUESTS_PAGE)
  return {
    requests: docs.map(d => toOrganizerView(toView(d.id, d.data() as RequestDoc))),
    nextCursor: snap.docs.length > REQUESTS_PAGE ? docs[docs.length - 1].id : null,
  }
}

export interface AdminRequestFilters {
  kind: ServiceRequestKind
  status: ServiceRequestStatus | 'all'
  /** Exact organizer uid. */
  organizer?: string | null
  service?: RequestableService | null
  /** Case-insensitive text in the source / destination event name or draft id. */
  event?: string | null
  from?: Date | null
  to?: Date | null
  cursor?: string | null
}
const ADMIN_SCAN_BATCH = 100
const ADMIN_SCAN_LIMIT = 500

/**
 * One indexed query — kind (+ status), createdAt range, newest first — with the organizer / service /
 * event filters applied in memory over a BOUNDED scan (≤ ADMIN_SCAN_LIMIT documents per request), so
 * no index per filter combination is needed. The cursor is the last document EXAMINED; `scanLimited`
 * says older requests were not searched yet.
 */
export async function listAdminRequests(opts: AdminRequestFilters) {
  let q0: FirebaseFirestore.Query = col().where('kind', '==', opts.kind)
  if (opts.status !== 'all') q0 = q0.where('status', '==', opts.status)
  if (opts.from) q0 = q0.where('createdAt', '>=', Timestamp.fromDate(opts.from))
  if (opts.to)   q0 = q0.where('createdAt', '<=', Timestamp.fromDate(opts.to))
  q0 = q0.orderBy('createdAt', 'desc')
  let after: FirebaseFirestore.DocumentSnapshot | null = null
  if (opts.cursor && isRequestId(opts.cursor)) {
    const c = await col().doc(opts.cursor).get()
    if (c.exists) after = c
  }
  const term = (opts.event ?? '').trim().toLowerCase().slice(0, 100)
  const keep = (r: RequestDoc) =>
    (!opts.organizer || r.organizerUid === opts.organizer)
    && (!opts.service || r.service === opts.service)
    && (!term || [r.sourceName, r.sourceDraftId, r.destinationName, r.destinationDraftId].some(v => typeof v === 'string' && v.toLowerCase().includes(term)))
  const rows: ServiceRequestView[] = []
  let last: FirebaseFirestore.QueryDocumentSnapshot | null = null
  let examined = 0, exhausted = false, more = false
  while (examined < ADMIN_SCAN_LIMIT) {
    const want = Math.min(ADMIN_SCAN_BATCH, ADMIN_SCAN_LIMIT - examined)
    const from: FirebaseFirestore.DocumentSnapshot | null = last ?? after
    const batch: FirebaseFirestore.QuerySnapshot = await (from ? q0.startAfter(from) : q0).limit(want).get()
    for (const doc of batch.docs) {
      const r = doc.data() as RequestDoc
      if (!keep(r)) { examined++; last = doc; continue }
      if (rows.length === REQUESTS_PAGE) { more = true; break }
      examined++; last = doc
      rows.push(toView(doc.id, r))
    }
    if (more) break
    if (batch.size < want) { exhausted = true; break }
  }
  const scanLimited = !more && !exhausted
  return { requests: rows, nextCursor: (more || scanLimited) && last ? last.id : null, scanLimited }
}

/** The cap for exactly `quantity` units of a request, from the CURRENT records. */
function capFor(rec: EventRecords, s: ServiceState, quantity: number, exceptId: string): { capPaise: number; parts: ValuationPart[] } | null {
  const v = valuationFor(s.service)(s.lots, s.usedFront, s.removedBack, quantity)
  if (!v) return null
  return { capPaise: Math.max(0, Math.min(v.valuePaise, s.paidPaise - approvedPaiseOf(rec, s.service, exceptId))), parts: v.parts }
}

/** A Super Admin's view of one request: the request plus the CURRENT evidence for the decision. */
export async function getAdminRequest(id: string) {
  if (!isRequestId(id)) return null
  const snap = await col().doc(id).get()
  if (!snap.exists) return null
  const r = snap.data() as RequestDoc
  const rec = await readRecords(plain, r.organizerUid, r.sourceDraftId, await readAggregates(r.organizerUid, r.sourceDraftId)).catch(() => null)
  if (!rec) return { request: toView(snap.id, r), current: null }
  const state = stateOf(rec, r.service)
  const eligibility = eligibilityOf(rec, r.kind, state, { exceptId: id })
  const cap = r.kind === 'refund' && eligibility.eligible ? capFor(rec, state, Math.min(r.quantity, state.ownUnused), id) : null
  return {
    request: toView(snap.id, r),
    current: {
      state, eligibility,
      currentUnusedUnits: state.ownUnused,
      currentUpperBoundPaise: cap?.capPaise ?? null,
      valuation: cap?.parts ?? [],
      approvedPaiseOtherRequests: approvedPaiseOf(rec, r.service, id),
      // Closure / refund-window evidence: when the event closed, when the 24-hour refund window closed,
      // and whether THIS request was submitted inside that window (strictly before the deadline).
      event: (() => {
        const closedAtMs = rec.draft.closedAtMs
        // RD-RRW — the event's CURRENT effective window (shared rule, live document): locked hours, policy, override.
        const eff = rec.draft.windowFacts?.effective ?? null
        const deadline = eff?.deadlineMs ?? null
        // The instant the server JUDGED the submission (its nowMs, recorded on the 'submitted' history
        // entry) — not the commit timestamp, which can land a moment later and would misreport a request
        // accepted just before the deadline as "outside".
        const judged = (r.history ?? []).find(h => h.action === 'submitted')?.at
        const submittedMs = (judged ? Date.parse(judged) : NaN) || tsMs(r.createdAt)
        // The verdict recorded WHEN the request was accepted wins (a later override or a later read of the policy
        // never rewrites it); a request from before the snapshot existed is re-judged against the current window.
        const recorded = r.kind === 'refund' && r.window && typeof r.window.submittedWithinWindow === 'boolean' ? r.window.submittedWithinWindow : null
        return {
          lifecycle: rec.draft.lifecycle,
          closedAt: closedAtMs === null ? null : new Date(closedAtMs).toISOString(),
          refundDeadline: deadline === null ? null : new Date(deadline).toISOString(),
          windowHours: eff?.hours ?? null,
          windowSource: eff?.source ?? null,
          windowOverridden: eff?.overridden === true,
          submittedWithinWindow: r.kind !== 'refund' || submittedMs === null ? null
            : recorded ?? withinRefundWindow(submittedMs, closedAtMs, rec.draft.window),
        }
      })(),
      orders: rec.orders.filter(o => o.status === 'paid').map(o => ({
        orderId: o.orderId, purpose: typeof o.purpose === 'string' ? o.purpose : null, amountPaise: int(o.amountPaise),
        paidAt: isoOf(o.paidAt), couponCode: typeof o.couponCode === 'string' ? o.couponCode : null, discountPaise: int(o.discountPaise),
        paymentId: typeof o.razorpayPaymentId === 'string' ? o.razorpayPaymentId : null,
      })),
    },
  }
}

// ═══ Super Admin decisions ═══════════════════════════════════════════════════════════════════════
export interface DecisionOutcome { request: ServiceRequestView; already: boolean }

function stageDecisionAudit(txn: Transaction, adminUid: string, id: string, r: RequestDoc, action: AdminAuditAction, reason: string, extra: Rec) {
  stageAdminAudit(txn, {
    adminUid, actorRole: 'super_admin',
    action, entityType: 'wallet_service_request', entityId: id, reason,
    metadata: {
      kind: r.kind, service: r.service, quantity: r.quantity, organizerUid: r.organizerUid,
      sourceDraftId: r.sourceDraftId, destinationDraftId: r.destinationDraftId, groupId: r.groupId ?? null, ...extra,
    },
    before: { status: r.status },
  })
}

// ═══ Financial remediation Phase 6 · reversing an approval whose payout did not happen ═══════════════
//
// One transaction over the request, the event's records (draft, live event, licence, counter, ledger,
// requests, orders — readRecords), the draft-keyed licence-refund guard and this service's request lock.
// The EXACT units (ledger.<service>.refunded -= quantity) or capacity (events / licence back to the
// approval's recorded `before`) are restored only when reversalProblem() finds nothing wrong; otherwise
// NOTHING is restored and the request is held as review_required with the reason. Exactly once: the
// request's own status gates it (a reversed request is `already`), and everything is one transaction.

const NO_AGG: Aggregates = { usage: { whatsapp: null, certificates: null, print_badges: null }, storedPhotos: null }

async function stageApprovalReversal(txn: Transaction, a: {
  adminUid: string; id: string; reqRef: FirebaseFirestore.DocumentReference; r: RequestDoc; reason: string
  entry: (x: ServiceRequestHistoryEntry['action'], note: string) => ServiceRequestHistoryEntry
}): Promise<void> {
  const { r, id, reqRef, adminUid, reason } = a
  // Reads (all before any write).
  const rec = await readRecords(inTxn(txn), r.organizerUid, r.sourceDraftId, NO_AGG)
  const inFlight = !!(rec?.ledger?.refundHold || rec?.licence?.refundHold) || await txnLicenceRefundInFlight(txn, r.sourceDraftId)
  const lockSnap = await txn.get(lockRef(r.sourceDraftId, r.service))
  const isCapacity = r.service === 'registrations'
  const parts = Array.isArray(r.valuation) ? r.valuation : []
  const backingOrdersPaid = !!rec && parts.length > 0 && parts.every(p => {
    const oid = String(p.orderId ?? '').split('#')[0]
    return rec.orders.some(o => o.orderId === oid && o.status === 'paid')
  })
  const line = rec && isLedgerService(r.service) ? ledgerLine(rec.ledger, r.service) : null
  const capNow = rec ? currentCapacityFromEvent(rec.eventDoc ?? undefined) : null
  const ev = rec?.eventDoc ?? null
  const problem = !rec ? 'event_not_found' : reversalProblem({
    approvedQuantity: r.quantity,
    ledger: isCapacity || !line ? null : { purchased: line.purchased, consumed: line.consumed, carriedIn: line.carriedIn, carriedOut: line.carriedOut, refunded: line.refunded },
    capacity: isCapacity ? { recordedAfter: r.capacity?.after ?? null, recordedBefore: r.capacity?.before ?? null, now: capNow, sold: rec.sold } : null,
    // The one licence-state rule every seat-adding path uses (suspended / cancelled / refunded / refund in flight).
    licenceActive: !!rec.licence && licenceRegistrationBlock(rec.licence) === null,
    licenceRefundInFlight: inFlight,
    eventEligible: !!rec.slug && !!ev && !isReviewClosed(ev) && rec.draft.lifecycle !== 'archived'
      && !requestIdentityMismatch({ draftId: r.sourceDraftId, slug: rec.slug, liveDraftId: ev.draftId, licenceOrderId: rec.licence?.orderId, licenceForeign: rec.licenceForeign }),
    otherRequestOpen: lockSnap.exists || rec.requests.some(x => x.id !== id && x.service === r.service && x.status === 'submitted'),
    backingOrdersPaid,
    moneyRecorded: typeof r.refundedAmountPaise === 'number' || !!r.processed,
  })

  if (problem) {
    // Held for review: nothing about the entitlement changes; the units / capacity stay retired.
    stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.restoration_review', reason, { problem, entitlementChanged: false })
    txn.update(reqRef, {
      status: 'review_required', restorationReview: { by: adminUid, reason, problem, at: FieldValue.serverTimestamp() },
      history: FieldValue.arrayUnion(a.entry('review_required', `${reason} (reversal refused: ${problem} — nothing was restored)`)),
      updatedAt: FieldValue.serverTimestamp(),
    })
    return
  }

  let reversal: { unitsRestored: number | null; capacityBefore: number | null; capacityAfter: number | null }
  if (isCapacity) {
    const restored = r.capacity!.before
    txn.set(adminDb.doc(`events/${rec!.slug}`), { totalCapacity: restored, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    txn.set(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(rec!.slug!), { capacity: restored, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    reversal = { unitsRestored: null, capacityBefore: capNow, capacityAfter: restored }
  } else {
    txn.set(ledgerRef(r.sourceDraftId), { [r.service]: { refunded: FieldValue.increment(-r.quantity) }, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    reversal = { unitsRestored: r.quantity, capacityBefore: null, capacityAfter: null }
  }
  // P2-8 — a reversed refund no longer blocks a licence refund (no money left, units restored).
  txn.set(serviceRefundGuardRef(r.sourceDraftId), { refundRequestIds: FieldValue.arrayRemove(id), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
  stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.approval_reversed', reason, { ...reversal, approvedAmountPaise: r.approvedAmountPaise, entitlementChanged: true })
  txn.update(reqRef, {
    status: 'reversed', reversal: { by: adminUid, reason, at: FieldValue.serverTimestamp(), ...reversal },
    history: FieldValue.arrayUnion(a.entry('reversed', `${reason} (${isCapacity ? `capacity ${reversal.capacityBefore} → ${reversal.capacityAfter}` : `${r.quantity} unit(s) restored`}; no money was paid)`)),
    updatedAt: FieldValue.serverTimestamp(),
  })
}

/**
 * Phase 6 — reads only: why a Razorpay payout cannot be confirmed (null when the gateway evidence holds).
 * The evidence is the Phase 4 record of the gateway refund (written from Razorpay's own webhook / a
 * read-only reconciliation), never a client-supplied value.
 */
async function txnGatewayPayoutProblem(txn: Transaction, a: { requestId: string; r: RequestDoc; refundId: string; refundedPaise: number }): Promise<string | null> {
  if (!RAZORPAY_REFUND_ID.test(a.refundId)) return 'A Razorpay payout is confirmed by its refund id (rfnd_…).'
  const [g, used] = await Promise.all([
    txn.get(adminDb.collection(GATEWAY_REFUNDS).doc(a.refundId)),
    txn.get(col().where('gatewayRefundId', '==', a.refundId).limit(3)),
  ])
  if (!g.exists) return 'This Razorpay refund has not been recorded from the gateway yet — re-check it from Finance › External Refunds, then try again.'
  const d = g.data() as { status?: string; amountPaise?: number; currency?: string | null; link?: RefundLink }
  if (d.status !== 'processed') return `Razorpay reports this refund as ${d.status ?? 'unknown'} — it is not a completed payout.`
  if (d.currency !== 'INR') return 'The Razorpay refund is not in INR.'
  if (d.amountPaise !== a.refundedPaise) return `The Razorpay refund is ₹${((d.amountPaise ?? 0) / 100).toFixed(2)}, not the amount entered.`
  const l = d.link
  if (!l || l.verification !== 'payment_matches' || l.organizerUid !== a.r.organizerUid) return 'The Razorpay refund is not verifiably of a payment of this organizer.'
  if (l.eventId !== a.r.sourceDraftId && l.eventId !== (a.r.sourceSlug ?? null)) return 'The Razorpay refund is of a payment of another event.'
  if (used.docs.some(x => x.id !== a.requestId)) return 'This Razorpay refund is already recorded on another request.'
  return null
}

/**
 * Phase 6 — the gateway reported a refund FAILED (refund.failed webhook). A service-refund payout made
 * as that Razorpay refund (payout_initiated with this refund id) becomes payout_failed, recorded with the
 * gateway as its source. Idempotent (a redelivery finds the failure already recorded / the status
 * already failed). Nothing else changes: the units stay retired until a Super Admin decides.
 */
export async function recordGatewayPayoutFailure(args: { gatewayRefundId: string; failureReason: string | null }): Promise<{ requestIds: string[] }> {
  if (!RAZORPAY_REFUND_ID.test(args.gatewayRefundId)) return { requestIds: [] }
  const snap = await col().where('gatewayRefundId', '==', args.gatewayRefundId).limit(3).get()
  const moved: string[] = []
  for (const d of snap.docs) {
    const changed = await adminDb.runTransaction(async txn => {
      const s = await txn.get(d.ref)
      const r = s.data() as RequestDoc | undefined
      if (!r || r.kind !== 'refund' || r.status !== 'payout_initiated' || r.payout?.method !== 'razorpay_refund' || r.gatewayRefundId !== args.gatewayRefundId) return false
      if ((r.payoutFailures ?? []).some(f => f.source === 'gateway' && f.gatewayRefundId === args.gatewayRefundId)) return false
      const at = new Date().toISOString()
      const note = `Razorpay reported refund ${args.gatewayRefundId} as FAILED${args.failureReason ? `: ${args.failureReason}` : ''}`
      txn.update(d.ref, {
        status: 'payout_failed',
        payoutFailures: FieldValue.arrayUnion({ at, by: 'gateway', reason: note, source: 'gateway', gatewayRefundId: args.gatewayRefundId }),
        history: FieldValue.arrayUnion({ at, by: 'gateway', role: 'super_admin', action: 'payout_failed', note } satisfies ServiceRequestHistoryEntry),
        updatedAt: FieldValue.serverTimestamp(),
      })
      stageAdminAudit(txn, {
        adminUid: 'system', actorRole: 'system', action: 'wallet_service_request.payout_failed', entityType: 'wallet_service_request', entityId: d.id,
        reason: note, metadata: { source: 'gateway', gatewayRefundId: args.gatewayRefundId, kind: r.kind, service: r.service, quantity: r.quantity, organizerUid: r.organizerUid, sourceDraftId: r.sourceDraftId },
        before: { status: r.status },
      })
      return true
    })
    if (changed) moved.push(d.id)
  }
  return { requestIds: moved }
}

// ═══ RD-PRINT-BILL-P4 · badge refund processing (inside the mark_processed transaction) ════════════
// A badge refund's money is attributed to the paid badge orders its approval was valued from
// (`badgeAllocation`, exact per-order parts). Processed in full (refunded = approved = the verified
// cap), each order gets exactly its part; anything less is attributed proportionally (rounded down),
// so a short refund can never complete an order. Per order, badgeOrderRefunds/{orderId} keeps one
// entry per processed REQUEST (keyed by request id ⇒ a replay adds nothing) and the running totals.
// When an order's processed units AND money reach its full quantity AND net paid (> 0), its bound
// coupon's ORGANIZER count is released once: badgeCoupons/{CODE}/releases/{orderId} is CREATED (a
// second release cannot exist) and the organizer counter goes down by 1. The coupon's global
// `currentUses` is never touched. Partial refunds release nothing. No money moves here.
interface BadgeRefundSummary { orderId: string; units: number; paise: number; fullyRefunded: boolean; couponReleased: boolean }

async function stageBadgeRefundProcessing(txn: Transaction, a: {
  adminUid: string; requestId: string; request: RequestDoc; refundedPaise: number; externalReference: string; reason: string
}): Promise<BadgeRefundSummary[]> {
  const r = a.request
  const alloc = Array.isArray(r.badgeAllocation) ? r.badgeAllocation.filter(p => p && typeof p.orderId === 'string' && int(p.units) > 0) : []
  if (alloc.length === 0 || typeof r.badgeCapPaise !== 'number') {
    throw new ServiceRequestError(409, 'BADGE_ALLOCATION_MISSING', 'This badge refund has no recorded allocation — it requires Super Admin review.')
  }
  const ids = alloc.map(p => p.orderId)
  if (new Set(ids).size !== ids.length || ids.some(x => !ID.test(x))) throw new ServiceRequestError(409, 'BADGE_ALLOCATION_INVALID', 'This badge refund’s allocation is invalid.')
  const valueSum = alloc.reduce((n, p) => n + int(p.valuePaise), 0)
  const full = a.refundedPaise === r.approvedAmountPaise && r.approvedAmountPaise === r.badgeCapPaise && valueSum === r.badgeCapPaise
  const attributed = alloc.map(p => full ? int(p.valuePaise) : valueSum > 0 ? Math.floor((a.refundedPaise * int(p.valuePaise)) / valueSum) : 0)

  // ── reads (1): the orders and their trackers ──
  const [orderSnaps, trackerSnaps] = await Promise.all([
    Promise.all(ids.map(x => txn.get(badgeOrderRef(x)))),
    Promise.all(ids.map(x => txn.get(badgeOrderRefundsRef(x)))),
  ])
  const plans = alloc.map((p, i) => {
    const o = orderSnaps[i].exists ? orderSnaps[i].data() as Rec : undefined
    const bp = o?.badgePurchase
    if (!o || o.purpose !== 'print_badges' || o.status !== 'paid' || o.organizerUid !== r.organizerUid || o.eventId !== r.sourceDraftId || !isConsistentBadgeSnapshot(bp)) {
      throw new ServiceRequestError(409, 'BADGE_ORDER_INVALID', `Badge order ${p.orderId} cannot take this refund — requires Super Admin review.`)
    }
    const t = trackerSnaps[i].exists ? trackerSnaps[i].data() as Rec : {}
    const processed = (t.processed && typeof t.processed === 'object' ? t.processed : {}) as Record<string, unknown>
    const replay = processed[a.requestId] !== undefined
    const units = replay ? int(t.processedUnits) : int(t.processedUnits) + int(p.units)
    const paise = replay ? int(t.processedPaise) : int(t.processedPaise) + attributed[i]
    if (units > bp.quantity || paise > bp.netPaise) {
      throw new ServiceRequestError(409, 'BADGE_REFUND_EXCEEDS', `Badge order ${p.orderId} would be refunded beyond what was bought or paid — requires Super Admin review.`)
    }
    const fullyRefunded = bp.netPaise > 0 && units === bp.quantity && paise === bp.netPaise
    const code = bp.coupon?.code ?? null
    return { orderId: p.orderId, part: p, attributed: attributed[i], replay, units, paise, fullyRefunded, code, bp, alreadyReleased: t.couponReleased === true }
  })
  // ── reads (2): release record + organizer counter, only for orders that now qualify ──
  const releasing = plans.filter(x => x.fullyRefunded && x.code && !x.alreadyReleased)
  const releaseSnaps = await Promise.all(releasing.map(x => txn.get(badgeCouponRef(x.code!).collection(BADGE_COUPON_RELEASES_SUBCOLLECTION).doc(x.orderId))))
  const counterSnaps = await Promise.all(releasing.map(x => txn.get(badgeCouponOrganizerCounterRef(x.code!, r.organizerUid))))

  // ── writes ──
  const at = new Date().toISOString()
  const released = new Set<string>()
  releasing.forEach((x, i) => {
    if (releaseSnaps[i].exists) { released.add(x.orderId); return }            // released before: mark only
    const count = counterSnaps[i].exists ? (counterSnaps[i].data() as Rec).count : undefined
    const canDecrement = typeof count === 'number' && Number.isInteger(count) && count >= 1
    txn.create(releaseSnaps[i].ref, {
      orderId: x.orderId, organizerUid: r.organizerUid, eventId: r.sourceDraftId, code: x.code,
      requestId: a.requestId, releasedBy: a.adminUid, counterBefore: typeof count === 'number' ? count : null,
      counterDecremented: canDecrement, releasedAt: FieldValue.serverTimestamp(),
    })
    if (canDecrement) txn.set(counterSnaps[i].ref, { count: FieldValue.increment(-1), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    stageAdminAudit(txn, {
      adminUid: a.adminUid, actorRole: 'super_admin', action: 'badge_coupon.organizer_usage_released',
      entityType: 'badge_coupon', entityId: x.code!, reason: a.reason,
      metadata: { orderId: x.orderId, organizerUid: r.organizerUid, requestId: a.requestId, counterDecremented: canDecrement, globalUsesUnchanged: true },
      before: { organizerCount: typeof count === 'number' ? count : null },
      after: { organizerCount: canDecrement ? (count as number) - 1 : (typeof count === 'number' ? count : null) },
      correlation: { orderId: x.orderId, requestId: a.requestId },
    })
    released.add(x.orderId)
  })
  for (const x of plans) {
    if (x.replay && !released.has(x.orderId)) continue
    txn.set(badgeOrderRefundsRef(x.orderId), {
      orderId: x.orderId, organizerUid: r.organizerUid, eventId: r.sourceDraftId,
      quantity: x.bp.quantity, netPaise: x.bp.netPaise, couponCode: x.code,
      ...(x.replay ? {} : { processed: { [a.requestId]: { units: int(x.part.units), paise: x.attributed, externalReference: a.externalReference, at } } }),
      processedUnits: x.units, processedPaise: x.paise, fullyRefunded: x.fullyRefunded,
      ...(released.has(x.orderId) ? { couponReleased: true } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
  }
  return plans.map(x => ({ orderId: x.orderId, units: x.units, paise: x.paise, fullyRefunded: x.fullyRefunded, couponReleased: released.has(x.orderId) || x.alreadyReleased }))
}

export async function decideServiceRequest(args: {
  adminUid: string; id: string; action: ServiceRequestAction; reason: string
  approvedAmountPaise?: number | null; externalReference?: string | null
  /** S2 — mark_processed only: the money actually refunded outside RegisterDesk (≤ approved). */
  refundedAmountPaise?: number | null
  /** Phase 6 — mark_payout_initiated / mark_processed: how the payout was made. */
  payoutMethod?: PayoutMethod | null
}): Promise<DecisionOutcome> {
  const { adminUid, id, action, reason } = args
  if (!isRequestId(id)) throw new ServiceRequestError(404, 'REQUEST_NOT_FOUND', 'Request not found.')
  const reqRef = col().doc(id)

  // Aggregates (usage, stored photos) are read before the transaction; the transaction re-reads every
  // document, so units consumed in between still refuse the approval.
  const pre = await reqRef.get()
  if (!pre.exists) throw new ServiceRequestError(404, 'REQUEST_NOT_FOUND', 'Request not found.')
  const preDoc = pre.data() as RequestDoc
  const agg = action === 'approve' ? await readAggregates(preDoc.organizerUid, preDoc.sourceDraftId) : null

  let noticeId: string | null = null
  const already = await adminDb.runTransaction(async txn => {
    noticeId = null
    const snap = await txn.get(reqRef)
    if (!snap.exists) throw new ServiceRequestError(404, 'REQUEST_NOT_FOUND', 'Request not found.')
    const r = snap.data() as RequestDoc
    const t = decisionTransition(r.kind, r.status, action)
    if (t === 'already') {
      if (action === 'mark_processed' && args.externalReference && r.externalReference !== args.externalReference) {
        throw new ServiceRequestError(409, 'ALREADY_PROCESSED', `Already processed with reference ${r.externalReference}.`)
      }
      // S2 — a replay with the same reference but a DIFFERENT refunded amount is a conflict, not a no-op.
      if (action === 'mark_processed' && typeof args.refundedAmountPaise === 'number' && typeof r.refundedAmountPaise === 'number' && r.refundedAmountPaise !== args.refundedAmountPaise) {
        throw new ServiceRequestError(409, 'ALREADY_PROCESSED', `Already recorded as ₹${(r.refundedAmountPaise / 100).toFixed(2)} refunded with reference ${r.externalReference}.`)
      }
      return true
    }
    // Reads before any write (a Firestore transaction rule): the lock this request holds, if any.
    const lock = r.status === 'submitted' ? lockRef(r.sourceDraftId, r.service) : null
    const lockSnap = lock ? await txn.get(lock) : null
    const releaseLock = () => { if (lock && lockSnap?.exists && lockSnap.get('requestId') === id) txn.delete(lock) }
    if (t === 'refuse') throw new ServiceRequestError(409, 'INVALID_STATE', `A ${r.kind === 'refund' ? 'refund' : 'carry-forward'} request that is ${r.status} cannot be ${action === 'mark_processed' ? 'marked processed' : `${targetStatus(action)}`}.`)

    const now = new Date().toISOString()
    const entry = (a: ServiceRequestHistoryEntry['action'], note: string): ServiceRequestHistoryEntry => ({ at: now, by: adminUid, role: 'super_admin', action: a, note })
    // RD-NOTIFY-01 — the organizer hears about every decision on THEIR request (in-app + email),
    // staged as the LAST write of each branch below, in this same transaction. The id is
    // request + decision, and a replay never reaches a branch (`already`), so it is sent once.
    // Only a REJECTION shares the admin's reason; approve / process notes stay internal.
    const notify = (decision: ServiceRequestDecision, note: string | null) => {
      const m = serviceRequestDecisionNotice({
        requestId: id, decision, kind: r.kind, service: r.service, quantity: r.quantity, eventName: r.sourceName ?? '',
        draftId: r.sourceDraftId, organizerUid: r.organizerUid, note, when: istNow(),
      })
      noticeId = m.id
      stageOutboxMessage(txn, m)
    }

    if (action === 'reject') {
      releaseLock()
      if (r.kind === 'refund') {
        // P2-8 — only approved / processed refunds keep blocking a licence refund.
        txn.set(serviceRefundGuardRef(r.sourceDraftId), { refundRequestIds: FieldValue.arrayRemove(id), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      }
      stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.rejected', reason, {})
      txn.update(reqRef, {
        status: 'rejected', decision: { action: 'rejected', by: adminUid, reason, at: FieldValue.serverTimestamp() },
        history: FieldValue.arrayUnion(entry('rejected', reason)), updatedAt: FieldValue.serverTimestamp(),
      })
      notify('rejected', reason)
      return false
    }

    // UCR-1 — a payout RegisterDesk issued at Razorpay (serviceRefundGateway) is completed only by the gateway's own
    // answers; it is never also recorded by hand (a manual record could double-count the same money).
    if (r.gateway?.entries?.length && r.status === 'payout_initiated' && (action === 'mark_payout_initiated' || action === 'mark_processed' || action === 'mark_payout_failed')) {
      throw new ServiceRequestError(409, 'GATEWAY_PAYOUT_ACTIVE', 'This refund is being paid through Razorpay by RegisterDesk. Use "Process through Razorpay" to resume it; it completes when Razorpay confirms.')
    }

    // ═══ Financial remediation Phase 6 · payout tracking and reversible approvals ═══════════════════
    if (action === 'mark_payout_initiated') {
      const method = args.payoutMethod
      if (!isPayoutMethod(method)) throw new ServiceRequestError(400, 'PAYOUT_METHOD_REQUIRED', "Choose the payout method: 'manual_bank' or 'razorpay_refund'.")
      const ref = args.externalReference ?? null
      if (method === 'razorpay_refund' && (!ref || !RAZORPAY_REFUND_ID.test(ref))) {
        throw new ServiceRequestError(400, 'GATEWAY_REFUND_ID_REQUIRED', 'A Razorpay payout is identified by its refund id (rfnd_…).')
      }
      stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.payout_initiated', reason, { method, reference: ref, attempt: (r.payoutFailures?.length ?? 0) + 1 })
      txn.update(reqRef, {
        status: 'payout_initiated', payout: { method, reference: ref, by: adminUid, at: FieldValue.serverTimestamp() },
        gatewayRefundId: method === 'razorpay_refund' ? ref : null,
        history: FieldValue.arrayUnion(entry('payout_initiated', `${reason} (${method === 'razorpay_refund' ? 'Razorpay refund' : 'bank transfer'}${ref ? ` · ${ref}` : ''} — not yet confirmed)`)),
        updatedAt: FieldValue.serverTimestamp(),
      })
      return false
    }

    if (action === 'mark_payout_failed') {
      const failure = { at: now, by: adminUid, reason, source: 'super_admin' as const, gatewayRefundId: r.gatewayRefundId ?? null }
      stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.payout_failed', reason, { method: r.payout?.method ?? null, reference: r.payout?.reference ?? null, source: 'super_admin' })
      txn.update(reqRef, {
        status: 'payout_failed', payoutFailures: FieldValue.arrayUnion(failure),
        history: FieldValue.arrayUnion(entry('payout_failed', `${reason} (the units stay retired until the approval is reversed or the payout is retried)`)),
        updatedAt: FieldValue.serverTimestamp(),
      })
      return false
    }

    if (action === 'reverse_approval') {
      await stageApprovalReversal(txn, { adminUid, id, reqRef, r, reason, entry })
      return false
    }

    if (action === 'mark_processed') {
      const ref = args.externalReference
      if (!ref) throw new ServiceRequestError(400, 'EXTERNAL_REFERENCE_REQUIRED', 'Enter the external refund reference.')
      // S2 — the amount actually refunded is recorded with the reference; the approved amount is never touched.
      const refundedProblem = refundedAmountProblem(args.refundedAmountPaise, r.approvedAmountPaise)
      if (refundedProblem) throw new ServiceRequestError(400, 'REFUNDED_AMOUNT_INVALID', refundedProblem)
      const refunded = args.refundedAmountPaise as number
      // Phase 6 — a RAZORPAY payout is processed only on the gateway's own evidence: the recorded
      // (Phase 4) gateway refund, processed, in INR, for exactly this amount, of a payment of THIS event's
      // organizer, and not already used by another request. A bank transfer keeps the existing rule (the
      // Super Admin records the bank reference and the amount); the two are never mixed.
      const method: PayoutMethod = args.payoutMethod ?? r.payout?.method ?? 'manual_bank'
      if (!isPayoutMethod(method)) throw new ServiceRequestError(400, 'PAYOUT_METHOD_INVALID', 'Unknown payout method.')
      // A payout started as a Razorpay refund is never confirmed as a bank transfer (or the reverse).
      if (r.payout?.method && r.payout.method !== method) {
        throw new ServiceRequestError(409, 'PAYOUT_METHOD_MISMATCH', `This payout was started as a ${r.payout.method === 'razorpay_refund' ? 'Razorpay refund' : 'bank transfer'}; confirm it the same way, or record it as failed and start a new payout.`)
      }
      if (method === 'razorpay_refund') {
        const problem = await txnGatewayPayoutProblem(txn, { requestId: id, r, refundId: ref, refundedPaise: refunded })
        if (problem) throw new ServiceRequestError(409, 'GATEWAY_REFUND_UNVERIFIED', problem)
      }
      // RD-PRINT-BILL-P4 — badge refunds: per-order refund tracking + the organizer coupon release.
      // Reads happen here, before the first write of this branch.
      const badge = r.service === 'print_badges' && r.kind === 'refund'
        ? await stageBadgeRefundProcessing(txn, { adminUid, requestId: id, request: r, refundedPaise: refunded, externalReference: ref, reason })
        : null
      stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.processed', reason, { approvedAmountPaise: r.approvedAmountPaise, refundedAmountPaise: refunded, externalReference: ref, ...(badge ? { badgeOrders: badge } : {}) })
      txn.update(reqRef, {
        status: 'processed', externalReference: ref, refundedAmountPaise: refunded,
        ...(method === 'razorpay_refund' ? { gatewayRefundId: ref } : {}),
        processed: { by: adminUid, reason, externalReference: ref, refundedAmountPaise: refunded, payoutMethod: method, at: FieldValue.serverTimestamp() },
        history: FieldValue.arrayUnion(entry('processed', `${reason} (₹${(refunded / 100).toFixed(2)} refunded of ₹${((r.approvedAmountPaise ?? 0) / 100).toFixed(2)} approved · reference ${ref})`)), updatedAt: FieldValue.serverTimestamp(),
      })
      notify('processed', `₹${(refunded / 100).toFixed(2)} refunded · reference ${ref}`)
      return false
    }

    // ── approve: rebuild the service state from the records, inside the transaction ──
    // RD-INTEG · D2 / RD-PHOTO-01 — a photo refund or carry-forward LOWERS the source event's paid
    // photo capacity, and uploads stay open after closure. The photo count is re-read INSIDE the
    // transaction and the event's photo lock document is read here and written below — the same
    // document every upload reservation writes — so an upload and this approval serialise: photos
    // reserved since the evidence was shown are counted as used and the approval refuses ("units
    // changed"), and no upload can take a unit this approval removes.
    const photoMove = r.service === 'media'
    // The gate's own counter (and the lock it serialises on), plus a re-count of the assets: the
    // larger is used, so a refund can never treat a photo that holds capacity as unused.
    const photoCap = photoMove ? await txnReadPhotoCapacity(txn, r.organizerUid, r.sourceDraftId) : null
    const photoHeld = photoCap?.used ?? 0
    // Financial remediation Phase 8 — the delivered-photo history, read in THIS transaction (deletions
    // write the same lock document, so a deletion and this approval serialise; a delivery changes
    // neither held nor delivered-then-deleted, so it cannot change the answer).
    const aggNow: Aggregates = photoMove
      ? {
          ...agg!, storedPhotos: Math.max(photoHeld, (await txn.get(storedPhotosQuery(r.organizerUid, r.sourceDraftId))).data().count),
          photoConsumption: await txnReadPhotoConsumption(txn, r.organizerUid, r.sourceDraftId),
        }
      : agg!
    const photoDeliveryInit = photoCap ? await txnDeliveryInit(txn, r.organizerUid, r.sourceDraftId, photoCap.lockSnap, photoCap.anyAssetEver) : null
    const rec = await readRecords(inTxn(txn), r.organizerUid, r.sourceDraftId, aggNow)
    if (!rec) throw new ServiceRequestError(409, 'EVENT_NOT_FOUND', 'The source event no longer exists.')
    // RD-SA-COMMERCE-P1 — a licence refund in flight holds this event's units / capacity (read in THIS
    // transaction: the ledger and the licence it writes). Moving them now could refund them twice.
    // P2-8 — and the draft-keyed guard the claim writes, so an event with no URL slug is covered too.
    if (rec.ledger?.refundHold || rec.licence?.refundHold || await txnLicenceRefundInFlight(txn, r.sourceDraftId)) {
      throw new ServiceRequestError(409, 'LICENCE_REFUND_IN_PROGRESS', 'A licence refund for this event is in progress. Decide this request after it has finished.')
    }
    // OP-A3 · LIC-1 — never approve units whose payment is reversed (or awaiting review) at the gateway
    if (reversalBlocksServiceRequests(rec.ledger) || reversalBlocksServiceRequests(rec.licence)) {
      throw new ServiceRequestError(409, 'PAYMENT_REVERSAL_REVIEW', PAYMENT_REVERSAL_REFUSAL)
    }
    // P1 — the same canonical identity as the licence-refund claim (fail closed).
    if (requestIdentityMismatch({ draftId: r.sourceDraftId, slug: rec.slug, liveDraftId: rec.eventDoc?.draftId, licenceOrderId: rec.licence?.orderId, licenceForeign: rec.licenceForeign })) {
      throw new ServiceRequestError(409, 'EVENT_IDENTITY_MISMATCH', IDENTITY_MISMATCH_MESSAGE)
    }
    const destRef = r.destinationDraftId ? draftRef(r.organizerUid, r.destinationDraftId) : null
    const destLedgerRef = r.destinationDraftId ? ledgerRef(r.destinationDraftId) : null
    const [destDraftSnap, destLedgerSnap] = await Promise.all([
      destRef ? txn.get(destRef) : Promise.resolve(null),
      destLedgerRef ? txn.get(destLedgerRef) : Promise.resolve(null),
    ])
    // RD-CLOSE — the destination's live event, read in THIS transaction (a concurrent close or
    // unpublish re-runs the approval against the new state).
    const destSlug = destDraftSnap?.exists ? destSlugOf(destDraftSnap.data() as Rec, destDraftSnap.id) : null
    const destLiveSnap = destSlug ? await txn.get(adminDb.collection('events').doc(destSlug)) : null
    // P2-8 — a carry-forward never moves units INTO an event whose licence refund is in flight: the
    // destination ledger's hold, or the destination's draft-keyed guard (which the claim writes —
    // a claim committing after this read re-runs this approval).
    if (r.kind === 'carry_forward' && r.destinationDraftId && (
      (destLedgerSnap?.exists && (destLedgerSnap.data() as ServiceLedgerDoc).refundHold)
      || await txnLicenceRefundInFlight(txn, r.destinationDraftId))) {
      throw new ServiceRequestError(409, 'LICENCE_REFUND_IN_PROGRESS', 'A licence refund for the destination event is in progress. Decide this request after it has finished.')
    }
    if (r.kind === 'carry_forward' && r.destinationDraftId && await destinationIdentityMismatch(inTxn(txn), r.organizerUid, r.destinationDraftId)) {
      throw new ServiceRequestError(409, 'EVENT_IDENTITY_MISMATCH', IDENTITY_MISMATCH_MESSAGE)
    }
    const state = stateOf(rec, r.service)
    const e = eligibilityOf(rec, r.kind, state, { exceptId: id })        // no windowAt: a submission rule
    if (!e.eligible) throw new ServiceRequestError(409, e.code, `Cannot approve: ${e.reason}`)
    if (e.quantity < r.quantity) {
      throw new ServiceRequestError(409, 'UNITS_CHANGED', `Only ${e.quantity} unused unit(s) remain (the request was for ${r.quantity}). Reject it so the organizer can submit again.`)
    }

    if (r.kind === 'refund') {
      const cap = capFor(rec, state, r.quantity, id)
      if (!cap) throw new ServiceRequestError(409, 'LEDGER_UNRECONCILED', 'Cannot approve: the unused units do not match the paid purchase lines.')
      const amt = args.approvedAmountPaise
      if (typeof amt !== 'number' || !Number.isInteger(amt) || amt < 1) {
        throw new ServiceRequestError(400, 'AMOUNT_REQUIRED', 'Enter the amount to refund (in rupees, more than zero).')
      }
      // UCR-1 — a request carrying the 2% deduction is approved at most at its NET: the deduction of the cap verified
      // NOW, and never above the net the organizer was shown (a deduction is never charged twice, never re-priced up).
      const limit = r.deduction ? Math.min(r.deduction.netPaise, cap.capPaise - refundDeductionPaise(cap.capPaise)) : cap.capPaise
      if (amt > limit) throw new ServiceRequestError(400, 'AMOUNT_ABOVE_LIMIT', `The amount cannot exceed the verified refundable amount for these units (₹${(limit / 100).toFixed(2)}${r.deduction ? ` after the ${r.deduction.percent}% deduction` : ''}).`)
      // UCR-1 — the approved money attributed to the purchase lines behind the cap (exact sum), for a server-side payout.
      const nets = allocateProportionally(amt, cap.parts.map(p => p.valuePaise))
      const gatewayAllocation = r.deduction
        ? cap.parts.map((p, n) => ({ lineId: p.orderId, orderId: p.orderId.split('#')[0], units: p.units, grossPaise: p.valuePaise, netPaise: nets[n] }))
        : null
      releaseLock()
      if (photoMove) txnTouchPhotoLock(txn, r.organizerUid, r.sourceDraftId, 'refund', aggNow.storedPhotos ?? photoHeld, photoDeliveryInit)
      // S4 — a capacity refund records the event's enforced capacity before / refunded / after, from the
      // values read in THIS transaction, on the request and in the audit row.
      let capacity: CapacityRefundRecord | null = null
      if (r.service === 'registrations') {
        // Capacity refund: the event's enforced capacity drops by the refunded units — never below
        // registrations taken or the free allowance (the eligibility above guarantees both).
        const capNow = currentCapacityFromEvent(rec.eventDoc ?? undefined)
        if (!rec.slug || capNow === null) throw new ServiceRequestError(409, 'NOT_APPLICABLE', 'Cannot approve: the event has no enforced capacity.')
        const next = capNow - r.quantity
        if (next < (rec.sold ?? 0)) throw new ServiceRequestError(409, 'UNITS_CHANGED', 'Cannot approve: capacity would fall below registrations taken.')
        capacity = { before: capNow, refunded: r.quantity, after: next }
        txn.set(adminDb.doc(`events/${rec.slug}`), { totalCapacity: next, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
        if (rec.licence) txn.set(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(rec.slug), { capacity: next, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      } else {
        txn.set(ledgerRef(r.sourceDraftId), { [r.service]: { refunded: FieldValue.increment(r.quantity) }, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      }
      stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.approved', reason, { approvedAmountPaise: amt, upperBoundPaise: cap.capPaise, valuation: cap.parts, ...(capacity ? { capacityBefore: capacity.before, capacityRefunded: capacity.refunded, capacityAfter: capacity.after } : {}) })
      txn.update(reqRef, {
        status: 'approved', approvedAmountPaise: amt,
        ...(capacity ? { capacity } : {}),
        // RD-PRINT-BILL-P4 — the exact per-order parts behind this cap (badge refunds only).
        ...(r.service === 'print_badges' ? { badgeAllocation: cap.parts, badgeCapPaise: cap.capPaise } : {}),
        ...(gatewayAllocation ? { gatewayAllocation } : {}),
        decision: { action: 'approved', by: adminUid, reason, at: FieldValue.serverTimestamp() },
        history: FieldValue.arrayUnion(entry('approved', `${reason} (₹${(amt / 100).toFixed(2)} approved; not yet refunded${capacity ? ` · capacity ${capacity.before} → ${capacity.after}` : ''})`)),
        updatedAt: FieldValue.serverTimestamp(),
      })
      notify('approved', `₹${(amt / 100).toFixed(2)} approved — the refund itself is made separately`)
      return false
    }

    // carry-forward (ledger services only — requestEligibility refuses capacity)
    if (!isLedgerService(r.service) || !destDraftSnap || !destDraftSnap.exists || !destLedgerRef || !destLedgerSnap) {
      throw new ServiceRequestError(409, 'DESTINATION_INVALID', 'The destination event no longer exists.')
    }
    const dest = destinationFacts(r.organizerUid, destDraftSnap.id, destDraftSnap.data() as Rec, destLiveSnap?.exists ? destLiveSnap.data() as Rec : null)
    const p = destinationProblem(dest, r.sourceDraftId)
    if (p) throw new ServiceRequestError(409, 'DESTINATION_INVALID', p)
    if (destLedgerSnap.exists && (destLedgerSnap.data() as ServiceLedgerDoc).organizerUid !== r.organizerUid) {
      throw new ServiceRequestError(409, 'LEDGER_OWNER_MISMATCH', 'The destination event’s allowance belongs to another account.')
    }
    // RD-PHOTO-01 — photo units carried INTO an event count toward its 3,000 maximum too.
    if (photoMove) {
      const destNet = paidPhotoCapacity(destLedgerSnap.exists ? (destLedgerSnap.data() as ServiceLedgerDoc).media : undefined)
      const fits = checkPhotoPurchase(destNet, r.quantity)
      if (!fits.ok) throw new ServiceRequestError(409, 'PHOTO_CAPACITY_EXCEEDED', `Cannot approve: ${fits.message}`)
    }
    releaseLock()
    if (photoMove) txnTouchPhotoLock(txn, r.organizerUid, r.sourceDraftId, 'carry_forward', aggNow.storedPhotos ?? photoHeld, photoDeliveryInit)
    stageDecisionAudit(txn, adminUid, id, r, 'wallet_service_request.approved', reason, {})
    txn.set(ledgerRef(r.sourceDraftId), { [r.service]: { carriedOut: FieldValue.increment(r.quantity) }, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    txn.set(destLedgerRef, {
      draftId: dest.draftId, organizerUid: r.organizerUid,
      [r.service]: { carriedIn: FieldValue.increment(r.quantity) }, updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    txn.update(reqRef, {
      status: 'approved',
      decision: { action: 'approved', by: adminUid, reason, at: FieldValue.serverTimestamp() },
      history: FieldValue.arrayUnion(entry('approved', `${reason} (${r.quantity} unit(s) moved to ${dest.name})`)),
      updatedAt: FieldValue.serverTimestamp(),
    })
    notify('approved', `${r.quantity} unit(s) moved to ${dest.name}`)
    return false
  })
  if (!already && noticeId) scheduleOutboxDelivery(noticeId)
  const after = await reqRef.get()
  return { request: toView(id, after.data() as RequestDoc), already }
}

// ═══ Refund-history S3 · refund reconciliation (READ-ONLY) ═══════════════════════════════════════
// Compares, per event + service: the approved / recorded refund REQUESTS, the money recorded as
// actually refunded, and the canonical ledger `refunded` counter (WhatsApp, certificates, photos).
// Registration-capacity refunds are checked against their own before / refunded / after record (S4).
// It never writes: no ledger, request or money is touched, and approval is never treated as settlement.

export type RefundReconCode =
  | 'LEDGER_REFUNDED_MISMATCH'   // Σ approved refund quantities ≠ ledger.refunded
  | 'CAPACITY_ARITHMETIC'        // before − refunded ≠ after, or refunded ≠ the request's quantity
  | 'CAPACITY_NOT_RECORDED'      // a capacity refund approved before S4 (no before/after on record)
  | 'REFUNDED_EXCEEDS_APPROVED'  // a recorded refund above the approved amount (must never happen)
  | 'REFUNDED_AMOUNT_NOT_RECORDED' // processed before S2: the actual amount was never recorded
  | 'PARTIALLY_REFUNDED'         // recorded refund below the approved amount

export interface RefundReconFinding {
  code: RefundReconCode
  confidence: 'confirmed' | 'probable' | 'inconclusive'
  organizerUid: string; sourceDraftId: string; service: RequestableService; requestId: string | null
  detail: Record<string, string | number | boolean | null>
}

export interface RefundReconRow {
  requestId: string; organizerUid: string; sourceDraftId: string; eventName: string; service: RequestableService
  status: 'approved' | 'processed'
  approvedQuantity: number; approvedAmountPaise: number | null
  /** Quantity refunded: the units leave the event at approval, so it equals the approved quantity once processed. */
  refundedQuantity: number | null; refundedAmountPaise: number | null
  /** Approved but not (fully) refunded yet; null when the actual amount was never recorded (pre-S2). */
  outstandingPaise: number | null
  submittedAt: string | null; approvedAt: string | null; processedAt: string | null
  capacity: CapacityRefundRecord | null
}

const RECON_PAGE = 50
export async function reconcileServiceRefunds(opts: { cursor?: string | null; limit?: number | null } = {}) {
  const limit = Math.min(Math.max(Math.trunc(Number(opts.limit) || RECON_PAGE), 1), 100)
  let q = col().where('kind', '==', 'refund').where('status', 'in', [...REFUND_UNITS_RETIRED_STATUSES]).orderBy('createdAt', 'desc').limit(limit + 1)
  if (opts.cursor && isRequestId(opts.cursor)) {
    const c = await col().doc(opts.cursor).get()
    if (c.exists) q = q.startAfter(c)
  }
  const snap = await q.get()
  const docs = snap.docs.slice(0, limit)
  const rows: RefundReconRow[] = []
  const findings: RefundReconFinding[] = []
  const groups = new Map<string, { organizerUid: string; draftId: string; service: RequestableService }>()
  for (const d of docs) {
    const r = d.data() as RequestDoc
    const approved = typeof r.approvedAmountPaise === 'number' ? r.approvedAmountPaise : null
    const refunded = typeof r.refundedAmountPaise === 'number' ? r.refundedAmountPaise : null
    const processed = r.status === 'processed'
    const outstanding = approved === null ? null : !processed ? approved : refunded === null ? null : Math.max(0, approved - refunded)
    rows.push({
      requestId: d.id, organizerUid: r.organizerUid, sourceDraftId: r.sourceDraftId, eventName: r.sourceName, service: r.service,
      status: processed ? 'processed' : 'approved',
      approvedQuantity: r.quantity, approvedAmountPaise: approved,
      refundedQuantity: processed ? r.quantity : null, refundedAmountPaise: refunded, outstandingPaise: outstanding,
      submittedAt: isoOf(r.createdAt), approvedAt: isoOf(r.decision?.at), processedAt: isoOf(r.processed?.at),
      capacity: r.capacity && typeof r.capacity.before === 'number' ? r.capacity : null,
    })
    const base = { organizerUid: r.organizerUid, sourceDraftId: r.sourceDraftId, service: r.service, requestId: d.id }
    if (processed && refunded === null) findings.push({ ...base, code: 'REFUNDED_AMOUNT_NOT_RECORDED', confidence: 'inconclusive', detail: { approvedPaise: approved, note: 'Processed before the actual amount was recorded — not assumed to equal the approval.' } })
    if (processed && refunded !== null && approved !== null && refunded > approved) findings.push({ ...base, code: 'REFUNDED_EXCEEDS_APPROVED', confidence: 'confirmed', detail: { approvedPaise: approved, refundedPaise: refunded } })
    if (processed && refunded !== null && approved !== null && refunded < approved) findings.push({ ...base, code: 'PARTIALLY_REFUNDED', confidence: 'probable', detail: { approvedPaise: approved, refundedPaise: refunded, outstandingPaise: approved - refunded } })
    if (r.service === 'registrations') {
      const c = r.capacity
      if (!c || typeof c.before !== 'number') findings.push({ ...base, code: 'CAPACITY_NOT_RECORDED', confidence: 'inconclusive', detail: { quantity: r.quantity, note: 'Approved before capacity before/after was recorded.' } })
      else if (c.before - c.refunded !== c.after || c.refunded !== r.quantity) findings.push({ ...base, code: 'CAPACITY_ARITHMETIC', confidence: 'confirmed', detail: { capacityBefore: c.before, capacityRefunded: c.refunded, capacityAfter: c.after, requestQuantity: r.quantity } })
    } else {
      groups.set(`${r.sourceDraftId}__${r.service}`, { organizerUid: r.organizerUid, draftId: r.sourceDraftId, service: r.service })
    }
  }
  // Ledger services: Σ quantity of EVERY approved/processed refund for the event + service (not just this
  // page) against the ledger's own refunded counter — the only writer of which is the approval.
  for (const g of groups.values()) {
    const [ledgerSnap, reqs] = await Promise.all([
      ledgerRef(g.draftId).get(),
      col().where('sourceDraftId', '==', g.draftId).limit(500).get(),
    ])
    const sum = reqs.docs.map(x => x.data() as RequestDoc)
      .filter(x => x.kind === 'refund' && x.service === g.service && unitsRetiredStatus(x.status))
      .reduce((n, x) => n + x.quantity, 0)
    const ledger = ledgerSnap.exists ? ledgerSnap.data() as ServiceLedgerDoc : undefined
    const ledgerRefunded = ledgerLine(ledger, g.service as 'whatsapp' | 'certificates' | 'media' | 'print_badges').refunded
    if (ledger && ledger.organizerUid !== g.organizerUid) {
      findings.push({ organizerUid: g.organizerUid, sourceDraftId: g.draftId, service: g.service, requestId: null, code: 'LEDGER_REFUNDED_MISMATCH', confidence: 'confirmed', detail: { note: 'The ledger belongs to another organizer.' } })
    } else if (sum !== ledgerRefunded) {
      findings.push({ organizerUid: g.organizerUid, sourceDraftId: g.draftId, service: g.service, requestId: null, code: 'LEDGER_REFUNDED_MISMATCH', confidence: 'confirmed', detail: { approvedRefundUnits: sum, ledgerRefunded, requestsTruncated: reqs.size >= 500 } })
    }
  }
  return {
    rows, findings, scanned: docs.length, groupsChecked: groups.size,
    nextCursor: snap.docs.length > limit ? docs[docs.length - 1].id : null,
    complete: snap.docs.length <= limit,
  }
}

// ═══ Super Admin: the SAME per-service figures the organizer's event Wallet shows ═════════════════
/** RD-INTEG — one figure set per service, derived by stateOf (the organizer Wallet's own SSOT). */
export interface AdminServiceFigures {
  purchased: number; used: number | null; remaining: number | null
  carriedIn: number; carriedOut: number; refunded: number
  /** Unused units of this event's own purchase — the only refundable / carryable units. */
  refundableUnits: number
  paidPaise: number
  problem: string | null
}
export async function getAdminServiceFigures(uid: string, draftId: string): Promise<Record<RequestableService, AdminServiceFigures> | null> {
  if (!ID.test(draftId) || !ID.test(uid)) return null
  const rec = await readRecords(plain, uid, draftId, await readAggregates(uid, draftId)).catch(() => null)
  if (!rec) return null
  return Object.fromEntries(REQUESTABLE_SERVICES.map(service => {
    const s = stateOf(rec, service)
    return [service, {
      purchased: s.purchased, used: s.used, remaining: s.remaining,
      carriedIn: s.carriedIn, carriedOut: s.carriedOut, refunded: s.refunded,
      refundableUnits: s.ownUnused, paidPaise: s.paidPaise, problem: s.problem?.reason ?? null,
    }]
  })) as Record<RequestableService, AdminServiceFigures>
}
