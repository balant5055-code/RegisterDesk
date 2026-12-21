// CERT-P1 · what may still be BOUGHT for an event, by lifecycle. Pure and client-safe (no Firestore, no gateway), so the
// server checks and the organizer pages apply one rule.
//
// The general rule (capacityChange.PURCHASE_ELIGIBLE_LIFECYCLES: published, pending_review) is unchanged: registration
// capacity, WhatsApp messages and photo capacity stop being sold once an event is no longer live. CERTIFICATES alone are
// also sold after registrations close and after the event is completed, because that is when they are issued. Buying them
// changes nothing else: the event's status, its registrations and its capacity are never touched.
//
// Cancelled and archived events (and rejected / unpublished / changes-requested ones) buy nothing, certificates included.

import { SERVICE_KINDS, type ServiceKind, type ServiceSelection } from './serviceAllowances'

/** The general rule's lifecycles, plus the two in which only certificates may still be bought. */
export const CERTIFICATE_PURCHASE_LIFECYCLES = ['published', 'pending_review', 'registration_closed', 'completed'] as const

/** An event written before lifecycle tracking has no status: live by construction, as in the general rule. */
export function isCertificatePurchaseLifecycle(status: unknown): boolean {
  return status === undefined || status === null || (CERTIFICATE_PURCHASE_LIFECYCLES as readonly string[]).includes(String(status))
}

/** The selection buys certificates and nothing else (capacity is checked separately: it must be unchanged). */
export function isCertificatesOnlySelection(s: ServiceSelection): boolean {
  return s.certificates > 0 && SERVICE_KINDS.every(k => k === 'certificates' || (s[k] ?? 0) <= 0)
}

/** The stored ORDER buys certificates and nothing else — read from the server-written order, never from a request. */
export function isCertificatesOnlyOrder(items: readonly { service: string; quantity: number }[] | null | undefined, capacityChange: unknown): boolean {
  return !capacityChange && !!items && items.length > 0 && items.every(i => i.service === 'certificates' && i.quantity > 0)
}

/**
 * Which purchase links an organizer page may show. A draft buys through the draft flow. Display only: every purchase
 * route decides again from the event it reads.
 */
export function mayOfferPurchase(lifecycle: string | null | undefined, service: 'registrations' | ServiceKind): boolean {
  if (lifecycle === 'draft') return true
  if (service === 'certificates') return isCertificatePurchaseLifecycle(lifecycle)
  return lifecycle === undefined || lifecycle === null || lifecycle === 'published' || lifecycle === 'pending_review'
}

export const CERTIFICATES_ONLY_MESSAGE =
  'Registrations for this event are closed, so only certificates can be bought for it now.'
export const NOTHING_TO_SELL_MESSAGE = 'This event is no longer live, so nothing can be bought for it.'
export const CERTIFICATE_REQUEST_OPEN_MESSAGE =
  'A refund or carry-forward request for this event’s certificates is waiting for a decision. You can buy more certificates after it is decided.'
