// PL-A4 — ONE way to complete a donation from a CAPTURED Razorpay payment, shared by the donation webhook
// (payment.captured), the browser verify route's failed-attempt recovery and the capture-recovery sweep. Each caller has
// already established that the payment is captured (a signed webhook, or the gateway's own payment record); this module
// checks that the payment belongs to THIS donation (order, amount, INR) against the server-side donation record, and then
// completes it through the existing authoritative completeDonation(), whose transaction is the duplicate guard.
//
// It never refunds, never moves a refunded donation, and never trusts a client amount.

import crypto from 'crypto'
import { getDonation } from '@/lib/firebase/firestore/donations'
import { getCampaignBySlug } from '@/lib/firebase/firestore/campaigns'
import { isContentTakenDown } from '@/lib/admin/moderation'
import { completeDonation, DonationOrderMismatchError, DonationNotCompletableError, COMPLETABLE_DONATION_STATUSES } from '@/lib/donations/donationService'
import { RazorpayDonationGateway } from '@/lib/razorpay/donationGateway'
import { flagSuspiciousPayment } from '@/lib/payments/flagSuspicious'
import { resolvePaymentProvider } from '@/lib/payments/providers'
import type { NormalizedPayment } from '@/lib/payments/providers/types'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { adminDb } from '@/lib/firebase/admin'
import { Timestamp } from 'firebase-admin/firestore'
import { RAZORPAY_KEY_SECRET } from '@/lib/env'
import type { DonationDocument } from '@/lib/donations/types'

export type CaptureSource = 'webhook' | 'verify' | 'sweep'

/** The captured payment, as the caller's trusted source reports it (signed webhook entity or gateway record). */
export interface CapturedPayment {
  id: string
  orderId: string | null
  amountPaise: number | null
  currency: string | null
}

export type CapturedDonationOutcome =
  | { kind: 'completed'; receiptId: string; receiptNumber: string }
  | { kind: 'already_completed'; receiptId: string; receiptNumber: string }
  | { kind: 'refused'; reason: 'donation_not_found' | 'amount_or_order_mismatch' | 'campaign_taken_down' | `not_completable:${string}` }

// The deterministic checkout HMAC Razorpay would have handed the browser, so completeDonation()'s signature check passes
// on a path that never had a browser signature. Safe ONLY after the capture was proven by the caller.
function checkoutSignature(orderId: string, paymentId: string): string {
  return crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex')
}

/**
 * Complete `donationId` from a captured payment. `flag` controls review records (suspiciousPayments): the webhook and
 * browser paths flag a contradiction once per delivery; the sweep never does (it would re-flag every run).
 * Throws only on a transient failure (the caller retries); every business refusal is a returned outcome.
 */
export async function completeCapturedDonation(args: {
  donationId: string
  payment: CapturedPayment
  source: CaptureSource
  flag: boolean
}): Promise<CapturedDonationOutcome> {
  const { donationId, payment, source, flag } = args
  const donation = await getDonation(donationId)
  if (!donation) return { kind: 'refused', reason: 'donation_not_found' }

  if (donation.status === 'successful') {
    // a DIFFERENT captured payment on an already-completed donation is money taken twice: never completed again,
    // never refunded automatically — recorded for review
    if (flag && donation.razorpayPaymentId && donation.razorpayPaymentId !== payment.id) {
      await flagSuspiciousPayment({
        source: 'donation', reason: 'duplicate_capture_after_completion',
        paymentId: payment.id, orderId: payment.orderId ?? undefined, entityId: donationId,
        expectedAmountPaise: donation.amountPaise, actualAmountPaise: payment.amountPaise ?? undefined,
      })
    }
    return { kind: 'already_completed', receiptId: donation.receiptId ?? '', receiptNumber: donation.receiptNumber ?? '' }
  }

  if (!COMPLETABLE_DONATION_STATUSES.has(donation.status)) {
    if (flag && donation.status === 'refunded' && donation.razorpayPaymentId !== payment.id) {
      await flagSuspiciousPayment({
        source: 'donation', reason: 'capture_on_refunded_donation',
        paymentId: payment.id, orderId: payment.orderId ?? undefined, entityId: donationId,
        expectedAmountPaise: donation.amountPaise, actualAmountPaise: payment.amountPaise ?? undefined,
      })
    }
    return { kind: 'refused', reason: `not_completable:${donation.status}` }
  }

  // order, amount and currency against the SERVER-side donation record (never the client)
  if (
    payment.currency !== 'INR' ||
    payment.amountPaise !== donation.amountPaise ||
    !donation.razorpayOrderId || payment.orderId !== donation.razorpayOrderId
  ) {
    if (flag) {
      await flagSuspiciousPayment({
        source: 'donation', reason: 'amount_or_order_mismatch',
        paymentId: payment.id, orderId: payment.orderId ?? undefined, entityId: donationId,
        expectedAmountPaise: donation.amountPaise, actualAmountPaise: payment.amountPaise ?? undefined,
        expectedCurrency: 'INR', actualCurrency: payment.currency ?? undefined,
        expectedOrderId: donation.razorpayOrderId, actualOrderId: payment.orderId ?? undefined,
      })
    }
    return { kind: 'refused', reason: 'amount_or_order_mismatch' }
  }

  const campaign = await getCampaignBySlug(donation.campaignSlug)
  // Admin moderation — never complete (credit / receipt) a donation to a taken-down campaign.
  if (campaign && isContentTakenDown(campaign.moderationStatus)) {
    if (flag) {
      await flagSuspiciousPayment({
        source: 'donation', reason: 'campaign_taken_down',
        paymentId: payment.id, orderId: payment.orderId ?? undefined, entityId: donationId,
        actualAmountPaise: payment.amountPaise ?? undefined, actualCurrency: payment.currency ?? undefined,
      })
    }
    return { kind: 'refused', reason: 'campaign_taken_down' }
  }

  try {
    const r = await completeDonation(
      { donationId, razorpayOrderId: donation.razorpayOrderId, razorpayPaymentId: payment.id, razorpaySignature: checkoutSignature(donation.razorpayOrderId, payment.id) },
      new RazorpayDonationGateway(),
      {
        campaignSlug:  donation.campaignSlug,
        campaignTitle: campaign?.campaignDetails.basics.title ?? donation.campaignTitle,
        organizerUid:  donation.organizerUid,
        donorName:     donation.donorName,
        donorEmail:    donation.donorEmail,
        amountPaise:   donation.amountPaise,      // authoritative — from Firestore
        amountRupees:  donation.amountRupees,
        isAnonymous:   donation.isAnonymous,
        is80G:         campaign?.campaignDetails.taxConfig.enabled ?? false,
      },
    )
    console.log(`[donation-capture:${source}] completed donation ${donationId} (payment ${payment.id}, was ${donation.status})`)
    return { kind: 'completed', receiptId: r.receiptId, receiptNumber: r.receiptNumber }
  } catch (err) {
    // the state changed between the read above and the transaction (e.g. refunded meanwhile): a decision, not a retry
    if (err instanceof DonationOrderMismatchError) return { kind: 'refused', reason: 'amount_or_order_mismatch' }
    if (err instanceof DonationNotCompletableError) return { kind: 'refused', reason: `not_completable:${err.status}` }
    throw err
  }
}

// ─── Bounded gateway lookups ──────────────────────────────────────────────────

/** Bound on one gateway call: past it the lookup is UNAVAILABLE (never "not paid"). */
export const DONATION_GATEWAY_TIMEOUT_MS = 8_000

async function bounded<T>(p: Promise<T>, ms = DONATION_GATEWAY_TIMEOUT_MS): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), ms) })
    const v = await Promise.race([p, timeout])
    return v === 'timeout' ? { ok: false } : { ok: true, value: v as T }
  } catch {
    return { ok: false }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The gateway's record of one payment (through the existing provider adapter), bounded in time. */
export function fetchDonationPayment(paymentId: string) {
  return bounded<NormalizedPayment | null>(resolvePaymentProvider('razorpay').fetchPayment(paymentId))
}

// ─── Capture recovery sweep (P1-07) ───────────────────────────────────────────
//
// The webhook now answers non-2xx on a transient capture failure (Razorpay redelivers), and the browser verify recovers
// a failed attempt — but neither is guaranteed: retries can run out during an outage, and the donor may close the tab.
// This sweep is the backstop, mirroring the registration capture sweep: a RECENT donation still `pending` / `failed`
// whose Razorpay ORDER (the gateway is the authority, never Firestore alone) carries a CAPTURED payment for the exact
// amount in INR is completed through completeCapturedDonation → completeDonation (transactional; at most one completion,
// one receipt, one credit, whoever wins — webhook, browser or another sweep run).
//
// Bounded: one single-field range read on `createdAt` (auto-indexed, no composite index), newest first, `limit`
// documents; at most `maxLookups` gateway calls per run, each time-bounded. Writes nothing unless it completes a
// donation. Never refunds, never fails a donation, never flags (a repeated run must not multiply review records).

export const CAPTURE_SWEEP_LOOKBACK_MS = 48 * 60 * 60 * 1000
export const CAPTURE_SWEEP_GRACE_MS    = 10 * 60 * 1000

export interface CapturedDonationSweepResult {
  scanned: number
  candidates: number
  checked: number
  completed: number
  noCapture: number
  refused: number
  unavailable: number
  errors: number
}

/** PURE — the captured payment on `orderId` that may complete a donation of `amountPaise`, earliest capture first. */
export function pickCapturedPaymentForDonation(payments: NormalizedPayment[], orderId: string, amountPaise: number): NormalizedPayment | null {
  const ok = payments.filter(p => p.status === 'captured' && p.captured !== false && p.providerOrderId === orderId && p.currency === 'INR' && p.amountPaise === amountPaise)
  ok.sort((a, b) => (a.capturedAtMs ?? Number.MAX_SAFE_INTEGER) - (b.capturedAtMs ?? Number.MAX_SAFE_INTEGER) || a.providerPaymentId.localeCompare(b.providerPaymentId))
  return ok[0] ?? null
}

/** Wall-clock budget for the gateway lookups of one run — well inside the cron route's 60 s maxDuration. */
export const CAPTURE_SWEEP_BUDGET_MS = 25_000

export async function recoverCapturedDonations(opts: { limit?: number; maxLookups?: number; nowMs?: number; budgetMs?: number } = {}): Promise<CapturedDonationSweepResult> {
  const limit = opts.limit ?? 200, maxLookups = opts.maxLookups ?? 25, now = opts.nowMs ?? Date.now()
  const deadline = Date.now() + (opts.budgetMs ?? CAPTURE_SWEEP_BUDGET_MS)
  const out: CapturedDonationSweepResult = { scanned: 0, candidates: 0, checked: 0, completed: 0, noCapture: 0, refused: 0, unavailable: 0, errors: 0 }
  const snap = await adminDb.collection('donations')
    .where('createdAt', '>=', Timestamp.fromMillis(now - CAPTURE_SWEEP_LOOKBACK_MS))
    .where('createdAt', '<=', Timestamp.fromMillis(now - CAPTURE_SWEEP_GRACE_MS))
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get()
  out.scanned = snap.size
  const candidates = snap.docs
    .map(d => ({ id: d.id, data: d.data() as DonationDocument }))
    .filter(({ data }) => COMPLETABLE_DONATION_STATUSES.has(data.status) && typeof data.razorpayOrderId === 'string' && data.razorpayOrderId.length > 0 && (data.amountPaise ?? 0) > 0)
  out.candidates = candidates.length
  const provider = resolvePaymentProvider('razorpay')
  for (const { id: donationId, data } of candidates.slice(0, maxLookups)) {
    if (Date.now() >= deadline) break          // the rest are picked up by the next run (they stay in the window)
    out.checked++
    const orderId = data.razorpayOrderId as string
    const lookup = await bounded(provider.fetchOrderPayments(orderId))
    if (!lookup.ok) { out.unavailable++; continue }
    const captured = pickCapturedPaymentForDonation(lookup.value, orderId, data.amountPaise)
    if (!captured) { out.noCapture++; continue }
    try {
      const r = await completeCapturedDonation({
        donationId, source: 'sweep', flag: false,
        payment: { id: captured.providerPaymentId, orderId: captured.providerOrderId, amountPaise: captured.amountPaise, currency: captured.currency },
      })
      if (r.kind === 'completed' || r.kind === 'already_completed') {
        out.completed++
        if (r.kind === 'completed') {
          captureFinancialError('donation_capture_recovered', { scope: 'donationCaptureSweep.recovered', detail: 'captured donation was not completed — completed by the sweep', donationId, paymentId: captured.providerPaymentId, previousStatus: data.status })
        }
      } else out.refused++
    } catch (err) {
      out.errors++
      captureFinancialError(err, { scope: 'donationCaptureSweep.failed', donationId, paymentId: captured.providerPaymentId })
    }
  }
  console.log('[donation-capture:sweep]', JSON.stringify(out))
  return out
}
