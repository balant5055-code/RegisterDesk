// Which Meta template a certificate WhatsApp uses, and its variables. Server-only.
//
// `certificate_ready_v3` (five variables) is used only while the `whatsappCertificateV3` flag is on. Otherwise — and
// whenever the flag cannot be read — `certificate_ready_v2` is sent exactly as before: v2 is the fallback until v3 is
// verified with Meta. The send itself (claim, funding, opt-out, preference, logging) is lib/certificates/whatsapp.ts.
//
// v3 variables, in Meta's order ({{1}}…{{5}}; registry CERTIFICATE_READY_V3.requiredVariables):
//   1 attendeeName   — the certificate's participant name
//   2 eventName      — the certificate's event name
//   3 certificateUrl — the event's Certificate Center, the SAME link as v2 and the certificate email. Never the
//                      permanent download key: the Center hands out a short-lived capability after a lookup.
//   4 registrationId — the registration the certificate was issued for, which is also where the phone number came from
//   5 organizerName  — the organizer as the event names them (eventDetails.organizer.name)
// A value Meta would refuse (blank, a line break, a tab, more than four spaces in a row) is tidied, and a blank optional
// name falls back to a neutral word, so a message is never refused for a missing name.

import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'

export const ATTENDEE_NAME_FALLBACK  = 'Participant'
export const ORGANIZER_NAME_FALLBACK = 'Event organiser'
/** Long enough for any real name or link; keeps one value from swallowing the message. */
const MAX_PARAM = 200

/** One line Meta accepts: no line breaks or tabs, single spaces, trimmed; '' when nothing is left. */
export function whatsAppParam(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, MAX_PARAM).trim()
}

/** The organizer as the event names them, or '' (then the fallback is used). */
export function eventOrganizerName(event: unknown): string {
  const rec = (v: unknown) => (v && typeof v === 'object' ? v as Record<string, unknown> : {})
  return whatsAppParam(rec(rec(rec(event).eventDetails).organizer).name)
}

/** Is v3 switched on? FAIL-CLOSED: an unreadable configuration means v2. */
export async function isCertificateWhatsAppV3Enabled(): Promise<boolean> {
  try {
    return (await getFeatureFlags()).whatsappCertificateV3 === true
  } catch {
    return false
  }
}

export interface CertificateWhatsAppInput {
  attendeeName:   string | null | undefined
  eventName:      string
  certificateUrl: string
  registrationId: string
  organizerName:  string | null | undefined
}

/** The five v3 variables, in Meta's order. Never blank: a missing name falls back to a neutral word. */
export function certificateWhatsAppV3Variables(input: CertificateWhatsAppInput): {
  attendeeName: string; eventName: string; certificateUrl: string; registrationId: string; organizerName: string
} {
  return {
    attendeeName:   whatsAppParam(input.attendeeName) || ATTENDEE_NAME_FALLBACK,
    eventName:      whatsAppParam(input.eventName),
    certificateUrl: whatsAppParam(input.certificateUrl),
    registrationId: whatsAppParam(input.registrationId),
    organizerName:  whatsAppParam(input.organizerName) || ORGANIZER_NAME_FALLBACK,
  }
}
