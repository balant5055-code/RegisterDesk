// POST /api/razorpay/webhook
//
// Receives Razorpay webhook events and reconciles Firestore state.
//
// Security model
//   1. HMAC-SHA256 of the raw request body is verified against
//      X-Razorpay-Signature using RAZORPAY_WEBHOOK_SECRET.
//      Invalid signatures → 400, no processing, no audit entry.
//
// Event identity (PL-A4 · P1-04)
//   Razorpay's event body has NO top-level `id`; the event id is the `x-razorpay-event-id` header. The delivery key
//   is lib/donations/donationWebhookIdentity: the header's id (validated, hashed into the dispute path's namespace),
//   else the SHA-256 of the exact signed bytes. `body.id` is never an identity source and its absence is never a 400.
//
// Idempotency model (two layers)
//   Layer 1 — event-level:  paymentEvents/{key} is claimed atomically before any processing. A duplicate sees the
//             existing doc and returns 200 without touching donation state; the SAME provider event id with DIFFERENT
//             bytes is recorded as an identity conflict and NOT processed.
//   Layer 2 — donation-level: every money transition is decided from the donation read INSIDE its own transaction
//             (completeDonation: pending|failed → successful, once; failDonation: initiated|pending → failed only;
//             refunds: refundService). So a duplicate, late or out-of-order event can never complete twice, credit
//             twice, issue a second receipt, or overwrite a successful donation.
//
// Retry model (PL-A4 · P1-07)
//   A handler that THROWS (a transient failure — nothing decided) releases its claim (retryable) and answers 500, so
//   Razorpay redelivers; a claim left 'processing' past STALE_PROCESSING_MS (the process died) is re-claimable. A
//   business refusal (mismatch, taken-down campaign, refunded donation…) is final: recorded and answered 200. The
//   capture-recovery sweep (lib/donations/capturedDonation.ts, donation-reconciliation cron) is the backstop when
//   redeliveries run out.
//
// Event types handled
//   payment.captured  → completeCapturedDonation() → completeDonation() — also recovers a donation an earlier
//                        failed attempt marked 'failed' (P1-05); receipt + payment record in the completion txn
//   payment.failed    → failDonation() — guarded: never overwrites successful / refunded (P1-06)
//   refund.processed  → updates donation to 'refunded' + stores refund metadata
//   refund.failed     → records the failed refund outcome
//   (any other)       → accepted and logged, no action

import crypto                  from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { FieldValue }          from 'firebase-admin/firestore'
import { adminDb }             from '@/lib/firebase/admin'
import { captureWebhookError, captureFinancialError } from '@/lib/monitoring/sentry'
import {
  getDonation,
} from '@/lib/firebase/firestore/donations'
import { failDonation } from '@/lib/donations/donationService'
import { completeCapturedDonation } from '@/lib/donations/capturedDonation'
import { donationEventIdentity, isIdentityConflict, PROVIDER_EVENT_ID_HEADER, type DonationEventIdentity } from '@/lib/donations/donationWebhookIdentity'
import { attemptForRefund, recordDonationRefundGatewayOutcome, settleDonationRefundOutcome, type DonationRefundPaymentMismatch } from '@/lib/donations/refundService'
import { donationIdFromPaymentNotes, summarizeDonationWebhookPayload } from '@/lib/donations/donationWebhookPayload'
import { gatewayStatusFor, recordGatewayRefund, resolveRefundLink, type RefundEventType } from '@/lib/payments/gatewayRefunds'
import { extractActualGatewayFee, recordActualGatewayFee } from '@/lib/payments/actualGatewayFee'
import { logAdminActionOrRecord }      from '@/lib/admin/audit'
import { RAZORPAY_WEBHOOK_SECRET } from '@/lib/env'

// Phase 3.1 — a delivery can never outlive STALE_PROCESSING_MS (a stale claim is re-claimable).
export const maxDuration = 60

// ─── Razorpay webhook payload types ──────────────────────────────────────────

interface RazorpayPaymentEntity {
  id:         string
  order_id:   string
  amount:     number
  currency:   string
  status:     string
  notes:      Record<string, string | undefined>
  error_code?:        string
  error_description?: string
}

interface RazorpayRefundEntity {
  id:         string
  payment_id: string
  amount:     number
  status:     string
  /** Phase 2.2 — RegisterDesk sends { donationId, reason, attemptId } in the refund's notes. */
  notes?:     Record<string, string | undefined>
}

/**
 * Phase 2.2 — a signed refund event naming a RegisterDesk refund ATTEMPT (notes.attemptId) resolves
 * that attempt to this refund id (idempotent; never re-points a linked attempt). Returns the attempt's
 * initiator when the refund belongs to one, so the record and the reservation stay owned by it.
 */
function warnIfAttemptConcluded(donationId: string, refund: RazorpayRefundEntity): void {
  // A refund for an attempt already concluded to have created none: a contradiction for a human (the
  // refund itself is still recorded exactly as the gateway reports it; the attempt is never re-pointed).
  void attemptForRefund(donationId, refund.notes?.attemptId).then(attempt => {
    if (attempt && (attempt.status === 'rejected' || attempt.status === 'resolved_none')) {
      captureWebhookError(new Error('refund event for an attempt resolved as no-refund'), { scope: 'razorpay.donation_webhook.attempt_conflict', donationId, attemptId: refund.notes?.attemptId, refundId: refund.id })
    }
  }).catch(() => {})
}

interface RazorpayWebhookBody {
  /** NOT sent by Razorpay (the event id is the x-razorpay-event-id header) — never read as identity. */
  id?:        string
  event:      string
  created_at: number
  payload: {
    payment?: { entity: RazorpayPaymentEntity }
    refund?:  { entity: RazorpayRefundEntity  }
  }
}

// ─── paymentEvents document ───────────────────────────────────────────────────

type PaymentEventResult = 'processing' | 'processed' | 'skipped' | 'failed'

interface PaymentEventDocument {
  id:           string
  /** PL-A4 — how the key was derived, the validated provider event id, and the exact-body SHA-256 */
  keySource:       DonationEventIdentity['source']
  providerEventId: string | null
  bodySha256:      string
  eventType:    string
  donationId:   string
  paymentId:    string
  orderId:      string
  /** OP-A2 · PAY-8 — NOT the raw body any more: summarizeDonationWebhookPayload (ids, money facts, diagnostics).
   *  Field name kept for compatibility with documents written before; `bodySha256` proves the signed bytes. */
  rawPayload:   unknown
  receivedAt:   unknown
  processedAt?: unknown
  result:       PaymentEventResult
  resultDetail: string
  /** Phase 2 — the handler could not record durable state: the event may be claimed again (redelivery). */
  retryable?:   boolean
  attempts?:    number
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function verifyWebhookSignature(rawBody: Buffer, signatureHeader: string): boolean {
  // OP-A2 · PAY-6 — an HMAC keyed with an EMPTY secret is forgeable by anyone: never "verify" with one.
  if (!RAZORPAY_WEBHOOK_SECRET) return false
  try {
    const expected    = crypto
      .createHmac('sha256', RAZORPAY_WEBHOOK_SECRET)
      .update(rawBody)
      .digest('hex')
    const expectedBuf = Buffer.from(expected,        'hex')
    const actualBuf   = Buffer.from(signatureHeader, 'hex')
    if (expectedBuf.length !== actualBuf.length) return false
    return crypto.timingSafeEqual(expectedBuf, actualBuf)
  } catch {
    return false
  }
}

function eventRef(eventId: string) {
  return adminDb.collection('paymentEvents').doc(eventId)
}

/** Longer than any handler run (maxDuration below): an event still processing after this was abandoned. */
const STALE_PROCESSING_MS = 15 * 60_000

/** PL-A4 · P1-07 — the events whose handlers move money / state and are safe to re-run (each is idempotent). */
const RETRYABLE_EVENTS = new Set(['payment.captured', 'payment.failed', 'refund.processed', 'refund.failed'])

async function claimEventSlot(
  identity:   DonationEventIdentity,
  eventType:  string,
  donationId: string,
  paymentId:  string,
  orderId:    string,
  rawPayload: unknown,
): Promise<'claimed' | 'duplicate' | 'conflict'> {
  let outcome: 'claimed' | 'duplicate' | 'conflict' = 'claimed'
  const eventId = identity.key

  await adminDb.runTransaction(async txn => {
    const existing = await txn.get(eventRef(eventId))
    if (existing.exists) {
      // Phase 2 — a delivery whose handler failed BEFORE it could record durable state was released
      // for redelivery (retryable): re-claim it exactly once (this transaction serialises claimers).
      const prev = existing.data() as Partial<PaymentEventDocument>
      // PL-A4 · P1-04 — the SAME provider event id with DIFFERENT signed bytes: never processed; recorded once per body
      if (isIdentityConflict(prev, identity)) {
        txn.update(eventRef(eventId), { identityConflicts: FieldValue.arrayUnion({ bodySha256: identity.bodySha256, eventType }), lastConflictAt: FieldValue.serverTimestamp() })
        outcome = 'conflict'
        return
      }
      // Phase 3.1 — a REFUND event still 'processing' long after any handler could run (the process died
      // before writing anything durable) is claimed again too; a recent one is a concurrent duplicate.
      const ms = (v: unknown) => (v as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0
      const receivedMs = Math.max(ms(prev.receivedAt), ms((prev as { reclaimedAt?: unknown }).reclaimedAt))   // the LATEST claim
      const staleProcessing = prev.result === 'processing' && RETRYABLE_EVENTS.has(eventType) && receivedMs > 0 && Date.now() - receivedMs > STALE_PROCESSING_MS
      if ((prev.retryable === true && prev.result === 'failed') || staleProcessing) {
        txn.update(eventRef(eventId), { result: 'processing', resultDetail: '', retryable: false, attempts: FieldValue.increment(1), reclaimedAt: FieldValue.serverTimestamp() })
        return
      }
      outcome = 'duplicate'
      return
    }

    const doc: Omit<PaymentEventDocument, 'processedAt'> = {
      id:           eventId,
      keySource:       identity.source,
      providerEventId: identity.providerEventId,
      bodySha256:      identity.bodySha256,
      eventType,
      donationId,
      paymentId,
      orderId,
      rawPayload,
      receivedAt:   FieldValue.serverTimestamp(),
      result:       'processing',
      resultDetail: '',
    }
    txn.set(eventRef(eventId), doc)
  })

  return outcome
}

async function finaliseEvent(
  eventId:      string,
  result:       Exclude<PaymentEventResult, 'processing'>,
  resultDetail: string,
  retryable = false,
): Promise<void> {
  await eventRef(eventId).update({
    result,
    resultDetail,
    retryable,
    processedAt: FieldValue.serverTimestamp(),
  })
}

// ─── payment.captured ─────────────────────────────────────────────────────────

async function handlePaymentCaptured(
  payment: RazorpayPaymentEntity,
): Promise<{ result: Exclude<PaymentEventResult, 'processing'>; detail: string }> {
  const donationId = payment.notes?.donationId
  if (!donationId) {
    return { result: 'skipped', detail: 'no_donation_id_in_notes' }
  }

  const donation = await getDonation(donationId)
  if (!donation) {
    return { result: 'failed', detail: `donation_not_found:${donationId}` }
  }

  // ── The gateway fee, recorded BEFORE any idempotency return ───────────────
  // In the common case the browser verify path has already completed the donation, so
  // nothing below completes anything. The fee is independent of completion state, so it
  // is captured regardless. Same write-once primitive and the same deterministic
  // `ptx_<id>` key the donation ledger writes: it only ever fills a gap.
  const donationFee = extractActualGatewayFee(payment as { fee?: unknown; tax?: unknown })
  if (donationFee) {
    await recordActualGatewayFee(`ptx_${donationId}`, donationFee, { paymentId: payment.id })
  }

  // PL-A4 · P1-05 — the signed payment.captured IS the capture proof. The shared path checks order / amount / INR
  // against the donation record and completes through completeDonation — including a donation an EARLIER failed attempt
  // marked 'failed' (Razorpay retries on the same order). A refunded donation is never completed. Throws only on a
  // transient failure (→ 500 → redelivery).
  const r = await completeCapturedDonation({
    donationId, source: 'webhook', flag: true,
    payment: { id: payment.id, orderId: payment.order_id ?? null, amountPaise: typeof payment.amount === 'number' ? payment.amount : null, currency: payment.currency ?? null },
  })
  if (r.kind === 'already_completed') return { result: 'skipped', detail: 'already_successful' }
  if (r.kind === 'refused') {
    if (r.reason === 'amount_or_order_mismatch') {
      return { result: 'failed', detail: `amount_or_order_mismatch:expected=${donation.amountPaise}/${donation.razorpayOrderId ?? 'na'}:got=${payment.amount}/${payment.order_id}` }
    }
    if (r.reason === 'campaign_taken_down') return { result: 'failed', detail: `campaign_taken_down:${donation.campaignSlug}` }
    return { result: 'skipped', detail: r.reason }
  }
  console.log(`[webhook] payment.captured: completed donation ${donationId} (was ${donation.status})`)
  return { result: 'processed', detail: donation.status === 'failed' ? 'completed_after_failed_attempt' : 'completed' }
}

// ─── payment.failed ───────────────────────────────────────────────────────────

async function handlePaymentFailed(
  payment: RazorpayPaymentEntity,
): Promise<{ result: Exclude<PaymentEventResult, 'processing'>; detail: string }> {
  const donationId = payment.notes?.donationId
  if (!donationId) {
    return { result: 'skipped', detail: 'no_donation_id_in_notes' }
  }

  const donation = await getDonation(donationId)
  if (!donation) {
    return { result: 'failed', detail: `donation_not_found:${donationId}` }
  }

  const failureReason = [
    payment.error_code,
    payment.error_description,
  ].filter(Boolean).join(': ') || 'Payment failed'

  // PL-A4 · P1-06 — the decision is made from the donation read INSIDE failDonation's transaction (the read above is
  // only for routing): a successful / refunded donation is never overwritten, a duplicate failure is a no-op, and a
  // failure racing a capture serializes on the donation document.
  const r = await failDonation(donationId, donation.donationPaymentId, failureReason)
  if (!r.changed) {
    const detail = r.status === 'successful' ? 'donation_already_successful' : r.status === 'failed' ? 'already_failed' : `not_failable:${r.status ?? 'missing'}`
    return { result: 'skipped', detail }
  }

  console.log(`[webhook] payment.failed: marked donation ${donationId} failed — ${failureReason}`)
  return { result: 'processed', detail: `failed:${failureReason}` }
}

// ─── refund.processed ─────────────────────────────────────────────────────────

async function handleRefundProcessed(
  refund:  RazorpayRefundEntity,
  payment: RazorpayPaymentEntity,
): Promise<{ result: Exclude<PaymentEventResult, 'processing'>; detail: string }> {
  // OP-A2 · PAY-4 — notes.donationId only ROUTES the event; ownership is proven inside the outcome transaction
  // (the refund's payment must be the donation's own stored payment), never by the notes.
  const donationId = donationIdFromPaymentNotes(payment)
  if (!donationId) {
    return { result: 'skipped', detail: 'no_donation_id_in_notes' }
  }

  const donation = await getDonation(donationId)
  if (!donation) {
    return { result: 'failed', detail: `donation_not_found:${donationId}` }
  }

  // Partial-refund aware + idempotent: ensure the immutable refund record exists
  // (keyed by the Razorpay refund id — shared with the organizer path), then
  // apply accounting exactly-once. Multiple deliveries / a prior organizer-side
  // apply are no-ops because applyDonationRefundAccounting gates on the refund
  // status. refund.amount is the GROSS amount of THIS refund (full or partial).
  // Phase 2 / 3.1 — refund.processed is TRUSTED evidence (a signed gateway event) that the money left. The
  // attempt link (notes.attemptId), the refund record and an ACCOUNTING-PENDING marker are written in ONE
  // transaction before accounting is attempted, so a crash anywhere after it is completed by the drain; an
  // accounting failure is recorded durably (bounded retries, then needs_review). If the outcome itself
  // cannot be recorded, this throws: the event is released for redelivery.
  warnIfAttemptConcluded(donationId, refund)
  const settled = await settleDonationRefundOutcome({
    donationId, refundId: refund.id, paymentId: refund.payment_id, amountPaise: refund.amount,
    gatewayStatus: 'processed', evidence: 'webhook_refund_processed', source: 'webhook',
    attemptId: refund.notes?.attemptId ?? null, initiatedBy: 'webhook',
  })
  if (settled.record === 'payment_mismatch') return recordMismatchedDonationRefund(refund, payment, 'refund.processed', donationId, settled.mismatch ?? 'donation_payment_mismatch')
  if (settled.record === 'conflict') return { result: 'failed', detail: `refund_outcome_conflict:${refund.id}` }
  if (!settled.applied && settled.failure) {
    if (settled.failure.state === 'completed') return { result: 'processed', detail: `refunded:${refund.id}:applied_concurrently` }
    return { result: 'failed', detail: `refund_accounting_${settled.failure.state}:${refund.id}:attempt_${settled.failure.attempts}` }
  }
  const result = { applied: settled.applied, fullRefund: (await adminDb.collection('donationRefunds').doc(refund.id).get()).get('isFullRefund') === true }

  // RD-PHASE4-S4 · F10 — the actor is the SYSTEM (the gateway webhook), never the organizer: the
  // organizer did not act, and an organizer uid in the admin audit log misattributes a money
  // movement. Written only when THIS delivery applied the accounting, so a redelivery (or the
  // organizer-side path having applied it first) never adds a second row. Awaited; never throws.
  if (result.applied) {
    await logAdminActionOrRecord({
      adminUid:   'system:razorpay_webhook',
      actorRole:  'system',
      action:     'donation.refund_processed',
      entityType: 'donation',
      entityId:   donationId,
      metadata:   { refundId: refund.id, amountPaise: refund.amount, fullRefund: result.fullRefund, applied: result.applied, organizerUid: donation.organizerUid },
      correlation: { donationId, refundId: refund.id, paymentId: refund.payment_id, organizerUid: donation.organizerUid },
    })
  }

  console.log(`[webhook] refund.processed: donation ${donationId}, refundId=${refund.id}, applied=${result.applied}, full=${result.fullRefund}`)
  return { result: 'processed', detail: `refunded:${refund.id}:applied=${result.applied}` }
}

// ─── OP-A2 · PAY-4 — a refund that does NOT belong to the donation its notes name ─────────────────────────

const GATEWAY_REFUND_KEY = /^[A-Za-z0-9_-]{1,128}$/

/**
 * The refund's payment is not the donation's own stored payment (a duplicate capture on the donation's order, a
 * registration / licence payment whose browser-set notes name a donation, or a donation with no recorded
 * payment). NOTHING about the donation changed (the outcome transaction refused before any write). The refund is
 * recorded durably for Super Admin review in the existing gateway-refund queue — idempotent per Razorpay refund
 * id, never an entitlement or money change. A write failure THROWS ⇒ the delivery is released and redelivered.
 */
async function recordMismatchedDonationRefund(
  refund: RazorpayRefundEntity, payment: RazorpayPaymentEntity, eventType: RefundEventType,
  claimedDonationId: string, why: DonationRefundPaymentMismatch,
): Promise<{ result: Exclude<PaymentEventResult, 'processing'>; detail: string }> {
  captureFinancialError(new Error('donation webhook: refund does not belong to the donation its notes name'), {
    scope: 'razorpay.donation_webhook.refund_payment_mismatch', why, claimedDonationId, refundId: refund.id, paymentId: refund.payment_id,
  })
  if (typeof refund.id !== 'string' || !GATEWAY_REFUND_KEY.test(refund.id) || typeof refund.payment_id !== 'string' || !GATEWAY_REFUND_KEY.test(refund.payment_id)) {
    // Unrecordable ids: nothing can be keyed on them. The event document (its summary + body hash) is the record.
    return { result: 'failed', detail: `refund_payment_mismatch_unrecordable:${why}` }
  }
  const r = refund as RazorpayRefundEntity & { currency?: unknown; created_at?: unknown; error_description?: string; error_reason?: string }
  const obs = {
    refundId: refund.id, paymentId: refund.payment_id, amountPaise: refund.amount,
    currency: typeof r.currency === 'string' ? r.currency : null,
    status: gatewayStatusFor(eventType, refund.status ?? null), eventType,
    razorpayOrderId: payment.id === refund.payment_id && typeof payment.order_id === 'string' ? payment.order_id : null,
    paymentMismatch: payment.id !== refund.payment_id,
    gatewayCreatedAtMs: typeof r.created_at === 'number' ? r.created_at * 1000 : null,
    failureReason: eventType === 'refund.failed' ? (r.error_description ?? r.error_reason ?? null) : null,
    source: 'webhook' as const,
  }
  const link = await resolveRefundLink(obs)
  await recordGatewayRefund(obs, { ...link, problems: [...link.problems, `donation_refund_${why}`] })
  return { result: 'processed', detail: `refund_payment_mismatch_review:${refund.id}:${why}` }
}

// ─── refund.failed (Phase 2.1) ────────────────────────────────────────────────

/**
 * The gateway reports THIS refund (its own id) FAILED. Signed, so it is trusted for this refund only —
 * never used to infer anything about another refund. Nothing is accounted, nothing is reversed, no
 * gateway call is made and no hold is lifted; a contradiction with a recorded success is flagged for
 * review (recordDonationRefundGatewayFailure).
 */
async function handleRefundFailed(
  refund:  RazorpayRefundEntity,
  payment: RazorpayPaymentEntity,
): Promise<{ result: Exclude<PaymentEventResult, 'processing'>; detail: string }> {
  const donationId = donationIdFromPaymentNotes(payment)   // OP-A2 · PAY-4 — a routing hint only
  if (!donationId) return { result: 'skipped', detail: 'no_donation_id_in_notes' }
  const donation = await getDonation(donationId)
  if (!donation) return { result: 'failed', detail: `donation_not_found:${donationId}` }
  const r = refund as RazorpayRefundEntity & { error_description?: string; error_reason?: string }
  warnIfAttemptConcluded(donationId, refund)
  const rr = await recordDonationRefundGatewayOutcome({
    donationId, refundId: refund.id, paymentId: refund.payment_id, amountPaise: refund.amount,
    gatewayStatus: 'failed', evidence: 'webhook_refund_processed', source: 'webhook',
    attemptId: refund.notes?.attemptId ?? null, failureReason: r.error_description ?? r.error_reason ?? null, initiatedBy: 'webhook',
  })
  if (rr.record === 'payment_mismatch') return recordMismatchedDonationRefund(refund, payment, 'refund.failed', donationId, rr.mismatch ?? 'donation_payment_mismatch')
  const outcome = rr.record === 'created' ? 'recorded_new' : rr.record === 'updated' ? 'recorded' : rr.record === 'conflict' ? 'conflict' : 'duplicate'
  console.log(`[webhook] refund.failed: donation ${donationId}, refundId=${refund.id}, outcome=${outcome}`)
  return { result: outcome === 'conflict' ? 'failed' : 'processed', detail: `refund_failed:${refund.id}:${outcome}` }
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  // OP-A2 · PAY-6 — fail CLOSED on a missing / empty webhook secret, explicitly (never relying on another module's
  // import-time check). 503 (not 400): nothing is processed or written, and Razorpay keeps redelivering until the
  // deployment is configured. The secret's value is never logged — only that it is absent.
  if (!RAZORPAY_WEBHOOK_SECRET) {
    console.error('[webhook] RAZORPAY_WEBHOOK_SECRET is not configured — donation webhook refused (nothing processed)')
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 })
  }

  // Read raw body for signature verification before any JSON parsing
  const rawBody = Buffer.from(await req.arrayBuffer())

  const signatureHeader = req.headers.get('x-razorpay-signature') ?? ''
  if (!signatureHeader) {
    return NextResponse.json({ error: 'Missing signature' }, { status: 400 })
  }

  if (!verifyWebhookSignature(rawBody, signatureHeader)) {
    console.warn('[webhook] Invalid Razorpay signature — rejected')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  let body: RazorpayWebhookBody
  try {
    body = JSON.parse(rawBody.toString('utf-8')) as RazorpayWebhookBody
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // PL-A4 · P1-04 — identity from the x-razorpay-event-id header (else the exact signed bytes); never body.id
  const identity  = donationEventIdentity(rawBody, req.headers.get(PROVIDER_EVENT_ID_HEADER))
  const eventId   = identity.key
  const eventType = body.event
  if (typeof eventType !== 'string' || !eventType) {
    return NextResponse.json({ error: 'Missing event type' }, { status: 400 })
  }

  const payment = body.payload?.payment?.entity
  const refund  = body.payload?.refund?.entity

  // OP-A2 · PAY-8 — this URL receives EVERY payment / refund event on the account. One that names no donation is
  // never handled here (each handler would skip it; the registration / licence webhook owns it), so it is
  // acknowledged WITHOUT writing anything — no event document, no copy of someone else's payment payload.
  const notedDonationId = donationIdFromPaymentNotes(payment)
  if (!notedDonationId) {
    return NextResponse.json({ received: true, skipped: 'no_donation_id_in_notes' })
  }
  const donationId = notedDonationId
  const paymentId  = payment?.id    ?? refund?.payment_id ?? ''
  const orderId    = payment?.order_id ?? ''

  // Layer-1 idempotency: atomic slot claim via Firestore transaction
  const claim = await claimEventSlot(
    identity,
    eventType,
    donationId,
    paymentId,
    orderId,
    summarizeDonationWebhookPayload(body),   // OP-A2 · PAY-8 — ids, money facts and diagnostics only (bodySha256 proves the bytes)
  )

  if (claim === 'duplicate') {
    console.log(`[webhook] Duplicate event ${eventId} (${eventType}) — skipped`)
    return NextResponse.json({ received: true })
  }
  if (claim === 'conflict') {
    // acknowledged (a redelivery cannot resolve it) and recorded on the event document — never processed
    captureWebhookError(new Error('donation webhook: provider event id reused with a different body'), { scope: 'razorpay.donation_webhook.identity_conflict', eventType, eventId, providerEventId: identity.providerEventId })
    return NextResponse.json({ received: true })
  }

  // Route by event type
  let outcome: { result: Exclude<PaymentEventResult, 'processing'>; detail: string }

  try {
    switch (eventType) {
      case 'payment.captured': {
        if (!payment) {
          outcome = { result: 'failed', detail: 'missing_payment_entity' }
          break
        }
        outcome = await handlePaymentCaptured(payment)
        break
      }

      case 'payment.failed': {
        if (!payment) {
          outcome = { result: 'failed', detail: 'missing_payment_entity' }
          break
        }
        outcome = await handlePaymentFailed(payment)
        break
      }

      case 'refund.processed': {
        if (!refund || !payment) {
          outcome = { result: 'failed', detail: 'missing_refund_or_payment_entity' }
          break
        }
        outcome = await handleRefundProcessed(refund, payment)
        break
      }

      case 'refund.failed': {
        if (!refund || !payment) {
          outcome = { result: 'failed', detail: 'missing_refund_or_payment_entity' }
          break
        }
        outcome = await handleRefundFailed(refund, payment)
        break
      }

      default: {
        // Accept unknown event types; Razorpay may add new events in future
        console.log(`[webhook] Unhandled event type: ${eventType}`)
        outcome = { result: 'skipped', detail: `unhandled_event_type:${eventType}` }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown_error'
    captureWebhookError(err, { scope: 'razorpay.donation_webhook', eventType, eventId })
    outcome = { result: 'failed', detail: message }
    // Phase 2 / PL-A4 · P1-07 — a handler that THREW decided nothing durable (a refund with no record, a capture whose
    // completion transaction never committed, a failure not written): release the claim and answer 500 so Razorpay
    // redelivers it. Every one of these handlers is idempotent, so the redelivery finishes the work exactly once.
    if (RETRYABLE_EVENTS.has(eventType)) {
      await finaliseEvent(eventId, outcome.result, outcome.detail, true).catch(() => {})
      return NextResponse.json({ received: false, retry: true }, { status: 500 })
    }
  }

  // Persist result to audit trail
  await finaliseEvent(eventId, outcome.result, outcome.detail)

  // 200 for every decided outcome — a non-2xx is reserved for the retryable throw above.
  return NextResponse.json({ received: true })
}
