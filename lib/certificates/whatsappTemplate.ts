// Which Meta template a certificate WhatsApp uses, and its variables. Server-only.
//
// RD-CERT-WA-V4 — while the `whatsappCertificateV3` flag is on (the key is kept so the stored Business Configuration
// stays valid; it now means "the corrected certificate template"), one of TWO Meta templates is sent:
//   • `certificate_ready_v4`        — five variables, signed "Best regards, <organisation>", when the workspace HAS an
//                                     organisation name;
//   • `certificate_ready_v4_no_org` — four variables, no sign-off at all, when it has none.
// Meta templates cannot leave a line out, so "omit 'Best regards,' and the organisation line" is a second template —
// never a blank, a placeholder or a person's name in {{5}}. Otherwise — and whenever the flag cannot be read —
// `certificate_ready_v2` is sent exactly as before: v2 stays the fallback until v4 is verified with Meta.
// `certificate_ready_v3` (signed with the event's free-text "Organizer Name", often a person) is retired: never sent.
// The send itself (claim, funding, opt-out, preference, logging) is lib/certificates/whatsapp.ts.
//
// v4 variables, in Meta's order ({{1}}…{{5}}; registry CERTIFICATE_READY_V4.requiredVariables):
//   1 attendeeName     — the certificate's participant name
//   2 eventName        — the certificate's event name
//   3 certificateUrl   — the event's Certificate Center, the SAME link as v2 and the certificate email. Never the
//                        permanent download key: the Center hands out a short-lived capability after a lookup.
//   4 ticketId         — shown as "Registration ID": the RegisterDesk TICKET ID ("RD-XXXXXXXX") = registrations/{id}.ticketCode
//                        of the registration the certificate was issued for (where the phone number came from). NEVER the
//                        registration's Firestore document id (a uuid). Not RD-shaped ⇒ blank ⇒ the send is refused
//                        before Meta is called (unit released, retryable) — an internal id is never shown instead.
//   5 organizationName — the WORKSPACE's organisation name: users/{organizerUid}.organizationName (asked at organizer
//                        sign-up, edited in Settings › Organization name). Never the event's "Organizer Name" box, the
//                        account holder's own name, or the email-branding sender name.
// The no-org template is {{1}}…{{4}} above, in the same order.
// A value Meta would refuse (a line break, a tab, more than four spaces in a row) is tidied; a blank attendee name
// falls back to a neutral word, so a message is never refused for a missing name.

import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'
import { NotificationType } from '@/lib/notifications'
import { isRegisterDeskTicketId } from '@/lib/registrations/ticketCode'

export const ATTENDEE_NAME_FALLBACK = 'Participant'
/** Long enough for any real name or link; keeps one value from swallowing the message. */
const MAX_PARAM = 200

/** One line Meta accepts: no line breaks or tabs, single spaces, trimmed; '' when nothing is left. */
export function whatsAppParam(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, MAX_PARAM).trim()
}

/** The workspace's organisation name from its users/{uid} document, or '' (then the unsigned template is used). */
export function workspaceOrganizationName(workspaceUser: unknown): string {
  const rec = workspaceUser && typeof workspaceUser === 'object' ? workspaceUser as Record<string, unknown> : {}
  return whatsAppParam(rec.organizationName)
}

/** Is the corrected template switched on? FAIL-CLOSED: an unreadable configuration means v2. */
export async function isCertificateWhatsAppV4Enabled(): Promise<boolean> {
  try {
    return (await getFeatureFlags()).whatsappCertificateV3 === true
  } catch {
    return false
  }
}

export interface CertificateWhatsAppInput {
  attendeeName:     string | null | undefined
  eventName:        string
  certificateUrl:   string
  /** registrations/{id}.ticketCode — the attendee's "RD-XXXXXXXX" ID. Anything else is dropped, never shown. */
  ticketId:         string | null | undefined
  /** users/{organizerUid}.organizationName — blank means "no organisation name": the unsigned template. */
  organizationName: string | null | undefined
}

export type CertificateWhatsAppV4 =
  | { type: typeof NotificationType.CERTIFICATE_READY_V4
      variables: { attendeeName: string; eventName: string; certificateUrl: string; ticketId: string; organizationName: string } }
  | { type: typeof NotificationType.CERTIFICATE_READY_V4_NO_ORG
      variables: { attendeeName: string; eventName: string; certificateUrl: string; ticketId: string } }

/** The attendee's ticket ID if it is one ("RD-…", upper-cased), else '' — never a uuid or any other internal id. */
export function registerDeskTicketId(raw: unknown): string {
  const v = whatsAppParam(raw).toUpperCase()
  return isRegisterDeskTicketId(v) ? v : ''
}

/** The template and its variables, in Meta's order: signed when there is an organisation name, unsigned otherwise. */
export function certificateWhatsAppV4(input: CertificateWhatsAppInput): CertificateWhatsAppV4 {
  const base = {
    attendeeName:   whatsAppParam(input.attendeeName) || ATTENDEE_NAME_FALLBACK,
    eventName:      whatsAppParam(input.eventName),
    certificateUrl: whatsAppParam(input.certificateUrl),
    ticketId:       registerDeskTicketId(input.ticketId),
  }
  const organizationName = whatsAppParam(input.organizationName)
  return organizationName
    ? { type: NotificationType.CERTIFICATE_READY_V4, variables: { ...base, organizationName } }
    : { type: NotificationType.CERTIFICATE_READY_V4_NO_ORG, variables: base }
}
