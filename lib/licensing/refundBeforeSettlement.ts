// OP-A3 · PAY-9 (final verification) — the IN-TRANSACTION check that closes the capture / refund race. Server-only;
// depends only on Firestore (safe to import from the activation transactions without an import cycle).
//
// Every licence-family ACTIVATION transaction (activateLicenseOrder, applyCapacityChange, activateAddonOrder) reads the
// payment's gateway-refund totals (gatewayRefundPayments/{paymentId} — the document the refund webhook's recorder WRITES
// in its own transaction) and refuses when the payment is fully refunded, or would be by a refund still pending. Because
// both transactions touch that one document, Firestore serialises them:
//   refund recorded FIRST  ⇒ the activation reads it and THROWS RefundedBeforeSettlementError — nothing is granted
//                            (no capacity, no units, no paid order). Every caller treats the throw as transient
//                            (webhook ⇒ 'retry', sweep ⇒ unresolved, confirm ⇒ 5xx); its next attempt meets the PAY-9
//                            guard, which records the refused capture for review and stops.
//   activation FIRST       ⇒ a genuine capture-before-refund: the entitlement existed until the refund; the refund's
//                            arrival then reaches the PAID order through LIC-1 (a hold on new seats / unused units).
// There is therefore no interval in which a refunded payment's entitlement can be consumed.

import { adminDb } from '@/lib/firebase/admin'

export const GATEWAY_REFUND_PAYMENTS_COLLECTION = 'gatewayRefundPayments'
const ID = /^[A-Za-z0-9_-]{1,128}$/

export type PreSettlementRefund = 'none' | 'partial' | 'full' | 'pending_full'

/** PURE — what the refunds of a payment mean for activating the order it paid. */
export function classifyPreSettlementRefund(a: {
  chargedPaise: number | null; processedPaise: number; pendingPaise: number
  /** the gateway's own view, when the path just fetched the payment */
  gateway?: { status?: string | null; amountRefundedPaise?: number | null } | null
}): PreSettlementRefund {
  const gwRefunded = typeof a.gateway?.amountRefundedPaise === 'number' && a.gateway.amountRefundedPaise > 0 ? a.gateway.amountRefundedPaise : 0
  const refunded = Math.max(a.processedPaise, gwRefunded)
  const charged = typeof a.chargedPaise === 'number' && a.chargedPaise > 0 ? a.chargedPaise : null
  if (a.gateway?.status === 'refunded') return 'full'
  if (charged !== null && refunded >= charged) return 'full'
  if (charged !== null && refunded + Math.max(0, a.pendingPaise) >= charged && a.pendingPaise > 0) return 'pending_full'
  if (refunded > 0) return 'partial'
  return 'none'
}

export class RefundedBeforeSettlementError extends Error {
  readonly code = 'REFUNDED_BEFORE_SETTLEMENT' as const
  constructor(readonly paymentId: string, readonly refund: 'full' | 'pending_full') {
    super(`REFUNDED_BEFORE_SETTLEMENT:${paymentId}:${refund}`)
  }
}

/**
 * Inside an activation transaction, BEFORE any write: throws RefundedBeforeSettlementError when the payment's recorded
 * refunds cover the charge (processed, or pending). A partial refund proceeds (LIC-1 policy: Super Admin review after
 * activation). No payment id ⇒ nothing to check (a free / coupon-only activation).
 */
export async function txnAssertNotRefundedBeforeSettlement(txn: FirebaseFirestore.Transaction, paymentId: string | null | undefined, chargedPaise: number | null): Promise<void> {
  if (!paymentId || !ID.test(paymentId)) return
  const d = (await txn.get(adminDb.collection(GATEWAY_REFUND_PAYMENTS_COLLECTION).doc(paymentId))).data() ?? {}
  const t = (d.totals ?? {}) as { processedPaise?: unknown; pendingPaise?: unknown }
  const refund = classifyPreSettlementRefund({
    chargedPaise, processedPaise: typeof t.processedPaise === 'number' ? t.processedPaise : 0, pendingPaise: typeof t.pendingPaise === 'number' ? t.pendingPaise : 0,
  })
  if (refund === 'full' || refund === 'pending_full') throw new RefundedBeforeSettlementError(paymentId, refund)
}
