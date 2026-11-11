// Records a payment that failed webhook-side integrity verification
// (amount / currency / order mismatch) for manual review. Server-only.
//
// Writing this record never throws into the caller — flagging must not block the
// safe "do not process" path. The presence of a suspiciousPayments document is
// the signal for an operator to investigate; nothing downstream auto-acts on it.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb }    from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'

export interface SuspiciousPaymentInput {
  // 'media_credits' added by MC-04. Purely additive: nothing switches on this union, and
  // the operations runbook reads the collection without discriminating on source.
  source:               'registration' | 'donation' | 'wallet_topup' | 'license' | 'media_credits'
  reason:               string            // e.g. 'amount_mismatch', 'amount_or_order_mismatch'
  paymentId?:           string
  orderId?:             string
  entityId?:            string            // registrationId / donationId / topup uid
  expectedAmountPaise?: number
  actualAmountPaise?:   number
  expectedCurrency?:    string
  actualCurrency?:      string
  expectedOrderId?:     string
  actualOrderId?:       string
}

/**
 * OP-A2 · PAY-5 — the deterministic record id for a payment-bound flag: one record per (source, reason, payment), so
 * a webhook redelivery / sweep re-run of the same refusal never duplicates it. Null when there is no payment id.
 */
export function suspiciousPaymentKey(input: Pick<SuspiciousPaymentInput, 'source' | 'reason' | 'paymentId'>): string | null {
  if (!input.paymentId) return null
  return `${input.source}__${input.reason}__${input.paymentId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 400)
}

/**
 * OP-A2 · PAY-5 — the DURABLE form of flagSuspiciousPayment, for a caller whose only safe answer depends on the flag
 * actually existing (a webhook about to acknowledge a captured-but-refused payment). Idempotent (deterministic id,
 * create-if-absent in a transaction). Returns true when the record exists after the call (written now or already
 * present), false when it could not be written — the caller then must NOT acknowledge (answer non-2xx so the
 * gateway redelivers). Never throws.
 */
export async function recordSuspiciousPayment(input: SuspiciousPaymentInput): Promise<boolean> {
  const key = suspiciousPaymentKey(input)
  const clean: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) if (v !== undefined) clean[k] = v
  try {
    let created = false
    if (key) {
      const ref = adminDb.collection('suspiciousPayments').doc(key)
      await adminDb.runTransaction(async tx => {
        created = false
        if ((await tx.get(ref)).exists) return
        tx.set(ref, { ...clean, reviewed: false, createdAt: FieldValue.serverTimestamp() })
        created = true
      })
    } else {
      await adminDb.collection('suspiciousPayments').add({ ...clean, reviewed: false, createdAt: FieldValue.serverTimestamp() })
      created = true
    }
    if (created) captureFinancialError(`suspicious_payment:${input.reason}`, { scope: 'flagSuspiciousPayment.flagged', detail: 'PAYMENT FLAGGED — manual review needed', ...input })
    return true
  } catch (e) {
    captureFinancialError(e, { scope: 'flagSuspiciousPayment.persist_failed', detail: 'CRITICAL: failed to record suspicious payment', source: input.source, reason: input.reason, paymentId: input.paymentId })
    return false
  }
}

export async function flagSuspiciousPayment(input: SuspiciousPaymentInput): Promise<void> {
  try {
    // Drop undefined fields — Firestore rejects undefined values.
    const clean: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input)) if (v !== undefined) clean[k] = v

    await adminDb.collection('suspiciousPayments').add({
      ...clean,
      reviewed:  false,
      createdAt: FieldValue.serverTimestamp(),
    })
    captureFinancialError(`suspicious_payment:${input.reason}`, { scope: 'flagSuspiciousPayment.flagged', detail: 'PAYMENT FLAGGED — manual review needed', ...input })
  } catch (e) {
    captureFinancialError(e, { scope: 'flagSuspiciousPayment.persist_failed', detail: 'CRITICAL: failed to record suspicious payment', source: input.source, reason: input.reason, paymentId: input.paymentId })
  }
}
