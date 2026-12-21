// RD-E360-P5 — is this order's captured payment HELD for Super Admin review, and how far has that review got? READ ONLY.
//
// The authority is the record settlement itself writes: the intent's `capturedHold` pointer and its failedRefunds
// document (lib/payments/settleCapturedRegistration · parkCapturedPayment), then that document's own lifecycle
// (app/api/admin/failed-refunds). An intent merely marked `registration_failed` is NOT a hold: a declined payment looks
// the same and stays retryable.

import { adminDb } from '@/lib/firebase/admin'
import type { PaymentIntentRecord } from '@/lib/firebase/firestore/paymentIntents'

export type HeldPaymentPhase =
  /** Captured, not registered, waiting for an administrator's decision. */
  | 'awaiting_review'
  /** An administrator approved the refund; the gateway has not confirmed all of it yet. */
  | 'refund_in_progress'
  /** The whole payment went back. Nothing is held any more. */
  | 'refunded'

type Doc = Record<string, unknown>
const obj = (v: unknown): Doc => (v && typeof v === 'object' ? v as Doc : {})

/** PURE — null when the order has no hold. Anything unrecognised reads as still awaiting review, never as released. */
export function heldPaymentPhase(intent: Doc, hold: Doc | null): HeldPaymentPhase | null {
  const pointer = obj(intent.capturedHold)
  if (intent.status === 'paid' || (!pointer.holdId && !hold)) return null

  const amount = typeof intent.amount === 'number' ? intent.amount : Infinity
  // Refunded: the refund route's result on the intent, or the gateway's own confirmation stamped by the webhook.
  if (intent.refundStatus === 'processed' && (typeof intent.refundAmount !== 'number' || intent.refundAmount >= amount)) return 'refunded'
  const paymentId = pointer.paymentId ?? hold?.paymentId
  const confirmed = Object.values(obj(intent.preSettlementRefunds)).map(obj)
    .filter(r => r.status === 'processed' && r.conflict !== true && r.paymentId === paymentId && typeof r.amountPaise === 'number')
    .reduce((sum, r) => sum + (r.amountPaise as number), 0)
  if (confirmed >= amount) return 'refunded'
  // Closed by an administrator on verified evidence that the gateway refunded it in full.
  if (hold?.status === 'resolved' && obj(hold.reviewEvidence).kind === 'refunded_at_gateway') return 'refunded'

  const status = hold?.status
  return status === 'open' || status === 'pending' || status === 'retrying' || status === 'retried' ? 'refund_in_progress' : 'awaiting_review'
}

/** Throws when the record cannot be read: the caller must answer "unknown", never "you may pay again". */
export async function readHeldPaymentPhase(orderId: string, intent: PaymentIntentRecord): Promise<HeldPaymentPhase | null> {
  const data = intent as unknown as Doc
  const pointer = obj(data.capturedHold).holdId
  // Holds recorded before the pointer existed are found by their deterministic ids, as settlement finds them.
  const ids = typeof pointer === 'string' && pointer ? [pointer] : [`settlement_hold_${orderId}`, `duplicate_hold_${orderId}`]
  const snaps = await adminDb.getAll(...ids.map(id => adminDb.collection('failedRefunds').doc(id)))
  return heldPaymentPhase(data, snaps.find(s => s.exists)?.data() ?? null)
}
