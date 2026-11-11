// F-02 · Refund-aware organizer credit for a registration — PURE, no I/O.
//
// The ledger credit for a paid registration (`platformTransactions/ptx_{registrationId}` + the organizer
// revenue wallet) is normally written right after settlement. When that write fails it is replayed later
// (retryPendingRegistrationFinancials, recoverUncreditedRegistrations). A refund accounted in between finds
// NO ledger row, so nothing is reversed — and the replay used to credit the organizer for money already
// returned to the attendee (Stage 2 · F-02).
//
// recordPlatformTransactionAndCredit reads the evidence INSIDE its transaction (the registration, the
// payment intent and the registration's refund records) and asks this function what to do. Every refund
// path writes the registration and/or the intent, so a refund and a credit serialize.
//
//   credit — no refund evidence at all (a refund recorded FAILED is not evidence): credit as before.
//   skip   — a FULL refund of THIS payment is conclusively established BY AMOUNTS (below).
//   hold   — any other refund evidence (in flight, partial, excessive, contradictory, missing, unverified,
//            another payment, manual): credit, but HELD with the existing refund-review hold — the state the
//            existing partial-refund path leaves an existing row in. The money stays in the pending bucket,
//            the release job never takes it, and a Super Admin resolves it in the refund-hold review.
//
// Amounts are integer PAISE everywhere. The original charge is `paymentIntents.amount`. Each gateway refund is
// counted ONCE by its refund id, whichever sources mention it; two sources disagreeing on one refund's amount
// is a contradiction (hold). Sources of PER-REFUND amounts:
//   registrationRefunds records (amountPaise, for THIS gatewayPaymentId — any other / missing payment id holds),
//   and intent.gatewayRefundsPaise (the webhook's per-refund accounting).
// CUMULATIVE figures — never added as a refund, only checked against the charge:
//   registration.refundAmount (the webhook and the route both write the cumulative refunded amount there), and
//   intent.refundAmount when refundStatus is 'processed' (the route writes its single full refund; the webhook
//   writes the cumulative amount — route.ts updatePaymentIntentRefund(…, cumulativeRefund)).
//
// A full refund is conclusive only when ALL hold:
//   the registration is 'refunded'; registration.refundAmount === charge; Σ distinct refunds === charge;
//   registration.refundId and intent.gatewayRefundFullBy (when set) are among those refunds; intent.refundId,
//   whenever set and WHATEVER its refundStatus, is among those refunds (a refundStatus without a refundId holds);
//   intent.refundAmount, when recorded as processed, === charge; every amount is a positive integer; every refund
//   record belongs to this payment; the ledger row names its payment AND the intent names the same payment (a
//   missing id on either side holds); the record read is complete; and no manual refund exists (on the
//   registration or the intent).

export type RegistrationCreditAction =
  | { action: 'credit' }
  | { action: 'skip'; reason: 'registration_refunded' }
  | { action: 'hold'; reason: RegistrationCreditHoldReason; refundIds: string[] }

export type RegistrationCreditHoldReason =
  | 'manual_refund_present'
  | 'refund_amount_conflict'
  | 'refund_payment_unverified'
  | 'refund_in_progress'
  | 'refund_charge_unknown'
  | 'refund_exceeds_charge'
  | 'refund_partial_or_unproven'
  | 'refund_state_contradictory'
  | 'partial_refund'
  | 'refund_recorded'
  | 'refund_evidence'

export interface RegistrationCreditEvidence {
  /** The ledger row's gateway payment id (the payment this credit is for). */
  paymentId: string | null
  registration: {
    exists: boolean
    paymentStatus?: unknown
    refundId?: unknown
    refundAmount?: unknown
    refundMethod?: unknown
    manualRefunds?: unknown
  } | null
  intent: {
    exists: boolean
    amount?: unknown
    paymentId?: unknown
    gatewayRefundsPaise?: unknown
    gatewayRefundFullBy?: unknown
    manualRefundsPaise?: unknown
    refundId?: unknown
    refundStatus?: unknown
    refundAmount?: unknown
  } | null
  /** registrationRefunds records for this registration (any status). */
  refundRecords: Array<{ id: string; status?: unknown; amountPaise?: unknown; gatewayPaymentId?: unknown }>
  /** false when the record query hit its cap — the set is not known to be complete. */
  refundRecordsComplete: boolean
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null)
const entries = (v: unknown): Array<[string, unknown]> =>
  (v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v as Record<string, unknown>) : [])

export function decideRegistrationCredit(e: RegistrationCreditEvidence): RegistrationCreditAction {
  const reg = e.registration?.exists ? e.registration : null
  const intent = e.intent?.exists ? e.intent : null
  const regStatus = reg?.paymentStatus
  const paymentId = str(e.paymentId)
  const charged = posInt(intent?.amount)

  // ── one amount per refund id, across every source ──
  const amounts = new Map<string, number>()
  const allIds = new Set<string>()
  let conflict = false, unverifiedAmount = false, otherPayment = false
  const count = (id: string, amount: unknown) => {
    allIds.add(id)
    const a = posInt(amount)
    if (a === null) { unverifiedAmount = true; return }
    const prior = amounts.get(id)
    if (prior !== undefined && prior !== a) conflict = true
    else amounts.set(id, a)
  }

  const failedIds = new Set(e.refundRecords.filter(r => r.status === 'failed').map(r => r.id))
  const liveRecords = e.refundRecords.filter(r => r.status !== 'failed')
  for (const r of liveRecords) {
    allIds.add(r.id)
    const pid = str(r.gatewayPaymentId)
    if (!paymentId || !pid || pid !== paymentId) { otherPayment = true; continue }   // never silently excluded: holds
    count(r.id, r.amountPaise)
  }
  for (const [id, amount] of entries(intent?.gatewayRefundsPaise)) {
    if (failedIds.has(id)) { conflict = true; allIds.add(id); continue }   // counted AND recorded failed
    count(id, amount)
  }
  const intentRefundId = str(intent?.refundId)
  const intentRefundStatus = str(intent?.refundStatus)
  const intentProcessed = !!intentRefundId && intentRefundStatus === 'processed'
  if (intentRefundId && intentRefundStatus !== 'failed') allIds.add(intentRefundId)
  // Payment identity: the ledger row must name its payment, and an existing intent must name the SAME
  // payment — a missing id on either side is unverified, never assumed to match (it can only ever hold).
  const intentPaymentId = str(intent?.paymentId)
  if (!paymentId || (intent && (!intentPaymentId || intentPaymentId !== paymentId))) otherPayment = true

  const fullBy = str(intent?.gatewayRefundFullBy)
  const regRefundId = str(reg?.refundId)
  if (fullBy) allIds.add(fullBy)
  if (regRefundId) allIds.add(regRefundId)

  const manual = entries(intent?.manualRefundsPaise).length > 0
    || (!!reg?.manualRefunds && typeof reg.manualRefunds === 'object')
    || reg?.refundMethod === 'manual'

  const refunded = [...amounts.values()].reduce((s, a) => s + a, 0)
  const anyEvidence = regStatus === 'refunded' || regStatus === 'refund_pending' || liveRecords.length > 0
    || allIds.size > 0 || manual || !e.refundRecordsComplete
    || (!!intentRefundStatus && intentRefundStatus !== 'failed')
  if (!anyEvidence) return { action: 'credit' }

  const refundIds = [...allIds].sort()
  const hold = (reason: RegistrationCreditHoldReason): RegistrationCreditAction => ({ action: 'hold', reason, refundIds })

  if (manual) return hold('manual_refund_present')
  if (conflict) return hold('refund_amount_conflict')
  if (otherPayment || !e.refundRecordsComplete) return hold('refund_payment_unverified')
  if (regStatus === 'refund_pending') return hold('refund_in_progress')
  if (charged === null) return hold('refund_charge_unknown')
  if (refunded > charged) return hold('refund_exceeds_charge')

  if (regStatus === 'refunded') {
    const conclusive = !unverifiedAmount
      && refunded === charged
      && posInt(reg?.refundAmount) === charged
      && !!regRefundId && amounts.has(regRefundId)
      && (!fullBy || amounts.has(fullBy))
      // intent.refundId, whenever set and whatever its status, must be one of the counted refunds of this payment
      && (!intentRefundId || amounts.has(intentRefundId))
      && (!intentRefundStatus || !!intentRefundId)
      && (!intentProcessed || posInt(intent?.refundAmount) === charged)
    return conclusive ? { action: 'skip', reason: 'registration_refunded' } : hold('refund_partial_or_unproven')
  }
  // The registration is NOT refunded, yet there is refund evidence.
  if (refunded >= charged || fullBy) return hold('refund_state_contradictory')
  if (refunded > 0) return hold('partial_refund')
  if (liveRecords.length > 0) return hold('refund_recorded')
  return hold('refund_evidence')
}
