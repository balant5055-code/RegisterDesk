// F-09 · Razorpay payment disputes (chargebacks) of REGISTRATION payments. Server-only.
//
// One durable record per gateway dispute: paymentDisputes/{disputeId}. Every webhook delivery is applied in ONE
// transaction that reads the record, the payment intent, the settlement row ptx_{registrationId} and the organizer's
// wallet, so duplicate and concurrent deliveries serialize on the record (and on the row / wallet they protect).
//
//   created / under_review / action_required → OPEN: validated against RegisterDesk's own payment records, then
//       • settlement NOT yet released → HELD: ptx.disputeHolds.{disputeId} (the release job refuses a row with any
//         dispute hold; releaseStatus and every other hold are left exactly as they are);
//       • settlement already RELEASED → RESERVED: the disputed share counts against payouts (payoutExposure.ts) —
//         the wallet is written in the same transaction so a concurrent payout serializes against it.
//     Not a confirmed loss: no debit, no clawback.
//   lost → the settlement is reversed through the EXISTING reversal (reversePlatformTransactionAndDebit(…, 'disputed'):
//     debit the bucket holding the net, the shortfall a 'dispute' clawback). Idempotent: the record says when the loss
//     is applied; a crash between the two steps is resumed by the redelivery.
//   won → only THIS dispute's hold / reservation is removed. approvalHold, integrityHold, releaseHold, cancellationHold,
//     manualRefundHold and other disputes' holds are never touched, and releaseStatus is never changed — so the row
//     becomes releasable again only when nothing else holds it.
//   closed (no outcome stated), invalid identity, a partial loss, a loss on an already reversed / manually refunded row,
//   contradictory outcomes → REVIEW: recorded with the reason, protection KEPT, never auto-resolved.
// Out of order: an outcome that arrives before `created` is applied to a new record; a `created` after an outcome only
// adds its evidence. Nothing here initiates a refund, a transfer or any gateway call.
//
// P2.3 · WS4-D2 — every webhook DELIVERY is evidence: paymentDisputes/{id}/deliveries/{deliveryKey} (key = SHA-256 of the
// exact raw body, lib/disputes/disputeDelivery.ts), created with create() in the SAME transaction — append-only, so a
// failed transaction leaves none and an existing one is never overwritten. An EXACT replay (the key already recorded)
// is recognised before any review / lifecycle logic and changes nothing (no protection, no review re-opened, no metadata)
// — except that a LOSS its first delivery left pending is resumed exactly as a redelivery always resumed it. A LOST whose
// amounts differ from the recorded LOST goes to review (lost_amount_changed / _ambiguous) and never (re)applies a loss.
// lastOutcomeEvent = the event behind the last outcome / lifecycle transition; lastDeliveredEvent = the latest new delivery.
// Timestamps are evidence only.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { reversePlatformTransactionAndDebit, type ReverseAndDebitOptions } from '@/lib/firebase/firestore/platformTransactions'
import { partialReversedNet, disputePartialLostGross } from '@/lib/finance/ledgerReversal'
import { rowHasPartialLoss, partialLossDisputeIds } from '@/lib/disputes/disputePartialLossRules'
// P2.3 · WS4-G — a verified partial LOST reserves its gross on the payment intent (refund protection only; never a debit)
import { classifyLostChargeback, nextChargebackEntry } from '@/lib/disputes/disputeChargebackReservation'
import { refundBalance, disputeChargebackGross, DISPUTE_CHARGEBACKS_FIELD } from '@/lib/refunds/refundOperations'
import { touchExposureOnWallet } from '@/lib/settlements/payoutExposure'
import { PAYMENT_DISPUTES, disputeExposurePaise, type DisputeStatus, type ParsedDisputeEvent } from '@/lib/disputes/disputePolicy'
import { reconstructLossSummary } from '@/lib/disputes/disputeLossSummary'
import { fullLossBlockers } from '@/lib/disputes/disputeLossEligibility'
import {
  parseProviderTimestamp, gatewayPaise, compareLostAmounts, deliveryEffect, replayLookupKeys, LOST_AMOUNT_REASON, type DeliveryKey, type DeliveryEffect,
  decideDeliveryIdentity, conflictKeyFor, BODY_FINGERPRINTS, DELIVERY_CONFLICTS, DELIVERY_IDENTITY_CONFLICT_REASON, type DeliveryRecordView,
} from '@/lib/disputes/disputeDelivery'

export const disputeRef = (disputeId: string) => adminDb.collection(PAYMENT_DISPUTES).doc(disputeId)

const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const sumMap = (m: unknown): number => Object.values((m ?? {}) as Record<string, unknown>).reduce<number>((t, v) => t + int(v), 0)

export type DisputeOutcome = {
  disputeId: string
  status: DisputeStatus
  change: 'created' | 'updated' | 'duplicate' | 'protected' | 'released' | 'loss_applied' | 'review'
  reviewReasons: string[]
  /** P2.3 · WS4-D2 — an exact replay of a recorded delivery (nothing re-applied) */
  replayed?: boolean
  /** P2.3 · WS4-D2 — the effect recorded on the delivery (absent for a replay or a caller without a delivery) */
  effect?: DeliveryEffect
  /** P2.3 · WS4-D2.3 — the provider event id was already recorded with a DIFFERENT body (not processed; recorded for review) */
  identityConflict?: boolean
}

/** P2.3 · WS4-D2 — the delivery a dispute event came in (the webhook passes it; its key comes from the exact raw body). */
export interface DisputeDelivery { key: DeliveryKey; providerCreatedAt: unknown }

export const DELIVERIES = 'deliveries'

/** Resolve the payment intent of the disputed payment: the payment entity's order id, else a bounded lookup by payment id. */
async function resolveIntentId(ev: ParsedDisputeEvent): Promise<{ orderId: string | null; ambiguous: boolean }> {
  if (ev.payment?.orderId) return { orderId: ev.payment.orderId, ambiguous: false }
  if (!ev.paymentId) return { orderId: null, ambiguous: false }
  const snap = await adminDb.collection('paymentIntents').where('paymentId', '==', ev.paymentId).limit(2).get()
  if (snap.size > 1) return { orderId: null, ambiguous: true }
  return { orderId: snap.docs[0]?.id ?? null, ambiguous: false }
}

interface Txn { outcome: DisputeOutcome; reverse: string | null; alert: string[] }

/** Apply one dispute webhook delivery. Throws only on a transient failure (the webhook answers non-2xx ⇒ redelivery). */
export async function handleDisputeEvent(ev: ParsedDisputeEvent, delivery?: DisputeDelivery): Promise<DisputeOutcome> {
  const { orderId, ambiguous } = await resolveIntentId(ev)
  const ref = disputeRef(ev.disputeId)
  const deliveryRef = delivery ? ref.collection(DELIVERIES).doc(delivery.key.key) : null
  // P2.3 · WS4-D2.1 — a provider-keyed delivery is ALSO a replay of a record at its legacy body-hash key (written before D2.1,
  // or by a header-less delivery of the same bytes): both are read in the transaction, before any logic
  const legacyRefs = delivery ? replayLookupKeys(delivery.key).filter(k => k !== delivery.key.key).map(k => ref.collection(DELIVERIES).doc(k)) : []
  const providerAt = delivery ? parseProviderTimestamp(delivery.providerCreatedAt, Date.now()) : null
  // P2.3 · WS4-D2.3 — the BODY FINGERPRINT (independent of the header) and, for a provider-keyed delivery, its conflict record
  const fpRef = delivery ? ref.collection(BODY_FINGERPRINTS).doc(delivery.key.bodySha256) : null
  const conflictRef = delivery?.key.providerEventId ? ref.collection(DELIVERY_CONFLICTS).doc(conflictKeyFor(delivery.key.providerEventId, delivery.key.bodySha256)) : null
  const intentRef = orderId ? adminDb.collection('paymentIntents').doc(orderId) : null

  const run = await adminDb.runTransaction<Txn>(async tx => {
    const [recSnap, intentSnap, deliverySnap, fpSnap, conflictSnap, ...legacySnaps] = await Promise.all([tx.get(ref), intentRef ? tx.get(intentRef) : Promise.resolve(null), deliveryRef ? tx.get(deliveryRef) : Promise.resolve(null),
      fpRef ? tx.get(fpRef) : Promise.resolve(null), conflictRef ? tx.get(conflictRef) : Promise.resolve(null), ...legacyRefs.map(r => tx.get(r))])
    const rec = recSnap.exists ? recSnap.data() as Record<string, unknown> : null
    const intent = intentSnap?.exists ? intentSnap.data() as Record<string, unknown> : null
    const registrationId = str(intent?.registrationId)
    const ptxRef = registrationId ? adminDb.collection('platformTransactions').doc(`ptx_${registrationId}`) : null
    const ptxSnap = ptxRef ? await tx.get(ptxRef) : null
    const ptx = ptxSnap?.exists ? ptxSnap.data() as Record<string, unknown> : null
    const organizerUid = str(ptx?.organizerUid) ?? str(intent?.organizerUid)
    const walletRef = organizerUid ? adminDb.collection('organizerRevenueWallets').doc(organizerUid) : null
    const walletSnap = walletRef ? await tx.get(walletRef) : null

    // ── P2.3 · WS4-D2 / D2.1 / D2.3 — delivery IDENTITY, decided before any review / lifecycle logic (every read before any
    // write). A historical (D2.1) provider-keyed record carries bodySha256 but has no fingerprint: ONE bounded, dispute-scoped
    // lookup finds it (equality + limit 1; only when nothing else already identified the body).
    const viewOf = (x: FirebaseFirestore.DocumentSnapshot | null | undefined): DeliveryRecordView | null => (x?.exists ? { id: x.id, ...(x.data() as Record<string, unknown>) } : null)
    const bodyHashSnap = legacySnaps.find(x => x?.exists) ?? null
    const legacyQ = delivery && !deliverySnap?.exists && !fpSnap?.exists && !bodyHashSnap
      ? await tx.get(ref.collection(DELIVERIES).where('bodySha256', '==', delivery.key.bodySha256).limit(1)) : null
    const identity = delivery
      ? decideDeliveryIdentity({ key: delivery.key, deliveryRecord: viewOf(deliverySnap), bodyHashRecord: viewOf(bodyHashSnap), fingerprintExists: !!fpSnap?.exists, legacyMatch: legacyQ && !legacyQ.empty ? viewOf(legacyQ.docs[0]) : null, conflictExists: !!conflictSnap?.exists })
      : { kind: 'new' as const }
    // the provider event id is recorded with ANOTHER body: the incoming body is NEVER processed; the conflict is recorded once
    // (append-only) and the dispute goes to review — no protection, outcome, loss or financial state changes
    if (identity.kind === 'conflict' || identity.kind === 'conflict_repeat') {
      const st = (rec?.status ?? 'review') as DisputeStatus
      if (identity.kind === 'conflict_repeat') return { outcome: { disputeId: ev.disputeId, status: st, change: 'duplicate', reviewReasons: [], replayed: true, identityConflict: true }, reverse: null, alert: [] }
      tx.create(conflictRef!, {
        conflictType: 'provider_event_id_body_mismatch', providerEventId: delivery!.key.providerEventId, existingDeliveryKey: identity.existingDeliveryKey,
        existingBodySha256: identity.existingBodySha256, incomingBodySha256: delivery!.key.bodySha256, eventType: ev.eventType,
        processedAt: Timestamp.now(), reviewReason: DELIVERY_IDENTITY_CONFLICT_REASON,
      })
      if (rec) tx.update(ref, { reviewOpen: true, reviewReasons: FieldValue.arrayUnion(DELIVERY_IDENTITY_CONFLICT_REASON), reviewFlaggedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() })
      return { outcome: { disputeId: ev.disputeId, status: st, change: 'review', reviewReasons: [DELIVERY_IDENTITY_CONFLICT_REASON], identityConflict: true }, reverse: null, alert: [DELIVERY_IDENTITY_CONFLICT_REASON] }
    }
    // an already processed body (by delivery key, fingerprint, body-hash record or a historical record): NOTHING is re-applied —
    // except that a loss its first processing left pending (lost, not applied) is resumed (the redelivery contract; the
    // reversal is idempotent on the settlement row). A missing fingerprint is backfilled write-once from the record found.
    if (identity.kind === 'replay') {
      if (identity.backfill && fpRef) tx.create(fpRef, { bodySha256: delivery!.key.bodySha256, createdAt: Timestamp.now(), ...identity.backfill, source: 'legacy_record_backfill' })
      const st = (rec?.status ?? 'review') as DisputeStatus
      const resume = rec?.status === 'lost' && rec.lossApplied !== true && !!ptxRef
      return { outcome: { disputeId: ev.disputeId, status: st, change: 'duplicate', reviewReasons: [], replayed: true }, reverse: resume ? ptxRef!.id : null, alert: [] }
    }

    // ── identity: RegisterDesk's own records must name THIS payment ──
    const problems = [...ev.problems]
    if (ambiguous) problems.push('payment_ambiguous')
    if (!intent) problems.push(orderId ? 'payment_intent_missing' : 'payment_unknown')
    else {
      if (!str(intent.paymentId)) problems.push('intent_payment_unknown')
      else if (intent.paymentId !== ev.paymentId) problems.push('intent_payment_mismatch')
      if (!registrationId) problems.push('not_a_registration_payment')
      if (ev.payment?.orderId && intentRef && ev.payment.orderId !== intentRef.id) problems.push('order_mismatch')
    }
    if (registrationId && !ptx) problems.push('settlement_row_missing')
    if (ptx && str(ptx.gatewayPaymentId) && ptx.gatewayPaymentId !== ev.paymentId) problems.push('settlement_payment_mismatch')
    const identityOk = !problems.some(p => ['payment_ambiguous', 'payment_intent_missing', 'payment_unknown', 'intent_payment_unknown',
      'intent_payment_mismatch', 'not_a_registration_payment', 'order_mismatch', 'settlement_row_missing', 'settlement_payment_mismatch', 'payment_id_missing', 'payment_entity_mismatch'].includes(p))

    // ── amounts (RegisterDesk's records; the dispute amount only sizes the share) ──
    const charged = int(intent?.amount)
    // WS4-C — the charge left and the net left also exclude dispute PARTIAL losses (the ONE shared cap; 0 on every other row)
    const refunded = sumMap(intent?.gatewayRefundsPaise) + sumMap(intent?.manualRefundsPaise) + disputePartialLostGross(ptx?.disputePartialLoss)
    const net = int(ptx?.netSettlementPaise)
    const remainingNet = ptx?.status === 'completed'
      ? Math.max(0, net - partialReversedNet(ptx) - int((ptx.manualRefund as { reversedNetPaise?: unknown } | undefined)?.reversedNetPaise))
      : 0
    const remainingCharge = Math.max(0, charged - refunded)
    const exposure = disputeExposurePaise({ netPaise: net, chargedPaise: charged, disputedPaise: ev.amountPaise, remainingNetPaise: remainingNet, remainingChargePaise: remainingCharge })

    const now = Timestamp.now()
    const status = (rec?.status ?? null) as DisputeStatus | null
    const seen = (rec?.events ?? {}) as Record<string, unknown>
    const evKey = ev.eventType.replace(/[^A-Za-z0-9_]/g, '_')   // a dotted event name would be a nested field path
    const duplicateEvent = Object.prototype.hasOwnProperty.call(seen, evKey)
    const eventEntry = { at: now, entityStatus: ev.entityStatus, amountPaise: ev.amountPaise, phase: ev.phase, amountDeductedPaise: ev.amountDeductedPaise }
    // P2.3 · WS4-D2 (D-E4) — the compact reference of THIS delivery's event
    const eventRef = { deliveryKey: delivery?.key.key ?? null, eventType: ev.eventType, entityStatus: ev.entityStatus, providerCreatedAt: providerAt?.iso ?? null }
    const base: Record<string, unknown> = {
      [`events.${evKey}`]: duplicateEvent ? seen[evKey] : eventEntry,
      lastEventType: ev.eventType, lastEntityStatus: ev.entityStatus, updatedAt: FieldValue.serverTimestamp(),
    }
    const reasons: string[] = []
    const review = (r: string) => { if (!reasons.includes(r)) reasons.push(r) }
    const reviewFields = () => reasons.length
      ? { reviewOpen: true, reviewReasons: FieldValue.arrayUnion(...reasons), reviewFlaggedAt: FieldValue.serverTimestamp() }
      : {}
    const out = (change: DisputeOutcome['change'], st: DisputeStatus, reverse: string | null = null): Txn =>
      ({ outcome: { disputeId: ev.disputeId, status: st, change, reviewReasons: reasons }, reverse, alert: reasons })

    // protection (hold / reservation) for a NEW record whose payment is identified
    const protect = (): Record<string, unknown> => {
      if (!identityOk || !ptx || !ptxRef) return { holdActive: false, protection: 'none' }
      if (ptx.status === 'refunded' || ptx.status === 'disputed') return { holdActive: false, protection: 'ledger_reversed' }
      if (ptx.status !== 'completed') { review('settlement_state_unknown'); return { holdActive: false, protection: 'none' } }
      if (ptx.releaseStatus === 'released') {
        if (walletSnap?.exists && walletRef) touchExposureOnWallet(tx, walletRef)
        return { holdActive: exposure > 0, protection: 'reservation' }
      }
      tx.update(ptxRef, { [`disputeHolds.${ev.disputeId}`]: { amountPaise: ev.amountPaise, exposurePaise: exposure, heldAt: now }, updatedAt: FieldValue.serverTimestamp() })
      return { holdActive: true, protection: 'hold' }
    }
    // removing THIS dispute's protection only (never another hold, never releaseStatus)
    const unprotect = () => {
      if (rec?.protection === 'hold' && ptxRef && ptx && (ptx.disputeHolds as Record<string, unknown> | undefined)?.[ev.disputeId]) {
        tx.update(ptxRef, { [`disputeHolds.${ev.disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
      }
      return { holdActive: false }
    }
    const fresh = (st: DisputeStatus, extra: Record<string, unknown>) => {
      for (const p of problems) review(p)
      tx.set(ref, {
        disputeId: ev.disputeId, provider: 'razorpay', paymentId: ev.paymentId || null, orderId: intentRef?.id ?? null,
        registrationId, ptxId: ptxRef?.id ?? null, organizerUid, eventSlug: str(intent?.eventSlug) ?? str(ptx?.entityId),
        amountPaise: ev.amountPaise, currency: ev.currency, phase: ev.phase, reasonCode: ev.reasonCode,
        chargedPaise: charged, refundedAtOpenPaise: refunded, organizerNetPaise: net, exposurePaise: exposure,
        status: st, events: { [evKey]: eventEntry }, lastEventType: ev.eventType, lastEntityStatus: ev.entityStatus, lastOutcomeEvent: eventRef,
        reviewOpen: reasons.length > 0, reviewReasons: reasons, ...(reasons.length ? { reviewFlaggedAt: FieldValue.serverTimestamp() } : {}),
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), ...extra,
      })
    }
    // a loss may be applied automatically only on clean, conclusive evidence for the WHOLE remaining charge
    // (P2.3 · WS4-B step 1 — the pure lib/disputes/disputeLossEligibility.ts, extracted verbatim; same inputs, same result)
    const lossBlockers = (): string[] => fullLossBlockers({
      identityOk, problems, settlementStatus: ptx?.status, manualRefund: ptx?.manualRefund,
      chargedPaise: charged, disputedPaise: ev.amountPaise, remainingChargePaise: remainingCharge,
    })

    // ─────────────── transitions ───────────────
    const decide = (): Txn => {
    if (ev.action === 'open' || ev.action === 'closed') {
      if (ev.action === 'closed') {
        review('closed_without_outcome')
        // P2.3 · WS4-E (E-3) — a closure stating another status is contradictory evidence (recorded; never an outcome)
        if (ev.problems.includes('status_disagrees_with_event')) review('status_disagrees_with_event')
      }
      if (!rec) {
        const p = protect()
        fresh(problems.length || reasons.length ? 'review' : 'open', p)
        return out(p.holdActive ? 'protected' : 'created', problems.length || reasons.length ? 'review' : 'open')
      }
      if (duplicateEvent && !reasons.length) return out('duplicate', status ?? 'open')
      // P2.3 · WS4-E (E-1) — a closure of a dispute still OPEN moves it to review, so a later WON / LOST goes to review
      // (won_while_in_review / lost_while_in_review) instead of resolving automatically. Protection, evidence and history
      // are kept as they are; a final outcome (won / lost) and a dispute already in review are never changed.
      const toReview = ev.action === 'closed' && status === 'open'
      tx.update(ref, { ...base, ...reviewFields(), ...(toReview ? { status: 'review' } : {}) })   // otherwise only evidence
      return out(reasons.length ? 'review' : 'updated', toReview ? 'review' : status ?? 'open')
    }

    if (ev.action === 'won') {
      if (status === 'won') return out('duplicate', 'won')
      if (status === 'lost') { review('won_after_lost'); tx.update(ref, { ...base, ...reviewFields() }); return out('review', 'lost') }
      for (const p of problems) review(p)
      if (!rec) {   // the outcome before `created`: nothing was protected — the record is created settled (or for review)
        fresh(reasons.length ? 'review' : 'won', { holdActive: false, protection: 'none', ...(reasons.length ? {} : { resolvedAt: FieldValue.serverTimestamp(), outcome: 'won' }) })
        return out(reasons.length ? 'review' : 'created', reasons.length ? 'review' : 'won')
      }
      if (status === 'review' || reasons.length) {   // ambiguous: the outcome is recorded, the protection kept for a human
        review('won_while_in_review')
        tx.update(ref, { ...base, ...reviewFields() })
        return out('review', status ?? 'review')
      }
      tx.update(ref, { ...base, ...unprotect(), status: 'won', outcome: 'won', resolvedAt: FieldValue.serverTimestamp(), lastOutcomeEvent: eventRef })
      return out('released', 'won')
    }

    // lost
    // P2.3 · WS4-D2 (D-E3) — a LOST stating amounts other than the LOST already recorded (its first evidence, kept as is):
    // review; the recorded outcome and every financial state are kept; a loss is never (re)applied on it.
    const recordedLost = rec ? seen.payment_dispute_lost as Record<string, unknown> | undefined : undefined
    const lostCmp = recordedLost ? compareLostAmounts({ amountPaise: recordedLost.amountPaise, amountDeductedPaise: recordedLost.amountDeductedPaise }, { amountPaise: ev.problems.includes('amount_invalid') ? null : ev.amountPaise, amountDeductedPaise: ev.amountDeductedPaise }) : 'same'
    if (lostCmp !== 'same') review(LOST_AMOUNT_REASON[lostCmp])
    // P2.3 · WS4-G — the gross RESERVATION this verified LOST implies for refunds (on the intent this transaction already read;
    // every refund transaction reads and writes that same intent, so they serialize). Written only on the REVIEW outcomes
    // below — never on a duplicate, a resumed full loss or the full-loss path. Never a debit, reversal, clawback or release.
    const reserveChargeback = () => {
      if (!intentRef || !intent) return
      const others = disputeChargebackGross({ row: ptx, chargedPaise: charged, entries: intent[DISPUTE_CHARGEBACKS_FIELD], excludeDisputeId: ev.disputeId })
      const remainingRefundable = refundBalance({
        chargedPaise: charged, gatewayRefundsPaise: intent.gatewayRefundsPaise, manualRefundedPaise: sumMap(intent.manualRefundsPaise), operations: intent.refundOperations,
        disputeRecoveredPaise: others.confirmedPaise, disputePendingPaise: others.pendingPaise, disputeFullPending: others.fullPending,
      }).remainingPaise
      const c = classifyLostChargeback({
        identityOk, status, applied: rec?.lossApplied === true || partialLossDisputeIds(ptx).includes(ev.disputeId), lostCmp,
        lost: recordedLost ? { amountPaise: recordedLost.amountPaise, amountDeductedPaise: recordedLost.amountDeductedPaise } : { amountPaise: ev.problems.includes('amount_invalid') ? null : ev.amountPaise, amountDeductedPaise: ev.amountDeductedPaise },
        disputeAmountPaise: rec ? rec.amountPaise : ev.amountPaise, remainingRefundablePaise: remainingRefundable,
      })
      const existing = ((intent[DISPUTE_CHARGEBACKS_FIELD] ?? {}) as Record<string, unknown>)[ev.disputeId]
      const entry = nextChargebackEntry(existing, c, { recordedAt: now, deliveryKey: delivery?.key.key ?? null, eventType: ev.eventType })
      if (entry) tx.update(intentRef, { [`${DISPUTE_CHARGEBACKS_FIELD}.${ev.disputeId}`]: entry, updatedAt: FieldValue.serverTimestamp() })
    }
    if (status === 'lost') {
      if (lostCmp !== 'same') { reserveChargeback(); tx.update(ref, { ...base, ...reviewFields() }); return out('review', 'lost') }
      if (rec?.lossApplied === true) return out('duplicate', 'lost')
      reserveChargeback()                                                  // WS4-H (H3) — a pending full loss reserves the whole remaining gross
      return out('loss_applied', 'lost', ptxRef?.id ?? null)   // resume a loss whose reversal did not finish
    }
    if (status === 'won') {
      // P2.3 · WS4-D1 (D-P1) — a LOST after a WON: the WON removed this dispute's protection, so without this the
      // settlement could be released / paid out while a reported loss waits in review. The protection is RESTORED by the
      // canonical protect() rules, in THIS transaction: unreleased → ptx.disputeHolds.{id}; released → the reservation
      // (holdActive + the wallet touch payouts serialize on); reversed / unknown / unidentified → none, recorded. It is a
      // payout safety control, NOT a resolution: status stays 'won', no loss is applied, nothing is reversed, debited,
      // credited or clawed back, and no other hold is touched. Already protected (a repeated / concurrent LOST) → evidence only.
      review('lost_after_won')
      reserveChargeback()                                                  // WS4-G — contradictory outcome: refunds fail closed
      const rowHeld = !!ptx && Object.prototype.hasOwnProperty.call((ptx.disputeHolds ?? {}) as object, ev.disputeId)
      const alreadyProtected = rec?.holdActive === true && (rec.protection === 'reservation' || (rec.protection === 'hold' && rowHeld))
      if (alreadyProtected) { tx.update(ref, { ...base, ...reviewFields() }); return out('review', 'won') }
      const p = protect()
      const restored = p.holdActive === true
      const why = restored ? String(p.protection)
        : p.protection === 'ledger_reversed' ? 'not_applicable_ledger_reversed'
          : p.protection === 'reservation' ? 'not_applicable_no_remaining_net'
            : !identityOk || !ptx ? 'not_applicable_payment_unidentified' : 'not_applicable_settlement_state_unknown'
      tx.update(ref, {
        ...base, ...p, ...(restored ? { exposurePaise: exposure } : {}),
        protectionRestoration: { trigger: 'lost_after_won', outcome: why, exposurePaise: restored ? exposure : 0, at: now },
        ...reviewFields(),
      })
      return out(restored ? 'protected' : 'review', 'won')
    }
    // WS4-C · C7 — a row already carrying a dispute partial loss takes no further automatic loss (first release): review.
    // (A partial LOST itself is already review evidence: partial_or_mismatched_dispute_amount — only the Super Admin
    // confirm_partial_loss accounts it.)
    const blockers = [...lossBlockers(), ...(rowHasPartialLoss(ptx) ? ['dispute_partial_loss_present'] : [])]
    if (blockers.length || status === 'review' || lostCmp !== 'same') {
      reserveChargeback()                                                  // WS4-G — a partial / blocked LOST reserves (or blocks) refund gross
      for (const b of blockers) review(b)
      if (status === 'review') review('lost_while_in_review')
      if (!rec) { const p = protect(); fresh('review', p) }
      else tx.update(ref, { ...base, ...reviewFields() })
      return out('review', 'review')
    }
    reserveChargeback()                                                    // WS4-H (H3) — until the reversal applies, nothing is refundable
    if (!rec) { const p = protect(); fresh('lost', { ...p, outcome: 'lost', lossApplied: false }) }
    else tx.update(ref, { ...base, status: 'lost', outcome: 'lost', lossApplied: false, lastOutcomeEvent: eventRef })
    return out('loss_applied', 'lost', ptxRef!.id)
    }

    const result = decide()
    // ── P2.3 · WS4-D2 (D-E1 / D-E4 / D-R2) — the delivery's evidence + effect, append-only, in THIS transaction ──
    if (deliveryRef && delivery && providerAt) {
      const effect = deliveryEffect(result.outcome.change, result.outcome.status, status === 'won' && ev.action === 'lost' && result.outcome.change === 'protected')
      result.outcome.effect = effect
      tx.create(deliveryRef, {
        deliveryKey: delivery.key.key, keySource: delivery.key.source, disputeId: ev.disputeId, eventType: ev.eventType,
        // P2.3 · WS4-D2.1 — the key's evidence: the validated provider event id (or null) and the exact-body SHA-256
        providerEventId: delivery.key.providerEventId, bodySha256: delivery.key.bodySha256,
        entityStatus: ev.entityStatus, phase: ev.phase, currency: ev.currency,
        // GATEWAY-REPORTED evidence (integer paise; null when missing / invalid — never 0, never RegisterDesk's figure)
        amountPaise: ev.problems.includes('amount_invalid') ? null : gatewayPaise(ev.amountPaise), amountDeductedPaise: gatewayPaise(ev.amountDeductedPaise),
        providerCreatedAt: { raw: providerAt.raw, valid: providerAt.valid, at: providerAt.iso ? Timestamp.fromMillis(Date.parse(providerAt.iso)) : null, invalidReason: providerAt.invalidReason },
        processedAt: now, effect, reviewReasons: [...result.outcome.reviewReasons].slice(0, 20),
        statusBefore: status, statusAfter: result.outcome.status,
      })
      // P2.3 · WS4-D2.3 — the body fingerprint, write-once, with the delivery that first applied it
      tx.create(fpRef!, { bodySha256: delivery.key.bodySha256, createdAt: now, firstDeliveryKey: delivery.key.key, firstDeliveryKeySource: delivery.key.source, firstProviderEventId: delivery.key.providerEventId, source: 'new_delivery' })
      tx.update(ref, { lastDeliveredEvent: { ...eventRef, processedAt: now } })
    }
    return result
  })

  if (run.alert.length) {
    captureFinancialError(new Error(`payment dispute needs review: ${run.alert.join(',')}`), {
      scope: 'razorpay.dispute.review', disputeId: ev.disputeId, eventType: ev.eventType, reasons: run.alert.join(','),
    })
  }
  if (!run.reverse) return run.outcome

  // ── the loss: the existing reversal, then the record is finalized (P2.3 · WS4-B step 1: applyDisputeLoss, unchanged) ──
  const applied = await applyDisputeLoss(ev.disputeId, run.reverse)
  if (applied.refused) return { ...run.outcome, change: 'review', reviewReasons: ['loss_reversal_refused'] }
  return run.outcome
}

/**
 * P2.3 · WS4-B (step 1) — the dispute LOSS, extracted VERBATIM from handleDisputeEvent so the webhook and future Super Admin
 * actions share ONE implementation: the existing reversal (reversePlatformTransactionAndDebit(ptxId, 'disputed') — idempotent
 * on the row's status; it may be a no-op when the reversal already committed), then transaction 3 (the WS4-D3 summary:
 * own result / reconstruction / ambiguous attribution / ledger_reversed_otherwise; this dispute's hold removed). It never
 * assumes it performed the reversal itself.
 *   { refused: true }  — the reversal refused (MANUAL_REFUND_PRESENT / REVERSAL_BUCKET_UNKNOWN): recorded for review, as before
 *   throws             — a transient failure: the record stays lost + lossApplied false; the redelivery resumes, as before
 * opts.fence (step 3 — the Super Admin resume ONLY; the webhook passes nothing): an execution fence run INSIDE the reversal
 * transaction. Its rejection is re-thrown as is (it matches no refusal pattern): no lossError, no transaction 3.
 */
export async function applyDisputeLoss(disputeId: string, ptxId: string, opts?: ReverseAndDebitOptions): Promise<{ refused: boolean }> {
  const ref = disputeRef(disputeId)
  let result: Awaited<ReturnType<typeof reversePlatformTransactionAndDebit>>
  try {
    result = await reversePlatformTransactionAndDebit(ptxId, 'disputed', opts)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/^(MANUAL_REFUND_PRESENT|REVERSAL_BUCKET_UNKNOWN)/.test(msg)) {
      await ref.update({ reviewOpen: true, reviewReasons: FieldValue.arrayUnion('loss_reversal_refused'), lossError: msg.slice(0, 200), updatedAt: FieldValue.serverTimestamp() })
      captureFinancialError(err, { scope: 'razorpay.dispute.loss_reversal_refused', disputeId: disputeId })
      return { refused: true }
    }
    throw err   // transient: the record stays lost + lossApplied false; the redelivery resumes
  }
  // ── transaction 3: the dispute's loss SUMMARY (P2.3 · WS4-D3). Writes ONLY the dispute record and the deletion of THIS
  // dispute's hold on the row — never a wallet, settlement amount, ledger entry, clawback, payout or refund record.
  //   • this call's reversal committed (result.reversed) → its own result, exactly as before;
  //   • it was a NO-OP because the row is already 'disputed' (a retry after a crash, or a concurrent LOST) → the summary is
  //     RECONSTRUCTED from the row and its canonical clawback (lib/disputes/disputeLossSummary.ts) — never { reversed: false,
  //     debitedPaise: 0 }; an unprovable debit is null with debitKnown false. If another dispute already claims this row's
  //     reversal, attribution is ambiguous: the summary is recorded but lossApplied stays false and the dispute goes to review;
  //   • the row is not 'disputed' (refunded elsewhere / not reversed) → unchanged: ledger_reversed_otherwise.
  const ptxRef = adminDb.collection('platformTransactions').doc(ptxId)
  const clawRef = adminDb.collection('walletClawbacks').doc(`clawback_${ptxId}`)    // = clawbackService.clawbackId
  await adminDb.runTransaction(async tx => {
    const [snap, rowSnap, clawSnap] = await Promise.all([tx.get(ref), tx.get(ptxRef), tx.get(clawRef)])
    if (!snap.exists || snap.get('lossApplied') === true) return
    // WS4-H (H3) — the payment intent (read before any write): THIS dispute's full-pending reservation becomes the applied loss
    const orderId = str(snap.get('orderId'))
    const intentRef = orderId && /^[A-Za-z0-9_-]{1,200}$/.test(orderId) ? adminDb.collection('paymentIntents').doc(orderId) : null
    const intentSnap = intentRef ? await tx.get(intentRef) : null
    const ownEntry = ((intentSnap?.get(DISPUTE_CHARGEBACKS_FIELD) ?? {}) as Record<string, { state?: unknown }>)[disputeId]
    const row = rowSnap.exists ? rowSnap.data() as Record<string, unknown> : null
    const rowDisputed = row?.status === 'disputed'
    // attribution (only when this call did not reverse it): does ANOTHER dispute already hold this row's reversal? (bounded)
    const others = !result.reversed && rowDisputed
      ? (await tx.get(adminDb.collection(PAYMENT_DISPUTES).where('ptxId', '==', ptxRef.id).where('lossApplied', '==', true).limit(2))).docs.filter(d => d.id !== disputeId)
      : []
    const convertReservation = () => {
      // only a FULL-pending entry is converted (an ambiguous / resolved / partial entry is never touched here)
      if (intentRef && ownEntry?.state === 'full_pending') tx.update(intentRef, { [`${DISPUTE_CHARGEBACKS_FIELD}.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
    }
    const holdDelete = () => {
      if (rowSnap.exists && (row?.disputeHolds as Record<string, unknown> | undefined)?.[disputeId]) {
        tx.update(rowSnap.ref, { [`disputeHolds.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
      }
    }
    if (result.reversed) {
      tx.update(ref, {
        lossApplied: true, holdActive: false,
        loss: { reversed: true, debitedPaise: result.debited, insolvent: result.insolvent, rowStatus: str(row?.status), at: Timestamp.now(), debitKnown: true, reversedByThisDelivery: true },
        updatedAt: FieldValue.serverTimestamp(),
      })
      holdDelete()
      convertReservation()
      return
    }
    const rebuilt = rowDisputed ? reconstructLossSummary({ ptxId: ptxRef.id, row, clawback: clawSnap.exists ? clawSnap.data() as Record<string, unknown> : null }) : null
    if (rebuilt?.ok) {
      const ambiguous = others.length > 0
      tx.update(ref, {
        lossApplied: !ambiguous, holdActive: false,
        loss: { ...rebuilt.summary, at: Timestamp.now(), ...(ambiguous ? { attribution: 'ambiguous' } : {}) },
        ...(ambiguous ? { reviewOpen: true, reviewReasons: FieldValue.arrayUnion('loss_attribution_ambiguous'), reviewFlaggedAt: FieldValue.serverTimestamp() } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      })
      holdDelete()
      if (!ambiguous) convertReservation()
      return
    }
    // not reversed by a dispute (refunded elsewhere / missing): the existing behaviour, unchanged
    tx.update(ref, {
      lossApplied: false, holdActive: false,
      loss: { reversed: result.reversed, debitedPaise: result.debited, insolvent: result.insolvent, rowStatus: str(row?.status), at: Timestamp.now() },
      reviewOpen: true, reviewReasons: FieldValue.arrayUnion('ledger_reversed_otherwise'),
      updatedAt: FieldValue.serverTimestamp(),
    })
    holdDelete()
  })
  return { refused: false }
}

/** Record a dispute event that cannot be keyed (no / invalid dispute id) — durable, for review. Never throws. */
export async function recordUnkeyedDisputeEvent(input: { eventType: string; reason: string; bodyHash: string; disputeId: string | null }): Promise<boolean> {
  try {
    await adminDb.collection(PAYMENT_DISPUTES).doc(`unkeyed_${input.bodyHash.slice(0, 40)}`).set({
      disputeId: input.disputeId, status: 'review', reviewOpen: true, reviewReasons: [input.reason], holdActive: false,
      lastEventType: input.eventType, unkeyed: true, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    return true
  } catch (err) {
    captureFinancialError(err, { scope: 'razorpay.dispute.unkeyed_record_failed', eventType: input.eventType })
    return false
  }
}

/** Super Admin read — one page of disputes (document-id order), optionally only open / in review. */
export async function listPaymentDisputes(opts: { status?: DisputeStatus | null; reviewOnly?: boolean; limit?: number; cursor?: string | null } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  let q: FirebaseFirestore.Query = adminDb.collection(PAYMENT_DISPUTES)
  if (opts.status) q = q.where('status', '==', opts.status)
  if (opts.reviewOnly) q = q.where('reviewOpen', '==', true)
  q = q.orderBy('__name__').limit(limit + 1)
  if (opts.cursor) q = q.startAfter(opts.cursor)
  const snap = await q.get()
  const docs = snap.docs.slice(0, limit)
  const iso = (v: unknown) => (v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null)
  return {
    items: docs.map(d => {
      const x = d.data()
      return {
        disputeId: d.id, status: x.status ?? null, paymentId: x.paymentId ?? null, registrationId: x.registrationId ?? null,
        organizerUid: x.organizerUid ?? null, eventSlug: x.eventSlug ?? null, amountPaise: x.amountPaise ?? null, exposurePaise: x.exposurePaise ?? null,
        protection: x.protection ?? null, holdActive: x.holdActive === true, lossApplied: x.lossApplied ?? null, loss: x.loss ?? null,
        reviewOpen: x.reviewOpen === true, reviewReasons: Array.isArray(x.reviewReasons) ? x.reviewReasons : [], phase: x.phase ?? null,
        lastEventType: x.lastEventType ?? null, createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt),
      }
    }),
    nextCursor: snap.size > limit ? docs[docs.length - 1].id : null,
  }
}
