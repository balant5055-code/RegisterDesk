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
import type { ServicePurchaseLine, ServicePurchaseBalance, ServicePurchasedEmailParams } from './catalog'
import { enqueueOrganizerNotice, scheduleOrganizerNotice, servicePurchaseNoticeId, rupees, type OrganizerNoticeInput } from './organizerNotice'
import { writeAdminNotification, type AdminNotificationInput } from './adminInbox'
import { superAdminRecipients } from './superAdminRecipients'
import { outboxRef, stageOutboxMessage, scheduleOutboxDelivery } from './outbox'
import { servicePurchaseAdminMessage, servicePurchaseAdminOutboxId } from './servicePurchaseAdminNotice'
import { emailUrl } from '@/lib/email/appUrl'
import { after } from 'next/server'

export const PURCHASE_NOTIFICATIONS = 'purchaseNotifications'
/** RD-SRCH-NTF WP2 · CP4 — written on every claim this code creates; a claim WITHOUT it is a legacy (direct-send) claim. */
export const PURCHASE_CLAIM_SCHEMA_VERSION = 2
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
  // RD-COUPON-COMBINED — a version-2 (combined-coupon) order lists each line at what was actually charged for it:
  // its stored NET taxable value, its OWN GST, and its net total (the table sums to the amount paid). Never recomputed.
  const priced = order.pricingVersion === 2 && Array.isArray(order.pricedLines)
    ? order.pricedLines as Array<{ line: string; quantity: number; netTaxablePaise: number; netGstPaise: number; netTotalPaise: number; capacityOperation?: string }>
    : null
  if (priced) {
    for (const l of priced) {
      const qty = l.line === 'capacity' && c ? Math.abs(int(c.capacity) - int(c.previousCapacity ?? 0)) : int(l.quantity)
      const label = l.line === 'capacity' ? (l.capacityOperation === 'decrease' ? 'Registration capacity reduction' : 'Registration capacity') : SERVICE_LABEL[l.line] ?? l.line
      lines.push({ label, quantity: qty, basePaise: int(l.netTaxablePaise), gstPaise: int(l.netGstPaise), totalPaise: int(l.netTotalPaise) })
    }
    return lines
  }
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
  /** RD-COUPON-COMBINED — the discount row's label (v2: "Coupon discount (before GST)"); absent ⇒ the v1 label. */
  discountLabel?: string
  orderId: string; paymentId: string | null; purchasedAt: string; balances: ServicePurchaseBalance[]; draftId: string | null
  userName: string; userEmail: string | null
  /** the order's capacity snapshot is the ACTIVATION — i.e. this order is the event's licence purchase */
  licenceActivation: boolean
}

/** RD-SRCH-NTF WP2 · CP5 — how the context reads a document: directly (live path) or through a transaction's tx.get. */
export type DocReader = (ref: FirebaseFirestore.DocumentReference) => Promise<FirebaseFirestore.DocumentSnapshot>
const directRead: DocReader = ref => ref.get()

export async function servicePurchaseContext(orderId: string, read: DocReader = directRead): Promise<{ kind: 'ok'; ctx: ServicePurchaseContext } | { kind: 'not_paid' | 'skipped' }> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(orderId)) return { kind: 'skipped' }
  const oSnap = await read(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(orderId))
  const order = oSnap.exists ? oSnap.data() as Rec : null
  if (!order || order.status !== 'paid') return { kind: 'not_paid' }
  const lines = purchaseLines(order)
  if (lines.length === 0) return { kind: 'skipped' }                 // nothing quantity-shaped was bought

  const uid = str(order.organizerUid) ?? ''
  const eventId = str(order.eventId) ?? ''
  // The draft id keys the ledger: activation / add-on orders key it directly; capacity orders
  // carry it as allowanceDraftId, or the live event maps its slug back to it.
  const slugFromOrder = order.purpose === 'capacity_increase' || order.purpose === 'capacity_decrease' ? eventId : null
  const evSnap = slugFromOrder ? await read(adminDb.doc(`events/${slugFromOrder}`)) : null
  const ev = evSnap?.exists ? evSnap.data() as Rec : null
  const draftId = str(order.allowanceDraftId) ?? (slugFromOrder ? str(ev?.draftId) : eventId)
  const [userSnap, draftSnap, ledgerSnap] = await Promise.all([
    read(adminDb.doc(`users/${uid}`)),
    draftId ? read(adminDb.doc(`users/${uid}/eventDrafts/${draftId}`)) : Promise.resolve(null),
    draftId ? read(adminDb.doc(`eventServiceAllowances/${draftId}`)) : Promise.resolve(null),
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
    const [e2, cSnap] = await Promise.all([read(adminDb.doc(`events/${slug}`)), read(adminDb.doc(`registrationCounters/${slug}`))])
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
    // RD-COUPON-COMBINED — a v2 order shows its PRE-GST discount (the lines above are already net of it).
    ...(order.pricingVersion === 2
      ? { discountPaise: int((order.pricingTotals as { discountTaxablePaise?: unknown } | undefined)?.discountTaxablePaise) || null,
          discountLabel: `Coupon ${str(order.couponCode) ?? ''} discount (before GST)`.replace('  ', ' ') }
      : { discountPaise: int(order.discountPaise) || null }),
    orderId, paymentId: str(order.razorpayPaymentId), purchasedAt, balances,
    draftId, userName: str(user.name) ?? '', userEmail: str(user.email),
    licenceActivation: (order.capacityChange as { operation?: unknown } | undefined)?.operation === 'activation',
  } }
}

/** EMAIL-REL-3 — the organizer email's payload (SERVICE_PURCHASED), without the address. */
export function servicePurchasedPayload(c: ServicePurchaseContext): Omit<ServicePurchasedEmailParams, 'to'> {
  return {
    organizerName: c.userName, eventName: c.eventName, lines: c.lines, amountPaise: c.amountPaise, gstPaise: c.gstPaise,
    discountPaise: c.discountPaise, ...(c.discountLabel ? { discountLabel: c.discountLabel } : {}), orderId: c.orderId, paymentId: c.paymentId, purchasedAt: c.purchasedAt, balances: c.balances,
    walletUrl: walletLink(c.draftId), ...(c.licenceActivation ? { licenceActivation: true } : {}),
  }
}

/**
 * RD-SRCH-NTF WP2 · CP5 — S1 as data: the organizer notice for one paid order (the live path enqueues it; the
 * reconciliation repair stages it inside its fenced transaction). One builder, so both write identical content.
 */
export function servicePurchaseNoticeInput(ctx: ServicePurchaseContext): OrganizerNoticeInput {
  const lineText = purchaseLineText(ctx)
  return {
    id: servicePurchaseNoticeId(ctx.orderId), organizerUid: ctx.uid, template: 'service_purchased', templateRef: { orderId: ctx.orderId },
    subject: ctx.licenceActivation ? `Event licence activated — ${ctx.eventName}` : `Purchase confirmed — ${ctx.eventName}`,
    heading: ctx.licenceActivation ? 'Event licence activated' : 'Purchase confirmed',
    intro: `Your payment for ${ctx.eventName} was received and applied: ${lineText}.`,
    facts: [{ label: 'Amount paid', value: rupees(ctx.amountPaise) }, { label: 'Order', value: ctx.orderId }],
    path: `/dashboard/wallet${ctx.draftId ? `?eventId=${encodeURIComponent(ctx.draftId)}` : ''}`, ctaLabel: 'Open Wallet',
  }
}

/** RD-SRCH-NTF WP2 · CP5 — S2 as data: the Super Admin feed item adminNotifications/purchase-{orderId}. */
export function servicePurchaseFeedItem(ctx: ServicePurchaseContext): AdminNotificationInput {
  const { orderId, uid, eventName, amountPaise, paymentId, draftId, userEmail } = ctx
  return {
    dedupeId: `purchase-${orderId}`, kind: 'service_purchase',
    title: `${eventName}: ${purchaseLineText(ctx)}`,
    body: `₹${(amountPaise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })} paid by ${ctx.userName || userEmail || uid} · order ${orderId}`,
    // RD-CLOSE — straight to this event in Wallet Management (services, orders, refunds).
    href: draftId ? `/admin/wallet-management?tab=events&event=${encodeURIComponent(draftId)}` : `/admin/wallet-management`,
    metadata: { orderId, organizerUid: uid, draftId: draftId ?? null, amountPaise, paymentId },
  }
}

const purchaseLineText = (ctx: ServicePurchaseContext) => ctx.lines.map(l => `${l.quantity.toLocaleString('en-IN')} ${l.label.toLowerCase()}`).join(', ')

/** RD-SRCH-NTF WP2 · CP5 — S3 as data: a NEW claim (schemaVersion 2) for an order whose admin email is enqueued now. */
export function servicePurchaseClaimDoc(orderId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    orderId, status: 'queued_outbox', schemaVersion: PURCHASE_CLAIM_SCHEMA_VERSION, organizerNoticeId: servicePurchaseNoticeId(orderId),
    outboxId: servicePurchaseAdminOutboxId(orderId), errors: [], createdAt: FieldValue.serverTimestamp(),
    sent: { organizer: 'outbox', admins: 'outbox', inbox: true },
    ...extra,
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
 *
 * RD-SRCH-NTF WP2 · CP4 — the three steps, each idempotent:
 *   S1 the organizer notice (above, unchanged);
 *   S2 the Super Admin feed item adminNotifications/purchase-{orderId} — create-only, every caller (a repeat is a no-op);
 *   S3 ONE transaction: only if the claim is ABSENT, create it ({status 'queued_outbox', schemaVersion 2, outboxId}) AND
 *      stage the admin email as the outbox message svc-purchase-admin_{orderId} (servicePurchaseAdminNotice: private
 *      source-keyed recipients, rendered from the order at delivery, no feed mirror). The outbox owns delivery from
 *      here: per-recipient claims, retries of definite rejections only, 'unconfirmed' never re-sent, the cron deadline.
 * An EXISTING claim — a legacy direct-send claim in any status, or a queued_outbox one — is never re-sent: 'duplicate'.
 * 'sent' now means "accepted for delivery" (the email is sent by the outbox right after the response, or by the cron).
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
    const queued = ctx.uid ? await enqueueOrganizerNotice(servicePurchaseNoticeInput(ctx)) : 'failed'
    if (queued === 'queued') scheduleOrganizerNotice(noticeId)

    // 2. S2 — the Super Admin feed item, create-only (a repeat — any caller, any time — is a no-op).
    // RD-CLOSE — its link goes straight to this event in Wallet Management (servicePurchaseFeedItem).
    const itemOk = await writeAdminNotification(servicePurchaseFeedItem(ctx)).then(() => true, () => false)

    // 3. S3 — the platform email: the claim and the outbox message in ONE transaction; exactly one caller proceeds.
    const errors: string[] = [
      ...(queued === 'failed' ? ['organizer: notice not queued'] : []),
      ...(itemOk ? [] : ['inbox: write failed']),
    ]
    const outboxId = servicePurchaseAdminOutboxId(orderId)
    const message = servicePurchaseAdminMessage(orderId)
    const s3 = await adminDb.runTransaction(async tx => {
      const [c, o] = await Promise.all([tx.get(claim), tx.get(outboxRef(outboxId))])
      if (c.exists) return 'duplicate' as const
      tx.create(claim, {
        orderId, status: 'queued_outbox', schemaVersion: PURCHASE_CLAIM_SCHEMA_VERSION, organizerNoticeId: noticeId, outboxId,
        errors, createdAt: FieldValue.serverTimestamp(),
        // What was done, for follow-up (no addresses, no content). Both emails are outbox messages now.
        sent: { organizer: queued === 'failed' ? false : 'outbox', admins: 'outbox', inbox: itemOk },
      })
      if (!o.exists) stageOutboxMessage(tx, message)
      return 'queued' as const
    })
    if (s3 === 'duplicate') return 'duplicate'
    scheduleOutboxDelivery(outboxId)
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
