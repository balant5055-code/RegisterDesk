// POST /api/donations/verify
//
// Security model (PL-A4B — the donation equivalent of PL-A2 · P1-01):
//   1. Rate-limited by IP — 10 requests per 5 min.
//   2. The checkout signature (HMAC-SHA256 of order|payment with the key secret) is verified FIRST — before the donation
//      is even read. An invalid signature is answered 400 and changes NOTHING: no donation, payment record or event is
//      written (it used to mark the donation 'failed' — anyone who knew a donation id could fail a legitimate donation).
//   3. The donation is loaded from Firestore — amount and order are never taken from the browser. The presented order
//      must be the one Razorpay created for THIS donation.
//   4. The signature alone never completes a donation. The payment is fetched from Razorpay server-side (bounded) and must
//      be THIS payment, on THIS order, for the donation's exact amount in INR, and CAPTURED (lib/payments/verifiedCapture —
//      the same judgement the registration path uses). Authorized-only / not visible yet / gateway unreachable → 503
//      (retryable, nothing written; the payment.captured webhook or the capture sweep completes it once captured).
//   5. Completion goes through the shared completeCapturedDonation → completeDonation (one transaction: at most one
//      completion, receipt, payment record, ledger row and organizer credit, whichever path wins).
//   6. Status: 'successful' is idempotent (for the donation's own order); 'pending' and 'failed' (an earlier failed attempt
//      on the same order) may complete; 'refunded' / 'initiated' never.

import { NextRequest, NextResponse }    from 'next/server'
import { captureFinancialError }         from '@/lib/monitoring/sentry'
import { getClientIp }                  from '@/lib/rateLimit'
import { checkDistributedRateLimit }    from '@/lib/rateLimit/redis'
import { getDonation }                   from '@/lib/firebase/firestore/donations'
import { getCampaignBySlug }             from '@/lib/firebase/firestore/campaigns'
import { isContentTakenDown }            from '@/lib/admin/moderation'
import { COMPLETABLE_DONATION_STATUSES } from '@/lib/donations/donationService'
import { RazorpayDonationGateway }      from '@/lib/razorpay/donationGateway'
import { signReceiptToken }             from '@/lib/donations/receiptToken'
import { flagSuspiciousPayment }        from '@/lib/payments/flagSuspicious'
// PL-A4 / PL-A4B — the capture is proven at the gateway (bounded lookup + the pure PL-A2 judgement), then completed
// through the one shared, transactional completion path
import { fetchDonationPayment, completeCapturedDonation } from '@/lib/donations/capturedDonation'
import { judgeVerifiedCapture }          from '@/lib/payments/verifiedCapture'

// ─── Request / response shapes ────────────────────────────────────────────────

interface VerifyDonationBody {
  razorpay_payment_id: string
  razorpay_order_id:   string
  razorpay_signature:  string
  donationId:          string
}

interface VerifyDonationResponse {
  success:       true
  donationId:    string
  receiptId:     string
  receiptNumber: string
  receiptToken:  string    // HMAC token — embed in download/view URLs
  amountPaise:   number
}

const NOT_VERIFIABLE = { error: 'Donation is not in a verifiable state.' }
const MISMATCH = { error: 'Payment does not match this donation.', reason: 'PAYMENT_MISMATCH' }
const ok = (donationId: string, receiptId: string, receiptNumber: string, amountPaise: number) => NextResponse.json({
  success: true, donationId, receiptId, receiptNumber, receiptToken: receiptId ? signReceiptToken(receiptId) : '', amountPaise,
} satisfies VerifyDonationResponse)

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  // Fail-CLOSED: payment verification must not open during a Redis outage.
  const ip = getClientIp(req)
  const rl = await checkDistributedRateLimit({ key: `donation-verify:${ip}`, limit: 10, windowSeconds: 5 * 60 })
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  let body: VerifyDonationBody
  try {
    body = await req.json() as VerifyDonationBody
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const {
    razorpay_payment_id,
    razorpay_order_id,
    razorpay_signature,
    donationId,
  } = body

  if (
    !razorpay_payment_id || typeof razorpay_payment_id !== 'string' ||
    !razorpay_order_id   || typeof razorpay_order_id   !== 'string' ||
    !razorpay_signature  || typeof razorpay_signature  !== 'string' ||
    !donationId          || typeof donationId          !== 'string'
  ) {
    return NextResponse.json({ error: 'Missing required fields.' }, { status: 400 })
  }

  // ── 1. The checkout signature, BEFORE anything is read or written ──────────
  // An unauthenticated request with a forged signature never reaches the donation: nothing is failed, completed or
  // otherwise changed, and no gateway call is made.
  const signatureValid = new RazorpayDonationGateway().verifySignature({ orderId: razorpay_order_id, paymentId: razorpay_payment_id, signature: razorpay_signature })
  if (!signatureValid) {
    return NextResponse.json({ error: 'Payment verification failed.', reason: 'INVALID_SIGNATURE' }, { status: 400 })
  }

  // ── 2. The authoritative donation ──────────────────────────────────────────
  const donation = await getDonation(donationId)
  if (!donation) {
    return NextResponse.json({ error: 'Donation not found.' }, { status: 404 })
  }

  // ── 3. Order binding — the presented order must be the one Razorpay created for THIS donation ──
  // A genuine signature for ANOTHER donation's order|payment must never complete (or read) this one.
  if (!donation.razorpayOrderId || donation.razorpayOrderId !== razorpay_order_id) {
    if (COMPLETABLE_DONATION_STATUSES.has(donation.status)) {
      await flagSuspiciousPayment({
        source:          'donation',
        reason:          'order_mismatch_browser_verify',
        paymentId:       razorpay_payment_id,
        orderId:         razorpay_order_id,
        entityId:        donationId,
        expectedOrderId: donation.razorpayOrderId,
        actualOrderId:   razorpay_order_id,
        expectedAmountPaise: donation.amountPaise,
      })
    }
    return NextResponse.json({ error: MISMATCH.error }, { status: 400 })
  }

  // Idempotent success path — Razorpay may call the handler more than once
  if (donation.status === 'successful') {
    return ok(donationId, donation.receiptId ?? '', donation.receiptNumber ?? '', donation.amountPaise)
  }

  // 'refunded' / 'initiated' are never completed from the browser
  if (!COMPLETABLE_DONATION_STATUSES.has(donation.status)) {
    return NextResponse.json(NOT_VERIFIABLE, { status: 409 })
  }

  // Admin moderation — never complete a donation to a taken-down campaign.
  const campaign = await getCampaignBySlug(donation.campaignSlug)
  if (campaign && isContentTakenDown(campaign.moderationStatus)) {
    return NextResponse.json(
      { error: 'This campaign is no longer available.', reason: 'CAMPAIGN_UNAVAILABLE' },
      { status: 403 },
    )
  }

  // ── 4. The gateway's OWN record of the payment ─────────────────────────────
  const lookup = await fetchDonationPayment(razorpay_payment_id)
  const verdict = lookup.ok
    ? judgeVerifiedCapture({ payment: lookup.value, orderId: donation.razorpayOrderId, paymentId: razorpay_payment_id, intentAmountPaise: donation.amountPaise })
    : { kind: 'pending' as const, reason: 'not_found' as const }

  if (verdict.kind === 'pending') {
    // authorized only / not visible yet / gateway unreachable: NOTHING is written
    return NextResponse.json(
      { error: 'Payment could not be verified yet. Please wait a moment — do not pay again.', reason: 'PAYMENT_NOT_CAPTURED' },
      { status: 503 },
    )
  }
  if (verdict.kind !== 'settle') {
    // contradicts the claim, failed, or refunded at the gateway: never completed, never mutated here
    captureFinancialError('donation_verify_capture_refused', {
      scope: 'donations.verify_capture_refused', donationId, paymentId: razorpay_payment_id,
      verdict: verdict.kind === 'refused' ? verdict.reason : verdict.kind,
    })
    if (verdict.kind === 'refused' && verdict.reason === 'payment_failed') {
      return NextResponse.json({ error: 'Razorpay reports that this payment did not complete.', reason: 'PAYMENT_FAILED' }, { status: 409 })
    }
    return NextResponse.json(MISMATCH, { status: 409 })
  }

  // ── 5. Complete through the shared, transactional completion ───────────────
  // The payment identity, order, amount and currency are the GATEWAY's (just judged), never the browser's.
  try {
    const p = lookup.ok ? lookup.value! : null
    const r = await completeCapturedDonation({
      donationId, source: 'verify', flag: true,
      payment: { id: razorpay_payment_id, orderId: p?.providerOrderId ?? null, amountPaise: p?.amountPaise ?? null, currency: p?.currency ?? null },
    })
    if (r.kind === 'completed' || r.kind === 'already_completed') return ok(donationId, r.receiptId, r.receiptNumber, donation.amountPaise)
    if (r.reason === 'campaign_taken_down') {
      return NextResponse.json({ error: 'This campaign is no longer available.', reason: 'CAMPAIGN_UNAVAILABLE' }, { status: 403 })
    }
    if (r.reason === 'amount_or_order_mismatch') return NextResponse.json({ error: MISMATCH.error }, { status: 400 })
    return NextResponse.json(NOT_VERIFIABLE, { status: 409 })       // moved to refunded / not completable meanwhile
  } catch (err) {
    captureFinancialError(err, { scope: 'donations.verify_failed' })
    // Transient (nothing committed): retryable. Public endpoint — the internal message is not leaked.
    return NextResponse.json({ error: 'Payment could not be verified right now. Please wait a moment — do not pay again.' }, { status: 503 })
  }
}
