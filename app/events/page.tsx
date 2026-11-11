// ─── /events — the complete public event index (RD-SEO-EVENTS) ───────────────
//
// This route used to be a 307 to `/`. The homepage links only a curated slice of events (up to
// 24 `published` ones and 90 days of completed ones), so an upcoming event whose registration
// had closed, any event beyond that slice and every older completed event had NO internal
// link — reachable only through the sitemap. /events now lists every public event, so each
// event page is one link from a crawlable page that every public page links to (the header's
// "Events" item has always pointed here).
//
// ═══ THE QUERY-STRING CONTRACT IS UNCHANGED ═══════════════════════════════════
// `/events?…` still answers a 307 to `/?…` — the discovery page's own filter contract, which the
// event breadcrumb (`/events?type=sports`, lib/events/breadcrumbs.ts) relies on. That redirect
// now lives in middleware.ts (matcher: exactly `/events`, so `/events/{slug}` can never be
// caught) rather than here, because reading `searchParams` in this file would make the page
// render per request; without it the index is served from a 60-second ISR prerender like `/`.
//
// ═══ SEO-2 (2026-11-10, owner-approved) — UPCOMING ONLY ═════════════════════════
// The page lists live events only: published / registration-closed, public, and not yet past their
// last day in the event's own time zone (lib/events/eventIndexability — the rule the event pages'
// robots tags and the sitemap read). Finished events keep their URLs (tickets, certificates,
// results), answer noindex, follow, and are no longer listed here.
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
import { SectionHead } from '@/components/discovery/home/SectionHead'
import { PAGE_TITLE } from '@/lib/marketing/pageTitle'
import { buildMetadata, breadcrumbJsonLd, canonical } from '@/lib/marketing/seo'
import { listPublicEventIndex, type PublicEventCard } from '@/lib/firebase/firestore/publicEvents'

export const revalidate = 60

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
                <section aria-labelledby="events-upcoming-heading" className="mt-10 lg:mt-14">
                  <SectionHead id="events-upcoming-heading" eyebrow="What's on" title="Upcoming events" lede="Soonest first, including events whose registration has closed." />
                  <div className="mt-8"><EventGrid events={upcoming} variant="upcoming" /></div>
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
      </MarketingPageLayout>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }} />
    </>
  )
}
