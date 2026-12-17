// May THIS ticket carry the organizer's branding, and if so, its image — SERVER ONLY.
//
// Everything is made in memory and handed to the caller. Nothing is stored, cached, logged or given a URL here, and no
// document is written. `null` always means "use the existing RegisterDesk design": branding is never a reason for a
// ticket not to be produced.

import { adminDb } from '@/lib/firebase/admin'
import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'
import { safeFetchBytes, validateStorageUrl } from '@/lib/certificates/urlGuard'
import { cleanCertificatePhoto } from '@/lib/certificates/photoImage'
import { sniffImageMime } from '@/lib/registrations/attendeePhotoMime'
import {
  drawableText, isTicketBrandingOff, ticketEventFacts, ticketOrganizer, type BrandingProblem, type TicketSurface,
} from './ticketBranding'

/** Reading a logo must never hold up a ticket: the WhatsApp ticket has 8 s in all, upload included. */
export const LOGO_TIMEOUT_MS = 2_000
const LOGO_MAX_BYTES = 5 * 1024 * 1024

/** The platform switch. FAIL-CLOSED: an unreadable configuration means OFF. */
export async function isBrandedTicketsEnabled(): Promise<boolean> {
  try { return (await getFeatureFlags()).brandedTickets === true } catch { return false }
}

type Logo = { ok: true; dataUri: string } | { ok: false; problem: BrandingProblem }

/**
 * The whole file is checked, not just its first bytes, by the check used for certificate photos: the image renderer
 * fails on WebP and on damaged files, and draws a GIF as a blank.
 */
function usable(bytes: Uint8Array): Logo {
  const mime  = sniffImageMime(bytes)
  const clean = mime === 'image/png' || mime === 'image/jpeg' ? cleanCertificatePhoto(bytes, mime) : null
  return clean ? { ok: true, dataUri: `data:${mime};base64,${Buffer.from(clean).toString('base64')}` } : { ok: false, problem: 'logo_unusable' }
}

/** A stored logo value: the wizard keeps an uploaded logo inline, Settings keeps a link into our own storage. */
async function readLogo(value: string, ownerUid: string): Promise<Logo> {
  const inline = /^data:image\/[a-z+.-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(value)
  if (inline) return inline[1].length > LOGO_MAX_BYTES * 1.4 ? { ok: false, problem: 'logo_unusable' } : usable(new Uint8Array(Buffer.from(inline[1], 'base64')))
  if (/^data:/i.test(value)) return { ok: false, problem: 'logo_unusable' }
  // Only this organizer's own uploads are ever fetched (the rule of lib/printAssets/render/assets), never another site.
  const check = validateStorageUrl(value)
  const own = check.ok && [`organizer-assets/${ownerUid}/`, `event-assets/${ownerUid}/`].some(p => check.objectPath?.startsWith(p))
  if (!own) return { ok: false, problem: 'logo_external' }
  try {
    return usable(await safeFetchBytes(value, check, { timeoutMs: LOGO_TIMEOUT_MS, maxBytes: LOGO_MAX_BYTES }))
  } catch {
    return { ok: false, problem: 'logo_unreachable' }
  }
}

export type OrganizerBranding =
  | { ok: true;  organizer: { name: string; phone: string; logoDataUri: string } }
  | { ok: false; problem: BrandingProblem }

/** The event's own organizer logo, else the one in the owner's account settings. `event` is the document data. */
export async function resolveOrganizerBranding(event: unknown): Promise<OrganizerBranding> {
  const data = (event ?? {}) as { uid?: unknown; eventDetails?: { organizer?: { logoUrl?: unknown } } }
  const { name, phone } = ticketOrganizer(event)
  if (!name) return { ok: false, problem: 'no_name' }
  const ownerUid = typeof data.uid === 'string' ? data.uid : ''
  if (!ownerUid) return { ok: false, problem: 'no_logo' }

  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  let problem: BrandingProblem = 'no_logo'
  const fromEvent = text(data.eventDetails?.organizer?.logoUrl)
  if (fromEvent) {
    const logo = await readLogo(fromEvent, ownerUid)
    if (logo.ok) return { ok: true, organizer: { name, phone, logoDataUri: logo.dataUri } }
    problem = logo.problem
  }
  const owner = (await adminDb.collection('users').doc(ownerUid).get()).data() as { branding?: { logoUrl?: unknown } } | undefined
  const fromAccount = text(owner?.branding?.logoUrl)
  if (fromAccount && fromAccount !== fromEvent) {
    const logo = await readLogo(fromAccount, ownerUid)
    if (logo.ok) return { ok: true, organizer: { name, phone, logoDataUri: logo.dataUri } }
    problem = logo.problem
  }
  return { ok: false, problem }
}

export interface BrandedTicketFacts {
  qrValue:      string
  ticketCode:   string
  eventName:    string
  attendeeName: string
  passName:     string
  position?:    string
}

/**
 * The branded ticket PNG for one VALID ticket, or null for the existing design. Never throws. The caller has already
 * decided that the ticket is valid and that this person may have it.
 * `loadEvent` is only called when the platform switch is on, so nothing extra is read while it is off.
 */
export async function brandedTicketPng(
  surface: TicketSurface, loadEvent: () => Promise<unknown>, t: BrandedTicketFacts,
): Promise<Uint8Array | null> {
  try {
    if (!await isBrandedTicketsEnabled()) return null
    const event = await loadEvent()
    if (!event || isTicketBrandingOff(event, surface)) return null
    const eventName = drawableText(t.eventName)
    if (!eventName) return null                              // a ticket without its event's name would be worse
    const branding = await resolveOrganizerBranding(event)
    if (!branding.ok) return null
    const facts = ticketEventFacts(event), line = (s: string) => drawableText(s) ?? ''
    // Loaded on demand: the renderer is only needed when a branded ticket is.
    const { renderBrandedTicketPng } = await import('./brandedTicketImage')
    return await renderBrandedTicketPng({
      eventName, qrValue: t.qrValue, ticketCode: t.ticketCode, attendeeName: line(t.attendeeName), position: t.position,
      when: line(facts.when), venue: line(facts.venue), passName: line(t.passName), organizer: branding.organizer,
    })
  } catch (err) {
    console.error(`[branded-ticket] ${surface}: the RegisterDesk design is used instead:`, err instanceof Error ? err.message : 'error')
    return null
  }
}

/** The branded ticket PDF for one VALID ticket, or null for the existing design. Never throws. */
export async function brandedTicketPdfOrNull(event: unknown, t: BrandedTicketFacts, refs: { registrationId: string; registeredOn?: string }): Promise<Uint8Array | null> {
  const png = await brandedTicketPng('pdf', async () => event, t)
  if (!png) return null
  try {
    const { brandedTicketPdf } = await import('./brandedTicketPdf')
    return await brandedTicketPdf({ png, ...refs })
  } catch (err) {
    console.error('[branded-ticket] pdf: the RegisterDesk design is used instead:', err instanceof Error ? err.message : 'error')
    return null
  }
}
