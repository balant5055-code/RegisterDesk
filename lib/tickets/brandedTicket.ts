// May THIS ticket carry the organizer's branding, and if so, its image — SERVER ONLY.
//
// Everything is made in memory and handed to the caller. Nothing is stored, cached, logged or given a URL here, and no
// document is written. `null` always means "use the existing RegisterDesk design": branding is never a reason for a
// ticket not to be produced.

import { adminDb } from '@/lib/firebase/admin'
import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'
import { readOrganizerLogo } from './organizerLogo'
import {
  drawableText, isTicketBrandingOff, ticketEventFacts, ticketOrganizer, type BrandingProblem, type TicketSurface,
} from './ticketBranding'

/**
 * How long each ticket waits for the logo. The WhatsApp ticket has 8 s in all, upload included (its download is started
 * earlier: warmOrganizerLogo). A person downloading a PDF, or an organizer looking at the switches, can wait longer.
 */
export const LOGO_WAIT_MS: Record<TicketSurface, number> = { whatsapp: 3_500, pdf: 8_000 }
/** A logo already in memory arrives well within this; only a real download takes longer. */
const LOGO_READY_MS = 150

/** The platform switch. FAIL-CLOSED: an unreadable configuration means OFF. */
export async function isBrandedTicketsEnabled(): Promise<boolean> {
  try { return (await getFeatureFlags()).brandedTickets === true } catch { return false }
}

export type OrganizerBranding =
  | { ok: true;  organizer: { name: string; phone: string; logoDataUri: string } }
  | { ok: false; problem: BrandingProblem; reason: string }

/** The event's own organizer logo, else the one in the owner's account settings. `event` is the document data. */
export async function resolveOrganizerBranding(event: unknown, waitMs: number = LOGO_WAIT_MS.pdf): Promise<OrganizerBranding> {
  const data = (event ?? {}) as { uid?: unknown; eventDetails?: { organizer?: { logoUrl?: unknown } } }
  const { name, phone } = ticketOrganizer(event)
  if (!name) return { ok: false, problem: 'no_name', reason: 'no_name' }
  const ownerUid = typeof data.uid === 'string' ? data.uid : ''
  if (!ownerUid) return { ok: false, problem: 'no_logo', reason: 'no_owner' }

  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const until = Date.now() + waitMs
  let failed: { problem: BrandingProblem; reason: string } = { problem: 'no_logo', reason: 'no_logo' }
  const fromEvent = text(data.eventDetails?.organizer?.logoUrl)
  if (fromEvent) {
    const logo = await readOrganizerLogo(fromEvent, ownerUid, until - Date.now())
    if (logo.ok) return { ok: true, organizer: { name, phone, logoDataUri: logo.dataUri } }
    failed = { problem: logo.problem, reason: `event_${logo.reason}` }
  }
  const owner = (await adminDb.collection('users').doc(ownerUid).get()).data() as { branding?: { logoUrl?: unknown } } | undefined
  const fromAccount = text(owner?.branding?.logoUrl)
  if (fromAccount && fromAccount !== fromEvent) {
    const logo = await readOrganizerLogo(fromAccount, ownerUid, until - Date.now())
    if (logo.ok) return { ok: true, organizer: { name, phone, logoDataUri: logo.dataUri } }
    failed = { problem: logo.problem, reason: `account_${logo.reason}` }
  }
  return { ok: false, ...failed }
}

/**
 * Starts the logo download early, while the message is still being prepared, so the ticket rarely has to wait for it.
 * Does nothing while branding is off for this event. Never throws, and nobody waits for it.
 */
export async function warmOrganizerLogo(event: unknown, surface: TicketSurface): Promise<void> {
  try {
    if (!event || isTicketBrandingOff(event, surface) || !await isBrandedTicketsEnabled()) return
    await resolveOrganizerBranding(event)
  } catch { /* the ticket itself reports any problem */ }
}

/**
 * One line per ticket while the platform switch is on: which design it got and, when not the organizer's, exactly why.
 * The event's public slug and fixed words only: no link, name, number, ticket code or registration.
 */
function report(surface: TicketSurface, event: unknown, design: 'branded' | 'standard', reason: string, startedAt: number, expected = false): void {
  const slug = (event as { slug?: unknown } | null)?.slug
  const line = `[branded-ticket] ${JSON.stringify({ surface, event: typeof slug === 'string' ? slug : null, design, reason, ms: Date.now() - startedAt })}`
  if (design === 'branded' || expected) console.info(line)
  else console.warn(line)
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
 * `stillWanted`: false once the caller has stopped waiting; the picture is then not drawn (the caller says why).
 * `whileWaiting`: called once when the logo has to be downloaded, so the caller can use that idle time.
 */
export async function brandedTicketPng(
  surface: TicketSurface, loadEvent: () => Promise<unknown>, t: BrandedTicketFacts,
  { stillWanted = () => true, whileWaiting }: { stillWanted?: () => boolean; whileWaiting?: () => void } = {},
): Promise<Uint8Array | null> {
  const startedAt = Date.now()
  let event: unknown = null
  const standard = (reason: string, expected = false) => { report(surface, event, 'standard', reason, startedAt, expected); return null }
  try {
    if (!await isBrandedTicketsEnabled()) return null
    event = await loadEvent()
    if (!event) return standard('event_not_found')
    if (isTicketBrandingOff(event, surface)) return standard('turned_off_for_event', true)
    const eventName = drawableText(t.eventName)
    if (!eventName) return standard('event_name_not_drawable')  // a ticket without its event's name would be worse
    const idle = whileWaiting && setTimeout(whileWaiting, LOGO_READY_MS)
    const branding = await resolveOrganizerBranding(event, LOGO_WAIT_MS[surface]).finally(() => clearTimeout(idle))
    if (!stillWanted()) return null
    if (!branding.ok) return standard(branding.reason, branding.problem === 'no_logo')
    const facts = ticketEventFacts(event), line = (s: string) => drawableText(s) ?? ''
    // Loaded on demand: the renderer is only needed when a branded ticket is.
    const { renderBrandedTicketPng } = await import('./brandedTicketImage')
    const png = await renderBrandedTicketPng({
      eventName, qrValue: t.qrValue, ticketCode: t.ticketCode, attendeeName: line(t.attendeeName), position: t.position,
      when: line(facts.when), venue: line(facts.venue), passName: line(t.passName), organizer: branding.organizer,
    })
    if (stillWanted()) report(surface, event, 'branded', 'ok', startedAt)
    return png
  } catch (err) {
    console.error(`[branded-ticket] ${surface}: the RegisterDesk design is used instead:`, err instanceof Error ? err.message : 'error')
    return standard('render_error')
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
