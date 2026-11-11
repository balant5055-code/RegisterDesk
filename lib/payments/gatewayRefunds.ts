// Financial remediation · Phase 4 (P2-2) — durable records of Razorpay refunds that are NOT a registration
// refund RegisterDesk can sync: refunds of licence / capacity / add-on / badge orders and wallet top-ups
// made outside RegisterDesk (the Razorpay dashboard, support, a chargeback), and refunds whose payment
// RegisterDesk cannot identify at all. Server-only.
//
//   gatewayRefunds/{razorpayRefundId}        — ONE record per gateway refund: what the gateway reported
//                                              (amount, currency, status, timestamps, every event seen),
//                                              what it could be linked to, and the Super Admin review.
//   gatewayRefundPayments/{razorpayPaymentId} — the per-PAYMENT totals across its refunds (partial and
//                                              multiple refunds), updated in the SAME transaction.
//
// ═══ POLICY ═══════════════════════════════════════════════════════════════════
// Recording is NOT entitlement retirement. Nothing here (or in its callers) changes an order, a licence,
// event capacity, service units, WhatsApp / certificate / photo balances, a wallet, or a hold — and
// nothing ever calls a refund endpoint. A recorded refund is FLAGGED for Super Admin review; any
// entitlement change goes through an existing, separately authorised workflow (licence refund,
// service-request approval, the failed-refunds queue), never through this record.
//
// ═══ GUARANTEES ═══════════════════════════════════════════════════════════════
// • Idempotent: the record id is the Razorpay refund id; a redelivered event changes nothing (its
//   history key is already present, its status is not higher).
// • Out of order: a status only ever moves UP the rank unknown < pending < failed < processed. A
//   processed refund is never overwritten by a late pending / failed event (the event is still kept in
//   the record's history, for audit). Money is counted only for `processed`.
// • First-seen facts (payment, amount, currency) are never overwritten; a later event that disagrees is
//   recorded as a problem for review.
// • Linking only from server-written records (the licence order by Razorpay order id or by the payment
//   it records, a hold that names the payment, the wallet top-up). A refund whose relationship cannot
//   be established is recorded UNLINKED — never attributed by guess, never dropped.
// • Concurrency: every write is one transaction over the refund record AND the payment's totals record,
//   so two refunds of one payment, or two deliveries of one refund, serialise.

import { FieldValue, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { razorpay } from '@/lib/razorpay/client'
import { stageAdminAudit } from '@/lib/admin/audit'
import { LICENSE_ORDERS_COLLECTION, EVENT_LICENSES_COLLECTION } from '@/lib/licensing/schema'

export const GATEWAY_REFUNDS = 'gatewayRefunds'
export const GATEWAY_REFUND_PAYMENTS = 'gatewayRefundPayments'
export const HISTORY_MAX = 50

// ─── Status (pure) ─────────────────────────────────────────────────────────────

export type GatewayRefundStatus = 'unknown' | 'pending' | 'failed' | 'processed'
export const STATUS_RANK: Readonly<Record<GatewayRefundStatus, number>> = { unknown: 0, pending: 1, failed: 2, processed: 3 }
export type RefundEventType = 'refund.created' | 'refund.processed' | 'refund.failed' | 'reconciliation'

/**
 * Pure. The status an observation reports. The event type is the primary signal; the refund entity's own
 * `status`, when present, must agree with it — a contradiction (or anything unrecognised) is `unknown`,
 * which is never counted as money and never treated as a successful refund.
 */
export function gatewayStatusFor(eventType: RefundEventType, entityStatus: unknown): GatewayRefundStatus {
  const s = typeof entityStatus === 'string' ? entityStatus : null
  const known = s === 'pending' || s === 'processed' || s === 'failed' ? s : null
  if (eventType === 'refund.processed') return s === null || known === 'processed' ? 'processed' : 'unknown'
  if (eventType === 'refund.failed') return s === null || known === 'failed' ? 'failed' : 'unknown'
  // refund.created and reconciliation carry the gateway's own status.
  return known ?? 'unknown'
}

/** Pure. Out-of-order safe: the higher-ranked status wins; equal ⇒ unchanged. */
export function mergeStatus(prev: GatewayRefundStatus | null, next: GatewayRefundStatus): GatewayRefundStatus {
  if (prev === null) return next
  return STATUS_RANK[next] > STATUS_RANK[prev] ? next : prev
}

export interface PaymentRefundTotals {
  count: number; processedPaise: number; pendingPaise: number; failedPaise: number; unknownPaise: number
  chargedPaise: number | null
  /** processed ≥ charged (null when the charge is unknown). */
  fullyRefunded: boolean | null
  /** processed > charged: contradictory — review. */
  exceedsCharged: boolean
}

/** Pure. Per-payment totals across its refunds; only `processed` counts as money returned. */
export function paymentRefundTotals(refunds: Record<string, { amountPaise?: unknown; status?: unknown }>, chargedPaise: number | null): PaymentRefundTotals {
  const t = { count: 0, processedPaise: 0, pendingPaise: 0, failedPaise: 0, unknownPaise: 0 }
  for (const r of Object.values(refunds)) {
    const a = typeof r.amountPaise === 'number' && Number.isInteger(r.amountPaise) && r.amountPaise > 0 ? r.amountPaise : 0
    t.count++
    if (r.status === 'processed') t.processedPaise += a
    else if (r.status === 'pending') t.pendingPaise += a
    else if (r.status === 'failed') t.failedPaise += a
    else t.unknownPaise += a
  }
  const charged = typeof chargedPaise === 'number' && chargedPaise > 0 ? chargedPaise : null
  return { ...t, chargedPaise: charged, fullyRefunded: charged === null ? null : t.processedPaise >= charged, exceedsCharged: charged !== null && t.processedPaise > charged }
}

// ─── Observation + link ────────────────────────────────────────────────────────

export interface RefundObservation {
  refundId: string
  paymentId: string
  amountPaise: number
  currency: string | null
  status: GatewayRefundStatus
  eventType: RefundEventType
  /** The Razorpay order id from the refund's OWN payment entity, when the payload carried it. */
  razorpayOrderId: string | null
  /** The payload's payment entity named a DIFFERENT payment than the refund. */
  paymentMismatch: boolean
  gatewayCreatedAtMs: number | null
  failureReason: string | null
  source: 'webhook' | 'reconciliation'
}

export type RefundLinkKind = 'licence_order' | 'wallet_topup' | 'unlinked'
export type RefundClassification = 'internal_echo' | 'external' | 'unlinked'

export interface RefundLink {
  kind: RefundLinkKind
  razorpayOrderId: string | null
  licenseOrderId: string | null
  purpose: string | null
  eventId: string | null
  organizerUid: string | null
  /** payment_matches — the order records THIS payment; held_payment — a hold names it; unverified — the order is known but does not record this payment. */
  verification: 'payment_matches' | 'held_payment' | 'unverified' | 'none'
  relatedHoldIds: string[]
  chargedPaise: number | null
  problems: string[]
  classification: RefundClassification
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

/**
 * Read-only. Links a refund to RegisterDesk's own records, verifying the payment identity. Never guesses:
 * a missing or ambiguous relationship is `unlinked`; a known order that does not record this payment is
 * linked but `unverified` (a problem for review). `internalEcho` — the caller established that this is the
 * expected echo of a refund RegisterDesk itself issued (classifyLicenceRefundEvent).
 */
export async function resolveRefundLink(obs: RefundObservation, opts: { internalEcho?: boolean } = {}): Promise<RefundLink> {
  const problems: string[] = []
  if (obs.paymentMismatch) problems.push('payment_entity_mismatch')
  if (obs.currency !== null && obs.currency !== 'INR') problems.push('currency_mismatch')
  if (obs.currency === null) problems.push('currency_missing')
  const holds = await adminDb.collection('failedRefunds').where('paymentId', '==', obs.paymentId).limit(10).get()
  const relatedHoldIds = holds.docs.map(d => d.id).sort()
  const base = { relatedHoldIds, problems }
  const unlinked = (): RefundLink => ({ ...base, kind: 'unlinked', razorpayOrderId: obs.paymentMismatch ? null : obs.razorpayOrderId, licenseOrderId: null, purpose: null, eventId: null, organizerUid: null, verification: 'none', chargedPaise: null, classification: 'unlinked' })
  if (obs.paymentMismatch) return unlinked()

  // The licence order: by the payload's Razorpay order id, else by the payment it records, else by a hold.
  let orders = obs.razorpayOrderId
    ? await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayOrderId', '==', obs.razorpayOrderId).limit(2).get()
    : await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayPaymentId', '==', obs.paymentId).limit(2).get()
  if (orders.empty && !obs.razorpayOrderId && relatedHoldIds.length) {
    const ids = [...new Set(holds.docs.map(d => str(d.get('licenseOrderId'))).filter((x): x is string => !!x))]
    if (ids.length === 1) {
      const snap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(ids[0]).get()
      if (snap.exists) orders = { empty: false, size: 1, docs: [snap] } as never
    }
  }
  if (orders.size > 1) { problems.push('order_ambiguous'); return unlinked() }
  if (orders.size === 1) {
    const d = orders.docs[0]
    const o = d.data() as Record<string, unknown>
    const recorded = str(o.razorpayPaymentId)
    const verification: RefundLink['verification'] = recorded === obs.paymentId ? 'payment_matches'
      : relatedHoldIds.length ? 'held_payment' : 'unverified'
    if (verification === 'unverified') problems.push(recorded ? 'payment_not_this_order' : 'payment_not_recorded_on_order')
    const charged = typeof o.razorpayAmountPaise === 'number' ? o.razorpayAmountPaise : typeof o.amountPaise === 'number' ? o.amountPaise : null
    return {
      ...base, kind: 'licence_order', razorpayOrderId: str(o.razorpayOrderId) ?? obs.razorpayOrderId, licenseOrderId: d.id,
      purpose: str(o.purpose), eventId: str(o.eventId), organizerUid: str(o.organizerUid),
      verification, chargedPaise: verification === 'unverified' ? null : charged,
      classification: opts.internalEcho && verification === 'payment_matches' && problems.length === 0 ? 'internal_echo' : 'external',
    }
  }

  // A wallet top-up (legacy communication wallet): linked for review only — the balance is never touched.
  const topup = obs.razorpayOrderId
    ? await adminDb.collection('walletTopups').doc(obs.razorpayOrderId).get()
    : null
  const topupByPayment = topup?.exists ? null : (await adminDb.collection('walletTopups').where('paymentId', '==', obs.paymentId).limit(2).get())
  const t = topup?.exists ? topup : topupByPayment && topupByPayment.size === 1 ? topupByPayment.docs[0] : null
  if (t) {
    const d = t.data() as Record<string, unknown>
    const verification = str(d.paymentId) === obs.paymentId ? 'payment_matches' as const : 'unverified' as const
    if (verification === 'unverified') problems.push('payment_not_recorded_on_topup')
    return {
      ...base, kind: 'wallet_topup', razorpayOrderId: t.id, licenseOrderId: null, purpose: 'wallet_topup', eventId: null,
      organizerUid: str(d.uid), verification, chargedPaise: typeof d.amountPaise === 'number' ? d.amountPaise : null, classification: 'external',
    }
  }
  return unlinked()
}

// ─── Recording ─────────────────────────────────────────────────────────────────

export interface RecordOutcome { created: boolean; status: GatewayRefundStatus; statusChanged: boolean; duplicateEvent: boolean; reviewState: string }

const refundRef  = (id: string) => adminDb.collection(GATEWAY_REFUNDS).doc(id)
const paymentRef = (id: string) => adminDb.collection(GATEWAY_REFUND_PAYMENTS).doc(id)
const KEY = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Records one gateway observation of a refund — create or update, in ONE transaction with the payment's
 * totals. Idempotent and out-of-order safe (see header). Throws on a Firestore failure (the webhook then
 * answers non-2xx and Razorpay redelivers). Never changes anything outside these two records.
 */
export async function recordGatewayRefund(obs: RefundObservation, link: RefundLink): Promise<RecordOutcome> {
  if (!KEY.test(obs.refundId) || !KEY.test(obs.paymentId)) throw new Error('GATEWAY_REFUND_ID_INVALID')
  const rRef = refundRef(obs.refundId), pRef = paymentRef(obs.paymentId)
  const receivedAt = new Date().toISOString()
  return adminDb.runTransaction<RecordOutcome>(async txn => {
    const [rSnap, pSnap] = await Promise.all([txn.get(rRef), txn.get(pRef)])
    const prev = rSnap.exists ? rSnap.data() as Record<string, unknown> : null
    const prevStatus = prev ? (prev.status as GatewayRefundStatus) : null
    const status = mergeStatus(prevStatus, obs.status)
    const historyKey = `${obs.eventType}:${obs.status}`
    const history = Array.isArray(prev?.history) ? prev!.history as Array<Record<string, unknown>> : []
    const duplicateEvent = history.some(e => e.key === historyKey)
    const entry = { key: historyKey, eventType: obs.eventType, status: obs.status, source: obs.source, receivedAt,
      ...(obs.failureReason ? { failureReason: obs.failureReason } : {}), applied: !prev || STATUS_RANK[obs.status] > STATUS_RANK[prevStatus!] }

    // First-seen facts are kept; a later disagreement is a problem for review, never an overwrite.
    const problems = new Set<string>([...(Array.isArray(prev?.problems) ? prev!.problems as string[] : []), ...link.problems])
    if (prev && prev.paymentId !== obs.paymentId) problems.add('payment_changed_between_events')
    if (prev && prev.amountPaise !== obs.amountPaise) problems.add('amount_changed_between_events')
    if (prev && (prev.currency ?? null) !== obs.currency && obs.currency !== null) problems.add('currency_changed_between_events')
    const prevLink = prev?.link as RefundLink | undefined
    // A link is only ever upgraded (unlinked → linked by a later, richer event), never replaced.
    const linkUpgraded = !prevLink || (prevLink.kind === 'unlinked' && link.kind !== 'unlinked')
    const keepLink = linkUpgraded ? link : prevLink!
    const contradictsPayment = !!prev && prev.paymentId !== obs.paymentId

    // The payment's totals (only for the first-seen payment — a contradicting event never moves money).
    const pay = pSnap.exists ? pSnap.data() as { refunds?: Record<string, { amountPaise?: unknown; status?: unknown }>; chargedPaise?: unknown } : {}
    const refunds = { ...(pay.refunds ?? {}) }
    const amountPaise = prev ? prev.amountPaise as number : obs.amountPaise
    // UCR-1 — a refund RegisterDesk itself issued is marked internal on the payment, so the LIC-1 reversal recorder
    // counts only EXTERNAL refunds (the totals stay the gateway's full statement).
    refunds[obs.refundId] = { amountPaise, status, ...(keepLink.classification === 'internal_echo' ? { internal: true } : {}) }
    const charged = typeof keepLink.chargedPaise === 'number' ? keepLink.chargedPaise : typeof pay.chargedPaise === 'number' ? pay.chargedPaise : null
    const totals = paymentRefundTotals(refunds, charged)
    if (totals.exceedsCharged) problems.add('refunds_exceed_charge')

    // Review: an internal echo needs none; everything else is open until a Super Admin decides. A
    // material status change after a review (e.g. failed → processed) reopens it.
    const prevReview = prev?.review as { state?: string } | undefined
    const statusChanged = prevStatus !== null && status !== prevStatus
    const reviewState = keepLink.classification === 'internal_echo' && problems.size === 0 ? 'not_required'
      : !prevReview ? 'open'
      : statusChanged && prevReview.state === 'reviewed' ? 'open'
      : prevReview.state ?? 'open'

    const prevProblems = Array.isArray(prev?.problems) ? (prev!.problems as string[]).length : 0
    if (prev && duplicateEvent && !statusChanged && !linkUpgraded && problems.size === prevProblems) {
      return { created: false, status, statusChanged: false, duplicateEvent: true, reviewState }
    }
    txn.set(rRef, {
      razorpayRefundId: obs.refundId, paymentId: prev?.paymentId ?? obs.paymentId, amountPaise,
      currency: prev?.currency ?? obs.currency, status,
      gatewayCreatedAtMs: prev?.gatewayCreatedAtMs ?? obs.gatewayCreatedAtMs,
      link: keepLink, problems: [...problems].sort(),
      history: duplicateEvent ? history : [...history, entry].slice(-HISTORY_MAX),
      review: { ...(prevReview ?? {}), state: reviewState, ...(statusChanged && prevReview?.state === 'reviewed' ? { reopenedBecause: `status ${prevStatus} → ${status}` } : {}) },
      // Recording never retires an entitlement: stated on the record so no reader can assume otherwise.
      entitlementAction: 'none_recording_only',
      ...(prev ? {} : { firstSeenAt: FieldValue.serverTimestamp(), firstSource: obs.source }),
      lastEventAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    if (!contradictsPayment) {
      txn.set(pRef, {
        paymentId: obs.paymentId, refunds, totals, chargedPaise: charged,
        razorpayOrderId: keepLink.razorpayOrderId, licenseOrderId: keepLink.licenseOrderId, updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    }
    return { created: !prev, status, statusChanged, duplicateEvent, reviewState }
  })
}

// ─── Historical reconciliation (read-only at the gateway) ──────────────────────

export type ReconcileResult =
  | { state: 'ok'; gatewayRefunds: number; recorded: number; alreadyRecorded: number; refundIds: string[] }
  | { state: 'unknown'; why: string }

/**
 * Re-reads the gateway's refund list for ONE payment (Razorpay fetchMultipleRefund — a READ) and records
 * every refund it reports through the same idempotent recorder. A refund the webhook never delivered is
 * recorded now; one already recorded changes only if the gateway reports a higher status. A lookup that
 * fails or returns anything unusable records nothing ('unknown'). Never calls a refund endpoint.
 */
export async function reconcilePaymentRefunds(paymentId: string, hint: { razorpayOrderId?: string | null } = {}): Promise<ReconcileResult> {
  if (!KEY.test(paymentId)) return { state: 'unknown', why: 'invalid_payment_id' }
  let res: { items?: unknown } | null | undefined
  try { res = await razorpay.payments.fetchMultipleRefund(paymentId) as { items?: unknown } | null | undefined }
  catch { return { state: 'unknown', why: 'lookup_failed' } }
  if (!res || !Array.isArray(res.items)) return { state: 'unknown', why: 'unusable_response' }
  const items = res.items as Array<Record<string, unknown> | null>
  if (items.some(i => !i || !str(i.id) || typeof i.amount !== 'number' || !Number.isInteger(i.amount) || (i.amount as number) <= 0
      || (i.payment_id !== undefined && i.payment_id !== paymentId))) {
    return { state: 'unknown', why: 'malformed_refund' }
  }
  let recorded = 0, alreadyRecorded = 0
  for (const i of items as Array<Record<string, unknown>>) {
    const obs: RefundObservation = {
      refundId: String(i.id), paymentId, amountPaise: i.amount as number, currency: str(i.currency),
      status: gatewayStatusFor('reconciliation', i.status), eventType: 'reconciliation',
      razorpayOrderId: hint.razorpayOrderId ?? null, paymentMismatch: false,
      gatewayCreatedAtMs: typeof i.created_at === 'number' ? i.created_at * 1000 : null, failureReason: null, source: 'reconciliation',
    }
    const out = await recordGatewayRefund(obs, await resolveRefundLink(obs))
    if (out.created) recorded++; else alreadyRecorded++
  }
  return { state: 'ok', gatewayRefunds: items.length, recorded, alreadyRecorded, refundIds: items.map(i => String(i!.id)) }
}

// ─── Super Admin review (no entitlement change) ────────────────────────────────

export const REVIEW_OUTCOMES = ['no_entitlement_change', 'entitlement_review_required'] as const
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number]
export const isReviewOutcome = (v: unknown): v is ReviewOutcome => (REVIEW_OUTCOMES as readonly unknown[]).includes(v)

/**
 * Records a Super Admin's review of one gateway refund, with its audit row, in one transaction. ONLY the
 * record's review changes: `entitlement_review_required` states that an entitlement change is needed —
 * it is made separately, through the existing authorised workflow for that entitlement. Idempotent for a
 * repeat of the same decision (`already`).
 */
export async function reviewGatewayRefund(args: { refundId: string; adminUid: string; outcome: ReviewOutcome; reason: string }): Promise<{ ok: true; already: boolean } | { ok: false; status: number; code: string; error: string }> {
  if (!KEY.test(args.refundId)) return { ok: false, status: 400, code: 'INVALID_ID', error: 'Invalid refund id.' }
  const ref = refundRef(args.refundId)
  return adminDb.runTransaction(async (txn: Transaction) => {
    const snap = await txn.get(ref)
    if (!snap.exists) return { ok: false as const, status: 404, code: 'NOT_FOUND', error: 'No such gateway refund record.' }
    const d = snap.data() as { review?: { state?: string; outcome?: string }; status?: string; link?: RefundLink; amountPaise?: number }
    if (d.review?.state === 'reviewed' && d.review.outcome === args.outcome) return { ok: true as const, already: true }
    txn.set(ref, {
      review: { state: 'reviewed', outcome: args.outcome, by: args.adminUid, reason: args.reason, at: FieldValue.serverTimestamp() },
    }, { merge: true })
    stageAdminAudit(txn, {
      adminUid: args.adminUid, actorRole: 'super_admin', action: 'gateway_refund.reviewed',
      entityType: 'gateway_refund', entityId: args.refundId, reason: args.reason,
      changedFields: ['review'], before: { review: d.review?.state ?? 'open' }, after: { review: 'reviewed', outcome: args.outcome },
      metadata: { outcome: args.outcome, gatewayStatus: d.status ?? null, amountPaise: d.amountPaise ?? null, linkKind: d.link?.kind ?? null, licenseOrderId: d.link?.licenseOrderId ?? null, entitlementChanged: false },
    })
    return { ok: true as const, already: false }
  })
}

// ─── The entitlement, live (read-only) — for the review screen ─────────────────

export interface EntitlementView { kind: string; orderStatus: string | null; licenceStatus: string | null; licenceRefunded: boolean | null; summary: string }

/** Read-only: the internal state the refund's payment bought, as it is NOW (recording never changed it). */
export async function entitlementViewFor(link: RefundLink): Promise<EntitlementView> {
  if (link.kind === 'licence_order' && link.licenseOrderId) {
    const o = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(link.licenseOrderId).get()
    const orderStatus = o.exists ? str(o.get('status')) : null
    let licenceStatus: string | null = null, licenceRefunded: boolean | null = null
    if (link.licenseOrderId.startsWith('lic_')) {
      const l = await adminDb.collection(EVENT_LICENSES_COLLECTION).where('orderId', '==', link.licenseOrderId).limit(2).get()
      if (l.size === 1) { licenceStatus = str(l.docs[0].get('status')); licenceRefunded = l.docs[0].get('refundedAt') != null }
    }
    const active = orderStatus === 'paid' && licenceRefunded !== true
    return { kind: link.purpose ?? 'licence_order', orderStatus, licenceStatus, licenceRefunded,
      summary: active ? 'Entitlement still ACTIVE in RegisterDesk — the gateway refund did not retire it.' : `Order ${orderStatus ?? 'missing'}${licenceRefunded ? ', licence refunded' : ''}.` }
  }
  if (link.kind === 'wallet_topup' && link.razorpayOrderId) {
    const t = await adminDb.collection('walletTopups').doc(link.razorpayOrderId).get()
    const st = t.exists ? str(t.get('status')) : null
    return { kind: 'wallet_topup', orderStatus: st, licenceStatus: null, licenceRefunded: null,
      summary: st === 'credited' ? 'Top-up still CREDITED to the legacy wallet — the balance was not changed.' : `Top-up ${st ?? 'missing'}.` }
  }
  return { kind: 'unlinked', orderStatus: null, licenceStatus: null, licenceRefunded: null, summary: 'No RegisterDesk payment could be identified for this refund.' }
}
