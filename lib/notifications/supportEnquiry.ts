// Phase 5D — the contact-enquiry alert to the SUPPORT mailbox, as a durable outbox message. Server-only.
//
// The `enquiries` collection is the record; this is the operational alert about it. It used to be a direct
// `provider.sendCustomEmail` in /api/contact whose failure was logged and lost. Now:
//
//   • the route writes the enquiry AND this message in ONE Firestore batch (stageOutboxMessage — the existing helper,
//     the existing schema): the alert exists if and only if the enquiry does;
//   • the message stores REFERENCES ONLY — audience { kind: 'support', enquiryId } and neutral copy. No name, address,
//     phone or message text ever lands in the outbox (its content rule), so it carries nothing to scrub;
//   • at delivery (deliverSupportEnquiry, called by the outbox's support branch under its lease) the enquiry is read by
//     id and the SAME email as before is built from it — same subject, same body (buildEnquiryEmailHtml), plus the
//     enquiry reference so staff can find the record — and sent through the notification engine on the platform
//     email provider the Super Admin selected (the engine resolves it exactly as the route did);
//   • the recipient is resolved at delivery from the SAME setting as before: SUPPORT_EMAIL, else support@registerdesk.in.
//     A value that is not an email address is a definite failure: the outbox backs off and ends 'failed' — visible,
//     never silently dropped, and never touching the enquiry.
//
// The id `contact_enquiry_<enquiryId>` is the idempotency key: one alert per enquiry, created once.

import { adminDb } from '@/lib/firebase/admin'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { buildEnquiryEmailHtml, type EnquiryInput } from '@/lib/marketing/enquiry'
import type { OutboxMessageInput } from './outbox'

/** Where internal notifications land. Overridable per environment (unchanged from the route). */
export const DEFAULT_SUPPORT_EMAIL = 'support@registerdesk.in'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The support mailbox, resolved NOW (at delivery): SUPPORT_EMAIL, else the default. null when misconfigured. */
export function resolveSupportEmail(): string | null {
  const v = process.env.SUPPORT_EMAIL?.trim() || DEFAULT_SUPPORT_EMAIL
  return EMAIL_RE.test(v) ? v : null
}

/** The one alert per enquiry — the outbox id IS the idempotency key. */
export const supportEnquiryNoticeId = (enquiryId: string) => `contact_enquiry_${enquiryId}`

/** Pure: the reference-only outbox message for one enquiry (no personal data — the content is read at delivery). */
export function supportEnquiryNotice(enquiryId: string): OutboxMessageInput {
  return {
    id: supportEnquiryNoticeId(enquiryId),
    audience: { kind: 'support', enquiryId },
    subject: 'New contact enquiry',
    heading: 'New contact enquiry',
    intro: 'A contact enquiry was submitted. Its details are read from the stored enquiry when the alert is sent.',
    facts: [{ label: 'Enquiry ID', value: enquiryId }],
    path: '/',
    ctaLabel: 'Open RegisterDesk',
  }
}

export type SupportEmailOutcome =
  | { kind: 'sent' }
  | { kind: 'unknown' }
  | { kind: 'suppressed' }
  | { kind: 'skip'; reason: string }
  | { kind: 'failed'; error: string }

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const opt = (v: unknown) => (typeof v === 'string' && v ? v : undefined)

/** Pure: the enquiry as the email builder expects it, from the stored record. */
export function enquiryFromRecord(d: Record<string, unknown>): EnquiryInput {
  return {
    fullName: str(d.fullName), workEmail: str(d.workEmail), message: str(d.message),
    organization: opt(d.organization), phone: opt(d.phone), country: opt(d.country), eventType: opt(d.eventType),
    attendees: opt(d.attendees), demoDate: opt(d.demoDate), subject: opt(d.subject),
  }
}

/** When it was received — the enquiry's own createdAt (the alert may be delivered later), as the route formatted it. */
function receivedAt(d: Record<string, unknown>): string {
  const t = (d.createdAt as { toDate?: () => Date } | undefined)?.toDate?.()
  return (t instanceof Date && !isNaN(t.getTime()) ? t : new Date())
    .toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })
}

/**
 * Sends the alert for one enquiry. Never writes anything; a read error throws (the outbox counts it as a failure and
 * retries). Never logs enquiry contents.
 */
export async function deliverSupportEnquiry(enquiryId: string): Promise<SupportEmailOutcome> {
  const snap = await adminDb.collection('enquiries').doc(enquiryId).get()
  if (!snap.exists) return { kind: 'skip', reason: 'enquiry_missing' }
  const to = resolveSupportEmail()
  if (!to) return { kind: 'failed', error: 'support recipient is not configured as a valid email address (SUPPORT_EMAIL)' }
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL)) return { kind: 'failed', error: 'email channel disabled' }
  const d = snap.data() as Record<string, unknown>
  const enquiry = enquiryFromRecord(d)
  const res = await notificationEngine.send(NotificationType.CUSTOM_EMAIL, {
    to,
    subject: `New Contact Enquiry — ${enquiry.fullName}`,
    html: buildEnquiryEmailHtml(enquiry, receivedAt(d), enquiryId),
  })
  if (res && res.success === false) {
    if (res.suppressed) return { kind: 'suppressed' }
    if (res.deliveryUnknown) return { kind: 'unknown' }
    return { kind: 'failed', error: res.error ?? 'not sent' }
  }
  return { kind: 'sent' }
}
