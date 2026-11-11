// P1-B · Firestore I/O for registration gateway refund OPERATIONS (the rules are pure: refundOperations.ts).
// Server-only. Used ONLY by the protected refund route (app/api/organizer/registrations/[registrationId]/refund) —
// nothing here calls the gateway (refundCallSiteBoundary).
//
//   claimRefundOperation   ONE transaction over the registration, the payment intent and the settlement row:
//                          re-reads every authoritative input, computes what is left (charged − counted refunds −
//                          manual refunds − in-flight operations), validates the amount and RESERVES it as an
//                          'initiating' operation. A FINAL refund (the one completing the charge) also takes the
//                          registration's existing paid → refund_pending claim; a PARTIAL one holds the unreleased
//                          settlement (releaseHold, placedBy 'refund_operation'). Concurrent claims serialize on the
//                          intent, so two of them can never reserve more than the charge.
//   markOperationInitiated the gateway accepted the refund: its id is linked (a webhook that got there first wins).
//   failOperationAtInitiation the gateway refused BEFORE any money moved: the reservation is released and a hold this
//                          operation placed (and nothing else needs) is lifted.
//   markGatewayAttempt     P1-B review — durably records, BEFORE the gateway call, that a refund may reach the gateway.
//                          An attempted operation is never sent again (see refundOperations.ts gatewayAttemptedAtMs).
//   linkOperationFromGateway a refund.created / processed event naming the operation in its notes links it.
//   concludeUnresolvedOperation the explicit Super Admin release of an attempted operation the gateway shows NO refund
//                          for, on strong evidence (evaluateNoRefundEvidence) — the only way such an operation ends
//                          without a gateway refund.

import { randomUUID } from 'crypto'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { touchExposureOnWallet } from '@/lib/settlements/payoutExposure'
import {
  refundBalance, planRefund, readOperations, isInFlight, OPERATION_LEASE_MS, disputeChargebackGross,
  type RefundOperation, type RefundOperationKind, type RefundBalance, type NoRefundEvidence,
} from '@/lib/refunds/refundOperations'

export type ClaimRefundOperationResult =
  | { ok: true; resumed: boolean; operation: RefundOperation; balance: RefundBalance; legacyFull: boolean; adoptableOperationIds: string[] }
  | { ok: true; done: 'initiated' | 'processed'; operation: RefundOperation }
  | { ok: false; status: number; code: string; error: string }

const fail = (status: number, code: string, error: string) => ({ ok: false as const, status, code, error })
const INDEPENDENT_HOLD_FIELDS = ['manualRefundHold', 'cancellationHold', 'approvalHold', 'integrityHold'] as const

export function newOperationId(): string {
  return `rop_${randomUUID().replace(/-/g, '')}`
}

export async function claimRefundOperation(input: {
  registrationId: string; orderId: string; paymentId: string; callerUid: string
  /** integer paise; undefined ⇒ the LEGACY full refund (only when nothing was refunded or is in flight) */
  requestedPaise: unknown
  /** a caller-chosen id that makes retries of ONE refund resume it (never a second refund); else a fresh id */
  operationKey: string | null
}): Promise<ClaimRefundOperationResult> {
  const regRef = adminDb.collection('registrations').doc(input.registrationId)
  const intentRef = adminDb.collection('paymentIntents').doc(input.orderId)
  const ptxRef = adminDb.collection('platformTransactions').doc(`ptx_${input.registrationId}`)
  return adminDb.runTransaction<ClaimRefundOperationResult>(async tx => {
    const [regSnap, intentSnap, ptxSnap] = await Promise.all([tx.get(regRef), tx.get(intentRef), tx.get(ptxRef)])
    if (!regSnap.exists) return fail(404, 'NOT_FOUND', 'Registration not found')
    if (!intentSnap.exists) return fail(422, 'NO_PAYMENT_RECORD', 'Payment record not found — cannot issue refund')
    const reg = regSnap.data() as { paymentStatus?: unknown; manualRefunds?: { refundedPaise?: unknown } }
    const intent = intentSnap.data() as { amount?: unknown; registrationId?: unknown; paymentId?: unknown; gatewayRefundsPaise?: unknown; refundOperations?: unknown; disputeChargebacks?: unknown }
    if (intent.registrationId !== input.registrationId || intent.paymentId !== input.paymentId) {
      return fail(409, 'PAYMENT_MISMATCH', 'The payment record does not match this registration — no refund was issued.')
    }
    const ops = readOperations(intent.refundOperations)
    const nowMs = Date.now()
    // WS4-F (F2) / WS4-G — the gross a dispute holds back: CONFIRMED (the settlement row) + PENDING verified LOST evidence (the
    // intent's disputeChargebacks, written by the signed webhook's own transaction on this same intent) — both read in THIS
    // transaction, so a retry recomputes them; ambiguous evidence blocks the refund (fail closed)
    const cb = disputeChargebackGross({ row: ptxSnap.exists ? ptxSnap.data() : null, chargedPaise: intent.amount, entries: intent.disputeChargebacks })
    const disputeInputs = { disputeRecoveredPaise: cb.confirmedPaise, disputePendingPaise: cb.pendingPaise, disputeBlocked: cb.blocked, disputeFullPending: cb.fullPending }

    // ── a retry of ONE refund operation (same key): resume it, never start a second one ──
    const existing = input.operationKey ? ops.find(o => o.operationId === input.operationKey) : undefined
    if (existing) {
      if (input.requestedPaise !== undefined && input.requestedPaise !== null && input.requestedPaise !== existing.amountPaise) {
        return fail(409, 'OPERATION_CONFLICT', 'This refund operation was started for a different amount.')
      }
      if (existing.status === 'processed' || existing.status === 'initiated') return { ok: true, done: existing.status, operation: existing }
      if (existing.status === 'failed') return fail(409, 'OPERATION_FAILED', 'This refund did not go through. Start a new refund request.')
      if (existing.leaseUntilMs > nowMs) return fail(409, 'REFUND_IN_PROGRESS', 'This refund is already being sent to the gateway.')
      tx.update(intentRef, { [`refundOperations.${existing.operationId}.leaseUntilMs`]: nowMs + OPERATION_LEASE_MS, updatedAt: FieldValue.serverTimestamp() })
      const balance = refundBalance({ chargedPaise: intent.amount, gatewayRefundsPaise: intent.gatewayRefundsPaise, manualRefundedPaise: reg.manualRefunds?.refundedPaise, operations: intent.refundOperations, ...disputeInputs })
      return { ok: true, resumed: true, operation: { ...existing, leaseUntilMs: nowMs + OPERATION_LEASE_MS }, balance, legacyFull: false, adoptableOperationIds: [] }
    }

    // ── a new refund operation ──
    if (reg.paymentStatus !== 'paid') {
      return reg.paymentStatus === 'refund_pending'
        ? fail(409, 'REFUND_IN_PROGRESS', 'A refund is already in progress for this registration')
        : fail(409, 'STATUS_CHANGED', 'Refund cannot be processed — registration status has changed')
    }
    const manual = reg.manualRefunds?.refundedPaise
    if (typeof manual === 'number' && manual > 0) {
      return fail(409, 'MANUAL_REFUND_PRESENT', 'Part of this payment was already refunded manually. Refund the remainder through the manual refund workflow.')
    }
    const balance = refundBalance({ chargedPaise: intent.amount, gatewayRefundsPaise: intent.gatewayRefundsPaise, manualRefundedPaise: 0, operations: intent.refundOperations, ...disputeInputs })
    const plan = planRefund(balance, input.requestedPaise)
    if (!plan.ok) return plan
    const operationId = input.operationKey ?? newOperationId()
    const op: RefundOperation = {
      operationId, kind: plan.kind as RefundOperationKind, amountPaise: plan.amountPaise, status: 'initiating', refundId: null,
      by: input.callerUid, createdAtMs: nowMs, leaseUntilMs: nowMs + OPERATION_LEASE_MS,
    }
    // the refund completing the charge with NOTHING counted before it: the existing amount-matched duplicate lookup
    // (RD-REGISTRATIONS-01 H2) still applies — a refund of the whole charge on this payment can only be this refund
    const legacyFull = plan.kind === 'final' && balance.refundedPaise === 0
    // earlier operations of the same amount that never linked a refund (a timed-out final attempt was released): a
    // gateway refund naming one of them is adopted, never duplicated
    const adoptableOperationIds = plan.kind === 'final'
      ? ops.filter(o => o.status === 'failed' && !o.refundId && o.amountPaise === plan.amountPaise).map(o => o.operationId) : []

    // ── writes ──
    // PL-A5 · P2-02 — `refundOpsInFlight` marks the intent as carrying a refund in flight, so the organizer's payout
    // exposure (lib/settlements/payoutExposure.ts) can find it without scanning every payment; every exit of an operation
    // (initiation failure, conclusion, gateway failure, processed) re-derives it from the remaining operations.
    tx.update(intentRef, { [`refundOperations.${operationId}`]: op, refundOpsInFlight: true, updatedAt: FieldValue.serverTimestamp() })
    if (plan.kind === 'final') {
      tx.update(regRef, {
        paymentStatus: 'refund_pending',
        // RD-FIN-02 · the claim records WHICH payment and HOW MUCH, so the refund.processed webhook can finish this
        // refund (with evidence) if the request dies after the gateway call. P1-B — and which refund operation.
        refundClaim:   { paymentId: input.paymentId, amountPaise: plan.amountPaise, by: input.callerUid, at: FieldValue.serverTimestamp(), operationId },
        updatedAt:     FieldValue.serverTimestamp(),
      })
    }
    if (ptxSnap.exists) {
      // the unreleased settlement must not be paid out while money is on its way back — a PARTIAL refund, and (PL-A5 ·
      // P2-01) a FINAL one too: it used to set only the registration's paymentStatus, which the release job never reads,
      // so the net could be released (and withdrawn) while the full refund was in flight. The hold is the operation's
      // own: lifted when it fails at initiation / is concluded with no refund, closed by the full-refund closure (M1)
      // once the refund is processed and reversed, and KEPT for the Super Admin review when the gateway fails it.
      const ptx = ptxSnap.data() as { status?: unknown; releaseStatus?: unknown; releaseHold?: unknown; organizerUid?: unknown }
      // PL-A5 · P2-02 — a refund against a settlement ALREADY RELEASED is reserved in the organizer's payout exposure;
      // touching the wallet here makes a concurrent payout request / mark-paid (which read it) serialize with this claim
      if (ptx.status === 'completed' && ptx.releaseStatus === 'released' && typeof ptx.organizerUid === 'string' && ptx.organizerUid) {
        touchExposureOnWallet(tx, adminDb.collection('organizerRevenueWallets').doc(ptx.organizerUid))
      }
      if (ptx.status === 'completed' && ptx.releaseStatus !== 'released') {
        if (ptx.releaseHold) {
          tx.update(ptxRef, { 'releaseHold.refundOperationIds': FieldValue.arrayUnion(operationId), updatedAt: FieldValue.serverTimestamp() })
        } else if (ptx.releaseStatus === 'pending' || ptx.releaseStatus === 'held') {
          tx.update(ptxRef, {
            releaseStatus: 'held',
            releaseHold: { reason: 'refund_review', placedBy: 'refund_operation', refundIds: [], refundOperationIds: [operationId], heldAt: FieldValue.serverTimestamp() },
            updatedAt: FieldValue.serverTimestamp(),
          })
        }
      }
    }
    return { ok: true, resumed: false, operation: op, balance, legacyFull, adoptableOperationIds }
  })
}

/** The gateway accepted the refund: link its id (idempotent; a webhook that already concluded it is left alone). */
export async function markOperationInitiated(input: { orderId: string; registrationId: string; operationId: string; refundId: string }): Promise<void> {
  const intentRef = adminDb.collection('paymentIntents').doc(input.orderId)
  const ptxRef = adminDb.collection('platformTransactions').doc(`ptx_${input.registrationId}`)
  await adminDb.runTransaction(async tx => {
    const [intentSnap, ptxSnap] = await Promise.all([tx.get(intentRef), tx.get(ptxRef)])
    const op = readOperations(intentSnap.get('refundOperations')).find(o => o.operationId === input.operationId)
    if (!op) return
    if (op.status === 'initiating') {
      tx.update(intentRef, {
        [`refundOperations.${input.operationId}.status`]: 'initiated',
        [`refundOperations.${input.operationId}.refundId`]: input.refundId,
        updatedAt: FieldValue.serverTimestamp(),
      })
    }
    // the refund is named on the operation's own hold, so the Super Admin refund-hold review shows it
    const hold = ptxSnap.exists ? ptxSnap.get('releaseHold') as { placedBy?: unknown } | undefined : undefined
    if (hold?.placedBy === 'refund_operation' && (op.status === 'initiating' || op.status === 'initiated')) {
      tx.update(ptxRef, { 'releaseHold.refundIds': FieldValue.arrayUnion(input.refundId), updatedAt: FieldValue.serverTimestamp() })
    }
  })
}

/**
 * The gateway REFUSED the refund (an explicit refusal or a 'failed' answer): no money moved. The reservation is
 * released, and a hold this operation placed is lifted when nothing else needs it (no refund on it, no operation in
 * flight, no independent hold). Idempotent; an operation already linked to a refund is never failed here.
 */
export async function failOperationAtInitiation(input: { orderId: string; registrationId: string; operationId: string; reason: string }): Promise<void> {
  const intentRef = adminDb.collection('paymentIntents').doc(input.orderId)
  const ptxRef = adminDb.collection('platformTransactions').doc(`ptx_${input.registrationId}`)
  await adminDb.runTransaction(async tx => {
    const [intentSnap, ptxSnap] = await Promise.all([tx.get(intentRef), tx.get(ptxRef)])
    const ops = readOperations(intentSnap.get('refundOperations'))
    const op = ops.find(o => o.operationId === input.operationId)
    if (!op || op.status !== 'initiating') return
    tx.update(intentRef, {
      [`refundOperations.${input.operationId}.status`]: 'failed',
      [`refundOperations.${input.operationId}.failureReason`]: input.reason.slice(0, 300),
      refundOpsInFlight: ops.some(o => o.operationId !== input.operationId && isInFlight(o)),   // PL-A5 · P2-02
      updatedAt: FieldValue.serverTimestamp(),
    })
    const ptx = ptxSnap.exists ? ptxSnap.data() as Record<string, unknown> : null
    const hold = ptx?.releaseHold as { placedBy?: unknown; refundIds?: unknown; refundOperationIds?: unknown } | undefined
    if (!ptx || !hold) return
    const remainingOpIds = (Array.isArray(hold.refundOperationIds) ? hold.refundOperationIds.map(String) : []).filter(id => id !== input.operationId)
    const refundIds = Array.isArray(hold.refundIds) ? hold.refundIds : []
    const othersInFlight = ops.some(o => o.operationId !== input.operationId && isInFlight(o))
    if (hold.placedBy !== 'refund_operation' || remainingOpIds.length > 0 || refundIds.length > 0 || othersInFlight) {
      tx.update(ptxRef, { 'releaseHold.refundOperationIds': FieldValue.arrayRemove(input.operationId), updatedAt: FieldValue.serverTimestamp() })
      return
    }
    const disputes = !!ptx.disputeHolds && typeof ptx.disputeHolds === 'object' && Object.keys(ptx.disputeHolds as object).length > 0
    const independent = disputes || INDEPENDENT_HOLD_FIELDS.some(k => !!ptx[k])
    tx.update(ptxRef, {
      releaseHold: FieldValue.delete(),
      ...(ptx.releaseStatus === 'held' && !independent ? { releaseStatus: 'pending' } : {}),
      [`releaseHoldHistory.refund_operation_failed_${input.operationId}`]: {
        outcome: 'lifted_refund_not_issued', by: 'system:refund_operation', at: FieldValue.serverTimestamp(), reason: input.reason.slice(0, 300),
      },
      updatedAt: FieldValue.serverTimestamp(),
    })
  })
}

/**
 * P1-B review · record — durably, BEFORE the gateway call — that this operation's refund may reach the gateway. Only an
 * operation still 'initiating' and leased to this caller is marked. Returns false when it could not be recorded: the
 * caller must then NOT call the gateway (fail closed — a later retry would not know a call may have happened).
 */
export async function markGatewayAttempt(input: { orderId: string; operationId: string }): Promise<boolean> {
  const intentRef = adminDb.collection('paymentIntents').doc(input.orderId)
  try {
    return await adminDb.runTransaction(async tx => {
      const op = readOperations((await tx.get(intentRef)).get('refundOperations')).find(o => o.operationId === input.operationId)
      if (!op || op.status !== 'initiating') return false
      tx.update(intentRef, { [`refundOperations.${input.operationId}.gatewayAttemptedAtMs`]: Date.now(), updatedAt: FieldValue.serverTimestamp() })
      return true
    })
  } catch (err) {
    console.error('[refund-operation] attempt marker not written — the gateway is not called:', { operationId: input.operationId, err })
    return false
  }
}

/**
 * P1-B review · a gateway event (refund.created / refund.processed) carries this operation's id in its notes: link the
 * refund to the operation (initiating → initiated). The amount must match; a refund already linked to the operation is
 * kept; a different refund for an already-linked operation is never re-pointed. Idempotent.
 */
export async function linkOperationFromGateway(input: { orderId: string; registrationId: string; operationId: string; refundId: string; amountPaise: number }): Promise<'linked' | 'already' | 'not_applicable'> {
  const intentRef = adminDb.collection('paymentIntents').doc(input.orderId)
  const ptxRef = adminDb.collection('platformTransactions').doc(`ptx_${input.registrationId}`)
  return adminDb.runTransaction(async tx => {
    const [intentSnap, ptxSnap] = await Promise.all([tx.get(intentRef), tx.get(ptxRef)])
    if (intentSnap.get('registrationId') !== input.registrationId) return 'not_applicable'
    const op = readOperations(intentSnap.get('refundOperations')).find(o => o.operationId === input.operationId)
    if (!op || op.amountPaise !== input.amountPaise) return 'not_applicable'
    if (op.refundId) return op.refundId === input.refundId ? 'already' : 'not_applicable'
    if (op.status !== 'initiating') return 'not_applicable'
    tx.update(intentRef, {
      [`refundOperations.${input.operationId}.status`]: 'initiated',
      [`refundOperations.${input.operationId}.refundId`]: input.refundId,
      [`refundOperations.${input.operationId}.linkedBy`]: 'gateway_event',
      updatedAt: FieldValue.serverTimestamp(),
    })
    const hold = ptxSnap.exists ? ptxSnap.get('releaseHold') as { placedBy?: unknown } | undefined : undefined
    if (hold?.placedBy === 'refund_operation') tx.update(ptxRef, { 'releaseHold.refundIds': FieldValue.arrayUnion(input.refundId), updatedAt: FieldValue.serverTimestamp() })
    return 'linked'
  })
}

export type ConcludeUnresolvedResult =
  | { ok: true; operation: RefundOperation }
  | { ok: false; status: number; code: string; error: string }

/**
 * P1-B review · SUPER ADMIN — release an operation whose gateway call was attempted but whose refund cannot be found,
 * ONLY on strong evidence that no refund was created (the caller read the gateway OUTSIDE this transaction:
 * evaluateNoRefundEvidence). In one transaction: the operation is still unresolved (attempted, not linked); it ends
 * 'failed' with the evidence; a FINAL operation's refund_pending claim is released (the registration back to paid);
 * a hold this operation placed is lifted when nothing else needs it. Never sends anything.
 */
export async function concludeUnresolvedOperation(input: {
  orderId: string; registrationId: string; operationId: string; adminUid: string; reason: string; evidence: NoRefundEvidence
}): Promise<ConcludeUnresolvedResult> {
  const fail = (status: number, code: string, error: string) => ({ ok: false as const, status, code, error })
  if (!input.evidence.ok) return fail(409, 'NO_STRONG_EVIDENCE', `The gateway does not prove that no refund was created (${input.evidence.why}). The refund stays reserved.`)
  const evidence = input.evidence
  const intentRef = adminDb.collection('paymentIntents').doc(input.orderId)
  const regRef = adminDb.collection('registrations').doc(input.registrationId)
  const ptxRef = adminDb.collection('platformTransactions').doc(`ptx_${input.registrationId}`)
  return adminDb.runTransaction<ConcludeUnresolvedResult>(async tx => {
    const [intentSnap, regSnap, ptxSnap] = await Promise.all([tx.get(intentRef), tx.get(regRef), tx.get(ptxRef)])
    const ops = readOperations(intentSnap.get('refundOperations'))
    const op = ops.find(o => o.operationId === input.operationId)
    if (!op) return fail(404, 'NOT_FOUND', 'Refund operation not found.')
    if (op.status !== 'initiating' || op.refundId) return fail(409, 'NOT_UNRESOLVED', `This refund operation is ${op.status}${op.refundId ? ` (refund ${op.refundId})` : ''} — nothing to conclude.`)
    if (op.leaseUntilMs > Date.now()) return fail(409, 'REFUND_IN_PROGRESS', 'This refund is being sent right now.')
    const now = FieldValue.serverTimestamp()
    tx.update(intentRef, {
      [`refundOperations.${op.operationId}.status`]: 'failed',
      [`refundOperations.${op.operationId}.failureReason`]: 'concluded: the gateway shows no refund for this operation',
      [`refundOperations.${op.operationId}.concluded`]: { by: input.adminUid, reason: input.reason.slice(0, 500), atMs: Date.now(), evidence },
      refundOpsInFlight: ops.some(o => o.operationId !== op.operationId && isInFlight(o)),        // PL-A5 · P2-02
      updatedAt: now,
    })
    const claim = regSnap.get('refundClaim') as { operationId?: unknown } | undefined
    if (op.kind === 'final' && regSnap.get('paymentStatus') === 'refund_pending' && claim?.operationId === op.operationId) {
      tx.update(regRef, { paymentStatus: 'paid', refundClaim: FieldValue.delete(), updatedAt: now })
    }
    const ptx = ptxSnap.exists ? ptxSnap.data() as Record<string, unknown> : null
    const hold = ptx?.releaseHold as { placedBy?: unknown; refundIds?: unknown; refundOperationIds?: unknown } | undefined
    if (ptx && hold) {
      const remainingOpIds = (Array.isArray(hold.refundOperationIds) ? hold.refundOperationIds.map(String) : []).filter(id => id !== op.operationId)
      const othersInFlight = ops.some(o => o.operationId !== op.operationId && isInFlight(o))
      const refundIds = Array.isArray(hold.refundIds) ? hold.refundIds : []
      if (hold.placedBy === 'refund_operation' && remainingOpIds.length === 0 && refundIds.length === 0 && !othersInFlight) {
        const disputes = !!ptx.disputeHolds && typeof ptx.disputeHolds === 'object' && Object.keys(ptx.disputeHolds as object).length > 0
        const independent = disputes || INDEPENDENT_HOLD_FIELDS.some(k => !!ptx[k])
        tx.update(ptxRef, {
          releaseHold: FieldValue.delete(),
          ...(ptx.releaseStatus === 'held' && !independent ? { releaseStatus: 'pending' } : {}),
          [`releaseHoldHistory.refund_operation_concluded_${op.operationId}`]: { outcome: 'lifted_no_gateway_refund', by: input.adminUid, at: now, evidence },
          updatedAt: now,
        })
      } else if (Array.isArray(hold.refundOperationIds)) {
        tx.update(ptxRef, { 'releaseHold.refundOperationIds': FieldValue.arrayRemove(op.operationId), updatedAt: now })
      }
    }
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: 'registration.refund_request_outcome', entityType: 'registration',
      entityId: input.registrationId, reason: input.reason, before: { operationStatus: 'initiating' }, after: { operationStatus: 'failed' },
      metadata: { outcome: 'refund_operation_concluded_no_gateway_refund', operationId: op.operationId, amountPaise: op.amountPaise, kind: op.kind, evidence },
      correlation: { registrationId: input.registrationId, orderId: input.orderId },
    })
    return { ok: true, operation: { ...op, status: 'failed' } }
  })
}
