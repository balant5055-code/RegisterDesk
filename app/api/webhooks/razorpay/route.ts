// POST /api/webhooks/razorpay
//
// Registration, wallet and licence-order recovery handler. Event types:
//
//   payment.captured  — Settles whatever the order belongs to, if the browser never did:
//                       a wallet top-up (walletTopups), a registration (paymentIntents), or a
//                       licence / capacity / add-on / badge order (licenseOrders, dispatched on
//                       the stored purpose). Idempotent; refused outcomes are held for review.
//   payment.failed    — Marks stale payment intents as failed so they don't accumulate.
//   refund.processed  — Syncs dashboard/chargeback refunds of REGISTRATION payments back to
//                       Firestore (paymentStatus, platform ledger reversal, revenue-wallet
//                       debit). Idempotent. Refunds of non-registration payments made outside
//                       RegisterDesk are alerted only (remediation blueprint P2-2).
//   refund.failed     — Registration refunds: recorded for review; licence refunds:
//                       recordLicenceRefundFailure.
//   payment.dispute.* — F-09: chargebacks of registration payments, one durable record per dispute
//                       (lib/disputes/paymentDisputes.ts): created ⇒ hold / reserve, lost ⇒ the existing
//                       reversal + clawback, won ⇒ that dispute's protection removed, anything else ⇒ review.
//
// Security:
//   - Raw request body is read as text; HMAC-SHA256 is computed over it using
//     RAZORPAY_WEBHOOK_SECRET and compared with x-razorpay-signature via
//     crypto.timingSafeEqual (timing-safe, rejects malformed sigs first).
//   - All registration data is loaded from Firestore (payment intent), never from
//     the webhook payload.

import { NextRequest, NextResponse }  from 'next/server'
import { FieldValue }                 from 'firebase-admin/firestore'
import { adminDb }                    from '@/lib/firebase/admin'
import {
  getPaymentIntent,
  markPaymentIntentFailed,
  updatePaymentIntentRefund,
} from '@/lib/firebase/firestore/paymentIntents'
import { atomicTopupCredit, TopupCreditError } from '@/lib/firebase/firestore/wallet'
import { persistWalletTopupReconciliation, recordDuplicateTopupPayment, recordTopupPaymentMismatch } from '@/lib/wallet/topupReconciliation'
// RD-PAY-P0-3: the registration-settlement imports (ticket code, counters, capacity, gate,
// duplicate/capacity errors, confirmation email, ledger + wallet credit) left with the
// inline settlement — they now live in settleCapturedRegistration.
import { writeAuditEntry }            from '@/lib/firebase/firestore/registrations'
import { reversePlatformTransactionAndDebit } from '@/lib/firebase/firestore/platformTransactions'
import {
  ensureRegistrationRefundRecord,
  claimRefundSideEffects,
  recordRefundLedgerOutcome,
  accumulatePaymentRefund,
  flagRefundForReview,
  recordRefundFailure,
  closeRefundHoldAfterFullRefund,
} from '@/lib/refunds/registrationRefunds'
import { registrationBlocksRefundSideEffects, parseRazorpayRefundEvent, type ParsedRefundEvent } from '@/lib/refunds/refundPolicy'
import { finalizePendingRegistrationRefund, resolveQueuedRefundReversal, holdSettlementForGatewayRefundCreated } from '@/lib/refunds/registrationRefunds'
import { extractActualGatewayFee, recordActualGatewayFee } from '@/lib/payments/actualGatewayFee'
import { flagSuspiciousPayment, recordSuspiciousPayment } from '@/lib/payments/flagSuspicious'
// RD-PAY-P0-3 — the ONE settlement path, shared with the reconciliation sweep.
import { settleCapturedRegistration, recordDuplicateRegistrationPayment } from '@/lib/payments/settleCapturedRegistration'
import { resolvePaymentProvider } from '@/lib/payments/providers'
import { captureFinancialError, captureWebhookError } from '@/lib/monitoring/sentry'
import { LICENSE_ORDERS_COLLECTION } from '@/lib/licensing/schema'
import { classifyLicenceRefundEvent, recordLicenceRefundFailure } from '@/lib/admin/licenseAdminService'
import { recordLicencePaymentReversal } from '@/lib/licensing/licencePaymentReversal'
import { gatewayStatusFor, recordGatewayRefund, resolveRefundLink, type RefundEventType } from '@/lib/payments/gatewayRefunds'
import { recordGatewayPayoutFailure } from '@/lib/wallet/serviceRequests'
import { matchServiceRefundEcho, applyServiceRefundGatewayEvent } from '@/lib/wallet/serviceRefundGateway'
import { recordOrphanLicencePayment } from '@/lib/licensing/orphanLicencePayment'
import { recordPreSettlementRefund } from '@/lib/payments/preSettlementRefund'
import { reconcileCancellationLiabilityRefunds } from '@/lib/settlements/cancellationLiabilityReview'
// F-05 — the licence-family capture recovery now lives in the shared module (also used by the service-order sweep).
import { recoverLicensePaymentCapturedGuarded } from '@/lib/licensing/captureAfterRefund'   // OP-A3 · PAY-9 — guarded wrapper (the recovery itself is unchanged)
import { releaseRegistrationSessions } from '@/lib/sessions/allocation'
import { recordRefundLedgerReconciliation, recordRefundHoldClosureRetry, escalateRefundReversalForMissingRegistration } from '@/lib/payments/registrationReconciliation'
import { enqueueOutboxMessage, scheduleOutboxDelivery, istNow } from '@/lib/notifications/outbox'
import { refundAttentionAlert, type RefundAttention } from '@/lib/notifications/actionAlerts'
import { syncRefundRequestsForGatewayRefund } from '@/lib/refunds/refundRequests'
import { linkOperationFromGateway } from '@/lib/refunds/refundOperationStore'
import { createHash } from 'node:crypto'
import { isDisputeEvent, parseRazorpayDisputeEvent } from '@/lib/disputes/disputePolicy'
import { handleDisputeEvent, recordUnkeyedDisputeEvent } from '@/lib/disputes/paymentDisputes'
import { deliveryKeyFor, PROVIDER_EVENT_ID_HEADER } from '@/lib/disputes/disputeDelivery'

/**
 * RD-NOTIFY-01 — a registration refund that needs a human also alerts the Super Admins (email + the
 * admin feed), next to the existing Sentry alert. Keyed by refund id + reason, so a redelivered
 * webhook never alerts twice. Enqueued after the refund's own commit; never throws into the webhook.
 */
async function alertRefundAttention(attention: RefundAttention, refundId: string, reason: string, a: { registrationId: string | null; eventSlug: string | null; amountPaise: number | null }): Promise<void> {
  const m = refundAttentionAlert({ attention, key: `${refundId}_${reason}`, registrationId: a.registrationId ?? '—', eventSlug: a.eventSlug, amountPaise: a.amountPaise, reason, when: istNow() })
  if (await enqueueOutboxMessage(m) === 'queued') scheduleOutboxDelivery(m.id)
}

// ─── Signature verification ────────────────────────────────────────────────────


// RD-PAYMENT-PROVIDER-CONTRACT-04 — the implementation moved into the Razorpay adapter
// unchanged. This route stays PROVIDER-SPECIFIC by design: it verifies a Razorpay signature
// over a Razorpay raw body, and Cashfree will get its own endpoint rather than sharing this
// one. A shared webhook route is how one provider's signature check ends up reachable with
// another provider's payload.
async function verifyWebhookSignature(rawBody: string, signature: string): Promise<boolean> {
  return resolvePaymentProvider('razorpay').verifyWebhookSignature(rawBody, signature)
}

// RD-PAY-P0-3: the local triggerRefund helper moved into settleCapturedRegistration
// alongside the settlement it served, so the refund-on-refusal policy has exactly one
// implementation shared by the webhook and the sweep. Refund SYNC (refund.processed,
// below) is a different concern and stays here.

// ─── Registration refund sync ─────────────────────────────────────────────────
//
// Called when Razorpay fires refund.processed for an order that may belong to a
// registration. Uses the orderId to look up the payment intent (source of truth),
// then syncs Firestore and the revenue wallet.
//
// Idempotency guards:
//   - Registration paymentStatus === 'refunded'/'refund_pending' → skip entirely.
//     'refund_pending' means the organizer-initiated path is still in-flight; that
//     path will complete and handle the ledger reversal itself.
//   - Platform transaction pre-update status === 'refunded' → skip wallet debit.
//     This prevents double-debit if the organizer route already reversed the entry.

// RD-FIN-01: the `refundWebhookEvents` claim marker is gone. It guaranteed
// exactly-once side effects, but it was claimed BEFORE the refund was stored and before
// attribution was attempted — so a refund whose registration could not be resolved
// consumed its own idempotency token and vanished, unrecoverable by retry. The
// reconciliation found two real refunds (₹1.04 and ₹259.20) lost exactly that way.
//
// The claim now lives on `registrationRefunds/{refundId}` — the record that holds the
// money — via `claimRefundSideEffects`. Same exactly-once guarantee, except a refund is
// persisted first and an unattributable one stays claimable for later reconciliation
// instead of being silently consumed.

// ─── W1 · refund-to-order association ─────────────────────────────────────────
//
// Razorpay's refund entity carries the PAYMENT id, never the order id; the order is on
// payload.payment.entity (parseRazorpayRefundEvent takes it only from the refund's own payment).
// When the payment entity is absent the order is resolved from RegisterDesk's own record of that
// payment (paymentIntents.paymentId), and only when exactly one intent names it.

/** The order id for a payment, from the trusted intent record; null when none or ambiguous. */
async function orderIdForPayment(paymentId: string): Promise<string | null> {
  const snap = await adminDb.collection('paymentIntents').where('paymentId', '==', paymentId).limit(2).get()
  return snap.size === 1 ? snap.docs[0].id : null
}

/**
 * A refund of a payment that is NOT a registration (licence / capacity / add-on / badge order, wallet
 * top-up, donation) is not this ledger's: it must never become a registrationRefunds row (every row is
 * counted as registration money out). Identified from server-written records only.
 */
async function nonRegistrationPurpose(orderId: string): Promise<'license' | 'wallet_topup' | 'donation' | null> {
  const [topup, lic, donation] = await Promise.all([
    adminDb.collection('walletTopups').doc(orderId).get(),
    adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayOrderId', '==', orderId).limit(1).get(),
    adminDb.collection('donations').where('razorpayOrderId', '==', orderId).limit(1).get(),
  ])
  if (topup.exists) return 'wallet_topup'
  if (!lic.empty) return 'license'
  if (!donation.empty) return 'donation'
  return null
}

type RefundAttribution =
  | { kind: 'other_purpose'; orderId: string; purpose: string }
  | { kind: 'resolved'; orderId: string | null; intent: Awaited<ReturnType<typeof getPaymentIntent>>; registrationId: string | null
      /** The intent's payment is a DIFFERENT payment (a held duplicate capture): never this registration's refund. */
      otherPaymentOfOrder: boolean
      /** The intent does not record which payment it settled: the refund cannot be verified against it. */
      intentPaymentUnknown: boolean
      currencyMismatch: boolean }

/**
 * Phase 4 — the Razorpay order of a NON-registration payment, from the record that names the payment
 * (a paid licence / capacity / add-on / badge order, or a credited top-up). Exactly one, or null.
 */
async function nonRegistrationOrderIdForPayment(paymentId: string): Promise<string | null> {
  const [lic, topup] = await Promise.all([
    adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayPaymentId', '==', paymentId).limit(2).get(),
    adminDb.collection('walletTopups').where('paymentId', '==', paymentId).limit(2).get(),
  ])
  if (lic.size === 1 && topup.empty) { const r = lic.docs[0].get('razorpayOrderId'); return typeof r === 'string' && r ? r : null }
  if (topup.size === 1 && lic.empty) return topup.docs[0].id
  return null
}

/**
 * Phase 4 (P2-2) — the durable record of a refund that is not a registration refund RegisterDesk syncs
 * (lib/payments/gatewayRefunds): recorded and flagged for Super Admin review, NEVER applied to an
 * entitlement. Throws on a write failure (⇒ non-2xx ⇒ Razorpay redelivers; the record is idempotent).
 */
async function recordExternalRefund(ev: ParsedRefundEvent, eventType: RefundEventType, razorpayOrderId: string | null, opts: { internalEcho?: boolean } = {}): Promise<void> {
  const obs = {
    refundId: ev.refundId, paymentId: ev.paymentId, amountPaise: ev.amountPaise, currency: ev.currency,
    status: gatewayStatusFor(eventType, ev.gatewayStatus ?? null), eventType,
    razorpayOrderId: ev.paymentMismatch ? null : razorpayOrderId, paymentMismatch: ev.paymentMismatch,
    gatewayCreatedAtMs: ev.gatewayCreatedAtMs ?? null, failureReason: ev.failureReason, source: 'webhook' as const,
  }
  const link = await resolveRefundLink(obs, opts)
  const out = await recordGatewayRefund(obs, link)
  if (out.created || out.statusChanged) {
    console.warn('[webhook/razorpay] gateway refund recorded for review (no entitlement changed):', { razorpayRefundId: ev.refundId, eventType, status: out.status, link: link.kind, classification: link.classification, review: out.reviewState })
  }
}

/**
 * UCR-1 — a refund RegisterDesk ISSUED as a server-side unused-service payout (lib/wallet/serviceRefundGateway): an
 * internal echo — recorded as such (never an external refund, never a LIC-1 reversal) and applied to its request.
 * Licence-family payments only, the payload's own payment entity agreeing. Returns true when it was one.
 */
async function handleServiceRefundEcho(ev: ParsedRefundEvent, eventType: 'refund.created' | 'refund.processed' | 'refund.failed', orderId: string | null): Promise<boolean> {
  if (ev.paymentMismatch) return false
  const m = await matchServiceRefundEcho({ refundId: ev.refundId, paymentId: ev.paymentId, amountPaise: ev.amountPaise })
  if (!m) return false
  await recordExternalRefund(ev, eventType, orderId, { internalEcho: true })
  if (eventType !== 'refund.created') {
    await applyServiceRefundGatewayEvent(m, { refundId: ev.refundId, status: eventType === 'refund.processed' ? 'processed' : 'failed', failureReason: ev.failureReason })
  }
  console.log('[webhook/razorpay] service-refund payout echo:', { eventType, razorpayRefundId: ev.refundId, requestId: m.requestId })
  return true
}

async function attributeRefund(ev: ParsedRefundEvent): Promise<RefundAttribution> {
  const orderId = ev.paymentMismatch ? null
    : (ev.orderId ?? await orderIdForPayment(ev.paymentId) ?? await nonRegistrationOrderIdForPayment(ev.paymentId))
  const intent = orderId ? await getPaymentIntent(orderId) : null
  if (orderId && !intent) {
    const purpose = await nonRegistrationPurpose(orderId)
    if (purpose) return { kind: 'other_purpose', orderId, purpose }
  }
  const intentPaymentId = intent?.paymentId ?? null
  const otherPaymentOfOrder = !!intentPaymentId && intentPaymentId !== ev.paymentId
  const intentPaymentUnknown = !!intent && !intentPaymentId
  const currencyMismatch = !!intent && !!ev.currency && ev.currency !== (intent.currency ?? 'INR')
  const verified = !!intent && intentPaymentId === ev.paymentId && !currencyMismatch
  return {
    kind: 'resolved', orderId, intent, registrationId: verified ? (intent!.registrationId ?? null) : null,
    otherPaymentOfOrder, intentPaymentUnknown, currencyMismatch,
  }
}

/**
 * M1 — close the settlement refund hold of a payment that is now FULLY refunded and reversed. The closure
 * (one transaction, audit row included) re-checks all evidence and moves no money. A closure the evidence
 * REFUSES (an open contradiction) is alerted and left for the Super Admin review. A closure that FAILED,
 * or cannot run yet (ledger reversal not landed), is queued durably for the reconciliation cron
 * (refundHoldClosureReconciliation) — the hold stays in place meanwhile. Returns false only when that
 * queue record could not be written either: the caller then answers non-2xx so Razorpay redelivers, and
 * the redelivery retries the closure (and nothing else — its side effects are already claimed).
 */
async function closeRefundHoldOrQueue(orderId: string, registrationId: string, refundId: string): Promise<boolean> {
  try {
    const closed = await closeRefundHoldAfterFullRefund({ orderId, registrationId })
    if (closed.closed || closed.why === 'no_hold') return true
    if (closed.why === 'not_reversed') return recordRefundHoldClosureRetry({ registrationId, orderId, refundId, error: 'not_reversed' })
    captureFinancialError(new Error(`refund hold not closed after full refund: ${closed.why}`), { scope: 'razorpay.refund_processed.hold_not_closed', why: closed.why, registrationId, orderId })
    return true
  } catch (err) {
    captureFinancialError(err, { scope: 'razorpay.refund_processed.hold_close_failed', registrationId, orderId })
    return recordRefundHoldClosureRetry({ registrationId, orderId, refundId, error: err instanceof Error ? err.message : 'hold closure failed' })
  }
}

async function handleRegistrationRefund(ev: ParsedRefundEvent): Promise<void> {
  const { refundId: razorpayRefundId, amountPaise: refundAmount, paymentId: gatewayPaymentId } = ev
  const at = await attributeRefund(ev)
  if (at.kind === 'other_purpose') {
    // Not a registration payment. A donation refund is synced by the donation webhook; a licence /
    // capacity / add-on / badge / top-up refund made outside RegisterDesk is surfaced, never applied here.
    // M3 — the EXPECTED echo of a licence refund RegisterDesk itself issued (activation order being
    // refunded, same payment, same amount, licence refunded / on hold) is not an anomaly: logged only.
    // Every other non-registration refund — and any licence refund that does not match — still alerts.
    if (at.purpose === 'license' && await handleServiceRefundEcho(ev, 'refund.processed', at.orderId)) return
    const licenceEcho = at.purpose === 'license' ? await classifyLicenceRefundEvent(at.orderId, { paymentId: ev.paymentId, amountPaise: ev.amountPaise, currency: ev.currency }, { gateway: { refundId: razorpayRefundId } }) : null
    if (licenceEcho?.expected) {
      console.log('[webhook/razorpay] refund.processed — expected licence refund echo:', { orderId: at.orderId, licenseOrderId: licenceEcho.licenseOrderId, razorpayRefundId })
      // Phase 4 — still a durable record (classification internal_echo: no review needed).
      await recordExternalRefund(ev, 'refund.processed', at.orderId, { internalEcho: true })
      return
    }
    if (at.purpose !== 'donation') {
      captureFinancialError(new Error('non-registration refund observed at gateway'), { scope: 'razorpay.refund_processed.non_registration', purpose: at.purpose, orderId: at.orderId, razorpayRefundId, ...(licenceEcho && !licenceEcho.expected ? { licenceMismatch: licenceEcho.why } : {}) })
      // Phase 4 (P2-2) — recorded durably and flagged for Super Admin review (was: alert + log only).
      await recordExternalRefund(ev, 'refund.processed', at.orderId)
      // OP-A3 · LIC-1 — and, for a licence-family payment, against the entitlement it bought: AFTER the gateway-refund
      // record above (its processed total is the amount the reversal reads). Only the payment the paid order itself
      // recorded can reverse it; a payload whose payment entity names another payment is never attributed. A failure
      // throws ⇒ non-2xx ⇒ Razorpay redelivers (both writes are idempotent per refund).
      if (at.purpose === 'license' && !ev.paymentMismatch) {
        await recordLicencePaymentReversal({ paymentId: ev.paymentId, razorpayOrderId: ev.orderId, source: 'refund', refundId: razorpayRefundId })
      }
    }
    console.log('[webhook/razorpay] refund.processed — not a registration payment, not recorded here:', { orderId: at.orderId, purpose: at.purpose, razorpayRefundId })
    return
  }
  const { orderId, intent, registrationId } = at

  // ── 0. PERSIST THE GATEWAY FACT FIRST ───────────────────────────────────────
  // Before any lookup that can fail. A refund happened at the gateway whether or not
  // RegisterDesk can name the attendee it belongs to, and storing it is not conditional
  // on attribution. Idempotent on the Razorpay refund id.
  // RD-FIN-02 · B6 — a refund of a DIFFERENT payment on this order (a duplicate capture held for
  // review) is not this registration's refund: never mark the settled registration refunded, never
  // reverse its ledger or debit the wallet for it. Recorded as a processed, unlinked refund.
  let record: Awaited<ReturnType<typeof ensureRegistrationRefundRecord>>['record']
  try {
    ;({ record } = await ensureRegistrationRefundRecord({
      razorpayRefundId,
      gatewayPaymentId,
      gatewayOrderId:  orderId,
      amountPaise:     refundAmount,
      origin:          'webhook',
      initiatedBy:     'webhook',
      reason:          'gateway_refund_processed',
      registrationId,
      eventSlug:       intent?.eventSlug ?? null,
      // W1 — the owner from the payment's OWN intent (the attribution recoverUnattributed already trusts),
      // so organizer refund totals never depend on the capped unattributed-refund recovery.
      organizerUid:    intent?.organizerUid ?? null,
      ...(at.otherPaymentOfOrder ? { status: 'processed' as const, metadata: { duplicatePaymentRefund: true } } : {}),
    }))
  } catch (err) {
    // A refund we cannot even record must NOT be acknowledged as handled — let Razorpay
    // retry. This is the one place in this handler where failing loudly is correct.
    captureFinancialError(err, { scope: 'razorpay.refund_record_failed', razorpayRefundId, orderId })
    throw err
  }

  // Phase 4 — no RegisterDesk payment record at all (no intent — including a payload whose payment entity
  // names another payment): also kept in the gateway-refund review queue, before any of the exits below.
  if (!intent) await recordExternalRefund(ev, 'refund.processed', orderId)

  // S-02 — a refund processed BEFORE its payment was settled (the intent records no payment yet). The record above
  // is unlinked; the refund is also stamped on the INTENT (lib/payments/preSettlementRefund), whose transaction a
  // later settlement reads and writes too — so that settlement parks the payment instead of confirming and crediting
  // it. The intent was found from the signed payload's order (or the payment's own records) and the payload's
  // payment entity names this refund's payment (paymentMismatch ⇒ no stamp). If a settlement committed in between,
  // the redelivery (non-2xx below) takes the ordinary post-settlement refund path.
  if (intent && orderId && !ev.paymentMismatch && !intent.paymentId) {
    const stamped = await recordPreSettlementRefund({
      orderId, refundId: razorpayRefundId, paymentId: gatewayPaymentId, amountPaise: refundAmount,
      currency: ev.currency ?? null, status: 'processed',
    })
    if (stamped === 'settled_meanwhile') throw new Error('S02_PAYMENT_SETTLED_DURING_REFUND_RECORDING')
  }

  // W1 — the reasons a recorded refund gets NO side effects, each flagged for a human, never guessed.
  const review = async (reason: Parameters<typeof flagRefundForReview>[1], detail: Record<string, unknown>) => {
    await flagRefundForReview(razorpayRefundId, reason, detail)
    captureFinancialError(new Error(`registration refund needs review: ${reason}`), { scope: 'razorpay.refund_processed.review', reason, razorpayRefundId, orderId, ...detail })
    await alertRefundAttention('review', razorpayRefundId, reason, { registrationId: registrationId ?? null, eventSlug: intent?.eventSlug ?? null, amountPaise: refundAmount })
  }
  if (record.status === 'failed') return review('processed_after_failed', { gatewayPaymentId })
  if (ev.paymentMismatch) return review('payment_mismatch', { gatewayPaymentId, note: 'payment entity names another payment' })
  if (at.currencyMismatch) return review('currency_mismatch', { refundCurrency: ev.currency, intentCurrency: intent?.currency ?? null })
  if (at.intentPaymentUnknown) return review('payment_mismatch', { gatewayPaymentId, note: 'intent records no payment id' })

  // 1. No intent → the refund is recorded and `unlinked`. Reconciliation can attribute it
  //    later; nothing is lost.
  if (!intent || !registrationId || !orderId) {
    console.log('[webhook/razorpay] refund.processed — recorded UNLINKED (no intent/registration):',
      { orderId, razorpayRefundId })
    return
  }

  // 1b. W1 — cumulative accounting against the CHARGED amount, exactly once per refund id. Only the
  //     refund that brings the total to the full charge may apply the full-refund side effects; a
  //     partial refund is recorded (it IS counted as money out in every refund total) and flagged —
  //     the registration stays as it is and nothing is reversed, because no partial ledger model exists.
  // F1 / F2 — a partial / exceeding / after-full refund gets its review reason AND the payment's settlement
  //     hold in the SAME transaction as the counting (so neither can be lost to a failed second write and a
  //     redelivery that then sees a duplicate). Only the alert below is outside it.
  const acc = await accumulatePaymentRefund(orderId, razorpayRefundId, refundAmount, { noteOperationId: ev.refundOperationId ?? null })
  if (acc.kind === 'refund_failed') return review('processed_after_failed', { gatewayPaymentId })
  if (acc.kind === 'no_intent') return
  // P1-B — a partial refund RegisterDesk initiated (a refund operation) was counted and its share reversed with the
  // counting: the planned outcome, not an anomaly — no review alert. Its cancellation liability (if any) is reconciled.
  if ('planned' in acc && acc.planned) {
    await reconcileCancellationLiabilityRefunds(registrationId, { uid: 'system:razorpay_webhook', role: 'system' })
      .catch(err => captureFinancialError(err, { scope: 'razorpay.refund_processed.liability_reconcile_failed', registrationId }))
    return
  }
  // RD-REFUND-MANUAL-01 — 'manual_conflict': a manual refund of this payment exists; the gateway refund is held for review.
  if (acc.kind === 'partial' || acc.kind === 'exceeds' || acc.kind === 'already_full' || acc.kind === 'manual_conflict') {
    captureFinancialError(new Error(`registration refund needs review: ${acc.kind}`), {
      scope: 'razorpay.refund_processed.review', kind: acc.kind, razorpayRefundId, orderId,
      priorPaise: acc.priorPaise, refundPaise: refundAmount, chargedPaise: intent.amount,
      settlementHeld: acc.settlementHeld === true, settlementAlreadyReleased: acc.settlementAlreadyReleased === true,
    })
    await alertRefundAttention('review', razorpayRefundId, acc.kind, { registrationId: registrationId ?? null, eventSlug: intent?.eventSlug ?? null, amountPaise: refundAmount })
    // F-01 follow-up — a partial (or otherwise reviewed) refund of a registration that no longer exists joins the
    // missing-registration refund history too: no refund id, amount or obligation is lost.
    if (!(await adminDb.collection('registrations').doc(registrationId).get()).exists) {
      await escalateRefundReversalForMissingRegistration({
        registrationId, refundId: razorpayRefundId, orderId, kind: acc.kind,
        organizerUid: typeof intent.organizerUid === 'string' ? intent.organizerUid : null,
        eventSlug: typeof intent.eventSlug === 'string' ? intent.eventSlug : null, amountPaise: refundAmount,
      })
    }
    // F-07 — a partial refund reduces the registration's cancellation liability (if any); never throws
    await reconcileCancellationLiabilityRefunds(registrationId, { uid: 'system:razorpay_webhook', role: 'system' })
      .catch(err => captureFinancialError(err, { scope: 'razorpay.refund_processed.liability_reconcile_failed', registrationId }))
    return
  }
  // `duplicate`: a redelivery. Only the refund that completed the full amount continues (a crash-retry of
  // its side effects, still guarded exactly-once below); a redelivered partial changes nothing.
  if (acc.kind === 'duplicate' && acc.fullBy !== razorpayRefundId) return
  const cumulativeRefund = intent.amount

  // 2. Load registration.
  const regRef  = adminDb.collection('registrations').doc(registrationId)
  const regSnap = await regRef.get()
  if (!regSnap.exists) {
    // F-01 follow-up — never a silent skip: the money has left, so the ledger reversal this refund owes is recorded
    // for Super Admin review (durable, alerted, idempotent per refund). A failure throws so Razorpay redelivers.
    console.warn('[webhook/razorpay] refund.processed — registration not found; ledger reversal escalated for review:', registrationId)
    await escalateRefundReversalForMissingRegistration({
      registrationId, refundId: razorpayRefundId, orderId, kind: 'full',
      organizerUid: typeof intent.organizerUid === 'string' ? intent.organizerUid : null,
      eventSlug: typeof intent.eventSlug === 'string' ? intent.eventSlug : null, amountPaise: refundAmount,
    })
    return
  }

  const regData = regSnap.data() as { paymentStatus?: string; organizerUid?: unknown }

  // 3. Registration-side guard — the organizer path may be mid-flight or already done.
  // RD-FIN-02 · a Super Admin refund that reached the gateway but whose route died (or is slower than
  // this delivery) sits in refund_pending. Finish it HERE, with evidence, exactly once: the transition
  // is the gate both paths contend on. Anything else in refund_pending / refunded is skipped as before.
  // F3 — the record's claim commits in the SAME transaction as the registration transition, and that
  // transaction refuses a refund recorded FAILED: a concurrent refund.failed lands either before (no
  // transition, flagged here) or after (it finds the refund processed and is flagged, never overwriting).
  if (regData.paymentStatus === 'refund_pending') {
    const fin = await finalizePendingRegistrationRefund(registrationId, { refundId: razorpayRefundId, amountPaise: refundAmount, gatewayPaymentId }, { claimRecord: true, orderId })
    if (fin === 'refund_failed') return review('processed_after_failed', { gatewayPaymentId, stage: 'finalize' })
    if (fin !== 'won') {
      console.log('[webhook/razorpay] refund.processed — pending refund not finalized:', { registrationId, fin })
      return
    }
  } else if (registrationBlocksRefundSideEffects(regData.paymentStatus)) {
    console.log('[webhook/razorpay] refund.processed — already in state, skipping:', {
      registrationId, paymentStatus: regData.paymentStatus,
    })
    // M1 — a redelivery (or the echo of an in-app full refund): only the hold closure is retried here —
    // idempotent, evidence-gated, no money; every other side effect stays claimed and is not repeated.
    if (regData.paymentStatus === 'refunded' && !(await closeRefundHoldOrQueue(orderId, registrationId, razorpayRefundId))) {
      throw new Error('refund hold closure failed and could not be queued — redelivery required')
    }
    // F-07 — the echo of an in-app refund is the refund evidence for the registration's cancellation liability (if any)
    if (regData.paymentStatus === 'refunded') {
      await reconcileCancellationLiabilityRefunds(registrationId, { uid: 'system:razorpay_webhook', role: 'system' })
        .catch(err => captureFinancialError(err, { scope: 'razorpay.refund_processed.liability_reconcile_failed', registrationId }))
    }
    return
  } else {
    // 3b. Exactly-once claim, now held by the refund RECORD. RD-REFUND-RECOVER-01 — the registration is
    //     marked refunded, the unreleased settlement held and the ledger reversal QUEUED in the SAME
    //     transaction as the claim: a crash after it can no longer leave the registration `paid` with
    //     the ledger unreversed behind a claim every redelivery finds taken.
    const claim = await claimRefundSideEffects(razorpayRefundId, { markRegistration: { registrationId, refundAmountPaise: cumulativeRefund } })
    if (!claim.claimed) {
      // F3 — refused because the gateway reported this refund FAILED meanwhile: a durable review, not a log.
      if (claim.record?.status === 'failed') return review('processed_after_failed', { gatewayPaymentId, stage: 'claim' })
      console.log('[webhook/razorpay] refund.processed — side effects already applied:', razorpayRefundId)
      return
    }
  }

  // 4. Mark registration as refunded (the cumulative refunded amount — the full charge).
  await regRef.update({
    paymentStatus: 'refunded',
    refundId:      razorpayRefundId,
    refundAmount:  cumulativeRefund,
    refundedAt:    FieldValue.serverTimestamp(),
    updatedAt:     FieldValue.serverTimestamp(),
  })

  // P1-1: a refunded attendee no longer holds their session seats. Release them
  // (idempotent + transactional; the daily reconciliation is the backstop).
  void releaseRegistrationSessions(registrationId)
    .catch(err => captureFinancialError(err, { scope: 'razorpay.refund_processed.session_release_failed', registrationId }))

  // 5. Update paymentIntents record (awaited; best-effort — refund already persisted above).
  await updatePaymentIntentRefund(orderId, razorpayRefundId, 'processed', cumulativeRefund)
    .catch(err => captureFinancialError(err, { scope: 'razorpay.refund_processed.intent_update_failed', orderId }))

  let holdClosureQueued = true
  // 6. Reverse platform ledger + debit organizer revenue wallet — ATOMIC.
  // Status flip + wallet debit happen in one Firestore transaction; only the
  // call that flips the status performs the debit, so concurrent/duplicate
  // signals (incl. the organizer-initiated path) can never double-debit.
  //
  // RD-PHASE4-S4 · F9 — AWAITED. It used to run in a detached promise that the platform could
  // drop after the response. The side-effect claim above is already held, so a redelivery will
  // NOT redo this step: a failure is therefore recorded in the durable, idempotent refund-ledger
  // reconciliation queue (the same backstop the registration refund route uses), never thrown.
  try {
    const result = await reversePlatformTransactionAndDebit(`ptx_${registrationId}`)
    // RD-REFUND-RECOVER-01 — the reversal queued with the refund is done; resolve it (best-effort —
    // a record left pending is replayed by the drain as an idempotent no-op).
    await resolveQueuedRefundReversal(registrationId)
    // Recorded onto the refund so "was the ledger actually reversed, and by how much?"
    // is answerable from the refund itself rather than by joining two collections.
    await recordRefundLedgerOutcome(razorpayRefundId, {
      reversed: result.reversed, debitedPaise: result.debited,
    }).catch(() => {})
    // M1 — the payment is now FULLY refunded and its settlement reversed: a refund hold an earlier partial
    // refund placed has nothing left to protect. Closed only on full, consistent evidence (else it stays
    // open and visible); a failed closure is queued for retry (see closeRefundHoldOrQueue).
    holdClosureQueued = await closeRefundHoldOrQueue(orderId, registrationId, razorpayRefundId)
  } catch (err) {
    captureFinancialError(err, { scope: 'razorpay.refund_processed.ledger_reversal_failed', registrationId })
    await recordRefundLedgerReconciliation({
      registrationId,
      ptxId:        `ptx_${registrationId}`,
      organizerUid: typeof regData.organizerUid === 'string' ? regData.organizerUid : '',
      error:        err instanceof Error ? err.message : 'ledger reversal failed',
    })
    // M1 — the closure depends on that reversal: queue it too when the payment carries a refund hold
    // (drained after the reversal retry; it waits while the ledger is not reversed).
    const held = await adminDb.doc(`platformTransactions/ptx_${registrationId}`).get().then(s => s.get('releaseHold') != null, () => true)
    if (held) holdClosureQueued = await recordRefundHoldClosureRetry({ registrationId, orderId, refundId: razorpayRefundId, error: 'ledger reversal deferred' })
  }

  // 7. Registration-level audit entry (awaited; a failure is reported, never thrown).
  await writeAuditEntry(registrationId, 'refunded', 'system', 'system')
    .catch(err => captureWebhookError(err, { scope: 'razorpay.refund_processed.audit_failed', registrationId }))

  // 8. Refund confirmation email — PL-A8B: staged durably (refund_email_{refundId}) by the transition above
  // (finalizePendingRegistrationRefund / claimRefundSideEffects) and delivered through the outbox; a redelivery of this
  // event finds it staged and sends nothing again.

  // F-07 — the refund is evidence for the registration's cancellation liability (if any); never throws
  await reconcileCancellationLiabilityRefunds(registrationId, { uid: 'system:razorpay_webhook', role: 'system' })
    .catch(err => captureFinancialError(err, { scope: 'razorpay.refund_processed.liability_reconcile_failed', registrationId }))

  console.log('[webhook/razorpay] refund.processed — registration synced:', {
    orderId, registrationId, refundId: razorpayRefundId, refundAmount: cumulativeRefund,
  })
  // M1 — thrown LAST (after the audit entry and email above): a closure that failed and could not be
  // queued must not be acknowledged; the redelivery retries only the closure.
  if (!holdClosureQueued) throw new Error('refund hold closure failed and could not be queued — redelivery required')
}

/**
 * W1 · refund.failed — the gateway reports that a refund did NOT go through. Recorded durably on the
 * refund record (never counted as money out), idempotently. NOTHING is reversed, re-credited, retried,
 * reactivated or cancelled, and no refund is initiated: a failure that contradicts state RegisterDesk
 * already applied (a processed refund, a registration already marked refunded / ledger reversed, or a
 * refund_pending registration) is flagged for a human instead.
 */
/**
 * Phase 4 — refund.created (usually `pending`): recorded for a non-registration or unknown payment, so a
 * refund started outside RegisterDesk is visible before it settles. A registration refund's pending event
 * is ignored exactly as before (its ledger is written on processed / failed).
 */
async function handleRefundCreated(ev: ParsedRefundEvent): Promise<void> {
  const at = await attributeRefund(ev)
  if (at.kind === 'other_purpose') {
    if (at.purpose === 'license' && await handleServiceRefundEcho(ev, 'refund.created', at.orderId)) return
    if (at.purpose !== 'donation') await recordExternalRefund(ev, 'refund.created', at.orderId)
    return
  }
  if (!at.intent) { await recordExternalRefund(ev, 'refund.created', at.orderId); return }
  // P1-B review — the gateway's own evidence that a refund OPERATION RegisterDesk sent was created (its operation id is in
  // the refund's notes): link it, so an operation whose response was lost — and that the refund list may not show yet —
  // is resolved from this event instead of staying unknown. Verified identity only; never creates or re-sends anything.
  if (ev.refundOperationId && at.registrationId && at.orderId && !ev.paymentMismatch && !at.currencyMismatch && at.intent.paymentId === ev.paymentId) {
    await linkOperationFromGateway({ orderId: at.orderId, registrationId: at.registrationId, operationId: ev.refundOperationId, refundId: ev.refundId, amountPaise: ev.amountPaise })
      .catch(err => captureFinancialError(err, { scope: 'razorpay.refund_created.operation_link_failed', razorpayRefundId: ev.refundId, operationId: ev.refundOperationId }))
  }
  // S-02b — a refund CREATED before its payment was settled (the intent records no payment yet): stamped on the intent
  // with the refund's own status (usually pending) so a settlement in between DEFERS instead of confirming and
  // crediting a payment that is being refunded. Same identity rules as S-02 (the signed payload's order, its payment
  // entity naming this refund's payment). A duplicate changes nothing. After settlement the event changes nothing
  // here (S-02c, separate).
  if (at.orderId && !ev.paymentMismatch && !at.intent.paymentId) {
    const st = ev.gatewayStatus === 'processed' || ev.gatewayStatus === 'failed' ? ev.gatewayStatus : 'pending'
    await recordPreSettlementRefund({
      orderId: at.orderId, refundId: ev.refundId, paymentId: ev.paymentId, amountPaise: ev.amountPaise,
      currency: ev.currency ?? null, status: st,
    })
  }
  // S-02c — a refund CREATED after the payment was settled, before the organizer's net was released: the settlement
  // row is HELD (the existing refund-review hold) until the refund's outcome is known, so the release job cannot make
  // money that is on its way back to the attendee available or withdrawable. Only a VERIFIED refund of THIS payment
  // (attributeRefund gives a registration only when the intent's payment is this refund's payment and the currency
  // matches); the hold's own transaction re-checks the identity, the organizer and the amount. refund.processed then
  // reverses and closes it (unchanged); refund.failed leaves it for the Super Admin lift. A row already released is
  // reported (the existing reversal / clawback applies when the refund completes) — never claimed protected.
  if (at.registrationId && at.orderId && !ev.paymentMismatch && !at.currencyMismatch && at.intent.paymentId === ev.paymentId) {
    const held = await holdSettlementForGatewayRefundCreated({
      registrationId: at.registrationId, refundId: ev.refundId, orderId: at.orderId, paymentId: ev.paymentId,
      amountPaise: ev.amountPaise, currency: ev.currency ?? null,
    })
    if (held === 'already_released' || held === 'unverified') {
      captureFinancialError(new Error(`refund.created after settlement not held: ${held}`), {
        scope: 'razorpay.refund_created.settlement_not_held', outcome: held, razorpayRefundId: ev.refundId,
        orderId: at.orderId, registrationId: at.registrationId, amountPaise: ev.amountPaise,
      })
    } else if (held === 'held' && !ev.currency) {
      // fail closed: the event carried no currency — the row is held (currencyVerified false) for review
      captureFinancialError(new Error('refund.created after settlement held WITHOUT a currency'), {
        scope: 'razorpay.refund_created.currency_missing', razorpayRefundId: ev.refundId,
        orderId: at.orderId, registrationId: at.registrationId, amountPaise: ev.amountPaise,
      })
    }
  }
}

async function handleRegistrationRefundFailed(ev: ParsedRefundEvent): Promise<void> {
  const { refundId: razorpayRefundId, amountPaise, paymentId: gatewayPaymentId } = ev
  const at = await attributeRefund(ev)
  if (at.kind === 'other_purpose') {
    // M2 — a licence refund RegisterDesk issued, accepted by the gateway, now reported FAILED: recorded as a
    // durable manual-review state on the licence (nothing retried, reactivated or restored). A failure the
    // in-app refund does not explain still alerts as before. Both are genuine financial events: alerted.
    // UCR-1 — a server-side service-refund payout that FAILED at the gateway: recorded on its request (payout_failed).
    if (at.purpose === 'license' && await handleServiceRefundEcho(ev, 'refund.failed', at.orderId)) return
    // Phase 4 — every non-registration refund failure is recorded too (never counted as money returned).
    if (at.purpose !== 'donation') await recordExternalRefund(ev, 'refund.failed', at.orderId)
    // Phase 6 — a service-refund payout made as THIS Razorpay refund is now payout_failed (idempotent;
    // the units stay retired until a Super Admin reverses the approval or retries the payout).
    if (at.purpose !== 'donation') await recordGatewayPayoutFailure({ gatewayRefundId: razorpayRefundId, failureReason: ev.failureReason })
    if (at.purpose === 'license') {
      const r = await recordLicenceRefundFailure({ razorpayOrderId: at.orderId, refundId: razorpayRefundId, paymentId: gatewayPaymentId, amountPaise, currency: ev.currency, failureReason: ev.failureReason })
      if (r.outcome === 'duplicate') return
      captureFinancialError(new Error('licence refund FAILED at gateway'), { scope: 'razorpay.refund_failed.licence', orderId: at.orderId, razorpayRefundId, outcome: r.outcome, ...(r.outcome === 'not_applicable' ? { why: r.why } : { evidence: r.evidence, licence: r.licenceSlug }) })
      return
    }
    if (at.purpose !== 'donation') {
      captureFinancialError(new Error('non-registration refund FAILED at gateway'), { scope: 'razorpay.refund_failed.non_registration', purpose: at.purpose, orderId: at.orderId, razorpayRefundId })
    }
    return
  }
  const { orderId, intent, registrationId } = at
  let res: Awaited<ReturnType<typeof recordRefundFailure>>
  try {
    res = await recordRefundFailure({
      razorpayRefundId, gatewayPaymentId, gatewayOrderId: orderId, amountPaise,
      origin: 'webhook', initiatedBy: 'webhook', reason: 'gateway_refund_failed',
      registrationId, eventSlug: intent?.eventSlug ?? null, organizerUid: intent?.organizerUid ?? null, failureReason: ev.failureReason,
      noteOperationId: ev.refundOperationId ?? null,
    })
  } catch (err) {
    captureFinancialError(err, { scope: 'razorpay.refund_failed_record_failed', razorpayRefundId, orderId })
    throw err                                     // non-2xx: Razorpay redelivers
  }
  // Phase 4 — no RegisterDesk payment record at all: also kept in the gateway-refund review queue.
  if (!intent) await recordExternalRefund(ev, 'refund.failed', orderId)
  // S-02b — the refund FAILED before its payment was settled: the intent's stamp moves pending → failed (never a
  // downgrade of processed — that is kept as a contradiction), and a payment with nothing else outstanding has its
  // reconciliation case reopened so the next pass settles it. Before the duplicate exit, so a redelivery completes it.
  if (intent && orderId && !ev.paymentMismatch && !intent.paymentId) {
    await recordPreSettlementRefund({
      orderId, refundId: razorpayRefundId, paymentId: gatewayPaymentId, amountPaise, currency: ev.currency ?? null, status: 'failed',
    })
  }
  if (res.outcome === 'duplicate') return
  // F2 / F3 — every consequence (un-counting, side-effect / pending conflicts) was decided from that
  // transaction's own reads and written with it; this only raises the alert.
  if (res.outcome === 'conflict_processed' || res.reasons.length) {
    captureFinancialError(new Error('registration refund failed — needs review'), {
      scope: 'razorpay.refund_failed.review', razorpayRefundId, orderId, outcome: res.outcome,
      reasons: res.outcome === 'conflict_processed' ? ['failed_after_processed'] : res.reasons,
    })
    await alertRefundAttention('failed', razorpayRefundId, res.outcome === 'conflict_processed' ? 'failed_after_processed' : (res.reasons[0] ?? 'failed'), { registrationId: registrationId ?? null, eventSlug: intent?.eventSlug ?? null, amountPaise })
  }
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  // ── 1. Read raw body (required for HMAC computation) ──────────────────────
  const rawBody = await req.text()
  const signature = req.headers.get('x-razorpay-signature') ?? ''

  // ── 2. Verify webhook signature ────────────────────────────────────────────
  // NOTE the `await`. This became async when signature verification moved behind the
  // provider adapter, and without it `!promise` is always false — the check would accept
  // every unsigned request while still looking correct. TypeScript does not flag `!` on a
  // Promise, so tests/unit/webhookSignatureAwaited.test.ts asserts it directly.
  if (!await verifyWebhookSignature(rawBody, signature)) {
    console.warn('[webhook/razorpay] Invalid signature — rejecting')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  // ── 3. Parse event payload ─────────────────────────────────────────────────
  let event: Record<string, unknown>
  try {
    event = JSON.parse(rawBody) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const eventType = event.event as string | undefined

  // ── 3a. H-1: payment.failed — mark stale payment intents as failed ─────────
  // Prevents 'created' intents from accumulating indefinitely when a user's
  // payment is declined, times out, or is abandoned at checkout.
  if (eventType === 'payment.failed') {
    const fPayload = event.payload as Record<string, unknown> | undefined
    const fEntity  = (fPayload?.payment as Record<string, unknown> | undefined)
      ?.entity as Record<string, unknown> | undefined
    const fOrderId   = fEntity?.order_id         as string | undefined
    const fErrorCode = fEntity?.error_code        as string | undefined
    const fErrorDesc = fEntity?.error_description as string | undefined

    if (fOrderId) {
      const intent = await getPaymentIntent(fOrderId)
      if (intent?.status === 'created') {
        const reason = fErrorDesc
          ? `payment_failed:${fErrorCode ?? 'unknown'}:${fErrorDesc}`
          : 'payment_failed'
        await markPaymentIntentFailed(fOrderId, reason)
        console.log('[webhook/razorpay] payment.failed — intent marked failed:', {
          orderId: fOrderId, fErrorCode, fErrorDesc,
        })
      }
    }
    return NextResponse.json({ received: true })
  }

  // ── 3b. refund.processed / refund.failed — sync gateway refunds to Firestore (W1) ───────
  // The documented payload: payload.refund.entity (no order_id) + payload.payment.entity (order_id).
  // Records and reconciles only — nothing here (or in the handlers) ever initiates a refund.
  if (eventType === 'refund.processed' || eventType === 'refund.failed' || eventType === 'refund.created') {
    const parsed = parseRazorpayRefundEvent(event.payload)
    if (!parsed.ok) {
      // Permanently unusable (no refund id / amount / payment id): a redelivery cannot fix it, so it is
      // acknowledged — and surfaced, never dropped silently.
      captureFinancialError(new Error(`refund webhook payload unusable: ${parsed.reason}`), { scope: 'razorpay.refund_payload_unusable', eventType, reason: parsed.reason })
      console.warn('[webhook/razorpay] refund event unusable:', { eventType, reason: parsed.reason })
      return NextResponse.json({ received: true })
    }
    try {
      if (eventType === 'refund.processed') await handleRegistrationRefund(parsed.event)
      else if (eventType === 'refund.failed') await handleRegistrationRefundFailed(parsed.event)
      else await handleRefundCreated(parsed.event)
      // P1 — reflect the applied outcome onto an organizer refund request (best-effort; reads reconcile it too)
      if (eventType !== 'refund.created') await syncRefundRequestsForGatewayRefund({ orderId: parsed.event.orderId, refundId: parsed.event.refundId })
    } catch (err) {
      captureWebhookError(err, { scope: 'razorpay.refund_event_failed', eventType, razorpayRefundId: parsed.event.refundId })
      return NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    return NextResponse.json({ received: true })
  }

  // ── 3c. F-09 · payment.dispute.* — signature already verified above. Records and protects only; never moves money
  //     at the gateway. An unusable payload is recorded for review (durable); a transient failure answers non-2xx.
  if (isDisputeEvent(eventType)) {
    const parsed = parseRazorpayDisputeEvent(eventType, event.payload)
    if (!parsed.ok) {
      const recorded = await recordUnkeyedDisputeEvent({ eventType, reason: parsed.reason, disputeId: parsed.disputeId, bodyHash: createHash('sha256').update(rawBody).digest('hex') })
      captureFinancialError(new Error(`dispute webhook payload unusable: ${parsed.reason}`), { scope: 'razorpay.dispute_payload_unusable', eventType, reason: parsed.reason })
      return recorded ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    try {
      // P2.3 · WS4-D2 / D2.1 — the delivery: keyed by Razorpay's x-razorpay-event-id when usable (documented as unique per
      // event, for duplicate detection), else by the SHA-256 of the EXACT raw body the signature was verified on; the
      // top-level created_at is kept as evidence only
      await handleDisputeEvent(parsed.event, { key: deliveryKeyFor(rawBody, req.headers.get(PROVIDER_EVENT_ID_HEADER)), providerCreatedAt: event.created_at })
      // OP-A3 · LIC-1 — a dispute on a licence-family payment also reaches the entitlement it bought (opened / won /
      // lost as distinct transitions; a registration payment finds no licence order and changes nothing here).
      // Idempotent per dispute event; a redelivered body (a replay above) is a no-op here too. Throws ⇒ 500 ⇒ redelivery.
      await recordLicencePaymentReversal({
        paymentId: parsed.event.paymentId, razorpayOrderId: parsed.event.payment?.orderId ?? null, source: 'dispute',
        disputeId: parsed.event.disputeId, disputeAction: parsed.event.action, disputeEntityStatus: parsed.event.entityStatus,
        disputeProblems: parsed.event.problems,
      })
    } catch (err) {
      captureWebhookError(err, { scope: 'razorpay.dispute_event_failed', eventType, disputeId: parsed.event.disputeId })
      return NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    return NextResponse.json({ received: true })
  }

  // Only handle payment.captured beyond this point — other events are acknowledged but ignored.
  if (eventType !== 'payment.captured') {
    return NextResponse.json({ received: true })
  }

  // ── 4. Extract identifiers from payload ────────────────────────────────────
  const payload    = event.payload as Record<string, unknown> | undefined
  const paymentObj = (payload?.payment as Record<string, unknown> | undefined)
    ?.entity as Record<string, unknown> | undefined

  const paymentId       = paymentObj?.id       as string | undefined
  const orderId         = paymentObj?.order_id as string | undefined
  const paymentAmount   = paymentObj?.amount   as number | undefined   // paise (captured)
  const paymentCurrency = paymentObj?.currency as string | undefined

  if (!paymentId || !orderId) {
    captureWebhookError('missing_payment_identifiers', { scope: 'razorpay.missing_ids', eventType })
    return NextResponse.json({ error: 'Missing payment identifiers' }, { status: 400 })
  }

  // ── 5a. Check for wallet top-up order first ───────────────────────────────
  const topupRef  = adminDb.collection('walletTopups').doc(orderId)
  const topupSnap = await topupRef.get()
  if (topupSnap.exists) {
    const topup = topupSnap.data() as { uid: string; amountPaise: number; status: string; paymentId?: string }
    if (topup.status === 'credited') {
      if (!topup.paymentId || topup.paymentId === paymentId) {
        return NextResponse.json({ received: true })  // fast-path idempotency (same payment)
      }
      // RD-WALLET-W1 · W1.4 — a SECOND captured payment on an order that was already credited.
      // Not credited, not refunded automatically: recorded for Super Admin review. If the
      // record cannot be persisted, answer non-2xx so Razorpay redelivers (RD-F3 contract).
      const recorded = await recordDuplicateTopupPayment({
        orderId, uid: topup.uid, amountPaise: topup.amountPaise, paymentId,
        creditedPaymentId: topup.paymentId, source: 'webhook', paymentStatus: 'captured',
      })
      return recorded
        ? NextResponse.json({ received: true })
        : NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    // Amount + currency verification (defense-in-depth) before crediting the wallet.
    if (paymentCurrency !== 'INR' || paymentAmount !== topup.amountPaise) {
      captureFinancialError('wallet_topup_amount_mismatch', { scope: 'razorpay.topup_mismatch', orderId, expected: topup.amountPaise, got: paymentAmount, currency: paymentCurrency })
      // RD-WALLET-W2.b — never credited; recorded DURABLY for Super Admin review (needs_review,
      // idempotent per payment, flagged once). Only a durable record may be acknowledged: if it
      // cannot be written, answer non-2xx so Razorpay redelivers (RD-F3 contract).
      const recorded = await recordTopupPaymentMismatch({
        orderId, uid: topup.uid, paymentId,
        expectedAmountPaise: topup.amountPaise,
        observedAmountPaise: typeof paymentAmount === 'number' ? paymentAmount : null,
        expectedCurrency:    'INR',
        observedCurrency:    typeof paymentCurrency === 'string' ? paymentCurrency : null,
        source:              'webhook',
      })
      return recorded
        ? NextResponse.json({ received: true })  // recorded for review; do not credit
        : NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    // Atomic credit + status + ledger in one transaction — exactly-once via the
    // shared topup status (C-1). A transient failure records a reconciliation
    // entry so the captured payment is never lost (the cron retries idempotently).
    //
    // RD-WALLET-W1 — this event is `payment.captured`, so the money IS captured. Outcomes:
    //   • credited, or already credited with this payment      → 200;
    //   • already credited with ANOTHER payment (a race)        → duplicate recorded → 200;
    //   • refused (TopupCreditError: not creditable/conflict)   → held for review → 200;
    //   • transient failure, reconciliation record persisted    → 200 (the cron completes it);
    //   • transient failure AND the record could not persist    → 500, so Razorpay redelivers.
    //     Nothing durable exists yet, so acknowledging would lose the captured payment.
    try {
      const result = await atomicTopupCredit(topup.uid, topup.amountPaise, topupRef, paymentId)
      if (!result.credited && result.creditedPaymentId && result.creditedPaymentId !== paymentId) {
        const recorded = await recordDuplicateTopupPayment({
          orderId, uid: topup.uid, amountPaise: topup.amountPaise, paymentId,
          creditedPaymentId: result.creditedPaymentId, source: 'webhook', paymentStatus: 'captured',
        })
        return recorded
          ? NextResponse.json({ received: true })
          : NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
      }
      console.log('[webhook/razorpay] Wallet credited via recovery:', { orderId, paymentId, uid: topup.uid, amountPaise: topup.amountPaise, credited: result.credited })
    } catch (err) {
      const refused = err instanceof TopupCreditError
      if (refused) captureFinancialError(err, { scope: 'razorpay.topup_credit_refused', orderId, paymentId, code: err.code })
      const rec = await persistWalletTopupReconciliation({
        orderId, uid: topup.uid, amountPaise: topup.amountPaise, paymentId,
        error: err instanceof Error ? err.message : 'credit_failed',
        status: refused ? 'needs_review' : 'pending',
        ...(refused ? { refusal: err.code } : {}),
      })
      // RD-WALLET-W2.c — one flag per (refusal, payment): a redelivery of the same refusal adds no
      // new evidence (the record already holds it). A new payment or a different reason still
      // flags; so does an unrecorded refusal (the flag is then the only trace until redelivery).
      if (refused && rec.newEvidence) {
        await flagSuspiciousPayment({
          source: 'wallet_topup', reason: `credit_refused:${err.code}`,
          paymentId, orderId, entityId: topup.uid,
          expectedAmountPaise: topup.amountPaise, actualAmountPaise: paymentAmount,
          expectedCurrency: 'INR', actualCurrency: paymentCurrency,
        })
      }
      const recorded = rec.persisted
      if (!recorded) {
        captureFinancialError(err, { scope: 'razorpay.topup_credit_unrecorded', detail: 'CRITICAL: captured top-up neither credited nor recorded — asking Razorpay to redeliver', orderId, paymentId })
        return NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
      }
    }
    return NextResponse.json({ received: true })
  }

  // ── 5. Load payment intent (source of truth — never trust webhook payload) ─
  const intent = await getPaymentIntent(orderId)
  if (!intent) {
    // Not a registration intent. It may be a LICENSE order (GA-8 P1-1) whose
    // client-driven /checkout/confirm never ran (crash / tab close) — recover it here
    // using the SAME activation the confirm route uses. If it isn't a license order
    // either, ignore safely.
    const recovered = await recoverLicensePaymentCapturedGuarded(orderId, paymentId, paymentAmount, paymentCurrency)   // OP-A3 · PAY-9
    // RD-F3 — a failed licence settlement is NOT acknowledged: 500 makes Razorpay redeliver, and the
    // redelivery is idempotent (paid ⇒ already; one deterministic hold per order).
    if (recovered === 'retry') {
      return NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    if (recovered === 'handled') return NextResponse.json({ received: true })
    // Orphaned-payment backstop — no registration intent and no licence order: if the Razorpay order is one of the
    // licence family's (fetched, proven to be this payment's order, then classified), the captured payment is recorded
    // as a payment-keyed review BEFORE it is acknowledged. Lookup / identity / recording failure ⇒ 500 (redelivered).
    // Any other order keeps the behaviour below.
    const orphan = await recordOrphanLicencePayment({ orderId, paymentId, amountPaise: paymentAmount, currency: paymentCurrency })
    if (orphan.kind === 'retry') {
      return NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    if (orphan.kind === 'recorded') {
      console.warn('[webhook/razorpay] captured payment on a Razorpay order no licence order references — HELD for review:', { orderId, paymentId, holdId: orphan.holdId, reason: orphan.reason, created: orphan.created })
      return NextResponse.json({ received: true })
    }
    console.warn('[webhook/razorpay] No payment intent for orderId:', orderId)
    return NextResponse.json({ received: true })
  }

  // ── 5b. RD-FIN-01: persist the ACTUAL gateway fee ─────────────────────────
  //
  // Deliberately ABOVE the idempotency return below. In the common case the client-driven
  // verify path has already settled the registration, so `intent.status` is 'paid' and
  // this handler returns at the next block — which is precisely why `gatewayFeeActualPaise`
  // had zero writers in production. The fee is independent of settlement state, so it is
  // captured here regardless of whether this delivery settles anything.
  //
  // Idempotent and write-once inside `recordActualGatewayFee`; a no-op when the payload
  // carries no fee (authorized-but-uncaptured), leaving the estimate in place.
  // AWAITED, not fire-and-forget. This handler runs on a serverless runtime where work
  // still pending when the response is returned can simply be dropped — which would lose
  // the gateway fact silently, leaving the estimate in place and the basis reading
  // "estimated" for no visible reason. `recordActualGatewayFee` never throws and is
  // write-once, so awaiting it costs one round trip and cannot fail the delivery.
  // RD-FIN-02 · B6 — only the payment that SETTLED this registration may stamp its fee on the ledger
  // row; a duplicate capture's fee must not overwrite (write-once) the real one.
  if (intent.registrationId && (!intent.paymentId || intent.paymentId === paymentId)) {
    const actualFee = extractActualGatewayFee(paymentObj as { fee?: unknown; tax?: unknown })
    if (actualFee) {
      await recordActualGatewayFee(`ptx_${intent.registrationId}`, actualFee, { paymentId })
        .catch(err => captureFinancialError(err, {
          scope: 'razorpay.actual_fee_failed', orderId, paymentId,
        }))
    }
  }

  // ── 6. Idempotency — skip if already successfully processed ───────────────
  if (intent.status === 'paid' && intent.registrationId) {
    // RD-FIN-02 · B6 — a SECOND captured payment on an already-paid order used to be acknowledged
    // and forgotten. It is now a durable review hold (never a registration, never revenue, never
    // auto-refunded). A mismatched amount/currency is flagged only — a PAID intent is never failed.
    if (paymentId && intent.paymentId && intent.paymentId !== paymentId) {
      if (paymentCurrency !== 'INR' || paymentAmount !== intent.amount) {
        // OP-A2 · PAY-5 — acknowledged ONLY once the review record durably exists (idempotent per payment); otherwise
        // non-2xx so Razorpay redelivers and this same path records it. Nothing else is written here either way.
        const flagged = await recordSuspiciousPayment({ source: 'registration', reason: 'amount_mismatch', paymentId, orderId,
          expectedAmountPaise: intent.amount, actualAmountPaise: paymentAmount, expectedCurrency: 'INR', actualCurrency: paymentCurrency })
        return flagged
          ? NextResponse.json({ received: true })
          : NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
      }
      const recorded = await recordDuplicateRegistrationPayment({ orderId, paymentId, settledPaymentId: intent.paymentId,
        settledRegistrationId: intent.registrationId, amountPaise: intent.amount, eventSlug: intent.eventSlug,
        attendeeEmail: intent.attendee.email, organizerUid: intent.organizerUid, detectedBy: 'webhook' })
      return recorded
        ? NextResponse.json({ received: true })
        : NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    }
    console.log('[webhook/razorpay] Already processed — skipping:', {
      orderId, registrationId: intent.registrationId,
    })
    return NextResponse.json({ received: true })
  }

  // ═══ RD-FIN-04A · A VERIFIED CAPTURE OUTRANKS AN EARLIER FAILURE ═══════════
  //
  // This used to `return` here, and that single line stranded six real payments
  // (₹3,110.40) during the Aug-2026 peak. The trap:
  //
  //   1. attempt 1 fails → `payment.failed` → intent becomes `registration_failed`
  //   2. the attendee retries THE SAME ORDER and succeeds → `payment.captured`
  //   3. this branch returned 200, so Razorpay considered delivery successful and
  //      never retried — money captured, no registration, no refund, no alert.
  //
  // Measured gap between the failure mark and the successful capture: 28s to 198s.
  //
  // The guard is not deleted — deleting it would let a genuinely dead intent settle. It
  // is INVERTED: a terminal intent with no registration is exactly the state an orphaned
  // capture is stuck in, so it becomes a RECOVERY candidate rather than a dead end. The
  // recovery flag is passed to the same `settleCapturedRegistration` the happy path uses;
  // there is no second settlement implementation.
  //
  // Safe to pass here because the capture is already proven twice over: this request
  // carried a valid HMAC signature (checked at step 2), and the amount + currency are
  // verified against the server-written intent at step 6.6 BELOW, before any settlement.
  // Nothing client-supplied reaches this decision.
  const terminalNoRegistration =
    (intent.status === 'registration_failed' || intent.status === 'failed') && !intent.registrationId

  if ((intent.status === 'registration_failed' || intent.status === 'failed') && !terminalNoRegistration) {
    // Terminal AND already carrying a registration — settled by definition, nothing to do.
    console.log('[webhook/razorpay] Terminal intent already has a registration — skipping:', { orderId })
    return NextResponse.json({ received: true })
  }

  // ── 6.6. Amount + currency verification (defense-in-depth) ──────────────────
  // Order is implicitly verified: `intent` is keyed by orderId, which equals
  // paymentObj.order_id. Verify the CAPTURED amount + currency match the intent
  // (server-set at order creation) before confirming the registration / crediting
  // the organizer wallet. On mismatch: flag suspicious, mark the intent failed,
  // and do NOT create a registration or credit any wallet.
  if (paymentCurrency !== 'INR' || paymentAmount !== intent.amount) {
    captureFinancialError('payment_amount_mismatch', { scope: 'razorpay.payment_mismatch', orderId, expected: intent.amount, got: paymentAmount, currency: paymentCurrency })
    // OP-A2 · PAY-5 — the durable review record FIRST (idempotent per payment). A captured payment is never
    // acknowledged with only an alert behind it: if the record cannot be written, answer non-2xx — Razorpay
    // redelivers, the intent (failed, no registration) re-enters this same check, and the record is retried. No
    // registration and no wallet credit are ever created on this path, so a redelivery cannot double-process.
    const flagged = await recordSuspiciousPayment({
      source: 'registration', reason: 'amount_mismatch',
      paymentId, orderId,
      expectedAmountPaise: intent.amount, actualAmountPaise: paymentAmount,
      expectedCurrency: 'INR', actualCurrency: paymentCurrency,
    })
    await markPaymentIntentFailed(orderId, `amount_mismatch:expected=${intent.amount}:got=${paymentAmount ?? 'na'}:cur=${paymentCurrency ?? 'na'}`)
    if (!flagged) return NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })
    return NextResponse.json({ received: true })  // ack to stop retries; do not process
  }

  // ── 6.5 – 8. RD-PAY-P0-3: settle through the ONE shared recovery path ──────
  //
  // Everything that used to live inline here — the gate check + refund, the ticket-code
  // retry loop, the atomic transaction (registration · counter · intent · ticket claim ·
  // email/phone claims), the post-commit email and the ledger/wallet credit, and the
  // duplicate/capacity refund policy — moved VERBATIM to settleCapturedRegistration().
  //
  // It moved because the reconciliation sweep (the other half of P0-3) has to settle
  // orphaned captures too, and a second hand-written copy of "create a registration" is
  // exactly how recovery paths drift apart. One function, two callers, identical writes.
  //
  // Idempotency is unchanged and still lives where it always did: the payment intent is
  // read INSIDE the transaction, so concurrent settlements serialize on it and every loser
  // observes `paid` and no-ops.
  // RD-FIN-04A: `recovery` is supplied ONLY for a terminal intent with no registration,
  // and only after the signature + amount + currency checks above. It lifts exactly two
  // things inside settleCapturedRegistration — the terminal-state guard and the
  // refund-on-timing-gate — and leaves every other eligibility rule enforced, so a
  // recovered capture still cannot bypass capacity, duplicates or an invite code.
  const outcome = await settleCapturedRegistration({
    orderId, paymentId, intent, source: 'webhook',
    ...(terminalNoRegistration ? { recovery: { verifiedCapturedPaymentId: paymentId } } : {}),
  })

  if (outcome.kind === 'settled') {
    // The 5b attempt above found no ledger row because settlement had not run yet. Retry
    // now that it has — same idempotent writer, so whichever of the two lands first wins
    // and the other reports `already_actual`.
    const actualFee = extractActualGatewayFee(paymentObj as { fee?: unknown; tax?: unknown })
    if (actualFee) {
      await recordActualGatewayFee(`ptx_${outcome.registrationId}`, actualFee, { paymentId })
        .catch(err => captureFinancialError(err, {
          scope: 'razorpay.actual_fee_post_settle_failed', orderId, paymentId,
        }))
    }
    console.log('[webhook/razorpay] Registration recovered:', {
      orderId, paymentId, registrationId: outcome.registrationId, eventSlug: intent.eventSlug,
    })
  } else if (outcome.kind === 'held') {
    // RD-PAYMENT-REFUND-AUTHORITY-02 — this branch used to read `kind === 'refunded'`. A
    // webhook can no longer cause a refund at all: a refusal parks the captured payment as a
    // review record and this reports it. The money is still with us, which is the point.
    captureWebhookError('settlement_held_after_capture', {
      scope: 'razorpay.settlement_held', orderId, paymentId, reason: outcome.reason,
      detail: 'captured payment held for Super Admin review — NOT refunded',
    })
  }

  // Always ack: Razorpay retries a non-2xx, and every outcome above is either final or
  // deliberately left for the sweep. A retry storm helps nobody.
  return NextResponse.json({ received: true })
}
