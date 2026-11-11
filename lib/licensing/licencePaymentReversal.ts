// OP-A3 · LIC-1 — records an EXTERNAL refund / chargeback of a licence-family payment against the entitlement it
// bought, and the Super Admin review of it. Server-only. The rules (what is held / blocked, and when) are pure:
// lib/licensing/paymentReversalRules.ts.
//
// ═══ WHAT COUNTS AS EVIDENCE (and why no fresh Razorpay lookup is made here) ═══════════════════════════
//   • REFUNDS — only a HMAC-verified `refund.processed` event, and only AFTER the registration webhook recorded it in the
//     gateway-refund records (lib/payments/gatewayRefunds; the same delivery, earlier). In THIS transaction:
//       - the refund's own record must exist and name THIS payment — missing ⇒ THROW (the delivery is retried);
//         naming another payment ⇒ refused, nothing written;
//       - the refunded amount is the payment's PROCESSED total (gatewayRefundPayments.totals.processedPaise): the sum of
//         every distinct refund id whose recorded status is `processed` — one value per refund id (a redelivery never
//         adds twice), statuses only move UP (a late pending / failed never lowers a processed refund). A created /
//         pending refund is a request, never counted;
//       - problems recorded on the refund (currency mismatch, amount / payment changed between events, refunds that
//         exceed the charge, an unknown status) are carried onto the entry and keep the Super Admin review open.
//     The same path is fed by the Super Admin "reconcile" action, whose read-only Razorpay refund-list lookup records
//     refunds a webhook never delivered (the freshness backstop; mocked in tests — no real call is made here).
//   • DISPUTES — a HMAC-verified `payment.dispute.*` event (created / under review / action required / won / lost /
//     closed). Evidence is kept PER DISPUTE ID; won and lost are terminal (a late "created" never re-opens one), a loss
//     is final, and a "won" carrying any payload problem — or a "closed" without a stated outcome — never releases.
//     A dispute payload whose payment entity contradicts the dispute's payment is refused (never attributed).
//   No fresh Razorpay lookup is made in the webhook path ON PURPOSE: the signed event is the gateway's own statement,
//   the refund totals are already the gateway's per-refund statements, and a lookup inside the webhook would add a
//   failure mode (timeouts ⇒ redelivery storms) without adding authority. Missed events are covered by Razorpay's own
//   redelivery (≈24h) and the Super Admin reconcile action above.
//
// The payment must be the payment the ORDER itself recorded when it was paid (licenseOrders.razorpayPaymentId) on a
// PAID order; anything else changes nothing (an unpaid / held / RegisterDesk-refunded order owns no entitlement).
// A payload whose own order id contradicts the order is refused (never attributed by guess).
//
// ═══ WHICH EVENTS ARE PROTECTED (seat-bearing orders) ═══════════════════════════════════════════════
// Candidates come from AUTHORITATIVE links only, each owned by the order's organizer: the licence(s) whose `orderId` is
// this order, the event slug publish wrote onto the order, a capacity order's own event, and the live events published
// from the order's draft (events/{slug}.draftId — written by publish only). Never chosen arbitrarily:
//   one candidate        ⇒ its licence carries the entry (mapping 'single')
//   several candidates   ⇒ EVERY candidate's licence carries it — all blocked (fail-closed) — and the mapping is
//                          'ambiguous' until a Super Admin resolves it to one (review: resolve_mapping)
//   a candidate whose licence document does not exist ⇒ a MARKED stub licence (reversalBlockStub: true) carries the
//                          entry while it is active — the only document every seat-adding transaction reads
//   no candidate at all  ⇒ mapping 'unresolved': explicitly NOT protected, reviewed and alerted (and a later publish of
//                          the draft carries the entry onto the licence it creates)
// Seats already sold, capacity, consumed units and the order's status are never changed. Other events — including
// the organizer's other events — are never touched.
//
// ═══ WHAT IS WRITTEN (one transaction; idempotent per evidence key) ═════════════════════════════════
//   licenseOrders/{orderId}.paymentReversal                  — the entry (evidence, mapping, decisions, history)
//   eventLicenses/{slug}.paymentReversals.{orderId}          — each protected candidate (licenceRegistrationBlock)
//   eventServiceAllowances/{draftId}.paymentReversals.{orderId} — an EXISTING ledger of the same organizer (unit hold)
//
// Concurrency: every write re-reads the order, the refund records, the candidate events / licences and the ledger in the
// same transaction; a registration transaction reads the same licence document, so the two serialise (a registration
// either commits before the block — and is counted — or re-runs and is refused). A transient failure THROWS — the
// webhook answers non-2xx and Razorpay redelivers (the evidence is idempotent).

import { FieldPath, FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { stageAdminAudit } from '@/lib/admin/audit'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { EVENT_LICENSES_COLLECTION, LICENSE_ORDERS_COLLECTION, isCapacityChangePurpose } from './schema'
import { EVENT_SERVICE_ALLOWANCES } from './serviceAllowanceLedger'
import { reconcilePaymentRefunds } from '@/lib/payments/gatewayRefunds'
import {
  NO_MAPPING, applyMappingResolution, applyReversalReview, applySafeguard, disputeEvidenceFor, effectiveState, evidenceState, isActiveReversal, mergeReversalEvidence,
  orderServiceUnits, type PaymentReversalEntry, type ReversalMapping, type ReversalReviewDecision,
} from './paymentReversalRules'

// = lib/payments/gatewayRefunds GATEWAY_REFUNDS / GATEWAY_REFUND_PAYMENTS (kept local: no import cycle)
const GATEWAY_REFUNDS = 'gatewayRefunds'
const GATEWAY_REFUND_PAYMENTS = 'gatewayRefundPayments'
const ID = /^[A-Za-z0-9_-]{1,128}$/
/** LIC-1 final review — candidate discovery is PAGINATED (CANDIDATE_PAGE per read) and BOUNDED (MAX_CANDIDATES per order
 *  per transaction: ≤ 2 reads + 1 write per candidate). Beyond the bound the mapping is 'incomplete', never complete. */
const CANDIDATE_PAGE = 10
export const MAX_CANDIDATES = 100
/** Dispute payload problems that make it impossible to attribute the dispute to the order at all. */
const UNATTRIBUTABLE_DISPUTE_PROBLEMS = ['payment_entity_mismatch', 'payment_id_missing']

export type ReversalRecordOutcome =
  | { kind: 'recorded' | 'unchanged'; orderId: string; state: PaymentReversalEntry['state']; reviewOpen: boolean; mapping: ReversalMapping['state'] }
  | { kind: 'no_order' | 'ambiguous_order' | 'order_mismatch' | 'evidence_mismatch' | 'invalid' }
  | { kind: 'not_entitled'; orderId: string; orderStatus: string }
  /** UCR-1 — the refund is one RegisterDesk itself issued (internal echo): never a reversal. */
  | { kind: 'internal_refund'; orderId: string }

export interface ReversalEvidenceInput {
  paymentId: string
  /** The Razorpay order id the event's own payment entity names (when carried) — must agree with the order. */
  razorpayOrderId?: string | null
  source: 'refund' | 'dispute'
  refundId?: string
  disputeId?: string
  /** dispute only: the action (open / won / lost / closed), the entity status and the payload's own problems */
  disputeAction?: string
  disputeEntityStatus?: string | null
  disputeProblems?: readonly string[]
}

/** Seat-bearing: the order bought registrations (activation, capacity change, or an add-on carrying capacity). */
export function isSeatBearingOrder(o: { purpose?: unknown; capacityChange?: unknown }): boolean {
  return o.purpose === 'purchase' || isCapacityChangePurpose(o.purpose) || (o.purpose === 'addon' && !!o.capacityChange)
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

/**
 * In a transaction: EVERY document of `base`, read in pages of CANDIDATE_PAGE (ordered by id), up to MAX_CANDIDATES.
 * `complete` is false when more documents exist beyond the bound (proved by a one-document probe) — never assumed.
 */
async function txnPaged(tx: FirebaseFirestore.Transaction, base: FirebaseFirestore.Query): Promise<{ docs: FirebaseFirestore.QueryDocumentSnapshot[]; complete: boolean }> {
  const ordered = base.orderBy(FieldPath.documentId())
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = []
  let page = await tx.get(ordered.limit(CANDIDATE_PAGE))
  for (;;) {
    docs.push(...page.docs)
    if (page.size < CANDIDATE_PAGE) return { docs, complete: true }
    const last = page.docs[page.docs.length - 1]
    if (docs.length >= MAX_CANDIDATES) return { docs, complete: (await tx.get(ordered.startAfter(last).limit(1))).empty }
    page = await tx.get(ordered.startAfter(last).limit(CANDIDATE_PAGE))
  }
}

interface LicenceTarget { slug: string; ref: FirebaseFirestore.DocumentReference; exists: boolean }
interface Mirrors { mapping: ReversalMapping; targets: LicenceTarget[]; ledgerDocRef: FirebaseFirestore.DocumentReference | null }

/**
 * In a transaction (READS ONLY): the event mapping of an order and where its entry is mirrored. `prev` keeps a Super
 * Admin resolution (only the resolved event is a target from then on, while it is still a valid candidate).
 */
async function txnResolveMirrors(tx: FirebaseFirestore.Transaction, orderId: string, o: Record<string, unknown>, prev: ReversalMapping | null): Promise<Mirrors> {
  const organizerUid = str(o.organizerUid) ?? ''
  const capacity = isCapacityChangePurpose(o.purpose)
  const draftId = capacity ? str(o.allowanceDraftId) : str(o.eventId)
  let ledgerDocRef: FirebaseFirestore.DocumentReference | null = null
  if (draftId) {
    const lg = await tx.get(adminDb.collection(EVENT_SERVICE_ALLOWANCES).doc(draftId))
    if (lg.exists && lg.get('organizerUid') === organizerUid) ledgerDocRef = lg.ref
  }
  if (!isSeatBearingOrder(o)) return { mapping: NO_MAPPING, targets: [], ledgerDocRef }

  // ── the candidate event slugs, from authoritative links only (EVERY source inspected; paginated and bounded) ──
  const named = new Set<string>()
  if (capacity) { const s = str(o.eventId); if (s) named.add(s) }
  const consumedSlug = str(o.eventSlug); if (consumedSlug) named.add(consumedSlug)
  if (prev?.resolvedTo) named.add(prev.resolvedTo)                     // a resolution is re-validated every time
  const byOrder = await txnPaged(tx, adminDb.collection(EVENT_LICENSES_COLLECTION).where('orderId', '==', orderId))
  for (const d of byOrder.docs) named.add(d.id)
  let complete = byOrder.complete
  if (!capacity && draftId) {
    const live = await txnPaged(tx, adminDb.collection('events').where('draftId', '==', draftId))
    for (const d of live.docs) if (d.get('uid') === organizerUid) named.add(d.id)
    complete = complete && live.complete
  }
  // ── each candidate must be a live event of THIS organizer; a licence owned by anyone else is never touched ──
  const allSlugs = [...named].filter(s => ID.test(s)).sort()
  if (allSlugs.length > MAX_CANDIDATES) complete = false                // never more than the bound in one transaction
  const slugs = allSlugs.slice(0, MAX_CANDIDATES)
  const evSnaps = await Promise.all(slugs.map(s => tx.get(adminDb.collection('events').doc(s))))
  const licSnaps = await Promise.all(slugs.map(s => tx.get(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(s))))
  const targets: LicenceTarget[] = []
  slugs.forEach((slug, i) => {
    const ev = evSnaps[i], lic = licSnaps[i]
    if (!ev.exists || ev.get('uid') !== organizerUid) return
    if (lic.exists && lic.get('organizerUid') !== organizerUid) return
    targets.push({ slug, ref: lic.ref, exists: lic.exists })
  })
  const candidates = targets.map(t => t.slug)
  const keepStubbed = (prev?.stubbed ?? []).filter(s => candidates.includes(s))
  if (prev?.state === 'resolved' && prev.resolvedTo && candidates.includes(prev.resolvedTo)) {
    return { mapping: { ...prev, candidates, stubbed: keepStubbed }, targets: targets.filter(t => t.slug === prev.resolvedTo), ledgerDocRef }
  }
  // no live event: an order that never went live (unpublished draft — publish carries the entry) vs a published order
  // whose event cannot be identified (UNRESOLVED — explicitly unprotected). Incomplete discovery: every discovered
  // candidate is protected, and the list is never presented as complete.
  const published = capacity || o.consumed === true || !!consumedSlug
  const state: ReversalMapping['state'] = !complete ? 'incomplete'
    : candidates.length === 0 ? (published ? 'unresolved' : 'unpublished')
    : candidates.length === 1 ? 'single' : 'ambiguous'
  return { mapping: { state, candidates, stubbed: keepStubbed, resolvedTo: null, resolvedBy: null, resolvedAtMs: null }, targets, ledgerDocRef }
}

/** The candidates that need a stub licence for this entry (no licence document, entry active). */
const stubsFor = (entry: PaymentReversalEntry, m: Mirrors): string[] =>
  isActiveReversal(entry.state) ? m.targets.filter(t => !t.exists).map(t => t.slug) : []

/** Writes an entry to its protected licences (a stub only while the entry is active) and the ledger. */
function txnWriteMirrors(tx: FirebaseFirestore.Transaction, orderId: string, entry: PaymentReversalEntry, m: Mirrors): void {
  for (const t of m.targets) {
    if (t.exists) tx.set(t.ref, { paymentReversals: { [orderId]: entry }, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    else if (isActiveReversal(entry.state)) {
      // the event has no licence document: a MARKED stub is the only document every seat-adding transaction reads
      tx.set(t.ref, {
        eventId: t.slug, organizerUid: entry.organizerUid, reversalBlockStub: true, paymentReversals: { [orderId]: entry },
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      })
    }
  }
  if (m.ledgerDocRef) tx.set(m.ledgerDocRef, { paymentReversals: { [orderId]: entry }, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
}

/** The entry with the stubs this write creates recorded on its mapping (so every mirror carries the same value). */
function withStubs(entry: PaymentReversalEntry, m: Mirrors): PaymentReversalEntry {
  const stubs = stubsFor(entry, m)
  return stubs.length ? { ...entry, mapping: { ...entry.mapping, stubbed: [...new Set([...entry.mapping.stubbed, ...stubs])] } } : entry
}

/**
 * Records one piece of verified external-reversal evidence for the licence-family order that recorded `paymentId`.
 * Throws on a transient failure (the caller answers non-2xx so the gateway redelivers).
 */
export async function recordLicencePaymentReversal(input: ReversalEvidenceInput): Promise<ReversalRecordOutcome> {
  if (!ID.test(input.paymentId)) return { kind: 'invalid' }
  const key = input.source === 'refund'
    ? (input.refundId && ID.test(input.refundId) ? `refund:${input.refundId}:processed` : null)
    : (input.disputeId && ID.test(input.disputeId) && input.disputeAction ? `dispute:${input.disputeId}:${input.disputeAction}:${input.disputeEntityStatus ?? ''}` : null)
  if (!key) return { kind: 'invalid' }
  if (input.source === 'dispute' && (input.disputeProblems ?? []).some(p => UNATTRIBUTABLE_DISPUTE_PROBLEMS.includes(p))) return { kind: 'evidence_mismatch' }

  const found = await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayPaymentId', '==', input.paymentId).limit(2).get()
  if (found.empty) return { kind: 'no_order' }
  if (found.size > 1) {
    captureFinancialError(new Error('licence payment reversal: more than one order records this payment'), { scope: 'licence.payment_reversal.ambiguous', paymentId: input.paymentId })
    return { kind: 'ambiguous_order' }
  }
  const orderRef = found.docs[0].ref
  const orderId = orderRef.id

  const out = await adminDb.runTransaction<ReversalRecordOutcome & { alert?: boolean }>(async tx => {
    // ── reads (all before any write) ──
    const oSnap = await tx.get(orderRef)
    const o = oSnap.exists ? oSnap.data() as Record<string, unknown> : null
    if (!o || o.razorpayPaymentId !== input.paymentId) return { kind: 'no_order' as const }
    const orderRzp = str(o.razorpayOrderId)
    if (input.razorpayOrderId && orderRzp && input.razorpayOrderId !== orderRzp) return { kind: 'order_mismatch' as const }
    const prev = (o.paymentReversal ?? null) as PaymentReversalEntry | null
    // an order that does not (or no longer) hold an entitlement: nothing to reverse — unless evidence was already
    // recorded against it while it was paid (its history then keeps accumulating)
    if (o.status !== 'paid' && !prev) return { kind: 'not_entitled' as const, orderId, orderStatus: String(o.status ?? 'unknown') }

    let processed = 0
    const problems: string[] = []
    if (input.source === 'refund') {
      const [rSnap, tSnap] = await Promise.all([
        tx.get(adminDb.collection(GATEWAY_REFUNDS).doc(input.refundId!)),
        tx.get(adminDb.collection(GATEWAY_REFUND_PAYMENTS).doc(input.paymentId)),
      ])
      // the refund must already be on record for THIS payment (the webhook records it first, in the same delivery)
      if (!rSnap.exists) throw new Error(`GATEWAY_REFUND_NOT_RECORDED:${input.refundId}`)
      if (rSnap.get('paymentId') !== input.paymentId) return { kind: 'evidence_mismatch' as const }
      if (rSnap.get('status') !== 'processed') problems.push(`refund_status_${String(rSnap.get('status') ?? 'unknown')}`)
      for (const p of (rSnap.get('problems') as unknown[] | undefined) ?? []) if (typeof p === 'string') problems.push(`refund:${p}`)
      // UCR-1 — a refund RegisterDesk ISSUED (an internal echo: a licence refund or a service-refund payout) is never a
      // reversal of the entitlement; and only EXTERNAL processed refunds count toward one.
      if ((rSnap.get('link') as { classification?: unknown } | undefined)?.classification === 'internal_echo' && !prev) return { kind: 'internal_refund' as const, orderId }
      const refundsMap = (tSnap.data()?.refunds ?? {}) as Record<string, { amountPaise?: unknown; status?: unknown; internal?: unknown }>
      const internalProcessed = Object.values(refundsMap).reduce((n, x) => n + (x.internal === true && x.status === 'processed' && typeof x.amountPaise === 'number' ? x.amountPaise : 0), 0)
      processed = Math.max(0, (num((tSnap.data()?.totals as { processedPaise?: unknown } | undefined)?.processedPaise) ?? 0) - internalProcessed)
    } else {
      for (const p of input.disputeProblems ?? []) problems.push(`dispute:${p}`)
    }
    const mirrors = await txnResolveMirrors(tx, orderId, o, prev?.mapping ?? null)

    const identity = {
      orderId, paymentId: input.paymentId, purpose: String(o.purpose ?? 'purchase'), organizerUid: str(o.organizerUid) ?? '',
      seatBearing: isSeatBearingOrder(o), chargedPaise: num(o.razorpayAmountPaise) ?? num(o.amountPaise),
      units: orderServiceUnits(o.serviceItems),
      licenceEventId: mirrors.targets.length === 1 ? mirrors.targets[0].slug : null, ledgerDraftId: mirrors.ledgerDocRef?.id ?? null,
      mapping: mirrors.mapping,
    }
    const { next, changed } = mergeReversalEvidence(prev, identity, {
      key, nowMs: Date.now(), problems,
      ...(input.source === 'refund' ? { refundedPaise: processed, refundId: input.refundId } : {
        dispute: disputeEvidenceFor(input.disputeAction ?? '', input.disputeEntityStatus ?? null, input.disputeProblems ?? []), disputeId: input.disputeId,
      }),
    })
    if (!changed) return { kind: 'unchanged' as const, orderId, state: next.state, reviewOpen: next.reviewOpen, mapping: next.mapping.state }

    // ── writes ──
    const entry = withStubs(next, mirrors)
    txnWriteMirrors(tx, orderId, entry, mirrors)
    tx.set(orderRef, { paymentReversal: entry, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    return { kind: 'recorded' as const, orderId, state: entry.state, reviewOpen: entry.reviewOpen, mapping: entry.mapping.state, alert: isActiveReversal(entry.state) || entry.reviewOpen }
  })
  const { alert, ...result } = out
  if (alert && result.kind === 'recorded') {
    captureFinancialError(new Error(`licence payment reversed outside RegisterDesk: ${result.state} (mapping ${result.mapping})`), {
      scope: result.mapping === 'unresolved' ? 'licence.payment_reversal.unprotected' : 'licence.payment_reversal',
      orderId: result.orderId, paymentId: input.paymentId, source: input.source, state: result.state, reviewOpen: result.reviewOpen, mapping: result.mapping,
    })
  }
  return result as ReversalRecordOutcome
}

// ═══ Super Admin review ═══════════════════════════════════════════════════════════════════════════

export type ReversalAdminDecision = ReversalReviewDecision | 'resolve_mapping' | 'acknowledge_unprotected'
export type ReversalReviewResult =
  | { ok: true; duplicate: boolean; orderId: string; state: PaymentReversalEntry['state']; reviewOpen: boolean; mapping: ReversalMapping['state'] }
  | { ok: false; status: number; code: string; error: string }

const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/
export const REVERSAL_DECISIONS: readonly ReversalAdminDecision[] = ['restore_entitlement', 'keep_reversal', 'resolve_mapping', 'acknowledge_unprotected']

/**
 * A Super Admin decision on ONE order's reversal (the caller has authorised the Super Admin). One transaction: the
 * decision on the order and its mirrors, and the audit row (deterministic id from `requestId`: a repeated submission
 * returns the first result and changes nothing; a different decision under the same id is refused).
 *   restore_entitlement / keep_reversal — see paymentReversalRules
 *   resolve_mapping (+ eventId)         — AMBIGUOUS: resolved to ONE candidate (only its licence keeps the entry; the
 *                                         others unblock). UNRESOLVED: the Super Admin names the event, which must be a
 *                                         live event of the order's organizer (verified here) — it becomes protected.
 *                                         INCOMPLETE discovery: refused (the true event may not be discovered yet).
 *   acknowledge_unprotected             — UNRESOLVED only: records the operational safeguard taken; the entry STAYS
 *                                         explicitly unprotected (never presented as blocked)
 */
export async function reviewLicencePaymentReversal(input: {
  orderId: string; adminUid: string; decision: unknown; reason: unknown; requestId: unknown; eventId?: unknown
}): Promise<ReversalReviewResult> {
  if (!ID.test(input.orderId)) return { ok: false, status: 400, code: 'INVALID_ORDER', error: 'A valid order id is required.' }
  if (!REVERSAL_DECISIONS.includes(input.decision as ReversalAdminDecision)) return { ok: false, status: 400, code: 'INVALID_DECISION', error: `decision must be one of ${REVERSAL_DECISIONS.join(', ')}.` }
  const decision = input.decision as ReversalAdminDecision
  const reason = parseFinancialReason(input.reason)
  if (!reason.ok) return { ok: false, status: 400, code: reason.code, error: reason.error }
  if (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) return { ok: false, status: 400, code: 'INVALID_REQUEST_ID', error: 'A requestId (8–80 letters, digits, _ or -) is required.' }
  const eventId = decision === 'resolve_mapping' ? (typeof input.eventId === 'string' && ID.test(input.eventId) ? input.eventId : null) : null
  if (decision === 'resolve_mapping' && !eventId) return { ok: false, status: 400, code: 'INVALID_EVENT', error: 'resolve_mapping requires the eventId the order\'s seats belong to.' }
  const requestId = input.requestId
  const orderRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(input.orderId)
  const auditId = `lic_reversal_${requestId}`
  const auditRef = adminDb.collection('adminAuditLogs').doc(auditId)

  return adminDb.runTransaction<ReversalReviewResult>(async tx => {
    const [aSnap, oSnap] = await Promise.all([tx.get(auditRef), tx.get(orderRef)])
    if (aSnap.exists) {
      const m = (aSnap.get('metadata') ?? {}) as { orderId?: unknown; decision?: unknown; eventId?: unknown }
      if (m.orderId !== input.orderId || m.decision !== decision || (m.eventId ?? null) !== eventId) return { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for a different decision.' }
      const e = (oSnap.get('paymentReversal') ?? null) as PaymentReversalEntry | null
      return { ok: true, duplicate: true, orderId: input.orderId, state: e ? effectiveState(e) : 'cleared', reviewOpen: !!e?.reviewOpen, mapping: e?.mapping?.state ?? 'none' }
    }
    const prev = (oSnap.exists ? oSnap.get('paymentReversal') : null) as PaymentReversalEntry | null
    if (!prev) return { ok: false, status: 404, code: 'NO_REVERSAL', error: 'No external refund or chargeback is recorded for this order.' }
    if (decision !== 'resolve_mapping' && evidenceState(prev) === 'cleared') return { ok: false, status: 409, code: 'NOTHING_TO_REVIEW', error: 'The recorded evidence no longer reverses this order; there is nothing to decide.' }
    // the mirrors resolved NOW (the event may have been published since the evidence was recorded)
    const order = oSnap.data() as Record<string, unknown>
    const mirrors = await txnResolveMirrors(tx, input.orderId, order, prev.mapping ?? null)
    // UNRESOLVED + resolve_mapping: the named event must be a live event of the order's organizer (read now, before writes)
    let named: LicenceTarget | null = null
    if (decision === 'resolve_mapping' && mirrors.mapping.state === 'unresolved') {
      const [evSnap, licSnap] = await Promise.all([tx.get(adminDb.collection('events').doc(eventId!)), tx.get(adminDb.collection(EVENT_LICENSES_COLLECTION).doc(eventId!))])
      const owner = str(order.organizerUid)
      if (!evSnap.exists || evSnap.get('uid') !== owner || (licSnap.exists && licSnap.get('organizerUid') !== owner)) {
        return { ok: false, status: 409, code: 'EVENT_NOT_OWNED', error: 'That event is not a live event of this order\'s organizer.' }
      }
      named = { slug: eventId!, ref: licSnap.ref, exists: licSnap.exists }
    }
    const nowMs = Date.now()
    let next: PaymentReversalEntry
    let dropFrom: LicenceTarget[] = []
    let targets = mirrors.targets
    if (decision === 'resolve_mapping') {
      if (mirrors.mapping.state === 'incomplete') return { ok: false, status: 409, code: 'MAPPING_INCOMPLETE', error: 'Candidate discovery for this order is incomplete; the mapping cannot be resolved until every candidate event is known.' }
      const current = { ...prev, mapping: mirrors.mapping }
      const resolved = applyMappingResolution(current, { slug: eventId!, by: input.adminUid, requestId, atMs: nowMs, ownerVerifiedEvent: named !== null })
      if (!resolved) return { ok: false, status: 409, code: 'MAPPING_NOT_RESOLVABLE', error: 'The order\'s event mapping is not ambiguous or unresolved, or that event is not one of its candidates.' }
      next = resolved
      dropFrom = mirrors.targets.filter(t => t.slug !== eventId && t.exists)
      targets = named ? [named] : mirrors.targets.filter(t => t.slug === eventId)
    } else if (decision === 'acknowledge_unprotected') {
      const ack = applySafeguard({ ...prev, mapping: mirrors.mapping }, { by: input.adminUid, reason: reason.reason, requestId, atMs: nowMs })
      if (!ack) return { ok: false, status: 409, code: 'NOT_UNPROTECTED', error: 'Only an unresolved (unprotected) reversal takes an operational safeguard acknowledgement.' }
      next = ack
    } else {
      next = applyReversalReview({ ...prev, mapping: mirrors.mapping }, { decision, by: input.adminUid, reason: reason.reason, requestId, atMs: nowMs, refundedPaise: prev.refundedPaise, dispute: prev.dispute })
    }
    next = { ...next, licenceEventId: targets.length === 1 ? targets[0].slug : next.licenceEventId ?? null, ledgerDraftId: mirrors.ledgerDocRef?.id ?? prev.ledgerDraftId ?? null }
    next = withStubs(next, { ...mirrors, targets })
    txnWriteMirrors(tx, input.orderId, next, { ...mirrors, targets })
    for (const t of dropFrom) tx.update(t.ref, { [`paymentReversals.${input.orderId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
    tx.set(orderRef, { paymentReversal: next, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: 'license.payment_reversal_reviewed', entityType: 'license', entityId: next.licenceEventId ?? input.orderId,
      reason: reason.reason, before: { state: prev.state, reviewOpen: prev.reviewOpen, mapping: prev.mapping?.state ?? 'none' }, after: { state: next.state, reviewOpen: next.reviewOpen, mapping: next.mapping.state },
      metadata: { orderId: input.orderId, decision, eventId, requestId, refundedPaise: prev.refundedPaise, chargedPaise: prev.chargedPaise, dispute: prev.dispute, candidates: mirrors.mapping.candidates, unblocked: dropFrom.map(t => t.slug) },
      correlation: { orderId: input.orderId, paymentId: prev.paymentId, eventId: next.licenceEventId ?? undefined },
    }, auditId)
    return { ok: true, duplicate: false, orderId: input.orderId, state: next.state, reviewOpen: next.reviewOpen, mapping: next.mapping.state }
  })
}

/**
 * Super Admin read model: the orders whose reversal needs a decision (or one order). `exposure: true` lists instead the
 * reversals whose seat block is NOT complete — protection `unprotected` (no identifiable event) or `partial` (candidate
 * discovery incomplete) — whatever their review state: unresolved exposure is always visible, never only "reviewed".
 */
export async function listLicencePaymentReversals(opts: { orderId?: string; limit?: number; exposure?: boolean } = {}): Promise<Array<{ orderId: string; entry: PaymentReversalEntry }>> {
  if (opts.orderId) {
    if (!ID.test(opts.orderId)) return []
    const s = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(opts.orderId).get()
    const e = s.exists ? s.get('paymentReversal') as PaymentReversalEntry | undefined : undefined
    return e ? [{ orderId: s.id, entry: e }] : []
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100)
  const q = opts.exposure
    ? await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('paymentReversal.protection', 'in', ['unprotected', 'partial']).limit(limit).get()
    : await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('paymentReversal.reviewOpen', '==', true).limit(limit).get()
  return q.docs.map(d => ({ orderId: d.id, entry: d.get('paymentReversal') as PaymentReversalEntry }))
}

// ═══ Super Admin reconciliation (freshness backstop) ═══════════════════════════════════════════════

export type ReversalReconcileResult =
  | { ok: true; duplicate: boolean; gatewayRefunds: number; recorded: number; reversals: Array<{ refundId: string; outcome: string }> }
  | { ok: false; status: number; code: string; error: string }

/**
 * Re-reads Razorpay's refund list for ONE licence-family order's payment (read-only — `reconcilePaymentRefunds`, the
 * gateway-refund module's own idempotent recorder, unmodified) and feeds every refund it reports PROCESSED into the same
 * idempotent reversal recorder the webhook uses: the backstop for a refund webhook that never arrived. The caller has
 * authorised the Super Admin. Audited with a deterministic id from `requestId`: a repeated request returns the first
 * result and does nothing again. No refund, payout or entitlement-changing call is ever made.
 */
export async function reconcileLicenceOrderRefunds(input: { orderId: string; adminUid: string; reason: unknown; requestId: unknown }): Promise<ReversalReconcileResult> {
  if (!ID.test(input.orderId)) return { ok: false, status: 400, code: 'INVALID_ORDER', error: 'A valid order id is required.' }
  const reason = parseFinancialReason(input.reason)
  if (!reason.ok) return { ok: false, status: 400, code: reason.code, error: reason.error }
  if (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) return { ok: false, status: 400, code: 'INVALID_REQUEST_ID', error: 'A requestId (8–80 letters, digits, _ or -) is required.' }
  const auditRef = adminDb.collection('adminAuditLogs').doc(`lic_reversal_reconcile_${input.requestId}`)
  const prior = await auditRef.get()
  if (prior.exists) {
    const m = (prior.get('metadata') ?? {}) as { orderId?: unknown; gatewayRefunds?: number; recorded?: number; reversals?: Array<{ refundId: string; outcome: string }> }
    if (m.orderId !== input.orderId) return { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for another order.' }
    return { ok: true, duplicate: true, gatewayRefunds: m.gatewayRefunds ?? 0, recorded: m.recorded ?? 0, reversals: m.reversals ?? [] }
  }
  const o = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(input.orderId).get()
  const paymentId = o.exists ? str(o.get('razorpayPaymentId')) : null
  if (!paymentId) return { ok: false, status: 404, code: 'NO_PAYMENT', error: 'This order has no recorded payment to reconcile.' }
  const result = await reconcilePaymentRefunds(paymentId, { razorpayOrderId: str(o.get('razorpayOrderId')) })
  if (result.state !== 'ok') return { ok: false, status: 502, code: 'GATEWAY_UNVERIFIED', error: `The gateway could not be read (${result.why}) — nothing was recorded. Try again later.` }
  const reversals: Array<{ refundId: string; outcome: string }> = []
  for (const refundId of result.refundIds) {
    if ((await adminDb.collection(GATEWAY_REFUNDS).doc(refundId).get()).get('status') !== 'processed') continue
    const r = await recordLicencePaymentReversal({ paymentId, razorpayOrderId: str(o.get('razorpayOrderId')), source: 'refund', refundId })
    reversals.push({ refundId, outcome: r.kind })
  }
  // the audit row: created once (a concurrent duplicate's create fails ⇒ it reports the work it repeated idempotently)
  await adminDb.runTransaction(async tx => {
    if ((await tx.get(auditRef)).exists) return
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: 'license.payment_reversal_reconciled', entityType: 'license', entityId: input.orderId,
      reason: reason.reason, metadata: { orderId: input.orderId, requestId: input.requestId, gatewayRefunds: result.gatewayRefunds, recorded: result.recorded, reversals },
      correlation: { orderId: input.orderId, paymentId },
    }, auditRef.id)
  })
  return { ok: true, duplicate: false, gatewayRefunds: result.gatewayRefunds, recorded: result.recorded, reversals }
}
