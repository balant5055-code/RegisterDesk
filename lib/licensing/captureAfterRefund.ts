// OP-A3 · PAY-9 — a licence-family payment CAPTURED after (or while) it is refunded must never (re)activate the entitlement
// it bought. Server-only. Used by every licence settlement path: the registration webhook (payment.captured), the browser
// confirms (activation / add-on / capacity), the self-heal on purchase / publish, and both recovery sweeps.
//
// ═══ THE TWO GUARDS ═════════════════════════════════════════════════════════════════════════════════
//   BEFORE activation  guardLicenceCapture — the refunds RegisterDesk recorded for THIS payment (the gateway-refund
//                      records, written by the refund webhook / reconciliation) and, where the path just fetched the
//                      payment from Razorpay, the gateway's own refund state:
//                        full refund (processed ≥ charged, or Razorpay status `refunded`) ........ REFUSED
//                        a refund still PENDING that would cover the charge ....................... REFUSED (ambiguous)
//                        a PARTIAL processed refund .............. proceeds (LIC-1 policy: partial ⇒ Super Admin review)
//                        nothing refunded ...................................................... proceeds
//                      A refused capture changes NOTHING about the order's state (it stays `created`, so it can never
//                      be read as paid) and creates NO refund hold (the money is already back): it records a marker
//                      (`captureAfterRefund`, review open) for the Super Admin, idempotently.
//   AFTER activation   settleRefundsAfterActivation — every PROCESSED refund recorded for the payment is fed into the
//                      LIC-1 reversal recorder (idempotent per refund). This closes the race in which the refund is
//                      recorded while the order is still `created` (the recorder ignores unpaid orders) and the capture
//                      then activates it: whichever side commits second sees the other, so the activated order always
//                      ends up held (full refund) or under review (partial).
// Out-of-order / delayed events: a capture event that arrives after its refund meets the recorded refund (guard); a
// refund that arrives after the activation meets a PAID order (LIC-1). Duplicate captures and refunds are idempotent
// (the order's own status gates activation; the marker and the reversal are keyed by payment / refund).
// Badge orders (purchase disabled) are left to their own settlement and are not guarded here.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { stageAdminAudit } from '@/lib/admin/audit'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { LICENSE_ORDERS_COLLECTION } from './schema'
import { recordLicencePaymentReversal } from './licencePaymentReversal'
import { recoverLicensePaymentCaptured, type LicenceRecoveryVia, type LicenseRecovery } from './licencePaymentRecovery'
import { settleServiceOrderCapture, type CapturedPaymentInput, type ServiceOrderSettlement } from './serviceOrderSettlement'

import { GATEWAY_REFUND_PAYMENTS_COLLECTION as GATEWAY_REFUND_PAYMENTS, RefundedBeforeSettlementError, classifyPreSettlementRefund, type PreSettlementRefund } from './refundBeforeSettlement'

export { classifyPreSettlementRefund, RefundedBeforeSettlementError, type PreSettlementRefund }

const ID = /^[A-Za-z0-9_-]{1,128}$/

/** The refunds RegisterDesk recorded for a payment (the gateway-refund records' per-payment totals). */
export async function recordedRefundsFor(paymentId: string): Promise<{ processedPaise: number; pendingPaise: number; processedRefundIds: string[] }> {
  if (!ID.test(paymentId)) return { processedPaise: 0, pendingPaise: 0, processedRefundIds: [] }
  const d = (await adminDb.collection(GATEWAY_REFUND_PAYMENTS).doc(paymentId).get()).data() ?? {}
  const t = (d.totals ?? {}) as { processedPaise?: unknown; pendingPaise?: unknown }
  const refunds = (d.refunds ?? {}) as Record<string, { status?: unknown }>
  return {
    processedPaise: typeof t.processedPaise === 'number' ? t.processedPaise : 0,
    pendingPaise: typeof t.pendingPaise === 'number' ? t.pendingPaise : 0,
    processedRefundIds: Object.entries(refunds).filter(([, r]) => r?.status === 'processed').map(([id]) => id).sort(),
  }
}

export type CaptureGuard = { proceed: true; refund: PreSettlementRefund } | { proceed: false; refund: 'full' | 'pending_full'; recorded: 'marked' | 'already_marked' | 'order_not_created' }

/**
 * BEFORE activation. Refuses a capture whose payment is fully refunded (or would be by a pending refund) and records the
 * Super Admin marker on the order (idempotent per payment; never a state change, never a hold). Throws on a transient
 * failure (the caller's own retry semantics apply: webhook ⇒ non-2xx ⇒ redelivery).
 */
export async function guardLicenceCapture(input: {
  orderDocId: string; paymentId: string; chargedPaise: number | null; via: string
  gateway?: { status?: string | null; amountRefundedPaise?: number | null } | null
}): Promise<CaptureGuard> {
  const rec = await recordedRefundsFor(input.paymentId)
  const refund = classifyPreSettlementRefund({ chargedPaise: input.chargedPaise, processedPaise: rec.processedPaise, pendingPaise: rec.pendingPaise, gateway: input.gateway })
  if (refund !== 'full' && refund !== 'pending_full') return { proceed: true, refund }
  const orderRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(input.orderDocId)
  const recorded = await adminDb.runTransaction<'marked' | 'already_marked' | 'order_not_created'>(async tx => {
    const o = await tx.get(orderRef)
    if (!o.exists || o.get('status') !== 'created') return 'order_not_created'
    const prev = o.get('captureAfterRefund') as { paymentIds?: string[] } | undefined
    if (prev?.paymentIds?.includes(input.paymentId)) return 'already_marked'
    tx.set(orderRef, {
      captureAfterRefund: {
        paymentIds: [...(prev?.paymentIds ?? []), input.paymentId], refund, processedPaise: rec.processedPaise, pendingPaise: rec.pendingPaise,
        gatewayStatus: input.gateway?.status ?? null, gatewayRefundedPaise: input.gateway?.amountRefundedPaise ?? null,
        detectedBy: input.via, reviewOpen: true, at: FieldValue.serverTimestamp(),
      },
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    return 'marked'
  })
  captureFinancialError(new Error(`licence payment captured after its refund (${refund}) — not activated`), {
    scope: 'licence.capture_after_refund', orderId: input.orderDocId, paymentId: input.paymentId, refund, via: input.via, recorded,
  })
  return { proceed: false, refund, recorded }
}

/**
 * AFTER activation. Feeds every PROCESSED refund recorded for the payment into the LIC-1 reversal recorder (idempotent per
 * refund): a refund recorded while the order was still unpaid reaches the activated entitlement. Never throws (a failure
 * is alerted; the refund webhook's own redelivery and the Super Admin reconcile action remain the backstops).
 */
export async function settleRefundsAfterActivation(paymentId: string, razorpayOrderId?: string | null): Promise<Array<{ refundId: string; outcome: string }>> {
  try {
    const rec = await recordedRefundsFor(paymentId)
    const out: Array<{ refundId: string; outcome: string }> = []
    for (const refundId of rec.processedRefundIds) {
      const r = await recordLicencePaymentReversal({ paymentId, razorpayOrderId: razorpayOrderId ?? null, source: 'refund', refundId })
      out.push({ refundId, outcome: r.kind })
    }
    return out
  } catch (err) {
    captureFinancialError(err, { scope: 'licence.capture_after_refund.post_check_failed', paymentId })
    return []
  }
}

/** The organizer-facing answer of a browser confirm whose payment was refunded (nothing activated, nothing charged). */
export const CAPTURE_AFTER_REFUND_MESSAGE =
  'This payment has already been refunded at Razorpay, so nothing was activated. Please do not pay again — contact RegisterDesk support if you believe this is wrong.'

/**
 * A browser confirm's guard: applies to THIS order's own payment (the same Razorpay order and the order's amount — any
 * other payment is left to the confirm's existing mismatch handling) using the payment the confirm just fetched from
 * Razorpay (its status and amount_refunded) plus the recorded refunds.
 */
export async function guardConfirmCapture(orderDocId: string, paymentId: string, expected: { razorpayOrderId: string | null; amountPaise: number },
  payment: { status?: string; amount?: number; order_id?: string; amount_refunded?: number }): Promise<CaptureGuard> {
  if (!expected.razorpayOrderId || payment.order_id !== expected.razorpayOrderId || payment.amount !== expected.amountPaise) return { proceed: true, refund: 'none' }
  return guardLicenceCapture({
    orderDocId, paymentId, chargedPaise: expected.amountPaise, via: 'confirm',
    gateway: { status: payment.status ?? null, amountRefundedPaise: typeof payment.amount_refunded === 'number' ? payment.amount_refunded : null },
  })
}

// ─── guarded entry points for the two shared settlement functions (their own code is unchanged) ─────────────────

/** recoverLicensePaymentCaptured (webhook + activation sweep), guarded before and checked after. */
export async function recoverLicensePaymentCapturedGuarded(
  razorpayOrderId: string, paymentId: string, amountPaise: number | undefined, currency: string | undefined, via: LicenceRecoveryVia = 'webhook',
): Promise<LicenseRecovery> {
  try {
    const snap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayOrderId', '==', razorpayOrderId).limit(1).get()
    const o = snap.empty ? null : snap.docs[0]
    if (o && o.get('status') === 'created' && o.get('purpose') !== 'print_badges') {
      const charged = typeof o.get('razorpayAmountPaise') === 'number' ? o.get('razorpayAmountPaise') as number : null
      const g = await guardLicenceCapture({ orderDocId: o.id, paymentId, chargedPaise: charged, via })
      if (!g.proceed) return g.recorded === 'order_not_created' ? recoverAndCheck() : 'handled'
    }
  } catch (err) {
    captureFinancialError(err, { scope: 'licence.capture_after_refund.guard_failed', razorpayOrderId, paymentId, via })
    return 'retry'
  }
  return recoverAndCheck()

  async function recoverAndCheck(): Promise<LicenseRecovery> {
    const r = await recoverLicensePaymentCaptured(razorpayOrderId, paymentId, amountPaise, currency, via)
    if (r === 'handled') await settleRefundsAfterActivation(paymentId, razorpayOrderId)
    // A 'retry' may be the in-transaction refusal (a refund recorded between the guard above and the activation commit).
    // Re-run the guard once: if it now refuses, the capture is RECORDED for review and the delivery is complete — no
    // endless redelivery. Any other cause stays 'retry'.
    if (r === 'retry') {
      try {
        const snap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('razorpayOrderId', '==', razorpayOrderId).limit(1).get()
        const o = snap.empty ? null : snap.docs[0]
        if (o && o.get('status') === 'created' && o.get('purpose') !== 'print_badges') {
          const charged = typeof o.get('razorpayAmountPaise') === 'number' ? o.get('razorpayAmountPaise') as number : null
          const g = await guardLicenceCapture({ orderDocId: o.id, paymentId, chargedPaise: charged, via })
          if (!g.proceed && g.recorded !== 'order_not_created') return 'handled'
        }
      } catch (err) {
        captureFinancialError(err, { scope: 'licence.capture_after_refund.guard_failed', razorpayOrderId, paymentId, via })
      }
    }
    return r
  }
}

/** settleServiceOrderCapture (service-order sweep), guarded before and checked after. */
export async function settleServiceOrderCaptureGuarded(input: CapturedPaymentInput): Promise<ServiceOrderSettlement> {
  if (input.gatewayStatus === 'captured' && input.order.status === 'created') {
    const charged = typeof input.order.razorpayAmountPaise === 'number' ? input.order.razorpayAmountPaise : null
    const g = await guardLicenceCapture({ orderDocId: input.order.orderId, paymentId: input.paymentId, chargedPaise: charged, via: input.source })
    if (!g.proceed && g.recorded !== 'order_not_created') return { kind: 'no_action', reason: `capture_after_refund_${g.refund}` }
  }
  let s: ServiceOrderSettlement
  try {
    s = await settleServiceOrderCapture(input)
  } catch (err) {
    // The in-transaction refusal (refund recorded between the guard and the activation commit): record it and stop.
    if (!(err instanceof RefundedBeforeSettlementError)) throw err
    const charged = typeof input.order.razorpayAmountPaise === 'number' ? input.order.razorpayAmountPaise : null
    const g = await guardLicenceCapture({ orderDocId: input.order.orderId, paymentId: input.paymentId, chargedPaise: charged, via: input.source })
    if (!g.proceed && g.recorded !== 'order_not_created') return { kind: 'no_action', reason: `capture_after_refund_${g.refund}` }
    throw err
  }
  if (s.kind === 'applied' || s.kind === 'already_applied') await settleRefundsAfterActivation(input.paymentId, input.razorpayOrderId)
  return s
}

// ─── Super Admin review of a refused capture ───────────────────────────────────────────────────────────────

const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/

/** Orders whose capture was refused because the payment had been refunded (marker review open). */
export async function listCapturesAfterRefund(limit = 50): Promise<Array<{ orderId: string; marker: Record<string, unknown> }>> {
  const q = await adminDb.collection(LICENSE_ORDERS_COLLECTION).where('captureAfterRefund.reviewOpen', '==', true).limit(Math.min(Math.max(limit, 1), 100)).get()
  return q.docs.map(d => ({ orderId: d.id, marker: d.get('captureAfterRefund') as Record<string, unknown> }))
}

/**
 * A Super Admin closes the review of a refused capture (e.g. confirmed the refund at Razorpay). Nothing about money or
 * entitlement changes — the order stays unactivated. Audited in the same transaction; idempotent per requestId.
 */
export async function acknowledgeCaptureAfterRefund(input: { orderId: string; adminUid: string; reason: unknown; requestId: unknown }): Promise<{ ok: true; duplicate: boolean } | { ok: false; status: number; code: string; error: string }> {
  if (!ID.test(input.orderId)) return { ok: false, status: 400, code: 'INVALID_ORDER', error: 'A valid order id is required.' }
  const reason = parseFinancialReason(input.reason)
  if (!reason.ok) return { ok: false, status: 400, code: reason.code, error: reason.error }
  if (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) return { ok: false, status: 400, code: 'INVALID_REQUEST_ID', error: 'A requestId (8–80 letters, digits, _ or -) is required.' }
  const orderRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(input.orderId)
  const auditRef = adminDb.collection('adminAuditLogs').doc(`lic_capture_after_refund_${input.requestId}`)
  return adminDb.runTransaction(async tx => {
    const [a, o] = await Promise.all([tx.get(auditRef), tx.get(orderRef)])
    if (a.exists) return (a.get('metadata') as { orderId?: unknown } | undefined)?.orderId === input.orderId ? { ok: true as const, duplicate: true } : { ok: false as const, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for another order.' }
    const m = o.exists ? o.get('captureAfterRefund') as Record<string, unknown> | undefined : undefined
    if (!m) return { ok: false as const, status: 404, code: 'NO_MARKER', error: 'No refused capture is recorded for this order.' }
    tx.set(orderRef, { captureAfterRefund: { reviewOpen: false, reviewedBy: input.adminUid, reviewedReason: reason.reason, reviewedAt: FieldValue.serverTimestamp() }, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: 'license.capture_after_refund_reviewed', entityType: 'license', entityId: input.orderId,
      reason: reason.reason, metadata: { orderId: input.orderId, requestId: input.requestId, paymentIds: m.paymentIds ?? [], refund: m.refund ?? null },
      correlation: { orderId: input.orderId },
    }, auditRef.id)
    return { ok: true as const, duplicate: false }
  })
}
