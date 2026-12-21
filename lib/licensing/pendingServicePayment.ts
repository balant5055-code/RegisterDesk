// CERT-P1 · what happened to an EARLIER, unfinished service payment? Server-only.
//
// Asked before anything new is sold: the browser may have closed, lost its connection or missed the confirmation, so only
// Razorpay and the stored order can answer. One call looks the order's payments up and:
//
//   captured              → settles them through the SAME guarded settlement the webhook and the recovery sweep use
//                           (exactly once; a payment that cannot be applied is held for review) ⇒ 'applied' / 'held'
//   authorised / started  → 'in_progress' — money may still arrive
//   no trustworthy answer → 'unknown'
//   nothing on it         → 'clear' — the only answer after which a checkout may be reused or replaced
//
// Never creates an order, never refunds, and takes no amount or quantity from a caller.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { scheduleServicePurchaseNotification } from '@/lib/notifications/servicePurchase'
import { EVENT_LICENSES_COLLECTION, LICENSE_ORDERS_COLLECTION, capacityOrderDocId, isCapacityChangePurpose, type LicenseOrderDoc } from './schema'
import { fetchOrderPayments, lookupPaymentsWithTimeout, LOOKUP_TIMEOUT_MS, type GatewayPayment } from './serviceOrderSweep'
import { settleServiceOrderCaptureGuarded } from './captureAfterRefund'
import { LICENCE_CHECKOUT_TTL_MS, millisOfTs } from './licenceOrderExpiry'
import { ledgerRef } from './serviceAllowanceLedger'
import { EARLIER_PAYMENT_APPLIED_MESSAGE, isOpenOrderSelling } from './openServiceOrders'
import { SERVICE_KINDS, type ServiceKind } from './serviceAllowances'

export type PendingPaymentState = 'clear' | 'in_progress' | 'unknown' | 'applied' | 'held'

/**
 * PURE — the state of an order from its gateway payments, before any settlement. A payment the customer STARTED
 * ('created') counts as in progress for the checkout window; after that Razorpay has failed it, and money that still
 * arrives is held (superseded order). An unrecognised status is never read as "nothing paid".
 */
export function classifyPayments(payments: readonly GatewayPayment[], orderCreatedMs: number | null, nowMs: number): 'captured' | 'in_progress' | 'unknown' | 'clear' {
  if (payments.some(p => p.status === 'captured')) return 'captured'
  if (payments.some(p => p.status === 'authorized')) return 'in_progress'
  if (payments.some(p => !['created', 'failed', 'refunded'].includes(p.status))) return 'unknown'
  const recent = payments.some(p => {
    if (p.status !== 'created') return false
    const started = p.createdAtMs ?? orderCreatedMs
    return started === null || nowMs < started + LICENCE_CHECKOUT_TTL_MS
  })
  return recent ? 'in_progress' : 'clear'
}

export interface PendingPaymentResult {
  state: PendingPaymentState
  /** The same Razorpay order may be handed out again ('clear', and no payment on it was ever captured). */
  reusable: boolean
}
const R = (state: PendingPaymentState, reusable = false): PendingPaymentResult => ({ state, reusable })

type StoredOrder = LicenseOrderDoc & { manualRefundHoldId?: unknown; [k: string]: unknown }
const readOrder = async (orderId: string): Promise<StoredOrder | null> => {
  const s = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(orderId).get()
  return s.exists ? { ...s.data(), orderId: s.id } as StoredOrder : null
}

/** The caller has established that the order belongs to its workspace. Never throws. */
export async function resolvePendingServicePayment(orderId: string, nowMs = Date.now()): Promise<PendingPaymentResult> {
  try {
    const o = await readOrder(orderId)
    if (!o) return R('clear')
    if (o.status === 'paid') return R('applied')
    if (o.status !== 'created') return R(o.manualRefundHoldId ? 'held' : 'clear')
    if (!o.razorpayOrderId) return R('clear', true)
    const rzp = o.razorpayOrderId
    const found = await lookupPaymentsWithTimeout(() => fetchOrderPayments(rzp), LOOKUP_TIMEOUT_MS)
    if (found.state !== 'ok') return R('unknown')
    const c = classifyPayments(found.payments, millisOfTs(o.createdAt), nowMs)
    if (c === 'clear') return R('clear', !found.payments.some(p => p.status === 'refunded'))
    if (c !== 'captured') return R(c)

    // The payment for exactly this order first, so a stray capture is the one held — the sweep's order.
    const expected = Math.max(0, o.razorpayAmountPaise ?? 0)
    const exact = (p: GatewayPayment) => Number(p.amount === expected && p.currency === 'INR')
    const captured = found.payments.filter(p => p.status === 'captured').sort((a, b) => exact(b) - exact(a))
    let applied = false, held = false
    for (const p of captured) {
      const fresh = await readOrder(orderId)
      if (!fresh) return R('unknown')
      const s = await settleServiceOrderCaptureGuarded({
        order: fresh, razorpayOrderId: rzp, paymentId: p.id, amountPaise: p.amount, currency: p.currency,
        gatewayStatus: 'captured', source: 'self_heal',
      })
      if (s.kind === 'applied' || s.kind === 'already_applied') applied = true
      else if (s.kind === 'held') held = true
    }
    if (applied) { scheduleServicePurchaseNotification(orderId); return R('applied') }
    return R(held ? 'held' : 'unknown')
  } catch (err) {
    // Every settlement is one transaction, so nothing is half-applied; the webhook and the sweep still own the payment.
    captureFinancialError(err, { scope: 'license.pending_payment_check', orderId })
    return R('unknown')
  }
}

/** The event's one open capacity order, when it carries any of `services` (the second kind of order that can sell them). One
 *  still being prepared (no Razorpay order yet) is left to the transaction that reserves the next order. */
export async function pendingCapacityOrderSelling(slug: string, organizerUid: string, services: readonly ServiceKind[] = SERVICE_KINDS): Promise<StoredOrder | null> {
  const seq = (await adminDb.collection(EVENT_LICENSES_COLLECTION).doc(slug).get()).get('capacityOpSeq')
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return null
  const o = await readOrder(capacityOrderDocId(slug, seq))
  if (!o || !isOpenOrderSelling(o, organizerUid, services) || !isCapacityChangePurpose(o.purpose)) return null
  return o.razorpayOrderId || o.settlementMode === 'free_coupon' ? o : null
}

/** Is there an unfinished order for any of `services` on this event? A read only: nothing is looked up, settled or closed. */
export async function hasOpenOrderSelling(pendingAddonOrderId: string | null | undefined, slug: string | null, organizerUid: string, services: readonly ServiceKind[]): Promise<boolean> {
  const [addon, capacity] = await Promise.all([
    pendingAddonOrderId ? readOrder(pendingAddonOrderId) : null,
    slug ? pendingCapacityOrderSelling(slug, organizerUid, services) : null,
  ])
  return !!capacity || (!!addon && isOpenOrderSelling(addon, organizerUid, services))
}

/** An unpaid add-on is closed only while it is still exactly that: created, unheld, on the same Razorpay order. */
export async function supersedePendingAddon(order: Pick<LicenseOrderDoc, 'orderId' | 'eventId' | 'razorpayOrderId'>): Promise<boolean> {
  const ref = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(order.orderId)
  return adminDb.runTransaction(async txn => {
    const [cur, led] = await Promise.all([txn.get(ref), txn.get(ledgerRef(order.eventId))])
    const c = cur.exists ? cur.data() as Record<string, unknown> : undefined
    if (!c || c.status !== 'created' || c.manualRefundHoldId != null || c.razorpayOrderId !== order.razorpayOrderId) return false
    txn.set(ref, { status: 'failed', failReason: 'superseded', updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    if (led.exists && led.get('pendingAddonOrderId') === order.orderId) txn.update(ledgerRef(order.eventId), { pendingAddonOrderId: null })
    return true
  })
}

/** The answer for several unfinished payments: the one that most restricts what the organizer may safely do. */
export function strictestPendingState(states: readonly PendingPaymentState[]): PendingPaymentState {
  return (['unknown', 'in_progress', 'held', 'applied'] as const).find(s => states.includes(s)) ?? 'clear'
}

/** The organizer-facing answer for every state that stops a new payment (null: nothing stops it). */
export function pendingPaymentRefusal(state: PendingPaymentState): { code: string; message: string } | null {
  switch (state) {
    case 'clear': return null
    case 'in_progress': return { code: 'PAYMENT_PROCESSING',
      message: 'An earlier payment for this event is still being processed, so no new payment was started. Please don’t pay again — wait a few minutes, then check the payment status.' }
    case 'unknown': return { code: 'PAYMENT_PROCESSING',
      message: 'We couldn’t confirm what happened to your earlier payment, so no new payment was started. Please don’t pay again — wait a few minutes, then check the payment status.' }
    case 'applied': return { code: 'EARLIER_PAYMENT_APPLIED',
      message: EARLIER_PAYMENT_APPLIED_MESSAGE }
    case 'held': return { code: 'EARLIER_PAYMENT_HELD',
      message: 'We received your earlier payment but could not apply it automatically. It is on hold for review by the RegisterDesk team. Please don’t pay for it again.' }
  }
}
