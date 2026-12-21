// Organizer-branded tickets: the rules. PURE and client-safe (no Firebase import).
//
// A ticket may carry the organizer's logo, name and contact number instead of the RegisterDesk design. It changes only
// how a ticket LOOKS: never the QR value, who may open the ticket, or whether and to whom a message is sent.
//
// A surface is branded only when ALL of these hold; otherwise it keeps the existing RegisterDesk design:
//   1. the platform switch `brandedTickets` is on (Super Admin, default off);
//   2. the organizer has not turned that surface off for the event (never chosen ⇒ on);
//   3. the organizer has a name and a usable logo (lib/tickets/brandedTicket).
//
// The choice is stored on events/{slug} and mirrored on its draft, both written together by
// PUT /api/organizer/events/[eventId]/ticket-branding. A browser can write neither copy (firestore.rules).

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {})

export const TICKET_BRANDING_FIELD   = 'ticketBranding'
export const TICKET_BRANDING_VERSION = 1

export const TICKET_SURFACES = ['whatsapp', 'pdf'] as const
export type TicketSurface = (typeof TICKET_SURFACES)[number]
export const isTicketSurface = (v: unknown): v is TicketSurface => (TICKET_SURFACES as readonly unknown[]).includes(v)

/** Did the organizer turn branding off for this surface? `event` is the events/{slug} (or draft) document data. */
export const isTicketBrandingOff = (event: unknown, surface: TicketSurface): boolean =>
  rec(rec(rec(event)[TICKET_BRANDING_FIELD]).surfaces)[surface] === false

/** The organizer's explicit choices only (known keys, real booleans), or null when there are none. For copying. */
export function explicitTicketBranding(event: unknown): Partial<Record<TicketSurface, boolean>> | null {
  const raw = rec(rec(rec(event)[TICKET_BRANDING_FIELD]).surfaces)
  const out: Partial<Record<TicketSurface, boolean>> = {}
  for (const s of TICKET_SURFACES) if (typeof raw[s] === 'boolean') out[s] = raw[s] as boolean
  return Object.keys(out).length ? out : null
}

// ─── Text the ticket image can draw ──────────────────────────────────────────────────────────────────────────────────

// The renderer downloads a font (or an emoji) for any character it has none for, which would send a person's name to a
// third party. So only characters covered by the bundled fonts reach it: Latin, the Indian scripts, Urdu and common signs.
const DRAWABLE = /[\u0020-\u007E\u00A0-\u024F\u0900-\u0D7F\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFE\u200C\u200D\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20B9]/u

/**
 * One tidy line without emoji and unusual signs; '' when nothing is left. Null when it contains LETTERS that cannot be
 * drawn: a name with letters missing would be wrong, so the caller leaves the line out or keeps the existing design.
 */
export function drawableText(raw: unknown): string | null {
  if (typeof raw !== 'string') return ''
  let out = ''
  for (const ch of raw.normalize('NFC').replace(/\s+/g, ' ')) {
    if (DRAWABLE.test(ch)) out += ch
    else if (/[\p{L}\p{N}]/u.test(ch)) return null
  }
  return out.replace(/ {2,}/g, ' ').trim()
}

// ─── What the ticket says, from the event ────────────────────────────────────────────────────────────────────────────

/** "Sat, 22 August 2026" — as the ticket PDF prints it. '' for a missing or malformed date. */
export function ticketDate(iso: unknown): string {
  const m = typeof iso === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim()) : null
  if (!m) return ''
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
}

/** The wizard stores 24-hour "HH:MM"; anything else (older events hold "05:00 AM") is printed as stored. */
export function ticketTime(raw: unknown): string {
  const t = typeof raw === 'string' ? raw.trim() : ''
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(t)
  return m ? `${+m[1] % 12 || 12}:${m[2]} ${+m[1] < 12 ? 'AM' : 'PM'}` : t
}

export interface TicketEventFacts { when: string; venue: string }

export function ticketEventFacts(event: unknown): TicketEventFacts {
  const details = rec(rec(event).eventDetails), schedule = rec(details.schedule), venue = rec(details.venue)
  const physical = rec(venue.physical), str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  return {
    when:  [ticketDate(schedule.startDate), ticketTime(schedule.startTime)].filter(Boolean).join(' · '),
    venue: venue.type === 'online' ? str(rec(venue.online).platform) || 'Online' : [str(physical.name), str(physical.city)].filter(Boolean).join(', '),
  }
}

/**
 * The organizer as the event names them. The number is the event's own public contact number, never the account's
 * private mobile, and it is left out when the organizer chose not to show their information on the event page.
 */
export function ticketOrganizer(event: unknown): { name: string | null; phone: string } {
  const details = rec(rec(event).eventDetails), organizer = rec(details.organizer)
  const phone = typeof organizer.phone === 'string' ? organizer.phone.trim() : ''
  const hidden = rec(details.publicPage).showOrganizerInfo === false
  const digits = phone.replace(/\D/g, '').length
  return {
    name:  drawableText(organizer.name) || null,
    phone: !hidden && /^\+?[\d\s().-]+$/.test(phone) && digits >= 6 && digits <= 15 ? phone : '',
  }
}

// ─── Why branding is not available (shown to the organizer) ──────────────────────────────────────────────────────────

export type BrandingProblem = 'no_logo' | 'logo_unusable' | 'logo_external' | 'logo_unreachable' | 'no_name'

export const BRANDING_PROBLEM_TEXT: Record<BrandingProblem, string> = {
  no_logo:          'Add your organizer logo to use this. You can upload it in Settings.',
  logo_unusable:    'Your organizer logo can’t be used on tickets. Upload a PNG or JPG of up to 2048 × 2048 pixels in Settings.',
  logo_external:    'Your organizer logo is a link to another website, which can’t be used on tickets. Upload the image in Settings instead.',
  logo_unreachable: 'Your organizer logo couldn’t be read just now, so tickets use the RegisterDesk design. Try again in a moment.',
  no_name:          'The organizer name on this event is missing, or uses a script tickets can’t show yet.',
}
