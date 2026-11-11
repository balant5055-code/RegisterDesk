// P1-B review · the SAFE way out for a refund operation whose gateway call was attempted but whose outcome cannot be
// established (the response was lost and no refund naming it has been seen). Server-only. READS the gateway, never
// calls its refund API (refundCallSiteBoundary): nothing is sent, created or retried here.
//
// Razorpay offers no lookup by notes / receipt, and the SDK refund call takes no idempotency key. Two independent reads
// must agree (evaluateNoRefundEvidence): the payment's refund list (requested at its maximum page size) shows no refund
// naming the operation, and the payment's own amount_refunded counter equals the live refunds that list shows. Razorpay's
// documentation does not establish whether amount_refunded includes PENDING refunds or how promptly either read reflects
// a new refund, so these checks can only REFUTE "no refund" — they are necessary, not sufficient. The conclusion also
// requires the Super Admin to attest that the Razorpay Dashboard shows no refund for this operation (dashboardVerified),
// with a reason and a confirmation. Anything weaker keeps the operation reserved. Never automatic; nothing is sent.

import { razorpay } from '@/lib/razorpay/client'
import { adminDb } from '@/lib/firebase/admin'
import { evaluateNoRefundEvidence, readOperations, REFUND_LIST_COUNT, type NoRefundEvidence } from '@/lib/refunds/refundOperations'
import { concludeUnresolvedOperation, type ConcludeUnresolvedResult } from '@/lib/refunds/refundOperationStore'

export async function gatherNoRefundEvidence(paymentId: string, operationId: string, attemptedAtMs: number | null): Promise<NoRefundEvidence> {
  let listing: unknown = null, payment: unknown = null
  try { listing = await razorpay.payments.fetchMultipleRefund(paymentId, { count: REFUND_LIST_COUNT }) } catch { return { ok: false, why: 'listing_unreadable' } }
  try { payment = await razorpay.payments.fetch(paymentId) } catch { return { ok: false, why: 'payment_unreadable' } }
  return evaluateNoRefundEvidence({ operationId, attemptedAtMs, nowMs: Date.now(), listing, payment, listingLimit: REFUND_LIST_COUNT })
}

/** Conclude ONE unresolved operation of a registration's payment, on fresh gateway evidence. */
export async function concludeOperationWithGatewayEvidence(input: {
  registrationId: string; operationId: string; adminUid: string; reason: string
  /** the Super Admin attests the Razorpay Dashboard shows NO refund (any status) for this payment's operation */
  dashboardVerified: boolean
}): Promise<ConcludeUnresolvedResult> {
  if (input.dashboardVerified !== true) {
    return { ok: false, status: 400, code: 'DASHBOARD_VERIFICATION_REQUIRED', error: 'Check the payment in the Razorpay Dashboard first, and confirm that it shows no refund for this request (including pending refunds).' }
  }
  const intents = await adminDb.collection('paymentIntents').where('registrationId', '==', input.registrationId).limit(1).get()
  if (intents.empty) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Payment record not found.' }
  const intent = intents.docs[0]
  const paymentId = intent.get('paymentId')
  if (typeof paymentId !== 'string' || !paymentId) return { ok: false, status: 409, code: 'NO_PAYMENT_ID', error: 'The payment id is not recorded.' }
  const op = readOperations(intent.get('refundOperations')).find(o => o.operationId === input.operationId)
  if (!op) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Refund operation not found.' }
  if (op.status !== 'initiating' || op.refundId) return { ok: false, status: 409, code: 'NOT_UNRESOLVED', error: `This refund operation is ${op.status} — nothing to conclude.` }
  const evidence = await gatherNoRefundEvidence(paymentId, op.operationId, op.gatewayAttemptedAtMs ?? null)
  return concludeUnresolvedOperation({ orderId: intent.id, registrationId: input.registrationId, operationId: op.operationId, adminUid: input.adminUid, reason: input.reason,
    evidence: evidence.ok ? { ...evidence, dashboardVerifiedBy: input.adminUid } as NoRefundEvidence : evidence })
}
