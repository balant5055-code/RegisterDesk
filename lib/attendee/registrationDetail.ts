// M2-1 — ONE registration's details for the attendee who owns it. Server-only.
//
// ═══ OWNERSHIP ═══════════════════════════════════════════════════════════════
// The caller passes the email of the VERIFIED attendee session (requireAttendee); nothing the
// browser supplies is trusted except the registration id it asks about. The registration is
// loaded by its document id FIRST and its own attendee.email is compared with the session's —
// never the other way round, and never by an order / refund / payment id.
//
// A missing registration, another attendee's registration, a malformed id and a registration
// with no owner email ALL return the same `null`: whoever calls this learns nothing about
// whether someone else's registration exists. (Registration ids are random UUIDs, but the
// uniform answer is what makes that irrelevant.) A Firestore failure THROWS — it is an error,
// never dressed up as "not found".
//
// ═══ WHAT LEAVES THIS FUNCTION ═══════════════════════════════════════════════
// An explicit allow-list, built field by field — never a spread of the raw document. Not
// returned: organizerUid, uid, formResponses, payment/order/refund ids, amounts, fees, refund
// claims and internals, check-in operator data, audit fields, delivery-status fields, and the
// online venue's meeting URL / id / passcode (meeting access is delivered by email).
//
// ═══ EVENT CONTENT ═══════════════════════════════════════════════════════════
// Event details come through the SAME public boundary as the public event page
// (lib/events/publicEventAccess.findPublicEvent: lifecycle allow-list + moderation). For an
// event the public may not see (draft, archived, taken down), only the event NAME already
// copied onto the registration is returned — no schedule, venue, image or public URL.
//
// Everything else is reused, not re-derived: ticket validity (M0 ticketValidity), the ticket
// page link (attendeeTicketUrl — the same rule as the lists), the usable-code rule, payment
// status wording, event timing, the event image fallback chain and the public event URL.

import { adminDb } from '@/lib/firebase/admin'
import type { RegistrationDocument } from '@/lib/registrations/types'
import { ticketValidity } from '@/lib/registrations/ticketValidity'
import { normalizeEmail } from '@/lib/attendee/identity'
import { isValidDocId } from '@/lib/attendee/listCursor'
import { attendeeTicketUrl, usableTicketCode } from '@/lib/attendee/data'
import { paymentStatusView } from '@/lib/attendee/registrationDisplay'
import { classifyEventTiming, type EventTiming } from '@/lib/attendee/eventTiming'
import { findPublicEvent } from '@/lib/events/publicEventAccess'
import { eventImageUrls } from '@/lib/events/eventPageProps'
import { buildEventHref } from '@/lib/events/registerHref'
import { toISO } from '@/lib/reports/format'
import { attendeePaidAtFields, type PaidAtSource } from '@/lib/attendee/paymentDate'
import { attendeePaymentSummary, type AttendeePaymentSummary } from '@/lib/attendee/paymentSummary'
import type { AttendeeRefundEntry } from '@/lib/attendee/refundHistory'
import { readAttendeeRefundHistory } from '@/lib/attendee/refundRecords'
import { refundTotalsState, attendeeRefundLine, type RefundTotalsState } from '@/lib/attendee/refundConsistency'
import { refundLabel, totalRefundedPaise } from '@/lib/registrations/paymentDisplay'

// M2-4 constants now live with the shared reader (lib/attendee/refundRecords) — re-exported for existing importers
export { ATTENDEE_GATEWAY_REFUNDS_COLLECTION, ATTENDEE_MANUAL_REFUNDS_COLLECTION, ATTENDEE_REFUND_HISTORY_CAP } from '@/lib/attendee/refundRecords'
import { ONLINE_PLATFORM_LABELS, type EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'

export interface AttendeeRegistrationDetail {
  registrationId: string
  /** The ticket / registration code (RD-XXXXXXXX), or null when the stored code is unusable. */
  ticketCode:     string | null
  status:         string
  /** The STORED payment status, as recorded — no transaction history in this batch. */
  paymentStatus:  string | null
  /** Attendee wording for paymentStatus (missing / unknown is never shown as paid). */
  paymentStatusLabel: string
  registeredAt:   string | null
  updatedAt:      string | null
  /** PAID_AT-2: when the payment was taken / confirmed (lib/attendee/paymentDate) — both or neither; null on legacy. */
  paidAt:         string | null
  paidAtSource:   PaidAtSource | null
  /** M2-3: the payment summary + history, from this registration only (lib/attendee/paymentSummary). */
  payment:        AttendeePaymentSummary
  /** M2-4: this registration's refunds, oldest first (lib/attendee/refundHistory); `available` false when the read
   *  failed or was capped — the UI then says so instead of claiming there are no refunds. */
  refunds:        {
    available: boolean
    history:   AttendeeRefundEntry[]
    /** M2-5: the counted total (M2-3) cross-checked against the history (M2-4) — lib/attendee/refundConsistency */
    totals:    RefundTotalsState
    /** M2-5: the ONE refund line the list shows too (null = nothing refund-related to say) */
    line:      string | null
  }
  pass:     { id: string; name: string }
  attendee: { name: string; email: string; phone: string | null }
  ticket: {
    /** M0: would the entry gate admit this ticket right now? */
    valid:   boolean
    /** M0: refunded / cancelled — permanently not valid for entry. */
    voided:  boolean
    label:   string
    note:    string | null
    /** The public ticket page — ONLY for a valid ticket with a usable code (attendeeTicketUrl). */
    pageUrl: string | null
  }
  event: {
    slug: string
    /** The event's current public name, else the name copied onto the registration. */
    name: string
    /** True when the event passes the public-page boundary; every field below is null otherwise. */
    publiclyVisible: boolean
    schedule: {
      startDate: string | null
      startTime: string | null
      endDate:   string | null
      endTime:   string | null
      timezone:  string | null
    } | null
    timing:   EventTiming
    location: {
      type:     'physical' | 'online' | 'hybrid'
      /** Physical part (physical / hybrid). */
      venueName: string | null
      address:   string | null
      city:      string | null
      state:     string | null
      country:   string | null
      /** Online part (online / hybrid): the platform label only — never the meeting link. */
      onlinePlatform: string | null
    } | null
    imageUrl: string | null
    publicUrl: string | null
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
/** Only absolute http(s) image URLs are passed on (never data: URLs or other schemes). */
const httpUrl = (v: unknown): string | null => {
  const s = str(v)
  return s && /^https?:\/\//i.test(s) ? s : null
}

function buildLocation(ed: EventDetailsDraft): AttendeeRegistrationDetail['event']['location'] {
  const venue = ed.venue
  if (!venue || (venue.type !== 'physical' && venue.type !== 'online' && venue.type !== 'hybrid')) return null
  const physical = venue.type === 'online' ? null : venue.physical
  const online   = venue.type === 'physical' ? null : venue.online
  const address = physical ? [str(physical.addressLine1), str(physical.addressLine2)].filter(Boolean).join(', ') || null : null
  // The platform's display label (the wizard's own label map); a custom platform shows its name.
  const platform = online
    ? (online.platform === 'custom'
        ? str(online.platformCustomName) ?? ONLINE_PLATFORM_LABELS.custom
        : (Object.prototype.hasOwnProperty.call(ONLINE_PLATFORM_LABELS, online.platform) ? ONLINE_PLATFORM_LABELS[online.platform] : null))
    : null
  return {
    type:           venue.type,
    venueName:      physical ? str(physical.name) : null,
    address,
    city:           physical ? str(physical.city) : null,
    state:          physical ? str(physical.state) : null,
    country:        physical ? str(physical.country) : null,
    onlinePlatform: platform,
  }
}

/**
 * The registration `registrationId` for the attendee whose verified session email is
 * `attendeeEmail`, or null — the SAME null for missing, malformed and other-attendee ids.
 * Throws on a Firestore failure.
 */
export async function getAttendeeRegistrationDetail(
  registrationId: unknown,
  attendeeEmail: string,
  now: Date = new Date(),
): Promise<AttendeeRegistrationDetail | null> {
  if (!isValidDocId(registrationId)) return null
  const owner = typeof attendeeEmail === 'string' ? normalizeEmail(attendeeEmail) : ''
  if (!owner) return null

  const snap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!snap.exists) return null
  const reg = snap.data() as RegistrationDocument

  const regEmail = typeof reg.attendee?.email === 'string' ? normalizeEmail(reg.attendee.email) : ''
  if (!regEmail || regEmail !== owner) return null          // indistinguishable from "missing"

  const slug = typeof reg.eventSlug === 'string' ? reg.eventSlug : ''
  const publicEvent = isValidDocId(slug) ? await findPublicEvent(slug) : null
  const ed = (publicEvent?.eventDetails ?? null) as EventDetailsDraft | null
  const schedule = ed?.schedule
    ? {
        startDate: str(ed.schedule.startDate),
        startTime: str(ed.schedule.startTime),
        endDate:   str(ed.schedule.endDate),
        endTime:   str(ed.schedule.endTime),
        timezone:  str(ed.schedule.timezone),
      }
    : null

  const validity = ticketValidity(reg)
  const status   = typeof reg.status === 'string' ? reg.status : 'unknown'
  const paymentStatus = typeof reg.paymentStatus === 'string' ? reg.paymentStatus : null
  const paid = attendeePaidAtFields(reg as { paidAt?: unknown; paidAtSource?: unknown })
  // only AFTER ownership was verified above; a failed / capped read is logged by the reader and shown as unavailable
  const refundRecords = await readAttendeeRefundHistory(registrationId)
  const refundTotals = refundTotalsState(totalRefundedPaise(reg), refundRecords)
  const refunds = {
    available: refundRecords !== null,
    history:   refundRecords ?? [],
    totals:    refundTotals,
    line:      attendeeRefundLine({ paymentStatus: reg.paymentStatus, refundLabel: refundLabel(reg), refundedPaise: totalRefundedPaise(reg), totals: refundTotals, history: refundRecords }),
  }

  return {
    registrationId,
    ticketCode:         usableTicketCode(reg.ticketCode),
    status,
    paymentStatus,
    paymentStatusLabel: paymentStatusView(paymentStatus).label,
    registeredAt:       toISO(reg.registeredAt),
    updatedAt:          toISO(reg.updatedAt),
    paidAt:             paid.paidAt,
    paidAtSource:       paid.paidAtSource,
    payment:            attendeePaymentSummary(reg as Parameters<typeof attendeePaymentSummary>[0]),
    refunds,
    pass:     { id: typeof reg.passId === 'string' ? reg.passId : '', name: typeof reg.passName === 'string' ? reg.passName : '' },
    attendee: {
      name:  typeof reg.attendee?.name === 'string' ? reg.attendee.name : '',
      email: regEmail,
      phone: str(reg.attendee?.phone),
    },
    ticket: {
      valid:   validity.valid,
      voided:  validity.voided,
      label:   validity.label,
      note:    validity.note,
      pageUrl: attendeeTicketUrl(registrationId, reg),
    },
    event: {
      slug,
      name:            str(ed?.info?.name) ?? (typeof reg.eventName === 'string' ? reg.eventName : ''),
      publiclyVisible: publicEvent !== null,
      schedule,
      timing:          classifyEventTiming(ed?.schedule ?? null, now),
      location:        ed ? buildLocation(ed) : null,
      imageUrl:        ed ? httpUrl(eventImageUrls(ed).bannerUrl) : null,
      publicUrl:       publicEvent ? buildEventHref(slug) : null,
    },
  }
}
