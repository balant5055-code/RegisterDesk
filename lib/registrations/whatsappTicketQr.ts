// WhatsApp event ticket QR — server-only. Prepares the `registerdesk_event_ticket` message (the attendee's QR
// as the image header) for the two senders of the registration WhatsApp: the automatic confirmation and the
// organizer's manual retry. lib/whatsapp/memberTicketQr uses the same preparation for each other member of a team.
//
// It is the SAME message in a better form, not an additional one: the caller keeps its guards (approved only,
// one attempt per registration, event switch, STOP), its single prepaid unit and its acceptance record. When the
// QR cannot be used the caller sends the existing text confirmation exactly as before.
//
// TWO LOCKS, both closed by default:
//   1. the registry entry's `metaStatus` — 'in_review' until Meta approves the template (code change);
//   2. the `whatsappTicketQr` feature flag — false until a Super Admin turns it on (Business Configuration).
// With either closed nothing is rendered, uploaded or written.
//
// Why the image is uploaded and sent by media id: a `link` header must be a PUBLIC url, which would publish a
// valid entry ticket; and Meta fetches a link only after accepting (and billing) the message. An upload fails
// BEFORE anything is sent, so the caller can still fall back.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'
import { ticketCodeFromQr } from '@/lib/checkin/qr'
import { buildQrValue } from '@/lib/tickets/generate'
import { publicTicketAccess } from '@/lib/tickets/publicTicketAccess'
import { brandedTicketPng } from '@/lib/tickets/brandedTicket'
import { freshEventForPreferences } from '@/lib/whatsapp/notificationPreferenceGate'
import type { WhatsAppProvider } from '@/lib/whatsapp/provider'
import type { WhatsAppTemplateMessage } from '@/lib/whatsapp/types'
import { getWhatsAppTemplate, isSendableMetaStatus, resolveWhatsAppTemplate } from '@/lib/whatsapp/registry'
import type { RegistrationDocument } from './types'

/**
 * Rendering and uploading share this budget. Bulk approval stops starting sends at 40 s of a 60 s function
 * (APPROVAL_WA_ROUTE_BUDGET_MS); 8 s here plus Meta's 10 s timeout still fits in what is left.
 */
export const TICKET_QR_PREPARE_BUDGET_MS = 8_000
/** An organizer-branded image not ready by then is dropped for the standard one, which still fits in the budget above. */
export const BRANDED_IMAGE_BUDGET_MS = 5_500

/** Both locks open? FAIL-CLOSED: an unreadable configuration means OFF. */
export async function isWhatsAppTicketQrEnabled(): Promise<boolean> {
  if (!isSendableMetaStatus(getWhatsAppTemplate('EVENT_TICKET_QR').metaStatus)) return false
  try {
    return (await getFeatureFlags()).whatsappTicketQr === true
  } catch {
    return false
  }
}

export type TicketQrPreparation =
  | { format: 'off' }                                       // feature off — behave exactly as before
  | { format: 'qr';   message: WhatsAppTemplateMessage }
  | { format: 'text'; reason: string }                      // feature on, QR unavailable — send the text confirmation

export interface TicketQrArgs {
  provider:       WhatsAppProvider
  reg:            RegistrationDocument
  registrationId: string
  to:             string   // normalized phone
  attendeeName:   string
  eventName:      string
}

/** The booking's own ticket. Never throws, and never sends a message. */
export async function prepareTicketQrMessage(args: TicketQrArgs): Promise<TicketQrPreparation> {
  if (!await isWhatsAppTicketQrEnabled()) return { format: 'off' }
  // The rule the ticket page and PDF use: only a confirmed, non-voided registration has an entry QR.
  const access = publicTicketAccess(args.reg)
  const result: TicketImagePreparation = access.usable
    ? await prepareTicketImageMessage({
        provider: args.provider, to: args.to, attendeeName: args.attendeeName, eventName: args.eventName, ref: args.registrationId,
        // The value the ticket page and PDF encode.
        ticket: { ticketCode: access.ticketCode, qrValue: args.reg.ticket?.qrValue ?? buildQrValue(args.reg.eventSlug, args.registrationId, access.ticketCode) },
        booking: { eventSlug: args.reg.eventSlug, passName: args.reg.passName ?? '' },
      })
    : { format: 'text', reason: 'Registration has no usable entry ticket' }
  if (result.format === 'text') {
    console.warn(`[whatsapp-qr] registrationId=${args.registrationId} · sending the text confirmation instead · ${result.reason}`)
  }
  return result
}

export type TicketImagePreparation = Exclude<TicketQrPreparation, { format: 'off' }>

export interface TicketImageArgs {
  provider:     WhatsAppProvider
  to:           string   // normalized phone
  attendeeName: string
  eventName:    string
  /** For the server log only. */
  ref:          string
  /** `holder` is printed on a team member's ticket, so several tickets on one phone can be told apart. */
  ticket:       { ticketCode: string; qrValue: string; holder?: { name: string; position: string } }
  /** What an organizer-branded ticket also shows (lib/tickets/brandedTicket). */
  booking:      { eventSlug: string; passName: string }
}

/** Renders and uploads ONE ticket's QR image and builds its message, within the time budget. Never throws. */
export async function prepareTicketImageMessage(args: TicketImageArgs): Promise<TicketImagePreparation> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<TicketImagePreparation>(resolve => {
    timer = setTimeout(() => resolve({ format: 'text', reason: 'QR ticket image was not ready in time' }), TICKET_QR_PREPARE_BUDGET_MS)
  })
  const work = build(args).catch((err: unknown): TicketImagePreparation => {
    console.error(`[whatsapp-qr] could not prepare the QR ticket for ${args.ref}:`, err)
    return { format: 'text', reason: err instanceof Error && err.name === 'UnsupportedTicketTextError' ? err.message : 'QR ticket image could not be generated' }
  })
  const result = await Promise.race([work, timeout])
  clearTimeout(timer)
  return result
}

async function build({ provider, ticket, booking, to, attendeeName, eventName }: TicketImageArgs): Promise<TicketImagePreparation> {
  // The QR must carry THIS ticket's code, or it would not admit its holder.
  if (ticketCodeFromQr(ticket.qrValue) !== ticket.ticketCode.trim().toUpperCase()) {
    return { format: 'text', reason: 'Stored ticket QR does not match the ticket code' }
  }

  // While an organizer's logo is still downloading, the standard picture is made in that idle time: if the branded one is
  // not ready in time it is sent at once, and the renderer is already loaded when the logo arrives.
  let spare: Promise<Uint8Array | null> | undefined
  const bytes = await brandedImage() ?? await spare ?? await standardImage()

  const upload = await provider.uploadMedia({ bytes, mimeType: 'image/png', filename: 'event-ticket.png' })
  if (!upload.ok) {
    const detail = [upload.httpStatus && `HTTP ${upload.httpStatus}`, upload.code && `code ${upload.code}`].filter(Boolean).join(', ')
    return { format: 'text', reason: `QR ticket image upload to Meta failed${detail ? ` (${detail})` : ''}` }
  }

  const resolved = resolveWhatsAppTemplate('EVENT_TICKET_QR', to, { attendeeName, eventName }, { headerImageId: upload.mediaId })
  return resolved.ok ? { format: 'qr', message: resolved.message } : { format: 'text', reason: resolved.error }

  /** The organizer's design when it is on for this event and can be made in time, else null. Same QR, same message. */
  async function brandedImage(): Promise<Uint8Array | null> {
    let timer: ReturnType<typeof setTimeout> | undefined, wanted = true
    const late = new Promise<null>(resolve => { timer = setTimeout(() => {
      wanted = false
      console.warn(`[branded-ticket] ${JSON.stringify({ surface: 'whatsapp', event: booking.eventSlug, design: 'standard', reason: 'image_budget_exceeded', ms: BRANDED_IMAGE_BUDGET_MS })}`)
      resolve(null)
    }, BRANDED_IMAGE_BUDGET_MS) })
    const image = brandedTicketPng('whatsapp', () => freshEventForPreferences(booking.eventSlug), {
      qrValue: ticket.qrValue, ticketCode: ticket.ticketCode, eventName, passName: booking.passName,
      attendeeName: ticket.holder?.name ?? attendeeName, position: ticket.holder?.position,
    }, { stillWanted: () => wanted, whileWaiting: () => { spare = standardImage().catch(() => null) } })
    try { return await Promise.race([image, late]) } finally { clearTimeout(timer) }
  }
  async function standardImage(): Promise<Uint8Array> {
    // Loaded on demand: the renderer is only needed when the feature is on.
    const { renderQrTicketPng } = await import('@/lib/tickets/qrTicketImage')
    return renderQrTicketPng({ eventName, ...ticket })
  }
}

/**
 * Records on the registration which form the message took, and why the QR was not used. Whether it was sent or
 * delivered stays where it always was (whatsappStatus and the communication log). Never throws.
 */
export async function recordTicketQrFormat(registrationId: string, prepared: TicketQrPreparation): Promise<void> {
  if (prepared.format === 'off') return
  await adminDb.collection('registrations').doc(registrationId).update({
    whatsappTicketQr: {
      format: prepared.format,
      ...(prepared.format === 'text' ? { reason: prepared.reason } : {}),
      at: FieldValue.serverTimestamp(),
    },
  }).catch((err: unknown) => console.error(`[whatsapp-qr] format not recorded for ${registrationId}:`, err))
}
