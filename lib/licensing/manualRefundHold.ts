// RD-EVENT-COMMERCE-04B · manual-refund HOLDS for licensing.
//
// Confirmed business rule: RegisterDesk never refunds automatically. When licensing captures money
// for something it then refuses (a coupon exhausted before activation, a capacity change gone
// stale), the amount is recorded here as an OPEN item in the Failed Refunds queue and nothing is
// sent to the gateway. A Super Admin refunds it explicitly (POST /api/admin/failed-refunds/[id]/retry,
// resolveSuperAdminUid) or closes it (PATCH …/[id]: resolved / ignored).
//
// Its own module so the activation module keeps exactly ONE transaction (the activation), and so
// the capacity module can use it without importing activation code.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { LICENSE_ORDERS_COLLECTION } from './schema'
import { flagSuspiciousPayment } from '@/lib/payments/flagSuspicious'

const now = () => FieldValue.serverTimestamp() as unknown as FirebaseFirestore.Timestamp

/**
 * RD-EVENT-COMMERCE-04B — the ONE way licensing records money it must not keep but may not
 * refund on its own. Creates the hold and marks the order in a single transaction; an
 * existing hold (a replay or a racing caller) is left untouched. Moves no money.
 * Shared with capacityChange.ts.
 */
export async function recordManualRefundHold(input: {
  orderDocId:      string
  razorpayOrderId: string | null
  paymentId:       string
  amountPaise:     number
  eventId:         string
  reason:          'coupon_exhausted' | 'capacity_stale' | 'superseded_paid' | 'lifecycle_ineligible' | 'photo_capacity_exceeded'
    // RD-PRINT-BILL-P4 — a captured badge purchase that could not be activated (failReason says why).
    | 'badge_purchase_refused'
    // Financial remediation Phase 2 (P2-3 / S-D6) — captured payments that can never be applied.
    // Additive: the Failed Refunds list renders any reason as text, and the retry route keys on
    // `status`, never on the reason.
    | 'capacity_event_missing'         // capacity order whose event (or price snapshot) is gone
    | 'order_underpaid'                // order whose Razorpay amount is not its whole total
    | 'license_unresolved_tier'        // licence order whose tier no longer resolves to a definition
    | 'addon_unapplicable'             // add-on whose lines can never be applied (owner / release / photo cap / inconsistent)
    | 'capacity_service_unapplicable'  // capacity order whose bundled service lines can never be applied
    | 'license_service_unapplicable'   // licence activation whose bundled service lines can never be applied
    // F-03 — a pre-publish capacity add-on paid after its event went live (written by activateAddonOrder)
    | 'addon_capacity_after_publish'
    // F-04 — written atomically by the settlement transaction that refuses the order (finalizeLicensePurchase /
    // draftCommerce): a draft-flow activation paid after the event was submitted; an activation or add-on paid
    // for an event that is being, or has been, deleted.
    | 'license_activation_after_submission'
    | 'license_event_deleted'
    | 'addon_event_deleted'
  source:          'license' | 'license_capacity'
  failReason:      string
  /** RD-F2 — the organizer the order belongs to (recorded on the hold when known). */
  organizerUid?:   string
  /**
   * RD-F2 — optional precondition on the ORDER, read INSIDE the hold's transaction. When it
   * returns false nothing is written (`skipped: true`). Existing callers pass none — unchanged.
   */
  onlyIfOrder?:    (order: Record<string, unknown> | undefined, holdId: string) => boolean
  /**
   * Phase 2 — extra identity recorded ON THE HOLD (currency, order purpose, the precise refusal
   * detail, who detected it). Optional and additive: existing callers pass none, so their holds are
   * byte-identical to before.
   */
  details?:        { currency?: string; purpose?: string; failDetail?: string; detectedBy?: string }
  /**
   * Phase 2 (S-D6) — an ADD-ON order holds the draft's single payable add-on slot
   * (`eventServiceAllowances/{draftId}.pendingAddonOrderId`). When this order is made terminal here,
   * that pointer is released in the SAME transaction, or every later service purchase for the event
   * would wait on a dead order. Cleared only while it still points at THIS order.
   */
  releaseAddonSlotDraftId?: string
}): Promise<{ holdId: string; created: boolean; skipped?: boolean }> {
  const holdId   = `license_hold_${input.orderDocId}`
  const holdRef  = adminDb.collection('failedRefunds').doc(holdId)
  const orderRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(input.orderDocId)
  let skipped = false
  const created = await adminDb.runTransaction(async txn => {
    skipped = false
    const holdSnap  = await txn.get(holdRef)
    const orderSnap = input.onlyIfOrder ? await txn.get(orderRef) : null
    const slotRef   = input.releaseAddonSlotDraftId ? adminDb.collection('eventServiceAllowances').doc(input.releaseAddonSlotDraftId) : null
    const slotSnap  = slotRef ? await txn.get(slotRef) : null
    if (holdSnap.exists) return false
    if (input.onlyIfOrder && !input.onlyIfOrder(orderSnap?.exists ? orderSnap.data() : undefined, holdId)) {
      skipped = true
      return false
    }
    txn.create(holdRef, manualRefundHoldDoc(input))
    txn.set(orderRef, {
      status: 'failed', failReason: input.failReason, manualRefundHoldId: holdId, updatedAt: now(),
      ...(input.details?.failDetail ? { failDetail: input.details.failDetail } : {}),
    }, { merge: true })
    if (slotRef && slotSnap?.exists && slotSnap.get('pendingAddonOrderId') === input.orderDocId) {
      txn.set(slotRef, { pendingAddonOrderId: null, updatedAt: now() }, { merge: true })
    }
    return true
  })
  return { holdId, created, ...(skipped ? { skipped: true } : {}) }
}

/**
 * The hold document recordManualRefundHold creates at `failedRefunds/license_hold_{orderDocId}`. Exported so
 * a settlement transaction that refuses an order can write THE same hold atomically with the refusal
 * (F-03 — activateAddonOrder). `eventSlug` (optional, additive) names the live event in the Failed Refunds list.
 */
export function manualRefundHoldDoc(
  input: Pick<Parameters<typeof recordManualRefundHold>[0],
    'orderDocId' | 'razorpayOrderId' | 'paymentId' | 'amountPaise' | 'eventId' | 'reason' | 'source' | 'failReason' | 'organizerUid'>
    & { details?: { currency?: string; purpose?: string; failDetail?: string; detectedBy?: string; eventSlug?: string } },
): Record<string, unknown> {
  return {
    kind:        'license_remainder_hold',
    status:      'open',
    orderId:     input.razorpayOrderId ?? input.orderDocId,
    licenseOrderId: input.orderDocId,
    eventId:     input.eventId,
    ...(input.details?.eventSlug ? { eventSlug: input.details.eventSlug } : {}),
    ...(input.organizerUid ? { organizerUid: input.organizerUid } : {}),
    paymentId:   input.paymentId,
    amountPaise: input.amountPaise,
    reason:      input.reason,
    source:      input.source,
    note:        'Captured for a licence/capacity change that was refused. Nothing was refunded automatically — a Super Admin must refund or resolve this explicitly.',
    ...(input.details?.currency   ? { currency:   input.details.currency }   : {}),
    ...(input.details?.purpose    ? { purpose:    input.details.purpose }    : {}),
    ...(input.details?.failDetail ? { failReason: input.failReason, failDetail: input.details.failDetail } : {}),
    ...(input.details?.detectedBy ? { detectedBy: [input.details.detectedBy] } : {}),
    createdAt:   now(),
  }
}

// ─── RD-F2 · a CAPTURED payment on a SUPERSEDED order ─────────────────────────────────────────
//
// An order is superseded (marked `failed` / `superseded`) when the organizer changes the selection
// and a new order replaces it. Its Razorpay order stays payable, so a payment can still be captured
// on it afterwards (e.g. a UPI approval that arrives late). F1 refuses to apply such an order; this
// records the captured money as the SAME manual-refund hold the other refusals use, so it is never
// silently lost. Nothing is granted, refunded, credited or re-applied — Super Admin review only.

/**
 * RD-F2A — a NEW-EVENT activation order lives at the single document `lic_{draftId}`, which a
 * supersede OVERWRITES. Before that overwrite (in the same transaction) the replaced order is
 * archived here, keyed by its OWN Razorpay order id, so a payment captured on it later can still be
 * found (webhook: by razorpayOrderId; confirm: by this id) and held. Razorpay order ids are
 * `[A-Za-z0-9_]`; anything else is never used to build a document id.
 */
export const RAZORPAY_ORDER_ID_RE = /^[A-Za-z0-9_]{1,64}$/
export function supersededActivationOrderId(draftId: string, razorpayOrderId: string): string {
  return `lic_${draftId}__sup_${razorpayOrderId}`
}

/** An order that was superseded and has no hold yet (or already has THIS hold — idempotent). */
export function isSupersededUnheld(
  order: { status?: unknown; failReason?: unknown; manualRefundHoldId?: unknown } | undefined,
  holdId?: string,
): boolean {
  if (!order || order.status !== 'failed' || order.failReason !== 'superseded') return false
  return order.manualRefundHoldId == null || (holdId !== undefined && order.manualRefundHoldId === holdId)
}

/**
 * Records the hold for a payment ALREADY VERIFIED as captured + matching (the caller's job: the
 * confirm routes' signature + fetched-payment checks, or the webhook's payment.captured with amount
 * and currency checks). Re-checked INSIDE the transaction: still superseded, same Razorpay order,
 * same amount. Idempotent: one deterministic hold per order, whoever arrives first.
 */
export async function holdSupersededPayment(input: {
  orderDocId:      string
  razorpayOrderId: string
  paymentId:       string
  amountPaise:     number
  eventId:         string
  organizerUid:    string
  source:          'license' | 'license_capacity'
  /** Who found the payment — recorded on a duplicate (below). Default 'confirm': every caller that omits it is a confirm route. */
  detectedBy?:     'webhook' | 'confirm' | 'sweep'
}): Promise<{ holdId: string; created: boolean; skipped?: boolean; duplicate?: boolean }> {
  const held = await recordManualRefundHold({
    orderDocId: input.orderDocId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    amountPaise: input.amountPaise, eventId: input.eventId, organizerUid: input.organizerUid,
    reason: 'superseded_paid', source: input.source,
    failReason: 'superseded',   // history preserved: the order stays "superseded", now with a hold
    onlyIfOrder: (o, holdId) => isSupersededUnheld(o, holdId)
      && o?.razorpayOrderId === input.razorpayOrderId
      && o?.razorpayAmountPaise === input.amountPaise,
  })
  if (held.created || held.skipped) return held
  // F-05b follow-up — THE order hold already exists. For THIS payment that is the answer (a replay). For a DIFFERENT
  // captured payment it is not: that money would be acknowledged unrecorded. It gets its own payment-keyed record
  // (failedRefunds/license_dup_{paymentId}, created once in its own transaction, + the suspicious-payment flag), and
  // the order hold is left exactly as it is. The hold's paymentId never changes once written, so reading it here,
  // after the hold transaction, is safe.
  const hold = await adminDb.collection('failedRefunds').doc(held.holdId).get()
  const heldPaymentId = hold.exists ? (hold.data() as { paymentId?: unknown }).paymentId : null
  if (heldPaymentId === input.paymentId) return held
  const dup = await recordDuplicateLicensePayment({
    orderDocId: input.orderDocId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    creditedPaymentId: typeof heldPaymentId === 'string' ? heldPaymentId : null, amountPaise: input.amountPaise,
    eventId: input.eventId, organizerUid: input.organizerUid, detectedBy: input.detectedBy ?? 'confirm',
  })
  return { holdId: dup.holdId, created: dup.created, duplicate: true }
}

/**
 * F-05b follow-up — a CONFIRM route's captured payment (already verified there: signature, fetched payment, amount,
 * currency, Razorpay order) whose holdSupersededPayment transaction was SKIPPED because the order changed under it.
 * The order is RE-READ and the payment recorded durably on what it is NOW:
 *   gone .................................. payment-keyed review 'order_missing'
 *   another Razorpay order ................ payment-keyed review 'order_mismatch'
 *   held (any hold) ....................... that hold records THIS payment ⇒ the hold; otherwise the payment-keyed duplicate
 *   paid by another payment ............... the payment-keyed duplicate
 *   another amount ........................ payment-keyed review 'amount_mismatch'
 *   superseded + unheld again ............. holdSupersededPayment once more (the change settled)
 *   anything else (created, refunded …) ... payment-keyed review 'order_not_payable'
 * `{ retry: true }` ONLY when none of that can be established (a hold the order names is not readable yet, the order
 * is paid by THIS payment, or the hold is skipped again): the caller must then answer retryably — NEVER PAYMENT_HELD.
 * Every record is keyed by the payment (one per payment, created once in its own transaction).
 * Also used by the confirm routes for an order ALREADY HELD — under another hold id, or under its own hold for a reason
 * other than supersession — that none of their other branches owns (a verified payment there is recorded the same way:
 * THIS payment's hold, or its own duplicate — the existing hold is only read).
 */
export async function recordSkippedSupersededPayment(input: Parameters<typeof holdSupersededPayment>[0] & { currency: string }): Promise<
  { holdId: string; created: boolean; duplicate?: boolean; reviewed?: boolean } | { retry: true }
> {
  const detectedBy = input.detectedBy ?? 'confirm'
  const snap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(input.orderDocId).get()
  const o = snap.exists ? snap.data() as Record<string, unknown> : undefined
  const review = async (reason: LicensePaymentReviewReason) => {
    const r = await recordLicensePaymentReview({
      orderDocId: o ? input.orderDocId : null, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
      amountPaise: input.amountPaise, currency: input.currency,
      expectedAmountPaise: typeof o?.razorpayAmountPaise === 'number' ? o.razorpayAmountPaise : null, expectedCurrency: 'INR',
      expectedRazorpayOrderId: typeof o?.razorpayOrderId === 'string' ? o.razorpayOrderId : null,
      purpose: typeof o?.purpose === 'string' ? o.purpose : null, eventId: input.eventId, organizerUid: input.organizerUid,
      reason, detectedBy,
    })
    return { holdId: r.holdId, created: r.created, reviewed: true }
  }
  const duplicate = async (creditedPaymentId: string | null) => {
    const d = await recordDuplicateLicensePayment({
      orderDocId: input.orderDocId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId, creditedPaymentId,
      amountPaise: input.amountPaise, eventId: input.eventId, organizerUid: input.organizerUid, detectedBy,
    })
    return { holdId: d.holdId, created: d.created, duplicate: true }
  }
  if (!o) return review('order_missing')
  if (o.razorpayOrderId !== input.razorpayOrderId) return review('order_mismatch')
  const holdId = typeof o.manualRefundHoldId === 'string' && o.manualRefundHoldId ? o.manualRefundHoldId : null
  if (holdId) {
    const h = await adminDb.collection('failedRefunds').doc(holdId).get()
    if (!h.exists) return { retry: true }
    const heldPaymentId = h.get('paymentId')
    return heldPaymentId === input.paymentId ? { holdId, created: false } : duplicate(typeof heldPaymentId === 'string' ? heldPaymentId : null)
  }
  if (o.status === 'paid') {
    const credited = typeof o.razorpayPaymentId === 'string' && o.razorpayPaymentId ? o.razorpayPaymentId : null
    return credited === input.paymentId ? { retry: true } : duplicate(credited)
  }
  if (o.razorpayAmountPaise !== input.amountPaise) return review('amount_mismatch')
  if (isSupersededUnheld(o)) {
    const again = await holdSupersededPayment(input)
    return again.skipped ? { retry: true } : again
  }
  return review('order_not_payable')
}

/**
 * RD-CE-FIX M4 — a SECOND captured payment on a licence order that is already PAID (a double tap
 * across two tabs, a retried UPI collect, a Razorpay replay with a new payment). It used to be
 * acknowledged and dropped: the money was captured and nothing recorded it. Following the top-up
 * duplicate pattern (lib/wallet/topupReconciliation recordDuplicateTopupPayment), it is recorded as
 * an idempotent hold — keyed by the PAYMENT, so a replay of the same payment changes nothing — in the
 * same Super Admin refund queue the other licence holds use (`failedRefunds`), and flagged as a
 * suspicious payment. The order, its entitlement and its ledger lines are NOT touched: nothing is
 * granted twice, revoked, or refunded automatically.
 */
export async function recordDuplicateLicensePayment(input: {
  orderDocId:        string
  razorpayOrderId:   string | null
  paymentId:         string
  creditedPaymentId: string | null
  amountPaise:       number
  eventId:           string
  organizerUid:      string
  // RD-PRINT-BILL-P4 — 'sweep': found by the badge order reconciliation.
  detectedBy:        'webhook' | 'confirm' | 'sweep'
}): Promise<{ holdId: string; created: boolean }> {
  const holdId  = `license_dup_${input.paymentId}`
  const holdRef = adminDb.collection('failedRefunds').doc(holdId)
  const created = await adminDb.runTransaction(async txn => {
    const snap = await txn.get(holdRef)
    if (snap.exists) {
      txn.update(holdRef, { detectedBy: FieldValue.arrayUnion(input.detectedBy), updatedAt: now() })
      return false
    }
    txn.create(holdRef, {
      kind:              'license_duplicate_payment',
      status:            'open',
      orderId:           input.razorpayOrderId ?? input.orderDocId,
      licenseOrderId:    input.orderDocId,
      eventId:           input.eventId,
      organizerUid:      input.organizerUid,
      paymentId:         input.paymentId,
      creditedPaymentId: input.creditedPaymentId,
      amountPaise:       input.amountPaise,
      reason:            'duplicate_payment',
      source:            'license',
      detectedBy:        [input.detectedBy],
      note:              'Second captured payment on a licence order that was already paid. Nothing was granted for it and nothing was refunded automatically — a Super Admin must refund or resolve this explicitly.',
      createdAt:         now(),
      updatedAt:         now(),
    })
    return true
  })
  if (created) {
    await flagSuspiciousPayment({
      source: 'license', reason: 'duplicate_payment', paymentId: input.paymentId, orderId: input.razorpayOrderId ?? input.orderDocId,
      entityId: input.eventId, expectedAmountPaise: input.amountPaise, actualAmountPaise: input.amountPaise,
      expectedCurrency: 'INR', actualCurrency: 'INR',
    })
  }
  return { holdId, created }
}

// ─── Phase 2 · a captured payment that does not MATCH its order ──────────────────────────────
//
// A payment.captured whose amount, currency or Razorpay order id disagrees with the licence order it
// was looked up for, or whose order cannot be found any more. It must never be applied (the
// entitlement was priced for something else), and it used to be recorded only as a suspicious-payment
// row (`.add()`, duplicated on every webhook redelivery) — never as money in the Super Admin refund
// queue. It is now ALSO a durable hold, keyed by the PAYMENT so a redelivery changes nothing, in
// `status: 'review'`: the retry route refuses anything that is not 'open', so the money only moves
// after a Super Admin approves it (POST /api/admin/failed-refunds/[id]/review, approve_refund). The
// ORDER is deliberately NOT touched: a correctly-paid payment on it must still be able to settle it.

export type LicensePaymentReviewReason = 'amount_mismatch' | 'currency_mismatch' | 'order_mismatch' | 'order_missing'
  // Phase 2 — the order exists but can no longer take a payment (refunded, refunding, expired, or failed
  // with no hold) and this payment is not the one it already accounts for.
  | 'order_not_payable'

export async function recordLicensePaymentReview(input: {
  orderDocId:          string | null
  razorpayOrderId:     string
  paymentId:           string
  /** What was ACTUALLY captured — the amount and currency any refund would be made in. */
  amountPaise:         number
  currency:            string
  expectedAmountPaise: number | null
  expectedCurrency:    string
  expectedRazorpayOrderId?: string | null
  purpose:             string | null
  eventId:             string | null
  organizerUid:        string | null
  reason:              LicensePaymentReviewReason
  detectedBy:          'webhook' | 'confirm' | 'sweep'
  /** Orphaned-payment backstop — the live event's slug, for the Failed Refunds list (only when ownership was verified). */
  eventSlug?:          string | null
  /**
   * Orphaned-payment backstop — the evidence that the payment's Razorpay order matches no licence order (fetched
   * order identity, captured vs order amount/currency, classification, verified and claimed metadata). Optional and
   * additive. On an EXISTING record it is added once as `orphanEvidence` and nothing already recorded — reason,
   * amounts, ids, notes — is ever changed; a replay finds it present and writes nothing more.
   */
  orphanEvidence?:     Record<string, unknown>
}): Promise<{ holdId: string; created: boolean; evidenceAdded?: boolean }> {
  const holdId  = `license_review_${input.paymentId}`
  const holdRef = adminDb.collection('failedRefunds').doc(holdId)
  let evidenceAdded = false
  const created = await adminDb.runTransaction(async txn => {
    evidenceAdded = false
    const snap = await txn.get(holdRef)
    if (snap.exists) {
      const addEvidence = input.orphanEvidence !== undefined && snap.get('orphanEvidence') == null
      txn.update(holdRef, {
        detectedBy: FieldValue.arrayUnion(input.detectedBy), updatedAt: now(),
        ...(addEvidence ? { orphanEvidence: { ...input.orphanEvidence, recordedAt: now() } } : {}),
      })
      evidenceAdded = addEvidence
      return false
    }
    txn.create(holdRef, {
      kind:                'license_payment_review',
      status:              'review',
      orderId:             input.razorpayOrderId,
      licenseOrderId:      input.orderDocId,
      eventId:             input.eventId,
      organizerUid:        input.organizerUid,
      paymentId:           input.paymentId,
      amountPaise:         input.amountPaise,
      currency:            input.currency,
      expectedAmountPaise: input.expectedAmountPaise,
      expectedCurrency:    input.expectedCurrency,
      ...(input.expectedRazorpayOrderId !== undefined ? { expectedRazorpayOrderId: input.expectedRazorpayOrderId } : {}),
      purpose:             input.purpose,
      reason:              input.reason,
      source:              'license',
      detectedBy:          [input.detectedBy],
      note:                'Captured payment that does not match its licence order. Nothing was granted and nothing was refunded automatically — a Super Admin must approve a refund (Review) or resolve this explicitly.',
      ...(input.eventSlug ? { eventSlug: input.eventSlug } : {}),
      ...(input.orphanEvidence !== undefined ? { orphanEvidence: { ...input.orphanEvidence, recordedAt: now() } } : {}),
      createdAt:           now(),
      updatedAt:           now(),
    })
    return true
  })
  if (created) {
    // Written once per payment now (it used to be written again on every redelivery). Never throws.
    await flagSuspiciousPayment({
      source: 'license', reason: input.reason,
      paymentId: input.paymentId, orderId: input.razorpayOrderId,
      entityId: input.eventId ?? input.orderDocId ?? input.razorpayOrderId,
      expectedAmountPaise: input.expectedAmountPaise ?? 0, actualAmountPaise: input.amountPaise,
      expectedCurrency: input.expectedCurrency, actualCurrency: input.currency,
    })
  }
  return { holdId, created, ...(input.orphanEvidence !== undefined ? { evidenceAdded } : {}) }
}

// ─── F-04 · the answer for a payment on an order its settlement transaction refused AND held ──────────────────
//
// The refusing transaction (activateLicenseOrder / activateAddonOrder) wrote THE order-level hold
// `failedRefunds/license_hold_{orderId}` atomically with the order's `failed` state, so order and hold cannot
// disagree. For THIS payment that hold is the answer; a different captured payment on the same order is real
// money nothing else records — the payment-keyed duplicate hold. A hold missing for an order that names it
// (only reachable by manual tampering) is re-created, re-checked in its own transaction. Never granted, never
// refunded automatically.
export async function resolveOrderHoldPayment(input: {
  orderId: string; razorpayOrderId: string; paymentId: string; amountPaise: number; eventId: string; organizerUid: string
  detectedBy: 'webhook' | 'confirm' | 'sweep'
  /** The refusal the settlement transaction recorded on the order (failReason) and on its hold (reason). */
  failReason: string
  reason: Parameters<typeof recordManualRefundHold>[0]['reason']
  purpose: string
}): Promise<{ holdId: string; duplicate: boolean; created: boolean }> {
  const holdId = `license_hold_${input.orderId}`
  let h = await adminDb.collection('failedRefunds').doc(holdId).get()
  if (!h.exists) {
    await recordManualRefundHold({
      orderDocId: input.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
      amountPaise: input.amountPaise, eventId: input.eventId, organizerUid: input.organizerUid,
      reason: input.reason, source: 'license', failReason: input.failReason,
      details: { currency: 'INR', purpose: input.purpose, failDetail: 'hold_recreated', detectedBy: input.detectedBy },
      onlyIfOrder: (o, id) => o?.status === 'failed' && o?.failReason === input.failReason
        && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === id) && o?.razorpayOrderId === input.razorpayOrderId,
    })
    h = await adminDb.collection('failedRefunds').doc(holdId).get()
  }
  const heldPayment = h.exists ? (h.data() as { paymentId?: unknown }).paymentId : null
  if (heldPayment === input.paymentId) return { holdId, duplicate: false, created: false }
  const dup = await recordDuplicateLicensePayment({
    orderDocId: input.orderId, razorpayOrderId: input.razorpayOrderId, paymentId: input.paymentId,
    creditedPaymentId: typeof heldPayment === 'string' ? heldPayment : null, amountPaise: input.amountPaise,
    eventId: input.eventId, organizerUid: input.organizerUid, detectedBy: input.detectedBy,
  })
  return { holdId: dup.holdId, duplicate: true, created: dup.created }
}
