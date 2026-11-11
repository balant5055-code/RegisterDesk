// ─── / — the RegisterDesk event-discovery landing ────────────────────────────
//
// Phase 3 foundation: the shell, hero, search and browse shortcuts. A SERVER component that
// owns the data and hands presentation the results — no component below this file fetches
// anything, and only the search capsule hydrates.
//
// ONE CANONICAL SOURCE. Every event on this page comes from lib/firebase/firestore/publicEvents
// — `listPublishedEvents` for the hero and the upcoming rail. (SEO-2, 2026-11-10, owner-approved: the
// Recently Completed rail was removed — the home page lists upcoming events only; finished events keep
// their URLs.) It applies the SAME moderation-takedown, private-visibility and archive
// gates and the same registration-counter join. Reading `events` directly through adminDb here
// would bypass all of that in a single step — so it is never done.
//
// They are two functions rather than one because they answer different questions.
// `listPublishedEvents` is contractually `lifecycleStatus == 'published'` and is relied on by
// /events and GET /api/events. An event that has HAPPENED has usually left that state — for
// 'registration_closed' when registration closed, or 'completed' when the organizer completed
// it — so widening that one filter to reach it would silently change what every other caller
// returns.
//
// ═══ THIS PAGE DELIBERATELY DOES NOT READ `searchParams` ═════════════════════
// `searchParams` is a Request-time API, and a page that touches it is opted into DYNAMIC
// rendering for every request. An earlier revision of this file did read it, and the build's
// route table reported `ƒ /` instead of `○ /` — meaning the site's highest-traffic URL would
// re-query Firestore on every visit rather than being served from a 60-second prerender.
//
// Nothing here needs those values server-side: the hero's query is intentionally unfiltered,
// so the query string is read inside the search island instead (behind a Suspense boundary)
// and `/` stays static. When the filtered results section arrives, that phase decides
// deliberately whether the trade is worth making — rather than inheriting it by accident.
//
// THE QUERY IS UNFILTERED ON PURPOSE. Facets computed from an already-filtered response
// collapse to whatever that filter returned, which is the defect the data layer's own
// comments record having fixed once (D-H1). The location pickers therefore read the general
// pool, and the results phase will carry its own query.
//
// THE REJECTION IS RETHROWN, never swallowed. This page is ISR, so a render that SUCCEEDS is
// written to the page cache and served to everyone until the next revalidation — turning one
// transient Firestore blip into an empty landing page for the whole window. A render that
// throws is not cached, so the last good page keeps being served and the next request retries.

import type { Metadata } from 'next'
import { listPublishedEvents } from '@/lib/firebase/firestore/publicEvents'
import { facetCounts } from '@/components/discovery/lib/collection'
import { buildMetadata, organizationJsonLd, websiteJsonLd, softwareAppJsonLd, breadcrumbJsonLd } from '@/lib/marketing/seo'
import { HomeShell } from '@/components/discovery/home/HomeShell'
import { HomeHero } from '@/components/discovery/home/HomeHero'
import { UpcomingEvents } from '@/components/discovery/home/UpcomingEvents'

export const revalidate = 60

/** Enough to fill the collage and give the location pickers a genuine set of facets. */
const HERO_POOL = 24


// The canonical URL is `/` with no query string. Because the page renders identically
// whatever the query string says, every `/?q=…` variant self-canonicalises here rather than
// becoming a thin near-duplicate in the index.
//
// RD-SEO-A — the title and description say what RegisterDesk IS (the brand query's answer) as well
// as what the page offers attendees. "Free" is scoped to creating and publishing an event.
//
// RD-SEO-REWORK — BRAND-FIRST. The title used to name "Event Registration & Ticketing", which made
// the home page compete with /event-registration-platform and /event-ticketing-platform for their
// own terms. The home page now owns the brand and the umbrella ("event management platform"); the
// specific intents belong to the pages built for them.
export const metadata: Metadata = buildMetadata({
  title:       'RegisterDesk – Event Management Platform & Events in India',
  description: 'RegisterDesk is an event management platform for India. Organizers create, sell and run events; attendees discover and register for events across the country.',
  path:        '/',
})

export default async function Home() {
  let data: Awaited<ReturnType<typeof listPublishedEvents>>
  try {
    data = await listPublishedEvents({ limit: HERO_POOL })
  } catch (err) {
    console.error('[/] discovery query failed:', err)
    throw err
  }

  const cityCounts  = facetCounts(data.events, 'city')
  const stateCounts = facetCounts(data.events, 'state')

  const jsonLd = [
    organizationJsonLd(),
    // RD-SEO-A — the WebSite entity lives on the home page only: it is what search engines
    // read for the site name, and it names "Register Desk" as the same site.
    websiteJsonLd(),
    softwareAppJsonLd(),
    breadcrumbJsonLd([{ name: 'Home', path: '/' }]),
  ]

  return (
    <>
      <HomeShell>
        <HomeHero
          cityCounts={cityCounts}
          stateCounts={stateCounts}
        />
        {/* Reuses the events already fetched above — this section costs no extra reads. */}
        <UpcomingEvents events={data.events} />
      </HomeShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
    </>
  )
}
