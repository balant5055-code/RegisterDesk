// ─── Results pages: structured data and social image (RD-SEO-8C · SEO-05 / SEO-16) ──────────────
//
// /results/{event} and /results/{event}/{race} used to each publish a SportsEvent of their own:
// with an invalid status (`EventCompleted` is not a schema.org EventStatusType) or the wrong one
// (`EventScheduled` for a race that is over), no `location`, and a `url` pointing at the results
// page — so the event appeared to search engines as two or three different events.
//
// They now describe THEMSELVES — a WebPage — and refer to the event it is about by the event page's
// stable `@id` (lib/events/eventJsonLd `eventEntityId`) and canonical URL. The Event itself, with its
// real dates, location, status and organizer, is published once, on /events/{slug}. Nothing about
// the event is restated here, so nothing here can contradict it, and no venue or date is invented
// for a page that does not hold them.
//
// The reference carries no `@type`: a typed partial Event (name only) is exactly what validators
// flag as an Event missing its required fields. An untyped node with the same `@id` is a pure
// reference to the entity defined on the event page.
//
// Server only (reads the event through the request-cached getEventBySlug the results gate has
// already called, and the cached branding config — no extra round trip in practice).

import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'
import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import { eventEntityId, eventSocialImage } from '@/lib/events/eventJsonLd'

export interface ResultsEventContext {
  /** The event page's canonical URL (PUBLIC_BASE_URL — the one its own canonical uses; RD-SEO-8F.1 · SEO-12). */
  eventUrl: string
  /** The event's schema.org `@id`. */
  eventId:  string
  /** A public web image of the event for social cards, or undefined (caller falls back). */
  image?:   string
}

/**
 * The event's identity and share image for a results page. Called only AFTER the results gate has
 * passed (a public, non-private, non-taken-down event), so nothing private is ever read into it.
 */
export async function resultsEventContext(eventSlug: string): Promise<ResultsEventContext> {
  const baseUrl = PUBLIC_BASE_URL
  const event = await getEventBySlug(eventSlug).catch(() => null)
  const ed = (event?.eventDetails ?? null) as unknown as EventDetailsDraft | null
  return {
    eventUrl: `${baseUrl}/events/${eventSlug}`,
    eventId:  eventEntityId(baseUrl, eventSlug),
    image:    eventSocialImage(ed),
  }
}

/** A results page as a schema.org WebPage about the event (by reference). */
export function resultsWebPageJsonLd(input: {
  url:         string
  name:        string
  description?: string
  eventName:   string
  event:       ResultsEventContext
}): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type':    'WebPage',
    '@id':      input.url,
    url:        input.url,
    name:       input.name,
    ...(input.description ? { description: input.description } : {}),
    inLanguage: 'en-IN',
    about: {
      '@id': input.event.eventId,
      url:   input.event.eventUrl,
      name:  input.eventName,
    },
  }
}
