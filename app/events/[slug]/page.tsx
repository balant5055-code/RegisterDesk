import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { findPublicEvent }          from '@/lib/events/publicEventAccess'
import ReportButton                  from '@/components/report/ReportButton'
import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import { loadEventPageData, buildEventPageProps } from '@/lib/events/eventPageProps'
import { buildEventJsonLd, eventMetaDescription, eventPageTitle, eventSocialImage } from '@/lib/events/eventJsonLd'
import { breadcrumbJsonLd, serializeJsonLd } from '@/lib/marketing/seo'
import { eventIndexState, eventRobots } from '@/lib/events/eventIndexability'
import { TemplateRouter } from '@/components/event-templates/TemplateRouter'
import { getBrandingConfig } from '@/lib/config/resolveBrandingConfig'
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'
import { EventResultsBanner } from '@/features/race-operations/components/public/EventResultsBanner'

export const revalidate = 60

// ─── generateMetadata ─────────────────────────────────────────────────────────

type PageProps = { params: Promise<{ slug: string }> }

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params
  // Runtime-editable platform NAME (this route is already dynamic/ISR). RD-SEO-8F.1 · SEO-12 — the base URL is the one
  // deploy-time public base (lib/seo/canonicalBase), never a runtime override, so this canonical matches every other page.
  const { platformName } = await getBrandingConfig()
  const baseUrl = PUBLIC_BASE_URL
  // layout.tsx has already 404'd anything the public may not see, so by the time this runs
  // the event exists and is viewable. The guard stays as a type narrowing and a fallback
  // title — it does NOT own the status. Throwing notFound() here would be misleading:
  // measured on Next 16.2.7, generateMetadata is itself streamed, so a throw at this point
  // cannot change a status that has already been sent. The 404 lives in the layout, above
  // the Suspense boundary, and nowhere else.
  //
  // findPublicEvent wraps getEventBySlug, which is React.cache()-wrapped: the layout read,
  // this one and the page body's collapse into ONE Firestore read per request.
  const event = await findPublicEvent(slug)
  if (!event) return { title: `Event Not Found – ${platformName}` }

  const ed       = event.eventDetails as unknown as EventDetailsDraft
  const title    = ed.seo?.metaTitle?.trim()       || ed.info?.name?.trim()      || 'Event'
  // RD-SEO-C — falls back to the full description, so an event with no short description
  // still publishes one instead of leaving the snippet to the search engine.
  const desc     = eventMetaDescription(ed)
  // RD-CUSTOM-PUBLIC-01 — the organizer's "Social Share Image" (SEO tab) was saved but never
  // used: link previews always took the cover banner. It now wins when it is a web URL.
  // RD-SEO-8C · SEO-16 — the order lives in eventSocialImage (shared with the results and gallery
  // pages), and the banner and logo fallbacks now pass the same web-URL check as the share image.
  const image    = eventSocialImage(ed) ?? ''
  const keywords = (ed.seo?.keywords ?? []).join(', ')
  const url      = `${baseUrl}/events/${slug}`

  return {
    // RD-SEO-REWORK — the city is added when it fits and the organizer wrote no SEO title, so
    // similarly named events in different cities are distinct results. Social cards keep the name.
    title:       eventPageTitle(ed, platformName),
    description: desc,
    keywords:    keywords || undefined,
    metadataBase: new URL(baseUrl),
    alternates:  { canonical: url },
    // RD-SEO-01 — a PRIVATE event stays reachable by its link (invite-only access is the
    // product), but it must not be indexed. The sitemap already withholds it; this closes
    // the other path in, where a crawler follows a link someone shared publicly.
    // SEO-1 — only a LIVE event is indexable: an ended, completed or cancelled event keeps its
    // page (200) for attendees but answers noindex, follow (lib/events/eventIndexability).
    robots: eventRobots(eventIndexState(event)),
    openGraph: {
      type:        'website',
      url,
      title,
      description: desc,
      // RD-SEO-C — no width/height: an organizer's poster has no stored dimensions, and
      // declaring 1200×630 for every image misled the crawlers that trust the tags.
      images:      image ? [{ url: image, alt: title }] : [],
      siteName:    platformName,
      locale:      'en_IN',
    },
    twitter: {
      card:        'summary_large_image',
      title,
      description: desc,
      images:      image ? [image] : [],
    },
  }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function EventPage({ params }: PageProps) {
  const { slug } = await params

  const event = await findPublicEvent(slug)
  // The public boundary — existence, the lifecycle ALLOW-LIST (so an unrecognised or
  // future state can never leak), and admin moderation — now lives in ONE place:
  // lib/events/publicEventAccess. generateMetadata has already thrown a real 404 for
  // anything failing it; this keeps the rule impossible to skip if that path ever changes.
  if (!event) notFound()

  // The template props come from the ONE mapping the Super Admin pre-approval preview also
  // uses (lib/events/eventPageProps), so what an admin approves is what this page renders.
  const data = await loadEventPageData(slug, event)
  const { props, passes } = buildEventPageProps(slug, event, data)
  const ed = event.eventDetails as unknown as EventDetailsDraft

  // ── JSON-LD ────────────────────────────────────────────────────────────────
  // RD-SEO-C — built from what the template was just handed (lifecycle, registration window,
  // the public seat record), so the markup describes the page and costs no extra read. The
  // base URL is the same one generateMetadata uses for the canonical (RD-SEO-8F.1 · SEO-12: PUBLIC_BASE_URL).
  const { supportEmail } = await getBrandingConfig()
  const baseUrl = PUBLIC_BASE_URL
  // RD-SEO-8C · SEO-31 — an INVITE-ONLY event publishes no structured data at all. Its page is
  // `noindex, nofollow` (RD-SEO-01) but still printed a full Event graph — name, dates, venue,
  // organizer and passes — the one machine-readable description of an event that must not be
  // indexed. Access is unchanged: invitees reach the page by link exactly as before.
  // Read from `visibility` itself. (eventIndexState now ALSO answers 'private' for a finished or
  // cancelled invite-only event — RD-SEO-8D — but this rule depends on visibility alone, not on the
  // order of that one.)
  const isPrivate = event.visibility === 'private'
  const jsonLd = isPrivate ? null : buildEventJsonLd(ed, {
    slug, baseUrl, passes,
    lifecycleStatus:     props.lifecycleStatus,
    platformSupportEmail: supportEmail,
    registrationOpen:    props.registrationOpen,
    registrationOpensOn: props.registrationOpensOn,
    availability:        props.availability,
    indexState:          eventIndexState(event),
    eventType:           event.eventType,
  })
  // RD-SEO-8C · SEO-31 — Home → Events → this event, the hierarchy the visible breadcrumb shows.
  // "Events" used to be left out because /events was a redirect to `/`; it is the public event
  // index now (RD-SEO-EVENTS) and is never redirected (RD-SEO-8B). The type crumb
  // (`/events?type=…`) is NOT a separate page — the index ignores the query and canonicalises to
  // /events — so it is not listed. Same runtime base URL as the event's canonical.
  const breadcrumbs = isPrivate ? null : breadcrumbJsonLd([
    { name: 'Home', path: '/' },
    { name: 'Events', path: '/events' },
    { name: ed.info?.name?.trim() || 'Event', path: `/events/${slug}` },
  ], baseUrl)

  return (
    <>
      {/* RD-RESULTS-PUBLIC-FIX-01 · shown only when this event has published results. */}
      <EventResultsBanner eventSlug={slug} />

      {/* The Event graph stays the FIRST script (tests/unit/eventPageMetadata reads it).
          RD-SEO-8C — serialized by the shared serializeJsonLd (lib/marketing/seo), which escapes
          < > & and the two line separators, not only '<' as the inline version did. */}
      {jsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
        />
      )}
      {breadcrumbs && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(breadcrumbs) }}
        />
      )}
      <TemplateRouter {...props} />
      <div className="mx-auto max-w-3xl px-4 py-8 text-center">
        <ReportButton targetType="event" targetId={slug} label="Report this event" />
      </div>
    </>
  )
}
