// Financial remediation · Phase 7 (P2-9) — the event's OTHER orders during a licence refund. Server-only.
//
// A licence refund returns the ACTIVATION order (lic_{draftId}) and retires only that order's unused units.
// Every other order of the event — capacity changes (cap_{slug}_{n}) and add-ons (add_{draftId}_{ts}) —
// is a separate payment with its own entitlement. After the licence is refunded the event can no longer
// sell or use what those orders bought, so a licence refund must not run while any of them still holds
// an entitlement, an unsettled capture or an unexplained gateway refund (policy option B, chosen for
// Phase 7). Nothing here refunds, retires, moves or carries forward anything: each order gets ONE clear
// state; a blocking state refuses the licence refund into the existing Super Admin review state; the
// release is the order being legitimately resolved (refunded, consumed, held, or a recorded Super Admin
// resolution — resolveOtherOrderForLicenceRefund in licenseAdminService).
//
//   state                        blocking  meaning
//   resolved_refunded            no        the order is refunded
//   resolved_by_decision         no        a Super Admin recorded a resolution for it (audited)
//   held_for_review              no        failed with a manual-refund hold: no entitlement, money in the queue
//   no_entitlement               no        failed / expired without a hold, or a capacity DECREASE
//   unpaid                       no        a checkout with nothing paid at the gateway
//   pending_checkout             no        a checkout seen only inside the claim (it cannot settle against the claim's hold)
//   entitlement_consumed         no        a paid add-on whose units are all used
//   entitlement_outstanding      YES       a paid capacity increase, or a paid add-on with unused units
//   external_refund_recorded     YES       a paid order whose payment Razorpay reports refunded (Phase 4) — contradictory
//   payment_captured_unsettled   YES       a checkout Razorpay captured that nothing settled yet (Phase 2/3 must settle it)
//   payment_unresolved           YES       a checkout whose gateway state cannot be established (unknown ⇒ fail closed)
//   unknown_status               YES       any other order status

import { isCapacityChangePurpose } from './schema'

export type OtherOrderState =
  | 'resolved_refunded' | 'resolved_by_decision' | 'held_for_review' | 'no_entitlement' | 'unpaid' | 'pending_checkout'
  | 'entitlement_consumed' | 'entitlement_outstanding' | 'external_refund_recorded' | 'payment_captured_unsettled'
  | 'payment_unresolved' | 'unknown_status'

export const BLOCKING_OTHER_ORDER_STATES: readonly OtherOrderState[] = [
  'entitlement_outstanding', 'external_refund_recorded', 'payment_captured_unsettled', 'payment_unresolved', 'unknown_status',
]

/** What a gateway lookup (made BEFORE the claim transaction) found for a still-`created` checkout. */
export type CheckoutLookup = 'captured' | 'unresolved' | 'none'

export interface OtherOrderFact {
  orderId: string
  purpose: string | null
  status: string | null
  amountPaise: number
  paymentId: string | null
  razorpayOrderId: string | null
  operation: string | null
  /** Service kinds the order bought (add-ons, and capacity changes with bundled services). */
  serviceKinds: string[]
  manualRefundHoldId: string | null
  /** A recorded Super Admin resolution for licence refunds (outcome). */
  resolution: string | null
  /** Phase 4 — processed refunds Razorpay reports for this order's payment (paise). */
  externalRefundProcessedPaise: number
  /** For a `created` checkout: the gateway lookup, when one was made. */
  checkout: CheckoutLookup | null
}

export interface OtherOrderEntry {
  orderId: string; purpose: string | null; status: string | null; amountPaise: number
  paymentId: string | null; state: OtherOrderState; blocking: boolean; detail: string
}

/**
 * Pure. One state per order. `leftoverOwnUnits` — per service kind, the event's OWN purchased units that
 * would still be unused after this licence refund retires the activation order's units (> 0 ⇒ another
 * order's units are still there).
 */
export function classifyOtherOrder(f: OtherOrderFact, leftoverOwnUnits: Readonly<Record<string, number>>): OtherOrderEntry {
  const e = (state: OtherOrderState, detail: string): OtherOrderEntry => ({
    orderId: f.orderId, purpose: f.purpose, status: f.status, amountPaise: f.amountPaise, paymentId: f.paymentId,
    state, blocking: (BLOCKING_OTHER_ORDER_STATES as readonly string[]).includes(state), detail,
  })
  if (f.status === 'refunded') return e('resolved_refunded', 'Refunded.')
  if (f.status === 'failed' || f.status === 'expired') {
    return f.manualRefundHoldId ? e('held_for_review', `Payment held for review (${f.manualRefundHoldId}); nothing was granted.`) : e('no_entitlement', 'Nothing was granted for this order.')
  }
  if (f.status === 'created') {
    if (!f.razorpayOrderId || f.checkout === 'none') return e('unpaid', 'Nothing was paid for this checkout.')
    if (f.checkout === 'captured') return e('payment_captured_unsettled', 'Razorpay captured a payment that has not been settled yet — let the webhook / recovery sweep settle or hold it first.')
    if (f.checkout === 'unresolved') return e('payment_unresolved', 'The checkout’s payment state at Razorpay could not be established.')
    return e('pending_checkout', 'A checkout started during this refund; it cannot settle against the refund hold.')
  }
  if (f.status === 'paid') {
    if (f.resolution) return e('resolved_by_decision', `Resolved by a Super Admin (${f.resolution}).`)
    if (f.externalRefundProcessedPaise > 0) return e('external_refund_recorded', `Razorpay reports ₹${(f.externalRefundProcessedPaise / 100).toFixed(2)} refunded for this payment while its entitlement is still active.`)
    const unitsLeft = f.serviceKinds.filter(k => (leftoverOwnUnits[k] ?? 0) > 0)
    if (isCapacityChangePurpose(f.purpose)) {
      if (f.operation === 'decrease' || f.purpose === 'capacity_decrease') {
        return unitsLeft.length ? e('entitlement_outstanding', `Unused ${unitsLeft.join(', ')} units bought with this order.`) : e('no_entitlement', 'A capacity decrease grants nothing.')
      }
      return e('entitlement_outstanding', `Paid capacity${unitsLeft.length ? ` and unused ${unitsLeft.join(', ')} units` : ''} — would be stranded by the licence refund.`)
    }
    if (f.purpose === 'addon') {
      return unitsLeft.length ? e('entitlement_outstanding', `Unused ${unitsLeft.join(', ')} units bought with this add-on.`) : e('entitlement_consumed', 'Every unit this add-on bought is used.')
    }
  }
  return e('unknown_status', `Unexpected order state (${f.status ?? 'none'} / ${f.purpose ?? 'none'}).`)
}

/** The purposes that are separate paid orders of an event (badge orders are released separately and not assessed here). */
export const isSeparateServiceOrder = (purpose: unknown): boolean => isCapacityChangePurpose(purpose) || purpose === 'addon'

/** Order → fact (without the per-order lookups the caller adds). */
export function otherOrderFact(id: string, o: Record<string, unknown>): Omit<OtherOrderFact, 'externalRefundProcessedPaise' | 'checkout'> {
  const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
  const items = Array.isArray(o.serviceItems) ? o.serviceItems as Array<{ service?: unknown; quantity?: unknown }> : []
  const res = o.licenceRefundResolution as { outcome?: unknown } | undefined
  return {
    orderId: id, purpose: s(o.purpose), status: s(o.status),
    amountPaise: typeof o.razorpayAmountPaise === 'number' ? o.razorpayAmountPaise : typeof o.amountPaise === 'number' ? o.amountPaise : 0,
    paymentId: s(o.razorpayPaymentId), razorpayOrderId: s(o.razorpayOrderId),
    operation: s((o.capacityChange as { operation?: unknown } | undefined)?.operation),
    serviceKinds: [...new Set(items.filter(i => typeof i.quantity === 'number' && i.quantity > 0).map(i => String(i.service)))],
    manualRefundHoldId: s(o.manualRefundHoldId), resolution: s(res?.outcome),
  }
}

/** The event keys a licence refund's other orders use: capacity orders key the slug, add-ons the draft. */
export const otherOrderEventKeys = (slug: string, draftId: string | null): string[] => [slug, ...(draftId && draftId !== slug ? [draftId] : [])]
