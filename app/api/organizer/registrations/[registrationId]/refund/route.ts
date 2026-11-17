// POST /api/organizer/registrations/[registrationId]/refund
//
// Issues a Razorpay refund for a paid registration — the WHOLE charge (the default, unchanged) or, P1-B, a stated
// amount in integer paise: a PARTIAL refund, several sequential partials, and the final one that refunds what is left.
// Body: { reason, amountPaise?, operationKey? }. What is still refundable is computed on the server from the payment
// intent (charged − counted gateway refunds − in-flight refund operations; manual refunds keep their own workflow) —
// see lib/refunds/refundOperations.ts. A refund that completes the charge takes the registration's paid →
// refund_pending claim exactly as before; a partial one leaves the registration paid and holds its unreleased
// settlement until the gateway confirms it (refund.processed → the F-09 proportional reversal, no review).
//
// Idempotent by construction (RD-REGISTRATIONS-01 Phase 2 / H2): the same logical
// refund request executes AT MOST ONE gateway refund. Three layers cooperate:
//   1. an already-'refunded' registration returns its RECORDED outcome (retry → same result);
//   2. a transactional 'paid' → 'refund_pending' claim blocks concurrent double-refund;
//   3. before creating a Razorpay refund the route asks Razorpay whether this payment is
//      already refunded and REUSES that refund — so a retry after a lost/timed-out response
//      can never issue a SECOND gateway refund.

import { NextRequest, NextResponse }    from 'next/server'
import { FieldValue }                   from 'firebase-admin/firestore'
import { adminDb }           from '@/lib/firebase/admin'
import { resolveSuperAdminUid }        from '@/lib/admin/auth'
import { parseFinancialReason }        from '@/lib/admin/financialGuard'
import { logAdminActionOrRecord }      from '@/lib/admin/audit'
import { razorpay }                     from '@/lib/razorpay/client'
import { updatePaymentIntentRefund }    from '@/lib/firebase/firestore/paymentIntents'
import { writeAuditEntry, loadOwnedRegistration } from '@/lib/firebase/firestore/registrations'
import { reversePlatformTransactionAndDebit } from '@/lib/firebase/firestore/platformTransactions'
import { recordRefundLedgerReconciliation, recordRefundHoldClosureRetry, closeRefundHoldOrQueue } from '@/lib/payments/registrationReconciliation'
import { ensureRegistrationRefundRecord, finalizePendingRegistrationRefund, resolveQueuedRefundReversal, holdSettlementForPendingRefund, accumulatePaymentRefund, recordRefundFailure } from '@/lib/refunds/registrationRefunds'
import { claimRefundOperation, markOperationInitiated, failOperationAtInitiation, markGatewayAttempt } from '@/lib/refunds/refundOperationStore'
import { OPERATION_ID_RE, REFUND_LIST_COUNT } from '@/lib/refunds/refundOperations'
import { reconcileCancellationLiabilityRefunds } from '@/lib/settlements/cancellationLiabilityReview'
import { checkRateLimit }               from '@/lib/rateLimit'
import { releaseIdentifier }            from '@/lib/identifiers/engine'
// RD-BIB-TIMING-01 · the device is surrendered with the number, and goes first.
import { detachTimingTagByRegistration } from '@/lib/identifiers/timingTagEngine'
import { paymentIntentFromData }       from '@/lib/firebase/firestore/paymentIntents'
import { readProvider }                from '@/lib/payments/providers/types'
import { captureFinancialError }       from '@/lib/monitoring/sentry'

export interface RefundRegistrationResponse {
  success:      boolean
  refundId?:    string
  refundAmount?: number
  error?:        string
  /**
   * RD-REFUND-STATUS-01 — true when Razorpay accepted the refund but has NOT yet processed it. The
   * registration stays `refund_pending` and is finalized by the refund.processed webhook (gateway
   * evidence); nothing is reversed or emailed until then.
   */
  pending?:      boolean
  /** P1-B — the refund operation (one per refund; a retry with the same operationKey resumes it). */
  operationId?:  string
  /** P1-B — a partial refund: the registration stays paid; the webhook accounts it when the gateway confirms it. */
  partial?:      boolean
  code?:         string
}

// H2 idempotency: returns the id of an existing non-failed Razorpay refund of the given
// amount for a payment, or null if none exists. Lets the caller REUSE a refund a prior
// (timed-out) attempt already created instead of issuing a second gateway refund. On lookup
// failure returns null and falls through to create — the transactional claim + revert-on-error
// still guard concurrency, so this can only ever ADD safety, never remove it.
//
// P1-B — a refund OPERATION is matched by the operation id it carries in its notes (two partial refunds of the same
// amount are different refunds); the amount match above is kept only where it was always valid — the refund that
// completes the charge with nothing refunded before it — and for an earlier unlinked final attempt of the same amount.
type ExistingRefundLookup = { kind: 'found'; id: string; status: unknown } | { kind: 'none' } | { kind: 'lookup_failed' }
async function findExistingRefund(paymentId: string, amount: number, op: { operationId: string; amountMatch: boolean; adoptableOperationIds: string[] }): Promise<ExistingRefundLookup> {
  try {
    // P1 final review — the maximum page (Razorpay returns only the last 10 refunds by default)
    const res   = await razorpay.payments.fetchMultipleRefund(paymentId, { count: REFUND_LIST_COUNT })
    const items = Array.isArray(res?.items) ? res.items : []
    const noteOp = (r: unknown) => ((r as { notes?: { refundOperationId?: unknown } }).notes?.refundOperationId)
    const live = items.filter(r => r.status !== 'failed')
    const match = live.find(r => noteOp(r) === op.operationId)
      ?? live.find(r => r.amount === amount && op.adoptableOperationIds.includes(String(noteOp(r))))
      ?? (op.amountMatch ? live.find(r => r.amount === amount) : undefined)
    // RD-REFUND-STATUS-01 — the reused refund's own status decides, exactly as for a new one.
    return match ? { kind: 'found', id: match.id, status: match.status } : { kind: 'none' }
  } catch (err) {
    console.error('[refund] existing-refund lookup failed:', { paymentId, err })
    return { kind: 'lookup_failed' }
  }
}

/**
 * P1-B · read the gateway's record of ONE accepted partial refund and apply a processed / failed outcome exactly as
 * the webhook would (accumulatePaymentRefund / recordRefundFailure — both idempotent per refund id). 'pending' when
 * the gateway has not concluded it (or could not be read): nothing changes.
 */
async function recoverPartialOutcome(a: {
  orderId: string; paymentId: string; registrationId: string; refundId: string; amountPaise: number; operationId: string
  callerUid: string; organizerUid: string; eventSlug: string | null; reason: string
}): Promise<'processed' | 'failed' | 'pending'> {
  let status: unknown
  try {
    const res = await razorpay.payments.fetchMultipleRefund(a.paymentId, { count: REFUND_LIST_COUNT })
    const items = Array.isArray(res?.items) ? res.items : []
    status = items.find(r => r.id === a.refundId)?.status
  } catch (err) {
    console.error('[refund] recovery lookup failed:', { refundId: a.refundId, err })
    return 'pending'
  }
  if (status === 'processed') {
    // the gateway fact first, keyed by the refund id (the webhook converges on the same record) — then the accounting
    await ensureRegistrationRefundRecord({
      razorpayRefundId: a.refundId, gatewayPaymentId: a.paymentId, gatewayOrderId: a.orderId, amountPaise: a.amountPaise,
      origin: 'organizer', initiatedBy: a.callerUid, reason: 'organizer_initiated', registrationId: a.registrationId,
      eventSlug: a.eventSlug, organizerUid: a.organizerUid, metadata: { refundOperationId: a.operationId, refundKind: 'partial', recoveredFromGateway: true, gatewayStatus: 'processed' },
    })
    const acc = await accumulatePaymentRefund(a.orderId, a.refundId, a.amountPaise, { noteOperationId: a.operationId })
    await reconcileCancellationLiabilityRefunds(a.registrationId, { uid: a.callerUid, role: 'super_admin' })
      .catch(err => captureFinancialError(err, { scope: 'refund.partial_liability_reconcile_failed', registrationId: a.registrationId }))
    await logAdminActionOrRecord({
      adminUid: a.callerUid, actorRole: 'super_admin', action: 'registration.refunded', entityType: 'registration', entityId: a.registrationId,
      reason: a.reason,
      metadata: { organizerUid: a.organizerUid, refundAmountPaise: a.amountPaise, refundId: a.refundId, paymentId: a.paymentId, orderId: a.orderId,
        partial: true, refundOperationId: a.operationId, recoveredFromGateway: true, accounted: 'planned' in acc && acc.planned === true },
      correlation: { registrationId: a.registrationId, refundId: a.refundId, paymentId: a.paymentId, orderId: a.orderId, organizerUid: a.organizerUid },
    })
    return 'processed'
  }
  if (status === 'failed') {
    await recordRefundFailure({
      razorpayRefundId: a.refundId, gatewayPaymentId: a.paymentId, gatewayOrderId: a.orderId, amountPaise: a.amountPaise,
      origin: 'organizer', initiatedBy: a.callerUid, reason: 'gateway_refund_failed', registrationId: a.registrationId,
      eventSlug: a.eventSlug, organizerUid: a.organizerUid, failureReason: 'reported failed by the gateway (recovery read)', noteOperationId: a.operationId,
    })
    return 'failed'
  }
  return 'pending'
}

/** P1-B — Razorpay REFUSED the call (a 4xx answer): no refund was created. Anything else (network, 5xx) is unknown. */
function gatewayRefused(err: unknown): boolean {
  const code = (err as { statusCode?: unknown })?.statusCode
  return typeof code === 'number' && code >= 400 && code < 500
}

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ registrationId: string }> },
): Promise<NextResponse<RefundRegistrationResponse>> {
  // ── 1. Auth — SUPER ADMIN ONLY ─────────────────────────────────────────────
  //
  // RD-PAYMENT-REFUND-AUTHORITY-02. This was `authorizeWorkspace(req, 'transactions')`,
  // which GA-7B had already narrowed from the operational `registrations` permission to a
  // finance one. That was the right direction and still not far enough: `transactions` is
  // held by the workspace OWNER and by the delegated `finance` role, so an organizer could
  // return an attendee's money — and a delegate could do it on the organizer's behalf —
  // with no platform involvement.
  //
  // A refund is money leaving the platform to a third party. It is now gated on
  // `resolveSuperAdminUid`, which requires the uid to be in the ADMIN_UIDS deployment
  // configuration and not merely to carry an `admin: true` Firebase claim — a compromised
  // admin session cannot widen it, because widening it requires a deploy.
  const superAdminUid = await resolveSuperAdminUid(req.headers.get('authorization'))
  if (!superAdminUid) {
    return NextResponse.json(
      { success: false, error: 'Refunds can only be initiated by a platform super administrator.' },
      { status: 403 },
    )
  }
  const callerUid = superAdminUid

  // RD-PHASE4-S4 · D3 — a reason (3–500 characters), checked before anything moves.
  let reqBody: { reason?: unknown; amountPaise?: unknown; operationKey?: unknown } = {}
  try { reqBody = await req.json() as typeof reqBody } catch { reqBody = {} }
  const reasonCheck = parseFinancialReason(reqBody.reason)
  if (!reasonCheck.ok) {
    return NextResponse.json({ success: false, error: reasonCheck.error, code: reasonCheck.code }, { status: 400 })
  }
  const refundReason = reasonCheck.reason
  // P1-B — an optional amount (integer paise; re-validated against the server's balance in the claim) and an optional
  // operation key (a retry with the same key resumes the same refund). Absent ⇒ the whole charge, as before.
  const requestedPaise = reqBody.amountPaise ?? undefined
  if (requestedPaise !== undefined && (typeof requestedPaise !== 'number' || !Number.isSafeInteger(requestedPaise) || requestedPaise <= 0)) {
    return NextResponse.json({ success: false, error: 'The refund amount must be a positive whole number of paise.', code: 'INVALID_AMOUNT' }, { status: 400 })
  }
  if (reqBody.operationKey !== undefined && (typeof reqBody.operationKey !== 'string' || !OPERATION_ID_RE.test(reqBody.operationKey))) {
    return NextResponse.json({ success: false, error: 'operationKey must be 8–80 letters, digits, "_" or "-".', code: 'INVALID_OPERATION_KEY' }, { status: 400 })
  }
  const operationKey = typeof reqBody.operationKey === 'string' ? reqBody.operationKey : null
  const explicit = requestedPaise !== undefined || operationKey !== null

  // The organizer is no longer derived from the caller's workspace — a super admin has
  // none. It comes from the registration itself, so every downstream write (ledger debit,
  // audit entry, wallet) still lands on the workspace that actually owns the money.
  const ownerSnap = await adminDb.collection('registrations').doc((await context.params).registrationId ?? '').get()
  if (!ownerSnap.exists) {
    return NextResponse.json({ success: false, error: 'Registration not found' }, { status: 404 })
  }
  const uid = (ownerSnap.data() as { organizerUid?: unknown }).organizerUid
  if (typeof uid !== 'string' || !uid) {
    return NextResponse.json(
      { success: false, error: 'This registration has no organizer and cannot be refunded automatically.' },
      { status: 409 },
    )
  }

  // ── 1b. Rate limit — 10 refunds per hour per organizer (H-3) ────────────────
  const rl = checkRateLimit(uid, 'organizer-refund', 10, 60 * 60 * 1000)
  if (rl.limited) {
    return NextResponse.json(
      { success: false, error: 'Too many refund requests. Please wait before retrying.' },
      { status: 429 },
    )
  }

  const { registrationId } = await context.params
  if (!registrationId) {
    return NextResponse.json({ success: false, error: 'registrationId is required' }, { status: 400 })
  }

  // ── 2. Load registration + ownership (canonical resolver, M7) ──────────────
  const owned = await loadOwnedRegistration(registrationId, uid)
  if (!owned.ok) return NextResponse.json({ success: false, error: owned.error }, { status: owned.status })
  const reg    = owned.reg
  const regRef = adminDb.collection('registrations').doc(registrationId)

  // ── 3. Guard: only paid registrations can be refunded ─────────────────────
  // Idempotent retry (H2): an ALREADY-refunded registration returns its recorded
  // outcome (persisted at step 7) rather than an error — a duplicate request (double
  // click, browser retry, refresh after a lost response) resolves to the same completed
  // refund, never a second one. No gateway call is made.
  // P1-B — an explicit amount / operation key is decided by the claim below (a retry of a completed operation gets its
  // recorded outcome there; a new refund of a refunded registration is refused there).
  if (reg.paymentStatus === 'refunded' && !explicit) {
    return NextResponse.json({
      success:      true,
      refundId:     typeof reg.refundId     === 'string' ? reg.refundId     : undefined,
      refundAmount: typeof reg.refundAmount  === 'number' ? reg.refundAmount : undefined,
    })
  }
  if (reg.paymentStatus === 'refund_pending' && !explicit) {
    return NextResponse.json(
      { success: false, error: 'A refund is already in progress for this registration' },
      { status: 409 },
    )
  }
  if (reg.paymentStatus !== 'paid' && reg.paymentStatus !== 'refunded' && reg.paymentStatus !== 'refund_pending') {
    return NextResponse.json(
      { success: false, error: 'Only paid registrations can be refunded' },
      { status: 400 },
    )
  }
  // RD-REFUND-MANUAL-01 — part of this payment was already returned MANUALLY (outside the gateway). A full gateway
  // refund would repay that part twice; the remainder is refunded through the manual workflow. The webhook holds
  // any gateway refund of such a payment for review regardless (accumulatePaymentRefund).
  const manualRefunded = (reg as { manualRefunds?: { refundedPaise?: unknown } }).manualRefunds?.refundedPaise
  if (typeof manualRefunded === 'number' && manualRefunded > 0) {
    return NextResponse.json(
      { success: false, error: 'Part of this payment was already refunded manually. Refund the remainder through the manual refund workflow.' },
      { status: 409 },
    )
  }

  // ── 4. Find the payment intent for this registration ──────────────────────
  const piSnap = await adminDb
    .collection('paymentIntents')
    .where('registrationId', '==', registrationId)
    .limit(1)
    .get()

  if (piSnap.empty) {
    return NextResponse.json(
      { success: false, error: 'Payment record not found — cannot issue refund' },
      { status: 422 },
    )
  }

  // P2.2 · G10 — normalized (a legacy intent without `provider` reads as razorpay), never a raw cast
  const pi = paymentIntentFromData(piSnap.docs[0].data())!
  const { paymentId, orderId } = pi

  // ═══ PROVIDER OWNERSHIP · THIS ROUTE REFUNDS THROUGH RAZORPAY ONLY ═════════
  //
  // Everything below calls `razorpay.payments.refund` directly. It reads the payment intent
  // but never looked at `provider`, so refunding a Cashfree registration would have handed a
  // Cashfree `cf_payment_id` to Razorpay's refund API — against the wrong gateway, for a
  // payment Razorpay has never heard of.
  //
  // It REFUSES rather than routing to Cashfree's adapter, and the distinction matters: the
  // Cashfree refund CREATE contract is verified, but nothing that resolves a refund to a
  // terminal state is. No Cashfree refund-status webhook event and no refund status value
  // set exists anywhere in this repository, so a refund opened here would sit PENDING with
  // no webhook, no poller and no reconciliation to finish it. Creating money movement we
  // cannot track is worse than declining to start it.
  //
  // `readProvider` keeps historical intents (no discriminator) reading as Razorpay, so this
  // changes nothing for any payment that exists today.
  const intentProvider = readProvider(pi.provider)
  if (intentProvider !== 'razorpay') {
    captureFinancialError('refund_provider_unsupported', {
      scope: 'refund.provider_unsupported', registrationId, orderId,
      provider: intentProvider,
      detail: 'refund declined: this route settles through Razorpay only — nothing was charged or refunded',
    })
    return NextResponse.json(
      { success: false, error: 'Refunds for this payment method are not available yet. No refund was issued.' },
      { status: 422 },
    )
  }

  if (!paymentId) {
    return NextResponse.json(
      { success: false, error: 'Razorpay payment ID not recorded — cannot issue refund' },
      { status: 422 },
    )
  }

  // ── 5. Atomic guard: claim the refund OPERATION before calling Razorpay ─────
  // P1-B · ONE transaction over the registration, the payment intent and the settlement row re-reads every
  // authoritative input, computes what is left and RESERVES this refund (lib/refunds/refundOperationStore.ts).
  // Concurrent / retried requests serialize on the intent: two of them can never reserve more than the charge, and a
  // retry with the same operationKey resumes the same refund. A refund that completes the charge also takes the
  // registration's paid → 'refund_pending' claim (audit C-3), exactly as before; a partial one holds the settlement.
  const claim = await claimRefundOperation({ registrationId, orderId, paymentId, callerUid, requestedPaise, operationKey })
  if (!claim.ok) {
    return NextResponse.json({ success: false, error: claim.error, code: claim.code }, { status: claim.status })
  }
  if ('done' in claim) {
    // a retry of a refund the gateway already accepted: its recorded outcome — never a second gateway refund.
    // P1-B · MISSED-WEBHOOK RECOVERY for a partial refund (the registration stays paid, so nothing else shows its
    // outcome): the gateway's own record of THIS refund is read (read-only) and a processed / failed outcome is
    // applied through the SAME exactly-once paths the webhook uses. Nothing is created or re-sent.
    if (claim.done === 'initiated' && claim.operation.kind === 'partial' && claim.operation.refundId) {
      const recovered = await recoverPartialOutcome({
        orderId, paymentId, registrationId, refundId: claim.operation.refundId, amountPaise: claim.operation.amountPaise,
        operationId: claim.operation.operationId, callerUid, organizerUid: uid, eventSlug: typeof reg.eventSlug === 'string' ? reg.eventSlug : null, reason: refundReason,
      })
      if (recovered === 'failed') {
        return NextResponse.json({ success: false, error: 'Razorpay reports this refund as failed. No money was returned.', code: 'GATEWAY_REFUND_FAILED', operationId: claim.operation.operationId }, { status: 502 })
      }
      if (recovered === 'processed') {
        return NextResponse.json({ success: true, refundId: claim.operation.refundId, refundAmount: claim.operation.amountPaise, operationId: claim.operation.operationId, partial: true })
      }
    }
    return NextResponse.json({
      success: true, refundId: claim.operation.refundId ?? undefined, refundAmount: claim.operation.amountPaise,
      pending: claim.done !== 'processed', operationId: claim.operation.operationId, partial: claim.operation.kind === 'partial',
    })
  }
  const operation    = claim.operation
  const operationId  = operation.operationId
  const refundAmount = operation.amountPaise
  const isPartial    = operation.kind === 'partial'
  const releaseFinalClaim = () => adminDb.runTransaction(async tx => {
    // RD-FIN-02 · CONDITIONAL: a gateway timeout may hide a refund that DID happen, and the webhook may already have
    // finalized it as 'refunded' — that must never be overwritten back to 'paid'.
    if ((await tx.get(regRef)).get('paymentStatus') === 'refund_pending') {
      tx.update(regRef, { paymentStatus: 'paid', refundClaim: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
    }
  }).catch(e => console.error('[refund] Failed to revert refund_pending to paid:', e))
  const releaseOperation = (why: string) => failOperationAtInitiation({ orderId, registrationId, operationId, reason: why })
    .catch(e => console.error('[refund] Failed to release the refund operation:', { operationId, e }))

  // ── 6. Issue refund via Razorpay ───────────────────────────────────────────
  // Pass registrationId (and P1-B the operation id) in notes for Razorpay-side traceability and as a
  // deterministic receipt for deduplication on the Razorpay dashboard.
  let refundId: string
  // RD-REFUND-STATUS-01 — Razorpay's status for THIS refund ('pending' | 'processed' | 'failed').
  let refundStatus: unknown
  // Idempotency (H2): a PRIOR attempt may have already created a Razorpay refund whose HTTP response was lost
  // (timeout/proxy). Before creating a NEW refund, ask Razorpay whether this payment already carries THIS refund
  // (its operation id; or the whole charge when nothing was refunded before) and reuse it — so a retry can never
  // issue a SECOND gateway refund. Reuses the existing razorpay.payments.fetchMultipleRefund read API.
  const existing = await findExistingRefund(paymentId, refundAmount, { operationId, amountMatch: claim.legacyFull, adoptableOperationIds: claim.adoptableOperationIds })
  if (existing.kind === 'lookup_failed' && claim.resumed) {
    // a RESUMED operation may already have a gateway refund we cannot see: never create blind — it stays reserved
    return NextResponse.json(
      { success: false, error: 'Could not confirm whether this refund already reached the gateway, so nothing was sent. Retry shortly.', code: 'GATEWAY_OUTCOME_UNKNOWN', operationId },
      { status: 503 },
    )
  }
  // P1-B review · FAIL CLOSED. Razorpay offers no idempotency key on this SDK call and no lookup by notes / receipt, and
  // its refund LIST may lag. So an operation whose earlier call MAY have reached the gateway (gatewayAttemptedAtMs) is
  // never sent again merely because the list does not show its refund: only gateway evidence links it (its operation id
  // in a listed refund's notes — above —, a refund.created / processed / failed event), and only an explicit Super
  // Admin conclusion on strong evidence (concludeUnresolvedOperation) releases it. The amount stays reserved meanwhile.
  if (existing.kind !== 'found' && operation.gatewayAttemptedAtMs) {
    return NextResponse.json(
      { success: false, code: 'GATEWAY_OUTCOME_UNKNOWN', operationId,
        error: 'An earlier attempt may have created this refund, and the gateway does not show it yet. Nothing was sent again; the amount stays reserved until the gateway confirms the outcome (or a Super Admin concludes, on gateway evidence, that no refund exists).' },
      { status: 503 },
    )
  }
  // The attempt is recorded BEFORE the call: if it cannot be recorded, nothing is sent (a later retry must know).
  if (existing.kind !== 'found' && !(await markGatewayAttempt({ orderId, operationId }))) {
    return NextResponse.json(
      { success: false, error: 'The refund could not be recorded safely, so nothing was sent. Retry shortly.', code: 'GATEWAY_OUTCOME_UNKNOWN', operationId },
      { status: 503 },
    )
  }
  try {
    if (existing.kind === 'found') {
      refundId = existing.id
      refundStatus = existing.status
    } else {
      const refund = await razorpay.payments.refund(paymentId, {
        amount:  refundAmount,
        speed:   'optimum',
        notes:   { registrationId, reason: 'organizer_initiated', refundOperationId: operationId },
        receipt: (claim.legacyFull ? `rfnd_${registrationId}` : `rfnd_${operationId}`).slice(0, 40),
      })
      refundId = refund.id
      refundStatus = (refund as { status?: unknown }).status
    }
  } catch (err) {
    console.error('[refund] Razorpay API error:', { registrationId, paymentId, err })
    if (!gatewayRefused(err)) {
      // P1-B review — the outcome is UNKNOWN (network / timeout / 5xx): the refund may exist. FAIL CLOSED for every
      // refund — the amount stays reserved, a full refund keeps its refund_pending claim (so the refund.processed
      // webhook still finishes it with evidence) and a partial keeps its settlement hold. A retry with the same
      // operationKey only ever links the refund the gateway shows; it never sends another one (see above).
      return NextResponse.json(
        { success: false, error: 'The gateway did not answer. The refund may have been created; it will not be sent again. Retry later to confirm the outcome.', code: 'GATEWAY_OUTCOME_UNKNOWN', operationId },
        { status: 503 },
      )
    }
    // Razorpay REFUSED it (4xx): no refund was created.
    // Revert to 'paid' so the organizer can retry — refund_pending would block future attempts.
    if (!isPartial) await releaseFinalClaim()
    await releaseOperation('gateway_error')
    return NextResponse.json(
      { success: false, error: 'Razorpay refund failed. Please try again or contact support.' },
      { status: 502 },
    )
  }

  // ── RD-REFUND-STATUS-01 · Razorpay said the refund FAILED: no money moved ──
  // Nothing is recorded (a refund record would count as money out); the claim is released exactly as
  // the error path above does, so the Super Admin can retry.
  if (refundStatus === 'failed') {
    if (!isPartial) await releaseFinalClaim()
    await releaseOperation('gateway_failed')
    return NextResponse.json(
      { success: false, error: 'Razorpay reported this refund as failed. No money was returned; you can try again.' },
      { status: 502 },
    )
  }

  // P1-B — the gateway accepted it: link the refund to its operation (still reserved until the gateway confirms it).
  await markOperationInitiated({ orderId, registrationId, operationId, refundId })
    .catch(err => console.error('[refund] Failed to link the refund to its operation (the webhook links it by notes):', { operationId, refundId, err }))

  // ── 7. Persist successful refund ──────────────────────────────────────────
  //
  // RD-FIN-01: the gateway record is written FIRST and keyed by the Razorpay refund id,
  // so this path and the `refund.processed` webhook converge on ONE document. Whichever
  // observes the refund first creates it; the other finds it and does not duplicate.
  // Without this, an organizer-initiated refund would exist only as three fields on the
  // registration and the webhook would later record it as if it were a separate event.
  // P1-B review — a PARTIAL refund's record is written only once the gateway CONFIRMS it (here when processed at once;
  // otherwise by the refund.processed webhook or the recovery read): every refund total counts registrationRefunds
  // records, so an in-flight partial must not have one. While pending it exists only as its reserved operation.
  const recordNow = !isPartial || refundStatus === 'processed'
  if (recordNow) await ensureRegistrationRefundRecord({
    razorpayRefundId: refundId,
    gatewayPaymentId: paymentId,
    gatewayOrderId:   orderId,
    amountPaise:      refundAmount,
    origin:           'organizer',
    initiatedBy:      callerUid,
    reason:           'organizer_initiated',
    registrationId,
    eventSlug:        typeof reg.eventSlug === 'string' ? reg.eventSlug : null,
    organizerUid:     typeof reg.organizerUid === 'string' ? reg.organizerUid : null,
    // P1 final review — the gateway's answer: a refund only ACCEPTED (pending) is not counted in refund totals until confirmed
    metadata:         { refundOperationId: operationId, refundKind: operation.kind, gatewayStatus: typeof refundStatus === 'string' ? refundStatus : 'unknown' },
  }).catch(err => {
    // Never fails the refund: the gateway has already returned the money, and refusing
    // here would leave the organizer retrying a refund that already happened. The
    // reconciliation surface picks up anything this drops.
    console.error('[refund] refund record write failed:', { registrationId, refundId, err })
  })

  // ── P1-B · a PARTIAL refund: the registration stays paid ─────────────────────
  // Accepted but not processed: nothing is accounted until the gateway confirms it (refund.processed). Processed at
  // once: accounted now through the SAME exactly-once path the webhook uses (counted on the intent, the F-09
  // proportional share reversed from the bucket holding the settlement, the operation's hold lifted when nothing else
  // needs it) — the webhook's later delivery is then a duplicate.
  if (isPartial) {
    if (refundStatus !== 'processed') {
      await logAdminActionOrRecord({
        adminUid: callerUid, actorRole: 'super_admin', action: 'registration.refund_initiated', entityType: 'registration', entityId: registrationId,
        reason: refundReason,
        metadata: { organizerUid: uid, refundAmountPaise: refundAmount, refundId, paymentId, orderId, partial: true, refundOperationId: operationId,
          chargedPaise: claim.balance.chargedPaise, previouslyRefundedPaise: claim.balance.refundedPaise, gatewayStatus: typeof refundStatus === 'string' ? refundStatus : 'unknown' },
        correlation: { registrationId, refundId, paymentId, orderId, organizerUid: uid },
      })
      return NextResponse.json({ success: true, refundId, refundAmount, pending: true, operationId, partial: true })
    }
    const acc = await accumulatePaymentRefund(orderId, refundId, refundAmount, { noteOperationId: operationId }).catch(err => {
      captureFinancialError(err, { scope: 'refund.partial_accounting_failed', registrationId, refundId, detail: 'the refund.processed webhook accounts it' })
      return null
    })
    await reconcileCancellationLiabilityRefunds(registrationId, { uid: callerUid, role: 'super_admin' })
      .catch(err => captureFinancialError(err, { scope: 'refund.partial_liability_reconcile_failed', registrationId }))
    await logAdminActionOrRecord({
      adminUid: callerUid, actorRole: 'super_admin', action: 'registration.refunded', entityType: 'registration', entityId: registrationId,
      reason: refundReason,
      metadata: { organizerUid: uid, refundAmountPaise: refundAmount, refundId, paymentId, orderId, partial: true, refundOperationId: operationId,
        accounted: !!acc && 'planned' in acc && acc.planned === true },
      correlation: { registrationId, refundId, paymentId, orderId, organizerUid: uid },
    })
    return NextResponse.json({ success: true, refundId, refundAmount, operationId, partial: true })
  }

  // ── RD-REFUND-STATUS-01 · accepted but NOT yet processed by Razorpay ──────────
  // The refund EXISTS (recorded above) but has not completed, so nothing is finalized here: the
  // registration stays `refund_pending` with its claim, no ledger is reversed, no email is sent.
  // The refund.processed webhook finalizes it with gateway evidence (finalizePendingRegistrationRefund,
  // which also holds the settlement and queues the reversal); refund.failed is flagged for review
  // (failed_while_pending). The Super Admin's request and reason are audited now.
  if (refundStatus !== 'processed') {
    // The money is on its way back: the unreleased settlement must not be paid out meanwhile.
    await holdSettlementForPendingRefund(registrationId, refundId).catch(err =>
      console.error('[refund] Failed to hold the settlement for a pending refund:', { registrationId, refundId, err }))
    await logAdminActionOrRecord({
      adminUid:    callerUid,
      actorRole:   'super_admin',
      action:      'registration.refund_initiated',
      entityType:  'registration',
      entityId:    registrationId,
      reason:      refundReason,
      metadata:    { organizerUid: uid, refundAmountPaise: refundAmount, refundId, paymentId, orderId, gatewayStatus: typeof refundStatus === 'string' ? refundStatus : 'unknown' },
      correlation: { registrationId, refundId, paymentId, orderId, organizerUid: uid },
    })
    return NextResponse.json({ success: true, refundId, refundAmount, pending: true })
  }

  // RD-FIN-02 · the ONE evidence-checked transition (shared with the refund.processed webhook).
  // R-A — with the operation id it also counts the refund on the intent and closes the operation, in the same
  // transaction: the full refund is accounted even if its refund.processed webhook is lost.
  const fin = await finalizePendingRegistrationRefund(registrationId, { refundId, amountPaise: refundAmount, gatewayPaymentId: paymentId }, { orderId, operationId })
  if (fin === 'already_refunded') {
    // The webhook finished it first — its side effects already ran exactly once.
    return NextResponse.json({ success: true, refundId, refundAmount })
  }
  if (fin !== 'won') {
    captureFinancialError('refund_finalize_unexpected', { scope: 'refund.finalize', registrationId, refundId, fin,
      detail: 'gateway refund exists; registration not in the claimed state — reconcile manually' })
    return NextResponse.json({ success: true, refundId, refundAmount })   // money moved: report it truthfully
  }

  // Update paymentIntents (best-effort — Razorpay refund already succeeded)
  // P1-B review — the intent's refundAmount is the CUMULATIVE amount refunded (the earlier counted refunds + this final
  // one = the charge), as the webhook writes it and registrationCreditGuard reads it; identical for a single full refund.
  updatePaymentIntentRefund(orderId, refundId, 'processed', claim.balance.refundedPaise + refundAmount).catch(err =>
    console.error('[refund] Failed to update paymentIntents:', err),
  )

  // ── 8b. Reverse platform ledger + debit organizer revenue wallet — ATOMIC ──
  // Status flip + wallet debit commit in a single Firestore transaction and are
  // idempotent: if the refund.processed webhook reverses the same ledger entry
  // concurrently, only one call debits the wallet — no double-debit. No-op if no
  // ledger entry exists (registration predates the ledger). Awaited so a failure
  // is logged rather than lost as an unhandled rejection.
  // RD-REFUND-RECOVER-01 — finalize (above) already held the unreleased settlement and queued this
  // reversal in the same transaction that marked the registration refunded, so a crash before or
  // during this call is recovered by the drain. On success the queued record is resolved.
  try {
    await reversePlatformTransactionAndDebit(`ptx_${registrationId}`)
    await resolveQueuedRefundReversal(registrationId)
    // R-D — the payment is now fully refunded, COUNTED on the intent (R-A) and reversed: close the settlement refund hold
    // its claim placed, exactly as the refund.processed webhook does (the SAME evidence-gated closure: it re-checks the
    // reversal, gatewayRefundFullBy, counted total = charge and every refund record, and moves no money). Before, only the
    // webhook ever closed it, so a lost webhook left the hold open. A refused closure stays open for review; a failed one
    // is queued for the cron. Never fails the refund — the money has already moved.
    await closeRefundHoldOrQueue(orderId, registrationId, refundId)
  } catch (err) {
    console.error('[refund] Failed to reverse platform transaction or debit wallet:', { registrationId, err })
    // The Razorpay refund already succeeded, so the registration is validly
    // 'refunded'. Persist a durable reconciliation record so the idempotent
    // ledger reversal + wallet debit is retried out of band (cron drain) — the
    // refund and the ledger can never be left permanently inconsistent.
    await recordRefundLedgerReconciliation({
      registrationId,
      ptxId:        `ptx_${registrationId}`,
      organizerUid: uid,
      error:        err instanceof Error ? err.message : 'ledger reversal failed',
    })
    // R-D — the hold closure depends on that reversal: queue it too when the settlement carries a refund hold (drained
    // after the reversal retry; it waits while the ledger is not reversed) — as the webhook does.
    const held = await adminDb.doc(`platformTransactions/ptx_${registrationId}`).get().then(s => s.get('releaseHold') != null, () => true)
    if (held) await recordRefundHoldClosureRetry({ registrationId, orderId, refundId, error: 'ledger reversal deferred' })
  }

  // ── 8. Audit (RD-PHASE4-S4 · F4) ──────────────────────────────────────────
  // The money has already moved, so neither write may turn this into a failure. Both are
  // AWAITED (no longer detached): the registration's own audit trail names the real actor — a
  // Super Admin, not the organizer — and the platform audit row carries the actor, reason,
  // amount and gateway refund id; if THAT write fails it is durably recorded for reconciliation.
  await writeAuditEntry(registrationId, 'refunded', callerUid, 'super_admin', uid).catch(err =>
    console.error('[refund] Failed to write audit entry:', err),
  )
  await logAdminActionOrRecord({
    adminUid:    callerUid,
    actorRole:   'super_admin',
    action:      'registration.refunded',
    entityType:  'registration',
    entityId:    registrationId,
    reason:      refundReason,
    metadata:    { organizerUid: uid, refundAmountPaise: refundAmount, refundId, paymentId, orderId },
    correlation: { registrationId, refundId, paymentId, orderId, organizerUid: uid },
  })

  // ── 8c. Release any held identifier (fire-and-forget, idempotent). A refunded
  //        participant should not retain their identifier. ──────────────────────
  // RD-BIB-TIMING-01 · a refunded participant surrenders BOTH credentials, device
  // first. The identifier engine refuses a release while a device depends on the
  // number; a refund is one of the two cases where the number must go anyway, so
  // the flag is passed explicitly here rather than the guard being relaxed globally.
  void detachTimingTagByRegistration(registrationId, callerUid, 'refunded')
    .catch(err => console.error('[refund] Failed to remove timing tag:', err))
    .then(() => releaseIdentifier(registrationId, callerUid, 'refunded', { allowWhileTagged: true }))
    .catch(err => console.error('[refund] Failed to release identifier:', err))

  // ── 9. Refund confirmation email ───────────────────────────────────────────
  // PL-A8B — no longer fire-and-forget from here: finalizePendingRegistrationRefund staged it (refund_email_{refundId})
  // in the transaction that marked the registration refunded, and scheduled its delivery; the outbox cron retries it.

  return NextResponse.json({ success: true, refundId, refundAmount })
}
