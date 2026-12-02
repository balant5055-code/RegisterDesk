// ─── /events/[slug] — schema.org structured data and the meta description ─────
//
// RD-SEO-C. Pure functions: no I/O, no React. The page hands in what it has ALREADY built for
// the template (lib/events/eventPageProps), so the structured data describes exactly what the
// visitor sees and costs no extra read.
//
// ═══ WHAT THIS CORRECTS ══════════════════════════════════════════════════════
//   • eventStatus was hard-coded EventScheduled, so a CANCELLED event (which stays publicly
//     viewable — lib/events/publicVisibility) still told Google it was going ahead.
//   • every Offer said InStock — sold-out passes, closed registrations, finished events.
//     Availability now follows the same rules the booking page applies: the event lifecycle,
//     the pass's own status / visibility / sales window (passAvailability, lib/passes/passView)
//     and the public seat record (`sold_out` survives the organizer's "hide counts" switch).
//   • dates had no UTC offset although the event stores its IANA timezone.
//   • a hybrid event described only its venue; it now carries the venue AND the online location.
//   • empty strings were emitted for missing fields ('' image, '' street address …).
//
// ═══ WHAT IT DELIBERATELY KEEPS ══════════════════════════════════════════════
//   • the VirtualLocation url is the PUBLIC projection only — a link revealed after
//     registration is never printed (publicOnlineVenue, RD-CUSTOM-PUBLIC-01).
//   • the organizer block follows the "Show organizer info" toggle (RD-CUSTOM-ORG-01).

import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import type { PassPublic } from '@/components/event-templates/types'
import type { PassAvailability as SeatRecord } from '@/lib/registrations/types'
import { passAvailability } from '@/lib/passes/passView'
import { nowLocalInTz, resolvePassSaleState, windowKey } from '@/lib/registrations/salesWindow'
import { stripMarkdown } from '@/components/event-templates/shared/ui/RichText'
import { publicOnlineVenue, eventImageUrls } from '@/lib/events/eventPageProps'
import { seoPerformers } from '@/lib/events/eventPeople'
import type { EventIndexState } from '@/lib/events/eventIndexability'
import { passVisibilityMode } from '@/lib/passes/passAccess'

const SCHEMA = 'https://schema.org/'

// ─── Generic helpers ──────────────────────────────────────────────────────────

/**
 * Drops undefined, null, blank strings, empty arrays and empty objects — recursively — so the
 * markup never carries a field that says nothing. Numbers (a price of 0) and booleans survive.
 */
export function compactJsonLd<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(compactJsonLd).filter(v => !isEmpty(v)) as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const c = compactJsonLd(v)
      if (!isEmpty(c)) out[k] = c
    }
    return out as T
  }
  return value
}

function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null) return true
  if (typeof v === 'string') return v.trim() === ''
  if (Array.isArray(v)) return v.length === 0
  if (typeof v === 'object') return Object.keys(v as object).length === 0
  return false
}

/** Collapses whitespace and cuts at a word boundary, ending with an ellipsis when it cut. */
export function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max - 1)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,.;:–—-]+$/, '')}…`
}

// ─── Dates ────────────────────────────────────────────────────────────────────

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/**
 * The UTC offset ("+05:30") of `timeZone` at that local wall-clock time, or null when the zone
 * is missing or unknown. Null means "emit no offset" — a guessed offset would move the event.
 */
export function utcOffsetFor(date: string, time: string, timeZone: string | undefined): string | null {
  const d = DATE_RE.exec(date)
  const t = TIME_RE.exec(time)
  const tz = timeZone?.trim()
  if (!d || !t || !tz) return null
  const instant = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2])
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
      .formatToParts(new Date(instant))
      .find(p => p.type === 'timeZoneName')?.value ?? ''
    if (name === 'GMT') return '+00:00'
    const m = /^GMT([+-]\d{2}):(\d{2})$/.exec(name)
    return m ? `${m[1]}:${m[2]}` : null
  } catch {
    return null   // RangeError: not an IANA zone
  }
}

/** `YYYY-MM-DD` + `HH:mm` → ISO-8601 with the zone's offset; undefined when the date is unusable. */
export function eventDateTime(
  date: string | undefined, time: string | undefined, fallbackTime: string, timeZone: string | undefined,
): string | undefined {
  const day = date?.trim() ?? ''
  if (!DATE_RE.test(day)) return undefined
  const clock = time?.trim() && TIME_RE.test(time.trim()) ? time.trim() : fallbackTime
  return `${day}T${clock}:00${utcOffsetFor(day, clock, timeZone) ?? ''}`
}

/** `YYYY-MM-DDTHH:mm` — the datetime-local form the wizard stores for a timed sales boundary. */
const LOCAL_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/

/**
 * A sales boundary as stored on a pass or the registration window (date, datetime-local, or a
 * full ISO instant) → schema.org `validFrom`.
 *
 * RD-SEO-8C · SEO-18 — a datetime-local value ("2026-11-20T09:00") is a wall-clock time in the
 * EVENT's zone (lib/registrations/salesWindow `windowKey`). It used to be passed through as written,
 * with no offset, which a reader takes as UTC or as its own local time. It now carries the event's
 * offset like every other date in this markup.
 */
function validFromOf(value: string | undefined, timeZone: string | undefined): string | undefined {
  const v = value?.trim() ?? ''
  if (!v) return undefined
  if (DATE_RE.test(v)) return eventDateTime(v, '00:00', '00:00', timeZone)
  const local = LOCAL_DATETIME_RE.exec(v)
  if (local) return eventDateTime(local[1], local[2], '00:00', timeZone)
  return Number.isNaN(new Date(v).getTime()) ? undefined : v
}

// ─── Description ──────────────────────────────────────────────────────────────

/** Recommended upper bound for a meta description before search engines truncate it. */
const META_DESCRIPTION_MAX = 160

/**
 * The page's meta description: the organizer's SEO description, then the short description,
 * then the full description as plain text. The last fallback was missing, so an event without
 * a short description published NO description and let the search engine improvise one.
 */
export function eventMetaDescription(ed: EventDetailsDraft): string {
  // The organizer's own SEO description is theirs to word: whitespace collapsed, never cut or
  // prefixed.
  const seo = ed.seo?.metaDescription?.trim()
  if (seo) return seo.replace(/\s+/g, ' ')
  // RD-SEO-REWORK — otherwise the page's own description is led by WHEN and WHERE, the two facts
  // a search result for an event is chosen on ("6 Dec 2026 · Coimbatore — …"), and cut to fit.
  const base = ed.info?.shortDesc?.trim().replace(/\s+/g, ' ') || stripMarkdown(ed.info?.fullDesc).replace(/\s+/g, ' ').trim()
  const context = eventContextLine(ed)
  return clipText(context && base ? `${context} — ${base}` : context || base, META_DESCRIPTION_MAX)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "6 Dec 2026" from the stored `YYYY-MM-DD` — read as written, so no timezone can move the day. */
function eventDateLabel(date: string | undefined): string {
  const m = DATE_RE.exec(date?.trim() ?? '')
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : ''
}

/** The city a physical or hybrid event takes place in; "Online" for an online event. */
function eventPlaceLabel(ed: EventDetailsDraft): string {
  if (ed.venue?.type === 'online') return 'Online'
  return ed.venue?.physical?.city?.trim() ?? ''
}

/** "6 Dec 2026 · Coimbatore" — whichever of the two is known; '' when neither is. */
export function eventContextLine(ed: EventDetailsDraft): string {
  return [eventDateLabel(ed.schedule?.startDate), eventPlaceLabel(ed)].filter(Boolean).join(' · ')
}

/** Recommended upper bound for a title before search results truncate it. */
const TITLE_MAX = 65

/**
 * The page title. RD-SEO-REWORK — when the organizer has not written an SEO title, the city is
 * added ("City Run, Coimbatore – RegisterDesk"), so two events with similar names in different
 * cities are distinct results — but only if it is not already in the name and the result still
 * fits. An organizer's own SEO title is used as written.
 */
export function eventPageTitle(ed: EventDetailsDraft, platformName: string): string {
  const seoTitle = ed.seo?.metaTitle?.trim()
  // RD-SEO-E5 — an AUTOMATIC title (from the event name) has its runs of whitespace collapsed:
  // "VANATHUKKUL NOYYAL  MARATHON" was published with a double space. An organizer's own SEO
  // title is used as entered (trimmed at the ends only, as before) — never reworded.
  const name     = seoTitle || ed.info?.name?.replace(/\s+/g, ' ').trim() || 'Event'
  const plain    = `${name} – ${platformName}`
  if (seoTitle) return plain
  const city = ed.venue?.type === 'online' ? '' : ed.venue?.physical?.city?.trim() ?? ''
  if (!city || name.toLowerCase().includes(city.toLowerCase())) return plain
  // "…NOW OPEN!, Madurai" reads badly — a name that ends in punctuation keeps the plain form.
  if (!/[\p{L}\p{N})]$/u.test(name)) return plain
  const withCity = `${name}, ${city} – ${platformName}`
  return withCity.length <= TITLE_MAX ? withCity : plain
}

// ─── Event ────────────────────────────────────────────────────────────────────

/** What the page already knows, beyond the event details. */
export interface EventJsonLdContext {
  slug:                 string
  baseUrl:              string
  lifecycleStatus:      string | null | undefined
  /** The event-level window, as the template shows it (eventPageProps). */
  registrationOpen:     boolean
  registrationOpensOn?: string
  passes:               PassPublic[]
  /** The PUBLIC seat record — `sold_out` is always present, counts may be withheld. */
  availability:         Record<string, SeatRecord>
  now?:                 number
  /**
   * RD-SEO-REWORK — the PLATFORM's support address. Some organizers typed it as their own contact;
   * publishing it as the organizer's email would attribute RegisterDesk's inbox to them.
   */
  platformSupportEmail?: string
  /**
   * SEO-1 — where the event stands for search engines (lib/events/eventIndexability). An ended or
   * completed event offers nothing: its passes are not for sale, and listing them would advertise it.
   */
  indexState?: EventIndexState
  /** SEO-1 — the event type, for the Schema.org Event subtype where one genuinely fits. */
  eventType?: string | null
}

/**
 * SEO-1 — a Schema.org Event SUBTYPE only where the RegisterDesk type means exactly that; every other
 * type (conference, meetup, cultural, awards, fundraising, custom, …) stays the generic Event rather
 * than being forced into a near-miss.
 */
const EVENT_SUBTYPE: Record<string, string> = { sports: 'SportsEvent', exhibition: 'ExhibitionEvent', workshop: 'EducationEvent' }
export const eventSchemaType = (eventType: string | null | undefined) => (eventType && EVENT_SUBTYPE[eventType]) || 'Event'

/** The organizer's own email — never the platform's support inbox typed in its place. */
function organizerEmailFor(email: string | undefined, platformSupportEmail: string | undefined): string | undefined {
  const e = email?.trim()
  if (!e) return undefined
  if (platformSupportEmail && e.toLowerCase() === platformSupportEmail.trim().toLowerCase()) return undefined
  return e
}

/** A pasted map link is not part of a venue's name. */
function venueName(raw: string | undefined): string {
  return (raw ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\bgoogle\s*maps?\b\s*[-–:]?\s*$/i, '')
    .replace(/[\s,.;:–—-]+$/, '')
    .trim()
}

function offerFor(pass: PassPublic, ctx: EventJsonLdContext, eventUrl: string, tz: string | undefined) {
  const now  = ctx.now ?? Date.now()
  const seat = ctx.availability[pass.id]
  // `unlimited: true` — the capacity question is answered by the seat record below, which is
  // the authoritative public figure; passAvailability supplies the lifecycle / status /
  // visibility rules the booking page applies.
  //
  // RD-SEO-8C · SEO-18 — the SALES WINDOW is no longer read through passAvailability, which
  // treats a date-only boundary as UTC midnight. What actually refuses a booking is the gate
  // (lib/registrations/gate.ts), and it compares local date-times in the EVENT's zone
  // (lib/registrations/salesWindow), so near midnight the two could disagree — for India, for
  // five and a half hours each side of every opening and closing day. The window now comes from
  // the gate's own resolver: the page's stamped `saleState` when present (eventPageProps resolves
  // it once, server-side, with that resolver), otherwise the resolver itself, here, with the
  // gate's own zone fallback. Nothing about real availability changes; only the markup's reading.
  const view = passAvailability({
    price: 0, unlimited: true, capacity: null, sold: 0,
    status: pass.status ?? 'active',
    salesStartDate: null,
    salesEndDate:   null,
    visibility:     pass.visibility     ?? null,
  }, now, false, ctx.lifecycleStatus ?? null)

  // Not offered to the public at all → no Offer, rather than a misleading one.
  // RD-PASS-ACCESS — visibility is no longer a sales state in passAvailability; a hidden pass (already filtered
  // out by eventPageProps) is still refused here, defence in depth.
  if (view.kind === 'inactive' || passVisibilityMode(pass) !== 'public') return null

  const gateZone  = tz?.trim() || 'UTC'
  const nowLocal  = nowLocalInTz(gateZone, new Date(now))
  const saleState = pass.saleState ?? resolvePassSaleState(pass, nowLocal)

  let availability = 'InStock'
  let validFrom: string | undefined
  if (view.kind === 'event-closed' || saleState === 'ended') {
    availability = 'Discontinued'
  } else if (seat?.status === 'sold_out') {
    availability = 'SoldOut'
  } else if (saleState === 'scheduled') {
    validFrom = validFromOf(pass.salesStartDate, tz)
  } else if (!ctx.registrationOpen) {
    // Same comparison as the gate's event-level window: local wall-clock in the event's zone.
    const opensOn = ctx.registrationOpensOn?.trim()
    const opensLater = !!opensOn && (DATE_RE.test(opensOn) || LOCAL_DATETIME_RE.test(opensOn))
      && nowLocal < windowKey(opensOn, 'start')
    if (opensLater) validFrom = validFromOf(opensOn, tz)
    else availability = 'Discontinued'
  } else if (seat?.status === 'low') {
    availability = 'LimitedAvailability'
  }

  return {
    '@type':       'Offer',
    name:          pass.name,
    price:         pass.effectivePrice ?? pass.price,
    priceCurrency: 'INR',
    availability:  `${SCHEMA}${availability}`,
    validFrom,
    url:           `${eventUrl}/register`,
  }
}

const isWebUrl = (v: unknown): v is string => typeof v === 'string' && /^https?:\/\//i.test(v.trim())

/**
 * RD-SEO-E7 — every real image of THIS event: the cover banner and the organizer's "Social Share
 * Image" (SEO tab) when it is a different web URL. The logo stays the fallback only, exactly as
 * before — an organizer logo is rarely a picture of the event. One image is published as a plain
 * string (unchanged shape); several as an array. Nothing is invented.
 */
export function eventImages(ed: EventDetailsDraft): string | string[] | undefined {
  const { bannerUrl, logoUrl } = eventImageUrls(ed)
  const share = ed.seo?.shareImageUrl?.trim()
  const images = [...new Set([bannerUrl, isWebUrl(share) ? share : ''].map(u => u?.trim()).filter(isWebUrl))]
  // RD-SEO-8C · SEO-31 — the logo fallback passes the SAME web-URL check as every other image:
  // a stored relative path, data: URI or bare file name is not an image a crawler can fetch.
  if (images.length === 0) return isWebUrl(logoUrl) ? logoUrl.trim() : undefined
  return images.length === 1 ? images[0] : images
}

/**
 * RD-SEO-8C · SEO-16 — the ONE image for an event's social cards (Open Graph / Twitter): the
 * organizer's Social Share Image, else the cover banner, else the logo — each only when it is a
 * web URL. The event page used this order inline; results and gallery pages now share it.
 * Undefined when the event has none, so the caller falls back to the site image.
 */
export function eventSocialImage(ed: EventDetailsDraft | null | undefined): string | undefined {
  if (!ed) return undefined
  const { bannerUrl, logoUrl } = eventImageUrls(ed)
  return [ed.seo?.shareImageUrl, bannerUrl, logoUrl].map(u => u?.trim()).find(isWebUrl)
}

/** RD-SEO-8C · SEO-05 — the stable schema.org `@id` of an event: its canonical URL + `#event`. */
export function eventEntityId(baseUrl: string, slug: string): string {
  return `${baseUrl}/events/${slug}#event`
}

/** Cap on performers listed — the markup describes the line-up, it does not replace the page. */
const MAX_PERFORMERS = 30

/**
 * RD-SEO-E7 — the event's published SPEAKERS, TRAINERS and ARTISTS as schema.org `performer`.
 * Read from the same typeDetails lists the page renders (lib/events/eventPageProps
 * extractSpeakers), but WITHOUT `judges` — an awards jury is not performing. Honours the
 * organizer's "Show speakers" switch exactly as the page does (publicPage.showSpeakers !== false);
 * only entries with a name are listed, in the organizer's order. Name and role only — no photo,
 * bio or social link is copied into the markup.
 */
export function eventPerformers(ed: EventDetailsDraft): Record<string, unknown>[] | undefined {
  if (ed.publicPage?.showSpeakers === false) return undefined
  // RD-PEOPLE-01 Phase 2 · the role-aware list from the shared resolver — speakers, trainers and
  // artists, never judges, numeric `order` — so SEO and the page read one set of rules.
  const people = seoPerformers(ed)
    .slice(0, MAX_PERFORMERS)
    .map(({ person: p }) => ({
      '@type':  'Person',
      name:     p.name.replace(/\s+/g, ' ').trim(),
      jobTitle: typeof p.title === 'string' ? p.title.trim() : undefined,
    }))
  return people.length ? people : undefined
}

export function buildEventJsonLd(ed: EventDetailsDraft, ctx: EventJsonLdContext): Record<string, unknown> {
  const eventUrl  = `${ctx.baseUrl}/events/${ctx.slug}`
  const tz        = ed.schedule?.timezone
  const venueType = ed.venue?.type ?? 'physical'
  const physical  = ed.venue?.physical
  const online    = publicOnlineVenue(ed.venue?.online)
  const organizer = ed.publicPage?.showOrganizerInfo === false ? undefined : ed.organizer
  const cancelled = ctx.lifecycleStatus === 'cancelled'
  const finished  = ctx.indexState === 'ended' || ctx.indexState === 'completed'

  // RD-SEO-8C · SEO-05 — a venue the organizer did not describe is NOT published. It used to emit
  // `{ Place, address: { addressCountry: 'IN' } }` — a location that says nothing but the default
  // country — whenever the venue had no name, street, city, region or PIN. Now the Place exists only
  // when at least one of those real fields does, and the 'IN' default applies only alongside them.
  const venueParts = [venueName(physical?.name), physical?.addressLine1, physical?.city, physical?.state, physical?.pincode]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
  const place = venueParts.some(Boolean) ? {
    '@type': 'Place',
    name:    venueName(physical?.name) || physical?.city || undefined,
    address: {
      '@type':         'PostalAddress',
      streetAddress:   physical?.addressLine1,
      addressLocality: physical?.city,
      addressRegion:   physical?.state,
      postalCode:      physical?.pincode,
      addressCountry:  physical?.country || 'IN',
    },
  } : undefined
  // Exactly `{ @type, url }`: the event page itself stands in when the link is not public.
  const virtual = { '@type': 'VirtualLocation', url: online?.meetingUrl?.trim() || eventUrl }

  const website = organizer?.website?.trim()
  const startDate = eventDateTime(ed.schedule?.startDate, ed.schedule?.startTime, '00:00', tz)
  // RD-SEO-8C · SEO-18 — a SINGLE-DAY event stores no end date (the wizard leaves it blank, and
  // getEventDays reads a missing end date as the start day). Its end is therefore that same day
  // at its stored end time — not "no end", which dropped endDate from every one-day event. A real
  // multi-day end date is used exactly as stored; no date is ever invented beyond the start day.
  const endDay    = ed.schedule?.endDate?.trim() || ed.schedule?.startDate
  const endRaw    = eventDateTime(endDay,                 ed.schedule?.endTime,   '23:59', tz)
  // An end that is not after the start (a mistyped end time, measured on a live event: 09:00 →
  // 03:00 the same day) is invalid Event markup. Omit it — start-only is valid — rather than
  // publish a range search engines reject or guess a correction.
  const endDate = startDate && endRaw && !(Date.parse(endRaw) > Date.parse(startDate)) ? undefined : endRaw
  return compactJsonLd({
    '@context':  'https://schema.org',
    '@type':     eventSchemaType(ctx.eventType),
    // RD-SEO-8C · SEO-05 — the event's stable identity. The results pages describe the SAME event
    // by referring to this id (they no longer publish a second SportsEvent of their own).
    '@id':       eventEntityId(ctx.baseUrl, ctx.slug),
    name:        ed.info?.name?.trim() || 'Event',
    description: ed.info?.shortDesc?.trim() || clipText(stripMarkdown(ed.info?.fullDesc), 5000),
    image:       eventImages(ed),
    url:         eventUrl,
    startDate,
    endDate,
    eventStatus: `${SCHEMA}${cancelled ? 'EventCancelled' : 'EventScheduled'}`,
    eventAttendanceMode:
      venueType === 'online'   ? `${SCHEMA}OnlineEventAttendanceMode`
      : venueType === 'hybrid' ? `${SCHEMA}MixedEventAttendanceMode`
      :                          `${SCHEMA}OfflineEventAttendanceMode`,
    location:
      venueType === 'online'   ? virtual
      : venueType === 'hybrid' ? [place, virtual]
      :                          place,
    organizer: organizer?.name?.trim()
      ? {
          '@type': 'Organization',
          name:    organizer.name.trim(),
          url:     website && /^https?:\/\//i.test(website) ? website : undefined,
          email:   organizerEmailFor(organizer.email, ctx.platformSupportEmail),
        }
      : undefined,
    performer:   eventPerformers(ed),
    // A cancelled event sells nothing; listing its passes would advertise tickets for it.
    // SEO-1 — nor does an event that is over.
    offers: cancelled || finished
      ? undefined
      : ctx.passes.map(p => offerFor(p, ctx, eventUrl, tz)).filter(o => o !== null),
  })
}
