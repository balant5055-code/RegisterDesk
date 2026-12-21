// RD-E360-P5 · per-event service restrictions — PURE (client and server safe).
//
// A Super Admin can stop ONE service for ONE event. Each service is its own switch:
//
//   eventAdminControls/{slug}.serviceRestrictions.<service> = { restricted, reason, updatedBy, updatedAt }
//
// The same server-only document as the event's coupon and participant-document switches, separate from
// events/{slug}, so a publish / republish can never drop it and no organizer can read or write it.
//
// What a restriction means: NEW use of the service stops. Nothing that already exists is removed or hidden, the
// organizer's own settings are kept, and purchased allowances are neither used nor changed. It is an administrative
// decision — never to be reported as an exhausted allowance, a provider failure or the organizer's own setting.

export const SERVICE_RESTRICTIONS_FIELD = 'serviceRestrictions'

export const RESTRICTABLE_SERVICES = ['registrations', 'whatsapp', 'email', 'certificates', 'media'] as const
export type RestrictableService = (typeof RESTRICTABLE_SERVICES)[number]

export const isRestrictableService = (v: unknown): v is RestrictableService =>
  (RESTRICTABLE_SERVICES as readonly unknown[]).includes(v)

export const SERVICE_RESTRICTION_LABEL: Readonly<Record<RestrictableService, string>> = {
  registrations: 'New registrations',
  whatsapp:      'WhatsApp',
  email:         'Email',
  certificates:  'Certificates',
  media:         'Photos and media',
}

/** What stops, and what keeps working — shown to the Super Admin before they decide. */
export const SERVICE_RESTRICTION_EFFECT: Readonly<Record<RestrictableService, { stops: string; keeps: string }>> = {
  registrations: {
    stops: 'New registrations: online, walk-in, imported and waitlist invitations. A payment already being made is held for your review, never refunded automatically. Allowing registrations again does not release it or turn it into a registration: you approve its refund in Finance.',
    keeps: 'Existing registrations, tickets, check-in, approvals and refunds.',
  },
  whatsapp: {
    stops: 'Every WhatsApp message to this event’s attendees: confirmations, QR tickets, certificates, cancellations and broadcasts. Messages not sent are not charged.',
    keeps: 'WhatsApp alerts to the organizer, and replies (STOP) from attendees.',
  },
  email: {
    stops: 'Every email to this event’s attendees and applicants, INCLUDING tickets, cancellation and refund notices, reminders and broadcasts. Messages skipped meanwhile are never sent automatically later. Tickets, certificates and event-cancelled notices can be resent by hand; refund, rejection and single-registration cancellation notices cannot.',
    keeps: 'Emails to the organizer and to admins, and sign-in codes.',
  },
  certificates: {
    stops: 'Issuing and regenerating certificates, one at a time or in bulk. No certificate allowance is used.',
    keeps: 'Certificates already issued: viewing, downloading and verifying.',
  },
  media: {
    stops: 'New photo uploads and new photo branding artwork. No photo allowance is used.',
    keeps: 'Photos already uploaded, and the public galleries.',
  },
}

/** What an organizer, attendee or log reader is told. Says WHO stopped it, never the Super Admin's reason. */
export const SERVICE_RESTRICTED_MESSAGE: Readonly<Record<RestrictableService, string>> = {
  registrations: 'New registrations for this event have been paused by RegisterDesk.',
  whatsapp:      'Not sent — WhatsApp has been restricted for this event by RegisterDesk',
  email:         'Not sent — email has been restricted for this event by RegisterDesk',
  certificates:  'Certificates have been restricted for this event by RegisterDesk, so new ones cannot be issued. Contact RegisterDesk support.',
  media:         'Photo uploads have been restricted for this event by RegisterDesk. Contact RegisterDesk support.',
}

export const SERVICE_RESTRICTED_CODE = 'SERVICE_RESTRICTED'
/** The registration gate / transaction refusal. */
export const REGISTRATIONS_RESTRICTED = 'REGISTRATIONS_RESTRICTED' as const
/** The reason code recorded where a message is skipped. */
export const restrictedSkipReason = (s: 'whatsapp' | 'email') => `${s}_restricted_by_admin`

export interface ServiceRestriction {
  service:    RestrictableService
  restricted: boolean
  /** The reason of the LAST change (restricting or allowing again); null when never changed. */
  reason:     string | null
  updatedBy:  string | null
  updatedAt:  string | null
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const iso = (v: unknown): string | null =>
  v && typeof (v as { toDate?: unknown }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null

/** One service's restriction from an `eventAdminControls/{slug}` document already read (absent ⇒ not restricted). */
export function serviceRestrictionFrom(controls: unknown, service: RestrictableService): ServiceRestriction {
  const r = rec(rec(rec(controls)[SERVICE_RESTRICTIONS_FIELD])[service])
  return {
    service, restricted: r.restricted === true,
    reason: str(r.reason), updatedBy: str(r.updatedBy), updatedAt: iso(r.updatedAt),
  }
}

/** Is this service restricted, from the control document's data? */
export const isRestrictedIn = (controls: unknown, service: RestrictableService): boolean =>
  serviceRestrictionFrom(controls, service).restricted

export function serviceRestrictionsFrom(controls: unknown): ServiceRestriction[] {
  return RESTRICTABLE_SERVICES.map(s => serviceRestrictionFrom(controls, s))
}
