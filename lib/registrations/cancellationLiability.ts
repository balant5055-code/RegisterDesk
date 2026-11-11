// F-07 · the financial LIABILITY of cancelling a PAID registration. Server-only.
//
// Owner policy (Option 2): an organizer may cancel a paid registration (one at a time or in bulk), and an event
// cancellation protects every paid registration of the event — but no paid cancellation may leave money silently
// with the organizer. Each one records ONE durable liability, `registrationCancellationLiabilities/{registrationId}`,
// written in the SAME transaction as the cancellation, which also:
//   • HOLDS the registration's unreleased settlement row (`ptx_{registrationId}`): `releaseStatus: 'held'` +
//     `cancellationHold` — a hold of its own (never the refund review's `releaseHold`, never approval / integrity /
//     manual-refund holds, all left exactly as they are). The cancellation reads and writes that row, and the
//     release job reads and writes it too, so the two SERIALIZE: either the hold commits first (the release refuses
//     the row) or the release commits first and the liability records `already_released` — never a hold it does not
//     have;
//   • records an ALREADY-RELEASED settlement as exactly that (`settlementAtCancellation: 'already_released'`, the
//     organizer net as the platform's exposure) for Super Admin review — no historical ledger row is rewritten and
//     no wallet is debited;
//   • records a settlement not yet credited (`no_ledger_row`): the deferred credit is then written HELD
//     (platformTransactions.ts, cancellationHoldAtCredit).
// Amounts are kept apart: the attendee's CHARGE (what a refund would return), refunds already made, the OUTSTANDING
// refund obligation (charge − refunds), the organizer NET of the ledger row (what the organizer was credited) and
// the platform's EXPOSURE (the net already released). The organizer net is never taken as the refund obligation.
//
// Only a Super Admin resolves a liability (lib/settlements/cancellationLiabilityReview.ts): on verified refund
// evidence, or by an explicit, reasoned no-refund decision. A duplicate cancellation never creates a second one: the
// document id is the registration id, and a cancellation that finds an OPEN liability only appends to its history.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { paidRejectionBlock } from '@/lib/registrations/paidRejection'
import { touchExposureOnWallet } from '@/lib/settlements/payoutExposure'

export const CANCELLATION_LIABILITIES = 'registrationCancellationLiabilities'

export type CancellationLiabilityStatus = 'open' | 'partially_refunded' | 'resolved_refunded' | 'resolved_no_refund'
export const OPEN_LIABILITY_STATUSES: ReadonlySet<string> = new Set(['open', 'partially_refunded'])

export type CancellationSource = 'organizer' | 'organizer_bulk' | 'organizer_legacy' | 'event_cancellation' | 'credit_after_cancellation'

/** What happened to the registration's settlement row at the moment the liability was recorded. */
export type SettlementAtCancellation =
  | 'held'               // completed + unreleased: held now (cancellationHold)
  | 'already_released'   // the net was already released to the organizer: exposure, reviewed by a Super Admin
  | 'reversed'           // the row was already reversed (refunded / disputed): no organizer money
  | 'no_ledger_row'      // not credited yet: the deferred credit is written held
  | 'held_on_credit'     // credited after the cancellation: written held by the credit itself
  | 'unknown'            // any other row state: nothing changed, reviewed by a Super Admin

export interface CancellationActor {
  source:       CancellationSource
  actorUid:     string | null
  actorRole:    'organizer' | 'super_admin' | 'system'
  workspaceUid: string | null
  reason:       string | null
}

export const liabilityRef = (registrationId: string) => adminDb.collection(CANCELLATION_LIABILITIES).doc(registrationId)
export const settlementRowRef = (registrationId: string) => adminDb.collection('platformTransactions').doc(`ptx_${registrationId}`)

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** A registration that TOOK money that has not been fully returned (paid, captured, or a refund still in flight). */
export function isPaidForLiability(reg: { paymentStatus?: unknown; amount?: unknown }): boolean {
  return paidRejectionBlock(reg) !== null
}

export const isOpenLiability = (data: { status?: unknown } | undefined | null): boolean =>
  !!data && typeof data.status === 'string' && OPEN_LIABILITY_STATUSES.has(data.status)

/** The registration's order id, provider-neutral first (paymentIdentifiers.ts writes both for Razorpay). */
export function registrationOrderId(reg: Record<string, unknown>): string | null {
  return str(reg.paymentOrderId) ?? str(reg.razorpayOrderId)
}

/** Refunds already counted against the charge: gateway refunds counted on the intent + completed manual refunds. */
export function refundedSoFarPaise(intent: Record<string, unknown> | null, reg: Record<string, unknown>): number {
  const counted = (intent?.gatewayRefundsPaise ?? {}) as Record<string, unknown>
  const gateway = Object.values(counted).reduce<number>((s, v) => s + (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0), 0)
  const manual = num((reg.manualRefunds as { refundedPaise?: unknown } | undefined)?.refundedPaise) ?? 0
  return gateway + Math.max(0, manual)
}

const LEDGER_AMOUNT_FIELDS = ['grossAmountPaise', 'chargeAmountPaise', 'platformFeePaise', 'platformFeeTotalPaise', 'platformFeeGstPaise',
  'gatewayFeePaise', 'gatewayFeeEstimatePaise', 'feesTotalPaise', 'netSettlementPaise'] as const

/** PURE — the settlement state of the registration's ledger row (absent ⇒ not credited yet). */
export function settlementStateOf(ptx: Record<string, unknown> | null): SettlementAtCancellation {
  if (!ptx) return 'no_ledger_row'
  if (ptx.status === 'refunded' || ptx.status === 'disputed') return 'reversed'
  if (ptx.status !== 'completed') return 'unknown'
  if (ptx.releaseStatus === 'released') return 'already_released'
  if (ptx.releaseStatus === 'pending' || ptx.releaseStatus === 'held' || ptx.releaseStatus === undefined) return 'held'
  return 'unknown'
}

/** PURE — the liability document for a first recording (or the fields a reopening rewrites). */
export function buildLiabilityFields(input: {
  registrationId: string
  reg: Record<string, unknown>
  intent: Record<string, unknown> | null
  ptx: Record<string, unknown> | null
  settlement: SettlementAtCancellation
  wallet: Record<string, unknown> | null
  actor: CancellationActor
}): Record<string, unknown> {
  const { reg, intent, ptx, settlement } = input
  const charged = num(intent?.amount) ?? num(reg.amount) ?? 0
  const refunded = refundedSoFarPaise(intent, reg)
  const net = num(ptx?.netSettlementPaise)
  const ledgerAmounts: Record<string, number> = {}
  for (const k of LEDGER_AMOUNT_FIELDS) { const v = num(ptx?.[k]); if (v !== null) ledgerAmounts[k] = v }
  return {
    registrationId: input.registrationId,
    eventSlug:      str(reg.eventSlug),
    organizerUid:   str(reg.organizerUid),
    payment: {
      provider: str(reg.paymentProvider) ?? str(intent?.provider) ?? 'razorpay',
      paymentId: str(reg.paymentId) ?? str(intent?.paymentId),
      orderId:   registrationOrderId(reg),
      currency:  str(intent?.currency) ?? 'INR',
      chargedPaise: charged,
    },
    ledger: {
      txId: `ptx_${input.registrationId}`, exists: !!ptx,
      status: str(ptx?.status), releaseStatus: str(ptx?.releaseStatus), ...ledgerAmounts,
    },
    settlementAtCancellation: settlement,
    fundsAtCancellation: {
      // where THIS registration's net sat: pending (unreleased), available (released — maybe withdrawn since), none
      netBucket: settlement === 'held' || settlement === 'held_on_credit' ? 'pending' : settlement === 'already_released' ? 'available' : 'none',
      wallet: input.wallet ? {
        pendingPaise: num(input.wallet.pendingPaise), availablePaise: num(input.wallet.availablePaise), inTransitPaise: num(input.wallet.inTransitPaise),
      } : null,
    },
    amounts: {
      chargedPaise: charged,
      refundedAtCancellationPaise: refunded,
      outstandingRefundPaise: Math.max(0, charged - refunded),
      organizerNetPaise: net,
      // the organizer net the platform can no longer hold back (released before the cancellation)
      platformExposurePaise: settlement === 'already_released' ? (net ?? 0) : 0,
    },
    refundedPaise: refunded,
    outstandingRefundPaise: Math.max(0, charged - refunded),
    cancellation: {
      source: input.actor.source, actorUid: input.actor.actorUid, actorRole: input.actor.actorRole,
      workspaceUid: input.actor.workspaceUid, reason: input.actor.reason,
      registrationStatusBefore: str(reg.status), paymentStatusAtCancellation: str(reg.paymentStatus),
      at: FieldValue.serverTimestamp(),
    },
  }
}

export interface LiabilityReads {
  ptx: FirebaseFirestore.DocumentSnapshot
  liability: FirebaseFirestore.DocumentSnapshot
  intent: FirebaseFirestore.DocumentSnapshot | null
  wallet: FirebaseFirestore.DocumentSnapshot | null
}

/** Every read the liability needs — call BEFORE any write of the transaction. */
export async function readLiabilityContext(tx: FirebaseFirestore.Transaction, registrationId: string, reg: Record<string, unknown>): Promise<LiabilityReads> {
  const orderId = registrationOrderId(reg)
  const organizerUid = str(reg.organizerUid)
  const [ptx, liability, intent, wallet] = await Promise.all([
    tx.get(settlementRowRef(registrationId)),
    tx.get(liabilityRef(registrationId)),
    orderId ? tx.get(adminDb.collection('paymentIntents').doc(orderId)) : Promise.resolve(null),
    organizerUid ? tx.get(adminDb.collection('organizerRevenueWallets').doc(organizerUid)) : Promise.resolve(null),
  ])
  return { ptx, liability, intent, wallet }
}

export type StageLiabilityOutcome = { outcome: 'created' | 'reopened' | 'already_open'; settlement: SettlementAtCancellation; held: boolean }

/**
 * Stages the liability (and the settlement hold) on the transaction. Reads come from readLiabilityContext (same
 * transaction). Idempotent: an OPEN liability gets a history entry only (and its hold if a held row lacks it); a
 * RESOLVED one is reopened (its resolution kept in resolutionHistory) — a registration cancelled again after a
 * restore owes again. Never touches another hold, never rewrites a released or reversed row.
 */
export function stageCancellationLiability(
  tx: FirebaseFirestore.Transaction, reads: LiabilityReads,
  input: { registrationId: string; reg: Record<string, unknown>; actor: CancellationActor },
): StageLiabilityOutcome {
  const ptx = reads.ptx.exists ? reads.ptx.data() as Record<string, unknown> : null
  const settlement = settlementStateOf(ptx)
  const existing = reads.liability.exists ? reads.liability.data() as Record<string, unknown> : null
  const now = Timestamp.now()
  const historyEntry = (type: string) => ({ type, at: now, source: input.actor.source, actorUid: input.actor.actorUid, actorRole: input.actor.actorRole, reason: input.actor.reason, settlement })
  let outcome: StageLiabilityOutcome['outcome']
  if (existing && isOpenLiability(existing)) {
    outcome = 'already_open'
    tx.update(reads.liability.ref, { history: FieldValue.arrayUnion(historyEntry('cancellation_repeated')), updatedAt: FieldValue.serverTimestamp() })
  } else {
    const fields = buildLiabilityFields({
      registrationId: input.registrationId, reg: input.reg,
      intent: reads.intent?.exists ? reads.intent.data() as Record<string, unknown> : null,
      ptx, settlement, wallet: reads.wallet?.exists ? reads.wallet.data() as Record<string, unknown> : null, actor: input.actor,
    })
    if (existing) {
      outcome = 'reopened'
      tx.set(reads.liability.ref, {
        ...fields, status: 'open', refunds: {}, resolution: FieldValue.delete(),
        resolutionHistory: FieldValue.arrayUnion({ ...(existing.resolution as Record<string, unknown> ?? {}), closedStatus: existing.status ?? null, reopenedAt: now }),
        history: FieldValue.arrayUnion(historyEntry('reopened')), updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    } else {
      outcome = 'created'
      tx.set(reads.liability.ref, {
        ...fields, status: 'open', refunds: {}, history: [historyEntry('created')],
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      })
    }
  }
  // F-09 — an open liability over an ALREADY-RELEASED net is reserved against payouts (lib/settlements/payoutExposure.ts):
  // the wallet is written in THIS transaction, so a payout request / mark-paid serializes against the new reservation.
  if (settlement === 'already_released' && outcome !== 'already_open' && reads.wallet?.exists) touchExposureOnWallet(tx, reads.wallet.ref)
  // the settlement hold — only on a completed, unreleased row; an existing cancellation hold is kept as it is
  let held = false
  if (settlement === 'held' && ptx) {
    held = true
    if (!ptx.cancellationHold) {
      tx.set(reads.ptx.ref, {
        releaseStatus: 'held',
        cancellationHold: { liabilityId: input.registrationId, source: input.actor.source, reason: input.actor.reason, heldAt: FieldValue.serverTimestamp() },
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
    }
  }
  return { outcome, settlement, held }
}

/**
 * PURE — F-07 at CREDIT time (platformTransactions.ts, in the credit transaction): a paid registration that is
 * cancelled, carries an open cancellation liability, or belongs to an event that is cancelled is credited HELD
 * (`cancellationHold`) — never as withdrawable money. The F-02 refund checks run first and are unchanged.
 */
export function cancellationHoldAtCredit(input: {
  registration: Record<string, unknown> | null
  liability: Record<string, unknown> | null
  event: Record<string, unknown> | null
}): { hold: false } | { hold: true; source: CancellationSource; why: 'registration_cancelled' | 'open_liability' | 'event_cancelled' } {
  const reg = input.registration
  if (!reg || !isPaidForLiability(reg)) return { hold: false }
  if (input.liability) {
    // a liability exists: it decides — open ⇒ held; resolved ⇒ a Super Admin already decided (never reopened here)
    return isOpenLiability(input.liability)
      ? { hold: true, source: (input.liability.cancellation as { source?: CancellationSource } | undefined)?.source ?? 'credit_after_cancellation', why: 'open_liability' }
      : { hold: false }
  }
  if (reg.status === 'cancelled') return { hold: true, source: 'credit_after_cancellation', why: 'registration_cancelled' }
  const ev = input.event
  if (ev && (ev.lifecycleStatus === 'cancelled')) return { hold: true, source: 'event_cancellation', why: 'event_cancelled' }
  return { hold: false }
}

/** Liability writes for a credit written HELD (the ledger row is being created in the same transaction). */
export function stageLiabilityForHeldCredit(
  tx: FirebaseFirestore.Transaction,
  input: {
    registrationId: string; liabilitySnap: FirebaseFirestore.DocumentSnapshot; reg: Record<string, unknown>
    intent: Record<string, unknown> | null; ledger: Record<string, unknown>; source: CancellationSource; why: string
  },
): void {
  const now = Timestamp.now()
  const ledgerAmounts: Record<string, number> = {}
  for (const k of LEDGER_AMOUNT_FIELDS) { const v = num(input.ledger[k]); if (v !== null) ledgerAmounts[k] = v }
  const ledger = { txId: `ptx_${input.registrationId}`, exists: true, status: 'completed', releaseStatus: 'held', ...ledgerAmounts }
  const entry = { type: 'credited_held', at: now, why: input.why, netSettlementPaise: num(input.ledger.netSettlementPaise) }
  const existing = input.liabilitySnap.exists ? input.liabilitySnap.data() as Record<string, unknown> : null
  if (existing && isOpenLiability(existing)) {
    tx.update(input.liabilitySnap.ref, {
      ledger, 'amounts.organizerNetPaise': num(input.ledger.netSettlementPaise),
      history: FieldValue.arrayUnion(entry), updatedAt: FieldValue.serverTimestamp(),
    })
    return
  }
  // no liability yet (a cancellation recorded before F-07, or an event cancellation the protection pass has not
  // reached): one is recorded now, from the registration, its intent and the ledger row being written. (A RESOLVED
  // liability never reaches here: cancellationHoldAtCredit does not hold for it.)
  if (existing) return
  const fields = buildLiabilityFields({
    registrationId: input.registrationId, reg: input.reg, intent: input.intent,
    ptx: { ...input.ledger, status: 'completed', releaseStatus: 'held' }, settlement: 'held_on_credit', wallet: null,
    actor: { source: input.source, actorUid: null, actorRole: 'system', workspaceUid: str(input.reg.organizerUid), reason: null },
  })
  tx.set(input.liabilitySnap.ref, {
    ...fields, status: 'open', refunds: {}, history: [entry],
    createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
  })
}
