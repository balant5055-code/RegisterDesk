// ─── /events — the complete public event index (RD-SEO-EVENTS) ───────────────
//
// This route used to be a 307 to `/`. The homepage links only a curated slice of events (up to
// 24 `published` ones and the four most recently completed ones), so an upcoming event whose registration
// had closed, any event beyond that slice and every older completed event had NO internal
// link — reachable only through the sitemap. /events now lists every public event, so each
// event page is one link from a crawlable page that every public page links to (the header's
// "Events" item has always pointed here).
//
// ═══ THE QUERY STRING (RD-SEO-8B · SEO-14, owner decision 2026-11-16) ═════════════
// `/events?…` is no longer redirected to `/?…`: UTM-tagged links and the event breadcrumb
// (`/events?type=sports`, lib/events/breadcrumbs.ts) now land HERE with their URL intact. This
// file still never reads `searchParams` — doing so would make the page render per request; without
// it the index is served from a 60-second ISR prerender like `/`, and its canonical is always the
// bare /events whatever query string a visitor arrives with.
//
// ═══ SEO-2 (2026-11-10, owner-approved) — UPCOMING ONLY ═════════════════════════
// The page lists live events only: published / registration-closed, public, and not yet past their
// last day in the event's own time zone (lib/events/eventIndexability — the rule the event pages'
// robots tags and the sitemap read). Finished events keep their URLs (tickets, certificates,
// results) and answer noindex, follow.
//
// 2026-11-11 (owner) — a SECONDARY "Recently Completed" section sits below the listing: at most four
// cards from listRecentlyCompletedEvents, the homepage's own source and gates. It changes nothing the
// index decides: upcoming stays the primary list and the only thing counted, the robots decision and
// the ItemList JSON-LD read upcoming only, and a completed event's page stays noindex and out of the
// sitemap. Its query has its own try/catch — a failure drops the section, never the page.
//
// ═══ ONE SOURCE ══════════════════════════════════════════════════════════════
// Events come only from listPublicEventIndex (lib/firebase/firestore/publicEvents), which applies
// the same lifecycle set and isPubliclyDiscoverable gate as the homepage listings: never a
// draft, cancelled, private, archived or taken-down event. A failed read is RETHROWN so ISR
// keeps serving the last good page instead of caching an empty one (the homepage's rule).

import { cache } from 'react'
import type { Metadata } from 'next'
import { cn } from '@/lib/utils/cn'
import { container } from '@/lib/ds/containers'
import { MarketingPageLayout } from '@/components/marketing/layout/MarketingPageLayout'
import { EditorialOverline } from '@/components/marketing/EditorialOverline'
import { UpcomingEventCard } from '@/components/discovery/home/UpcomingEventCard'
import { RecentlyCompleted } from '@/components/discovery/home/RecentlyCompleted'
import { withoutShown } from '@/components/discovery/lib/collection'
import { PAGE_TITLE } from '@/lib/marketing/pageTitle'
import { buildMetadata, breadcrumbJsonLd, canonical, serializeJsonLd } from '@/lib/marketing/seo'
import { listPublicEventIndex, listRecentlyCompletedEvents, type PublicEventCard } from '@/lib/firebase/firestore/publicEvents'
import { resolveCompletedDestinations } from '@/lib/firebase/firestore/completedEventDestinations'
import type { CompletedDestinationMap } from '@/lib/discovery/completedDestinations'

export const revalidate = 60

/** Cards in the secondary Recently Completed section — the homepage's count. */
const COMPLETED_CARDS = 4
/** Read a few spare so a card dropped as a duplicate of an upcoming one does not shrink the row. */
const COMPLETED_READ = 8

const TITLE       = 'Upcoming Events in India – Register Online | RegisterDesk'
const DESCRIPTION = 'Browse upcoming public events on RegisterDesk — conferences, races, workshops, expos, fundraisers and community events across India — and register online.'

/** One read per render: generateMetadata and the page share it. */
const loadIndex = cache(() => listPublicEventIndex())

/**
 * Indexable when it lists at least one event. With none it is an empty state — `noindex, follow`,
 * the /results and /causes rule — and app/sitemap.ts leaves it out. A failed read is NOT treated as
 * empty: the page itself rethrows, so this never decides on a guess.
 */
export async function generateMetadata(): Promise<Metadata> {
  const index = await loadIndex().catch(() => null)
  const empty = index !== null && index.upcoming.length === 0
  return {
    ...buildMetadata({ title: TITLE, description: DESCRIPTION, path: '/events' }),
    robots: empty ? { index: false, follow: true } : { index: true, follow: true },
  }
}

function EventGrid({ events, variant }: { events: PublicEventCard[]; variant: 'upcoming' }) {
  return (
    <ul className={cn('grid gap-2.5 sm:gap-4', 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4')}>
      {events.map(event => (
        <li key={event.slug} className="min-w-0">
          <UpcomingEventCard event={event} variant={variant} />
        </li>
      ))}
    </ul>
  )
}

export default async function EventsIndexPage() {
  let index: Awaited<ReturnType<typeof listPublicEventIndex>>
  try {
    index = await loadIndex()
  } catch (err) {
    console.error('[/events] event index query failed:', err)
    throw err
  }
  const { upcoming, truncated } = index
  const total = upcoming.length

  // Secondary and best-effort: a failure here drops the section, never the page. Upcoming keys
  // its day boundary to each event's time zone and this query to UTC, so near midnight one event
  // can satisfy both — withoutShown keeps every event to ONE card on the page.
  let completed: PublicEventCard[] = []
  try {
    completed = withoutShown(await listRecentlyCompletedEvents({ take: COMPLETED_READ }), upcoming, COMPLETED_CARDS)
  } catch (err) {
    console.error('[/events] recently-completed query failed (section omitted):', err)
  }
  let completedLinks: CompletedDestinationMap = {}
  try {
    completedLinks = await resolveCompletedDestinations(completed.map(e => e.slug))
  } catch (err) {
    console.error('[/events] completed destination lookup failed (details links only):', err)
  }

  // An ItemList of the event pages this index links — what the page lists, in the order it lists them.
  const jsonLd = [
    breadcrumbJsonLd([{ name: 'Home', path: '/' }, { name: 'Events', path: '/events' }]),
    ...(total > 0 ? [{
      '@context': 'https://schema.org',
      '@type':    'ItemList',
      name:       'Events on RegisterDesk',
      itemListElement: upcoming.map((e, i) => ({
        '@type': 'ListItem', position: i + 1, url: canonical(`/events/${e.slug}`), name: e.name,
      })),
    }] : []),
  ]

  return (
    <>
      <MarketingPageLayout>
        <div className={cn(container.page, 'pb-12 pt-10 sm:pb-16 sm:pt-14')}>
          <header className="mx-auto max-w-2xl text-center">
            <EditorialOverline>Events</EditorialOverline>
            <h1 className={`mt-4 ${PAGE_TITLE}`}>Upcoming events on RegisterDesk</h1>
            <p className="mt-4 text-fs-base leading-relaxed text-muted-foreground sm:text-fs-md">
              Every upcoming public event on RegisterDesk across India, soonest first.
            </p>
          </header>

          {total === 0 ? (
            <p className="mx-auto mt-10 max-w-xl rounded-lg border border-border/70 bg-card px-6 py-9 text-center text-fs-sm text-muted-foreground">
              No upcoming public events right now. New events appear here as soon as organizers publish them.
            </p>
          ) : (
            <>
              {upcoming.length > 0 && (
                // The page's own H1 and description already introduce this list, so it carries no visible
                // heading of its own — only an accessible name for the region.
                <section aria-labelledby="events-upcoming-heading" className="mt-10 sm:mt-12">
                  <h2 id="events-upcoming-heading" className="sr-only">Upcoming events</h2>
                  <EventGrid events={upcoming} variant="upcoming" />
                </section>
              )}
              {truncated && (
                <p className="mt-10 text-center text-fs-sm text-muted-foreground">
                  Showing the soonest upcoming public events.
                </p>
              )}
            </>
          )}
        </div>
        {/* Below the listing, outside its container: the section brings its own (as on the homepage). */}
        <RecentlyCompleted events={completed} destinations={completedLinks} />
      </MarketingPageLayout>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />
    </>
  )
}
