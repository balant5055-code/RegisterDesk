// lib/notifications/servicePurchase.ts
// Wallet-02 — notifications for a VERIFIED, APPLIED purchase of event service quantities
// (registration capacity, WhatsApp, certificates, photos): an organizer email, a platform support
// inbox email, and a Super Admin in-dashboard notification. Server-only.
//
// WHEN: called by every settlement path AFTER its activation transaction succeeded (checkout/confirm,
// capacity/confirm, the Razorpay webhook backstop, the purchase self-heal). It re-reads the order and
// does nothing unless the order is `paid`, so a caller can never notify for an unverified payment.
//
// EXACTLY ONCE per order: the first caller CREATES purchaseNotifications/{orderId} (a claim); every
// other caller — a duplicate webhook, a retry, a page refresh, a second settlement path — finds it
// and stops. A send that fails after the claim is recorded on the claim (status 'failed' + error) for
// follow-up; it is never retried automatically, so nothing can be sent twice.
//
// Best-effort by contract: never throws to the caller (a notification must never fail a payment).

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { LICENSE_ORDERS_COLLECTION, type CapacityChargeSnapshot } from '@/lib/licensing/schema'
import { viewOf, type ServiceLedgerDoc } from '@/lib/licensing/serviceAllowanceLedger'
import type { ServiceChargeItem } from '@/lib/licensing/serviceAllowances'
import { currentCapacityFromEvent, soldFromCounter } from '@/lib/licensing/capacityChange'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import type { ServicePurchaseLine, ServicePurchaseBalance, ServicePurchasedEmailParams } from './catalog'
import { enqueueOrganizerNotice, scheduleOrganizerNotice, servicePurchaseNoticeId, rupees } from './organizerNotice'
import { writeAdminNotification } from './adminInbox'
import { superAdminRecipients } from './superAdminRecipients'
import { uniqueMailboxes } from './mailbox'
import { emailUrl } from '@/lib/email/appUrl'
import { after } from 'next/server'

export const PURCHASE_NOTIFICATIONS = 'purchaseNotifications'
/** The Wallet link for the email (the shared email origin; a relative path if it is not configured). */
function walletLink(draftId: string | null): string {
  const path = `/dashboard/wallet${draftId ? `?eventId=${encodeURIComponent(draftId)}` : ''}`
  try { return emailUrl(path) } catch { return path }
}
type Rec = Record<string, unknown>
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0)
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const SERVICE_LABEL: Record<string, string> = { whatsapp: 'WhatsApp messages', certificates: 'Certificates', media: 'Event photos' }

/** Pure. The order's lines, from its own immutable snapshots. */
export function purchaseLines(order: Rec): ServicePurchaseLine[] {
  const lines: ServicePurchaseLine[] = []
  const c = order.capacityChange as CapacityChargeSnapshot | undefined
  if (c && (c.operation === 'activation' || c.operation === 'increase' || c.operation === 'decrease')) {
    const delta = int(c.capacity) - int(c.previousCapacity ?? 0)
    lines.push({
      label: c.operation === 'decrease' ? 'Registration capacity reduction' : 'Registration capacity',
      quantity: Math.abs(delta), basePaise: int(c.basePaise), gstPaise: int(c.gstPaise), totalPaise: int(c.totalPaise),
    })
  }
  for (const i of (Array.isArray(order.serviceItems) ? order.serviceItems as ServiceChargeItem[] : [])) {
    if (!i || int(i.quantity) <= 0) continue
    lines.push({ label: SERVICE_LABEL[i.service] ?? i.service, quantity: int(i.quantity), basePaise: int(i.basePaise), gstPaise: int(i.gstPaise), totalPaise: int(i.totalPaise) })
  }
  // EMAIL-REL-3 — a printed ID-badge order (RD-PRINT-BILL-P4; same orders collection) carries its own frozen snapshot
  const b = order.purpose === 'print_badges' ? order.badgePurchase as { quantity?: unknown; netBasePaise?: unknown; netGstPaise?: unknown; netPaise?: unknown } | undefined : undefined
  if (b && int(b.quantity) > 0) {
    lines.push({ label: 'Printed ID badges', quantity: int(b.quantity), basePaise: int(b.netBasePaise), gstPaise: int(b.netGstPaise), totalPaise: int(b.netPaise) })
  }
  return lines
}

// RD-NOTIFY-01 — moved to ./superAdminRecipients (shared with the notification outbox, without
// pulling in this module's licensing imports); re-exported so existing importers are unchanged.
export { superAdminRecipients }

/** EMAIL-REL-3 — everything a purchase notice says, read from the order and its records as they are NOW. */
export type ServicePurchaseContext = {
  uid: string; eventName: string; lines: ServicePurchaseLine[]; amountPaise: number; gstPaise: number; discountPaise: number | null
  orderId: string; paymentId: string | null; purchasedAt: string; balances: ServicePurchaseBalance[]; draftId: string | null
  userName: string; userEmail: string | null
  /** the order's capacity snapshot is the ACTIVATION — i.e. this order is the event's licence purchase */
  licenceActivation: boolean
}

export async function servicePurchaseContext(orderId: string): Promise<{ kind: 'ok'; ctx: ServicePurchaseContext } | { kind: 'not_paid' | 'skipped' }> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(orderId)) return { kind: 'skipped' }
  const oSnap = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(orderId).get()
  const order = oSnap.exists ? oSnap.data() as Rec : null
  if (!order || order.status !== 'paid') return { kind: 'not_paid' }
  const lines = purchaseLines(order)
  if (lines.length === 0) return { kind: 'skipped' }                 // nothing quantity-shaped was bought

  const uid = str(order.organizerUid) ?? ''
  const eventId = str(order.eventId) ?? ''
  // The draft id keys the ledger: activation / add-on orders key it directly; capacity orders
  // carry it as allowanceDraftId, or the live event maps its slug back to it.
  const slugFromOrder = order.purpose === 'capacity_increase' || order.purpose === 'capacity_decrease' ? eventId : null
  const evSnap = slugFromOrder ? await adminDb.doc(`events/${slugFromOrder}`).get() : null
  const ev = evSnap?.exists ? evSnap.data() as Rec : null
  const draftId = str(order.allowanceDraftId) ?? (slugFromOrder ? str(ev?.draftId) : eventId)
  const [userSnap, draftSnap, ledgerSnap] = await Promise.all([
    adminDb.doc(`users/${uid}`).get(),
    draftId ? adminDb.doc(`users/${uid}/eventDrafts/${draftId}`).get() : Promise.resolve(null),
    draftId ? adminDb.doc(`eventServiceAllowances/${draftId}`).get() : Promise.resolve(null),
  ])
  const user = (userSnap.data() ?? {}) as Rec
  const draft = draftSnap?.exists ? draftSnap.data() as Rec : null
  const name = (draft?.eventDetails as { info?: { name?: unknown } } | undefined)?.info?.name
    ?? (ev?.eventDetails as { info?: { name?: unknown } } | undefined)?.info?.name
  const eventName = typeof name === 'string' && name.trim() ? name.trim() : 'your event'
  const slug = slugFromOrder ?? str((draft?.eventDetails as { seo?: { urlSlug?: unknown } } | undefined)?.seo?.urlSlug)

  // Balances after the purchase (best-effort; a figure that cannot be read is null, never 0).
  const balances: ServicePurchaseBalance[] = []
  if (order.capacityChange && slug) {
    const [e2, cSnap] = await Promise.all([adminDb.doc(`events/${slug}`).get(), adminDb.doc(`registrationCounters/${slug}`).get()])
    // RD-CE-FIX C1 · the slug may come from the client-writable draft: figures are shown only for
    // a live document that is this organizer's event.
    const owned = e2.exists && (e2.data() as Rec).uid === uid
    const cap = owned ? currentCapacityFromEvent(e2.data() as Rec) : null
    const sold = soldFromCounter(cSnap.exists && owned ? cSnap.data() as Rec : undefined)
    balances.push({ label: 'Registration capacity', purchased: cap, used: owned ? sold : null, remaining: cap === null ? null : Math.max(0, cap - sold) })
  }
  const ledger = ledgerSnap?.exists && (ledgerSnap.data() as Rec).organizerUid === uid ? ledgerSnap.data() as ServiceLedgerDoc : undefined
  const view = viewOf(ledger)
  for (const k of ['whatsapp', 'certificates', 'media'] as const) {
    if (!lines.some(l => l.label === SERVICE_LABEL[k])) continue
    balances.push({
      label: SERVICE_LABEL[k], purchased: view.purchased[k] + view.carriedIn[k],
      used: k === 'media' ? null : view.consumed[k], remaining: k === 'media' ? null : view.remaining[k],
    })
  }
  const purchasedAt = ((order.paidAt as { toDate?: () => Date } | undefined)?.toDate?.() ?? new Date())
    .toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
  return { kind: 'ok', ctx: {
    uid, eventName, lines, amountPaise: int(order.amountPaise), gstPaise: lines.reduce((n, l) => n + (l.gstPaise ?? 0), 0),
    discountPaise: int(order.discountPaise) || null, orderId, paymentId: str(order.razorpayPaymentId), purchasedAt, balances,
    draftId, userName: str(user.name) ?? '', userEmail: str(user.email),
    licenceActivation: (order.capacityChange as { operation?: unknown } | undefined)?.operation === 'activation',
  } }
}

/** EMAIL-REL-3 — the organizer email's payload (SERVICE_PURCHASED), without the address. */
export function servicePurchasedPayload(c: ServicePurchaseContext): Omit<ServicePurchasedEmailParams, 'to'> {
  return {
    organizerName: c.userName, eventName: c.eventName, lines: c.lines, amountPaise: c.amountPaise, gstPaise: c.gstPaise,
    discountPaise: c.discountPaise, orderId: c.orderId, paymentId: c.paymentId, purchasedAt: c.purchasedAt, balances: c.balances,
    walletUrl: walletLink(c.draftId), ...(c.licenceActivation ? { licenceActivation: true } : {}),
  }
}

/**
 * Notifies once for a paid order. Returns what happened (for logs / tests); never throws.
 *
 * EMAIL-REL-3 — the ORGANIZER email is a durable notice (lib/notifications/organizerNotice: one per order, id
 * svc_purchase_{orderId}, retried by the outbox, re-checked against the order at delivery). Every caller enqueues it
 * — a repeat is a no-op — so a recovery / reconciliation re-run re-creates a notice that a crash lost, and can never
 * create a second. The platform copy (support inbox + Super Admins + the admin feed) keeps its once-only claim.
 * A claim written BEFORE this change (no organizerNoticeId) means the organizer was already emailed directly: nothing
 * is enqueued for it.
 */
export async function notifyServicePurchase(orderId: string): Promise<'sent' | 'duplicate' | 'not_paid' | 'skipped' | 'failed'> {
  try {
    const c = await servicePurchaseContext(orderId)
    if (c.kind !== 'ok') return c.kind
    const ctx = c.ctx
    const claim = adminDb.collection(PURCHASE_NOTIFICATIONS).doc(orderId)
    const prior = await claim.get()
    if (prior.exists && typeof prior.get('organizerNoticeId') !== 'string') return 'duplicate'   // legacy: already notified

    // 1. The organizer notice — durable, once per order (every caller enqueues; a repeat is a no-op).
    const noticeId = servicePurchaseNoticeId(orderId)
    const lineText = ctx.lines.map(l => `${l.quantity.toLocaleString('en-IN')} ${l.label.toLowerCase()}`).join(', ')
    const queued = ctx.uid ? await enqueueOrganizerNotice({
      id: noticeId, organizerUid: ctx.uid, template: 'service_purchased', templateRef: { orderId },
      subject: ctx.licenceActivation ? `Event licence activated — ${ctx.eventName}` : `Purchase confirmed — ${ctx.eventName}`,
      heading: ctx.licenceActivation ? 'Event licence activated' : 'Purchase confirmed',
      intro: `Your payment for ${ctx.eventName} was received and applied: ${lineText}.`,
      facts: [{ label: 'Amount paid', value: rupees(ctx.amountPaise) }, { label: 'Order', value: orderId }],
      path: `/dashboard/wallet${ctx.draftId ? `?eventId=${encodeURIComponent(ctx.draftId)}` : ''}`, ctaLabel: 'Open Wallet',
    }) : 'failed'
    if (queued === 'queued') scheduleOrganizerNotice(noticeId)

    // 2. The platform copy — the claim: exactly one caller proceeds.
    try {
      await claim.create({ orderId, status: 'sending', organizerNoticeId: noticeId, createdAt: FieldValue.serverTimestamp() })
    } catch (err) {
      if ((err as { code?: number }).code === 6) return 'duplicate'  // ALREADY_EXISTS
      throw err
    }
    const { uid, eventName, lines, amountPaise, paymentId, purchasedAt, draftId, userEmail } = ctx
    const errors: string[] = queued === 'failed' ? ['organizer: notice not queued'] : []
    const emailOn = notificationEngine.isAvailable(NotificationChannel.EMAIL)
    // The platform copy goes to the support inbox AND to every Super Admin (ADMIN_UIDS) — each address
    // once, however many of those lists it appears on.
    // RD-NOTIFY-DEDUP-02 — one copy per MAILBOX, exactly as the outbox does: the support inbox and the
    // admin accounts can spell one mailbox differently (case, +tag, Gmail dots / googlemail.com).
    const adminRecipients = emailOn ? uniqueMailboxes(await superAdminRecipients()) : []
    for (const to of adminRecipients) {
      await notificationEngine.send(NotificationType.SERVICE_PURCHASE_ADMIN, {
        to, organizerName: ctx.userName, organizerEmail: userEmail ?? '', organizerUid: uid,
        eventName, lines, amountPaise, orderId, paymentId, purchasedAt,
      }).then(r => { if (r && r.success === false) errors.push(`admin ${to}: not sent`) })
        .catch((e: unknown) => { errors.push(`admin ${to}: ${e instanceof Error ? e.message : 'send failed'}`) })
    }
    await writeAdminNotification({
      dedupeId: `purchase-${orderId}`, kind: 'service_purchase',
      title: `${eventName}: ${lineText}`,
      body: `₹${(amountPaise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })} paid by ${ctx.userName || userEmail || uid} · order ${orderId}`,
      // RD-CLOSE — straight to this event in Wallet Management (services, orders, refunds).
      href: draftId ? `/admin/wallet-management?tab=events&event=${encodeURIComponent(draftId)}` : `/admin/wallet-management`,
      metadata: { orderId, organizerUid: uid, draftId: draftId ?? null, amountPaise, paymentId },
    }).catch((e: unknown) => { errors.push(`inbox: ${e instanceof Error ? e.message : 'write failed'}`) })

    await claim.set({
      status: errors.length ? 'failed' : 'sent', errors, finishedAt: FieldValue.serverTimestamp(),
      // What was attempted, for follow-up (addresses only — no content). The organizer email is the outbox notice.
      sent: { organizer: queued === 'failed' ? false : 'outbox', admins: adminRecipients.length, inbox: !errors.some(e => e.startsWith('inbox')) },
    }, { merge: true })
    return errors.length ? 'failed' : 'sent'
  } catch (err) {
    console.error('[service-purchase] notification failed', { orderId, err })
    return 'failed'
  }
}

/**
 * How settlement paths trigger it: after the response (Next's after()) inside a request; outside a
 * request scope (scripts, direct handler calls) after() throws, so it runs fire-and-forget instead.
 * Either way the claim above guarantees at most one send per order.
 */
export function scheduleServicePurchaseNotification(orderId: string): void {
  try { after(() => notifyServicePurchase(orderId)) }
  catch { void notifyServicePurchase(orderId) }
}
