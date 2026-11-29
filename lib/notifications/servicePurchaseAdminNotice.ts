// lib/notifications/servicePurchaseAdminNotice.ts
// RD-SRCH-NTF WP2 · CP4 — the Super Admin copy of a service purchase (SERVICE_PURCHASE_ADMIN) as an OUTBOX message.
// Server-only.
//
//   notificationOutbox/svc-purchase-admin_{orderId}
//     audience super_admins · template 'service_purchase_admin' · templateRef { orderId }
//     recipientKeying 'source' — delivery records are keyed `support` / `uid_<adminUid>`, never by address
//     feedMirror false         — the admin feed item for the purchase is adminNotifications/purchase-{orderId} (S2)
//
// The message stores REFERENCES ONLY: its text is generic and identical for every caller (so a repeat, or the CP5 repair
// of a crashed purchase, stages byte-identical content). The email itself is rendered AT DELIVERY from the order as it is
// then (servicePurchaseContext — the same reader the organizer notice uses); an order that is no longer `paid`, or has
// nothing quantity-shaped, settles the message 'skipped'. Retries, per-recipient claims, 'unconfirmed' (never re-sent)
// and the cron deadline are the outbox's (lib/notifications/outbox.ts).

import type { OutboxMessageInput } from './outbox'
import type { NoticeRef } from './organizerNotice'

export const SERVICE_PURCHASE_ADMIN_TEMPLATE = 'service_purchase_admin' as const
export type ServicePurchaseAdminTemplate = typeof SERVICE_PURCHASE_ADMIN_TEMPLATE

const ORDER_ID = /^[A-Za-z0-9_-]{1,180}$/

/** The deterministic outbox id of an order's admin email (one per order). */
export function servicePurchaseAdminOutboxId(orderId: string): string {
  return `svc-purchase-admin_${orderId}`
}

/** Pure — the message for one order. A function of the order id ONLY: every caller stages identical content. */
export function servicePurchaseAdminMessage(orderId: string): OutboxMessageInput {
  if (!ORDER_ID.test(orderId)) throw new Error('invalid order id')
  return {
    id: servicePurchaseAdminOutboxId(orderId),
    audience: { kind: 'super_admins' },
    subject: 'Service purchase',
    heading: 'Service purchase',
    intro: 'A paid service purchase was recorded.',
    facts: [{ label: 'Order', value: orderId }],
    path: '/admin/wallet-management',
    ctaLabel: 'Open Wallet Management',
    template: SERVICE_PURCHASE_ADMIN_TEMPLATE,
    templateRef: { orderId },
    recipientKeying: 'source',
    feedMirror: false,
  }
}

export type ServicePurchaseAdminPlan =
  | { kind: 'send'; payload: Record<string, unknown> }
  | { kind: 'skip'; reason: 'order_not_paid' | 'nothing_purchased' | 'invalid_reference' }

/**
 * At delivery: the SERVICE_PURCHASE_ADMIN payload (without `to`) from the order as it is NOW — the same fields the
 * direct send used. Throws only if a record cannot be read (the outbox then retries the message).
 */
export async function resolveServicePurchaseAdmin(ref: NoticeRef | undefined): Promise<ServicePurchaseAdminPlan> {
  const orderId = typeof ref?.orderId === 'string' ? ref.orderId : ''
  if (!ORDER_ID.test(orderId)) return { kind: 'skip', reason: 'invalid_reference' }
  const { servicePurchaseContext } = await import('./servicePurchase')
  const c = await servicePurchaseContext(orderId)
  // One test on 'ok' narrows the union ('skipped' | 'not_paid' share a member, so testing each kind
  // separately never narrows it). Same outcomes as before: not_paid → order_not_paid, skipped → nothing_purchased.
  if (c.kind !== 'ok') return { kind: 'skip', reason: c.kind === 'not_paid' ? 'order_not_paid' : 'nothing_purchased' }
  const x = c.ctx
  return {
    kind: 'send',
    payload: {
      organizerName: x.userName, organizerEmail: x.userEmail ?? '', organizerUid: x.uid,
      eventName: x.eventName, lines: x.lines, amountPaise: x.amountPaise, orderId: x.orderId,
      paymentId: x.paymentId, purchasedAt: x.purchasedAt,
    },
  }
}
