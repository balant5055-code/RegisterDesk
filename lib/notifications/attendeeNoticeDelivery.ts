// EMAIL-REL-2 — DELIVERY of the Phase 2 attendee notices (called by attendeeDelivery for the outbox worker). Server-only.
//
// Each re-reads the authoritative records NOW and sends only if the notice still applies — the registration / donation,
// the event, the organizer's existing setting — then writes an email log. It returns the outbox outcome
// ('skip' settles the message as skipped: nothing is sent). Nothing here changes a registration, payment or receipt.

import { adminDb } from '@/lib/firebase/admin'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { fmtEmailDate } from '@/lib/email'
import { emailUrl } from '@/lib/email/appUrl'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { writeEmailLog } from '@/lib/email-logs/write'
import { signReceiptToken } from '@/lib/donations/receiptToken'
import { pendingApprovalSubject } from '@/lib/notifications/templates/pendingApproval'
import type { AttendeeEmailOutcome } from '@/lib/registrations/sendConfirmationEmail'
import type { AttendeeAudience } from './attendeeOutbox'
import {
  eventCancelNoticeSkip, eventUpdateNoticeSkip, LIVE_FOR_UPDATES, organizerAllows, EVENT_UPDATE_NOTICES,
} from './attendeeEventNotices'

type Rec = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : '')
const ms = (v: unknown): number | null =>
  v && typeof (v as { toMillis?: unknown }).toMillis === 'function' ? (v as { toMillis: () => number }).toMillis() : null

type SendResult = { success: boolean; error?: string; deliveryUnknown?: boolean; suppressed?: boolean; messageId?: string }
function outcomeOf(r: SendResult): AttendeeEmailOutcome {
  return r.success ? { kind: 'sent' } : r.suppressed ? { kind: 'suppressed' } : r.deliveryUnknown ? { kind: 'unknown' } : { kind: 'failed', error: r.error ?? 'send failed' }
}
async function send<T extends NotificationType>(type: T, payload: Parameters<typeof notificationEngine.send<T>>[1], provider?: string, eventSlug?: string): Promise<{ outcome: AttendeeEmailOutcome; messageId?: string }> {
  try {
    const r = await notificationEngine.send(type, payload, provider as never, eventSlug ? { eventSlug } : undefined) as SendResult
    return { outcome: outcomeOf(r), messageId: r.messageId }
  } catch (e) {
    return { outcome: { kind: 'failed', error: e instanceof Error ? e.message : 'send failed' } }
  }
}
async function log(i: { organizerUid: string; eventSlug: string; eventName: string; templateKey: string; to: string; name: string; subject: string; provider: string; outcome: AttendeeEmailOutcome; messageId?: string; registrationId?: string }) {
  const o = i.outcome
  await writeEmailLog({
    organizerUid: i.organizerUid, eventId: i.eventSlug, eventSlug: i.eventSlug, eventName: i.eventName, templateKey: i.templateKey,
    recipientEmail: i.to, recipientName: i.name, subject: i.subject, status: o.kind === 'sent' ? 'sent' : 'failed', provider: i.provider,
    error: o.kind === 'failed' ? o.error : o.kind === 'unknown' ? 'No definite answer from the email provider' : o.kind === 'suppressed' ? 'Recipient suppressed' : undefined,
    ...(i.registrationId ? { registrationId: i.registrationId } : {}),
    ...(i.messageId ? { providerMessageId: i.messageId } : {}),
    ...(o.kind === 'unknown' ? { deliveryUnknown: true } : {}),
  }).catch(() => undefined)
}

// ═══ Event cancelled ════════════════════════════════════════════════════════════════════════════════
export async function deliverEventCancelled(a: Extract<AttendeeAudience, { notification: 'event_cancelled' }>): Promise<AttendeeEmailOutcome> {
  const [regSnap, evSnap] = await Promise.all([
    adminDb.collection('registrations').doc(a.registrationId).get(),
    adminDb.collection('events').doc(a.eventSlug).get(),
  ])
  const reg = regSnap.exists ? regSnap.data() as Rec : null
  const skip = eventCancelNoticeSkip(reg, a.eventSlug)
  if (skip || !reg) return { kind: 'skip', reason: skip ?? 'registration_missing' }
  // still THIS cancellation (a restored event, or a later cancellation, is not announced by this message)
  if (!evSnap.exists || evSnap.get('lifecycleStatus') !== 'cancelled' || ms(evSnap.get('cancelledAt')) !== a.cancelledAtMs) return { kind: 'skip', reason: 'event_not_cancelled' }
  const organizerUid = str(reg.organizerUid) || str(evSnap.get('uid'))
  // Phase 5F.1 — MANDATORY: the organizer's legacy cancellation-notice setting no longer suppresses this email.
  const provider = await resolveEventEmailProvider(a.eventSlug)
  // Phase 5F.1 — an unavailable / unconfigured provider is a RETRYABLE failure for this mandatory email (the outbox backs
  // off, then ends 'failed' — visible), never a terminal skip that would drop it for good.
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, provider)) return { kind: 'failed', error: 'email provider unavailable for this event' }
  const attendee = reg.attendee as Rec
  const eventName = str(reg.eventName) || str((evSnap.get('eventDetails') as Rec | undefined)?.info && ((evSnap.get('eventDetails') as Rec).info as Rec).name) || 'your event'
  const startDate = str(((evSnap.get('eventDetails') as Rec | undefined)?.schedule as Rec | undefined)?.startDate)
  const to = str(attendee.email), name = str(attendee.name)
  const { outcome, messageId } = await send(NotificationType.EVENT_CANCELLED, {
    to, attendeeName: name, eventName, eventDate: startDate ? (fmtEmailDate(startDate) || startDate) : 'See the event page',
    ...(str(evSnap.get('cancelReason')) ? { cancelReason: str(evSnap.get('cancelReason')) } : {}),
  }, provider, a.eventSlug)
  await log({ organizerUid, eventSlug: a.eventSlug, eventName, templateKey: 'event_cancelled', to, name, subject: `Cancelled: ${eventName}`, provider, outcome, messageId, registrationId: a.registrationId })
  return outcome
}

// ═══ Event updated ══════════════════════════════════════════════════════════════════════════════════
export async function deliverEventUpdated(a: Extract<AttendeeAudience, { notification: 'event_updated' }>): Promise<AttendeeEmailOutcome> {
  const [regSnap, evSnap, noticeSnap] = await Promise.all([
    adminDb.collection('registrations').doc(a.registrationId).get(),
    adminDb.collection('events').doc(a.eventSlug).get(),
    adminDb.collection(EVENT_UPDATE_NOTICES).doc(a.noticeId).get(),
  ])
  const reg = regSnap.exists ? regSnap.data() as Rec : null
  const skip = eventUpdateNoticeSkip(reg, a.eventSlug)
  if (skip || !reg) return { kind: 'skip', reason: skip ?? 'registration_missing' }
  if (!evSnap.exists || !LIVE_FOR_UPDATES.has(String(evSnap.get('lifecycleStatus')))) return { kind: 'skip', reason: 'event_not_live' }
  const changes = Array.isArray(noticeSnap.get('changes')) ? (noticeSnap.get('changes') as unknown[]).filter((x): x is string => typeof x === 'string') : []
  if (!noticeSnap.exists || changes.length === 0) return { kind: 'skip', reason: 'notice_missing' }
  const organizerUid = str(reg.organizerUid) || str(evSnap.get('uid'))
  if (!(await organizerAllows(organizerUid, 'sendEventUpdates'))) return { kind: 'skip', reason: 'organizer_disabled' }
  const provider = await resolveEventEmailProvider(a.eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, provider)) return { kind: 'skip', reason: 'email_not_configured' }
  const attendee = reg.attendee as Rec
  const eventName = str(reg.eventName) || str(noticeSnap.get('eventName')) || 'your event'
  const to = str(attendee.email), name = str(attendee.name)
  const { outcome, messageId } = await send(NotificationType.EVENT_UPDATED, {
    to, attendeeName: name, eventName, changes, eventPageUrl: emailUrl(`/events/${encodeURIComponent(a.eventSlug)}`),
  }, provider, a.eventSlug)
  await log({ organizerUid, eventSlug: a.eventSlug, eventName, templateKey: 'event_updated', to, name, subject: `Update: ${eventName}`, provider, outcome, messageId, registrationId: a.registrationId })
  return outcome
}

// ═══ Paid, awaiting approval ════════════════════════════════════════════════════════════════════════
/** PURE — still a PAID registration awaiting approval (an approved / rejected / refunded one gets its own email). */
export function pendingApprovalSkip(reg: Rec | null | undefined): string | null {
  if (!reg) return 'registration_missing'
  if (reg.status !== 'pending') return `registration_${str(reg.status) || 'unknown'}`
  if (reg.paymentStatus !== 'paid') return `payment_${str(reg.paymentStatus) || 'unknown'}`
  if (!(typeof reg.amount === 'number' && reg.amount > 0)) return 'not_paid_amount'
  if (!str((reg.attendee as Rec | undefined)?.email) || !str(reg.eventSlug) || !str(reg.organizerUid)) return 'registration_incomplete'
  return null
}

export async function deliverPendingApproval(a: Extract<AttendeeAudience, { notification: 'registration_pending_approval' }>): Promise<AttendeeEmailOutcome> {
  const snap = await adminDb.collection('registrations').doc(a.registrationId).get()
  const reg = snap.exists ? snap.data() as Rec : null
  const skip = pendingApprovalSkip(reg)
  if (skip || !reg) return { kind: 'skip', reason: skip ?? 'registration_missing' }
  const eventSlug = str(reg.eventSlug)
  const provider = await resolveEventEmailProvider(eventSlug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, provider)) return { kind: 'skip', reason: 'email_not_configured' }
  const attendee = reg.attendee as Rec
  const eventName = str(reg.eventName) || 'your event'
  const to = str(attendee.email), name = str(attendee.name)
  const amount = (reg.amount as number) / 100   // registration.amount is in PAISE (lib/registrations/types)
  const { outcome, messageId } = await send(NotificationType.REGISTRATION_PENDING_APPROVAL, {
    to, attendeeName: name, eventName, passName: str(reg.passName),
    amountPaid: `₹${amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  }, provider, eventSlug)
  await log({ organizerUid: str(reg.organizerUid), eventSlug, eventName, templateKey: 'registration_pending_approval', to, name, subject: pendingApprovalSubject(eventName), provider, outcome, messageId, registrationId: a.registrationId })
  return outcome
}

// ═══ Donation receipt (standard or 80G) ═════════════════════════════════════════════════════════════
/**
 * PURE — the 80G variant is sent ONLY when the GENERATED receipt is an 80G receipt AND the campaign's 80G record is
 * complete and current at the payment date: PAN, registration number and an unexpired certificate. Otherwise the standard
 * receipt is sent — never a tax claim the records do not support. (The donor's PAN is not captured by the checkout today;
 * see the Phase 2 report.)
 */
export function eightyGDetails(receipt: Rec | null | undefined, taxConfig: Rec | null | undefined, paidAtMs: number | null):
  { organizerPan: string; reg80GNumber: string; certValidUntil: string } | null {
  if (!receipt || receipt.is80G !== true || !taxConfig || taxConfig.enabled !== true) return null
  const pan = str(taxConfig.organizationPan), reg = str(taxConfig.registrationNumber), expiry = str(taxConfig.certificateExpiry)
  if (!pan || !reg || !expiry) return null
  const expiryMs = Date.parse(expiry)
  if (!Number.isFinite(expiryMs) || (paidAtMs !== null && expiryMs < paidAtMs)) return null
  return { organizerPan: pan, reg80GNumber: reg, certValidUntil: new Date(expiryMs).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' }) }
}

/** PURE — the donation must be COMPLETED with THIS generated receipt and a donor address. */
export function donationReceiptSkip(donation: Rec | null | undefined, receiptId: string, receipt: Rec | null | undefined): string | null {
  if (!donation) return 'donation_missing'
  if (donation.status !== 'successful') return `donation_${str(donation.status) || 'unknown'}`
  if (donation.receiptId !== receiptId || !str(donation.receiptNumber)) return 'receipt_mismatch'
  if (!receipt) return 'receipt_missing'
  if (!str(donation.donorEmail)) return 'no_email'
  return null
}

export async function deliverDonationReceipt(a: Extract<AttendeeAudience, { notification: 'donation_receipt' }>): Promise<AttendeeEmailOutcome> {
  const [dSnap, rSnap] = await Promise.all([
    adminDb.collection('donations').doc(a.donationId).get(),
    adminDb.collection('donationReceipts').doc(a.receiptId).get(),
  ])
  const d = dSnap.exists ? dSnap.data() as Rec : null
  const receipt = rSnap.exists ? rSnap.data() as Rec : null
  const skip = donationReceiptSkip(d, a.receiptId, receipt)
  if (skip || !d) return { kind: 'skip', reason: skip ?? 'donation_missing' }
  const slug = str(d.campaignSlug)
  const cSnap = slug ? await adminDb.collection('donationCampaigns').doc(slug).get() : null
  const campaign = cSnap?.exists ? cSnap.data() as Rec : null
  const details = (campaign?.campaignDetails ?? {}) as Rec
  const campaignTitle = str(campaign?.title) || str((details.info as Rec | undefined)?.title) || 'your donation'
  const organizerName = str((details.organizer as Rec | undefined)?.name) || 'the organiser'
  const provider = await resolveEventEmailProvider(slug)
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, provider)) return { kind: 'skip', reason: 'email_not_configured' }
  const paidAtMs = ms(d.paidAt)
  const token = signReceiptToken(a.receiptId)
  const base = {
    // the name as the GENERATED receipt states it (an anonymous donation's receipt says 'Anonymous')
    to: str(d.donorEmail), donorName: str(receipt?.donorName) || str(d.donorName), donorEmail: str(d.donorEmail), campaignTitle, organizerName,
    amountRupees: (typeof d.amountPaise === 'number' ? d.amountPaise : 0) / 100, receiptNumber: str(d.receiptNumber),
    transactionId: str(d.razorpayPaymentId) || str(d.receiptNumber),
    paidAt: paidAtMs !== null ? new Date(paidAtMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST' : '',
    receiptUrl: emailUrl(`/donations/receipt/${encodeURIComponent(a.receiptId)}?token=${encodeURIComponent(token)}`),
    downloadUrl: emailUrl(`/api/donations/receipt/${encodeURIComponent(a.receiptId)}?token=${encodeURIComponent(token)}`),
  }
  const g = eightyGDetails(receipt, details.taxConfig as Rec | undefined, paidAtMs)
  const { outcome, messageId } = g
    ? await send(NotificationType.DONATION_80G_RECEIPT, { ...base, ...g }, provider)
    : await send(NotificationType.DONATION_RECEIPT, base, provider)
  await log({
    organizerUid: str(d.organizerUid), eventSlug: slug, eventName: campaignTitle, templateKey: g ? 'donation_80g_receipt' : 'donation_receipt',
    to: base.to, name: base.donorName, subject: g ? `80G Tax Receipt – ${campaignTitle}` : `Your donation receipt – ${campaignTitle}`, provider, outcome, messageId,
  })
  return outcome
}
