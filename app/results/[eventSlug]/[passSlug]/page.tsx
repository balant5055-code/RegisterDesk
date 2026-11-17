// Race leaderboard + search — /results/{eventSlug}/{passSlug}
//
// Server component. Cursor-paginated on overall rank via ?after= — never an offset, so
// page N costs the same as page 1 and nothing scans the collection.
// `?q=` switches the page into search mode: bib first (one document GET), then name prefix.

import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ArrowLeft, ArrowRight, Users } from 'lucide-react'
import {
  LeaderboardTable, ResultsBreadcrumb, ResultsHeader, ResultsShell,
} from '@/features/race-operations/components/public/ResultsChrome'
import { ResultsSearch } from '@/features/race-operations/components/public/ResultsSearch'
import {
  decodeLeaderboardCursor, encodeLeaderboardCursor,
} from '@/features/race-operations/utils/publicKeys'
import {
  getLeaderboard, searchRace, resultsArePublicFor,
} from '@/features/race-operations/services/publicResults'
import { serializeJsonLd, socialImages } from '@/lib/marketing/seo'
import { resultsEventContext, resultsWebPageJsonLd } from '@/lib/events/resultsStructuredData'
// RD-SEO-8E · SEO-12 — the shared env-derived base URL (lib/env), not a page-local copy of it.
import { BASE_URL } from '@/lib/env'
import { isLeaderboardFirstPage } from '@/lib/seo/leaderboardCanonical'   // RD-SEO-8F.1 · SEO-30

export const revalidate = 300

// RD-SEO-8A · SEO-06 (owner decision, 2026-11-16) — a leaderboard lists runners by NAME with
// bib and time. It stays fully public (no login, no opt-in) and shareable, but is kept out of
// search indexes, like the single-runner page below it: `noindex, follow`, so crawlers still
// reach the event results page it links to. The robots directive never depends on `?after=` / `?before=` / `?q=`, so
// every page and search state of the board answers the same one. It is not in app/sitemap.ts either. The event-level
// /results/{event} page stays indexable.
const LEADERBOARD_ROBOTS = { index: false, follow: true } as const

type Params = {
  params:       Promise<{ eventSlug: string; passSlug: string }>
  searchParams: Promise<{ q?: string; after?: string; before?: string }>
}

export async function generateMetadata({ params, searchParams }: Params): Promise<Metadata> {
  const { eventSlug, passSlug } = await params
  // RBC (2026-11-10) — a private, non-public or deleted event has no public results: a real 404, nothing rendered.
  if (!(await resultsArePublicFor(eventSlug))) notFound()
  const board = await getLeaderboard(eventSlug, passSlug).catch(() => null)
  if (!board) return { title: 'Results not found | RegisterDesk', robots: LEADERBOARD_ROBOTS }

  const { race } = board
  // RD-SEO-8C · SEO-16 — branded title and a real social image (the event's public share image /
  // banner / logo, else the site image). The board stays noindex, follow; a shared link still
  // previews properly. The description states the field size only — no runner is named in it.
  const title = `${race.passName} Results — ${race.eventName} | RegisterDesk`
  const description =
    `Official ${race.passName} results for ${race.eventName}: `
    + `${race.finisherCount.toLocaleString('en-IN')} finishers. `
    + 'Search by bib number or participant name.'
  const url = `${BASE_URL}/results/${eventSlug}/${passSlug}`
  const images = socialImages((await resultsEventContext(eventSlug)).image)

  return {
    title, description,
    metadataBase: new URL(BASE_URL),
    // RD-SEO-8F.1 · SEO-30 — a self-canonical on the board itself (page one, no search; a malformed or missing cursor is
    // page one). A cursor page or a search view declares NO canonical: every variant is noindex, and pointing a noindex
    // page's canonical at a DIFFERENT URL (page one) is the contradictory signal the SEO-28 rule removed elsewhere. The
    // cursor itself is opaque and never echoed into metadata. Robots stays noindex, follow everywhere.
    ...(isLeaderboardFirstPage(searchParams ? await searchParams : undefined) ? { alternates: { canonical: url } } : {}),
    robots: LEADERBOARD_ROBOTS,
    openGraph: { type: 'website', url, siteName: 'RegisterDesk', locale: 'en_IN', title, description, images: images.og },
    twitter:   { card: 'summary_large_image', title, description, images: images.twitter },
  }
}

export default async function RaceLeaderboardPage({ params, searchParams }: Params) {
  const { eventSlug, passSlug } = await params
  // RBC (2026-11-10) — a private, non-public or deleted event has no public results: a real 404, nothing rendered.
  if (!(await resultsArePublicFor(eventSlug))) notFound()
  const { q, after, before } = await searchParams

  const query = (q ?? '').trim()
  // RD-RACEOPS-02C · opaque (rank, entry) cursors; anything malformed lands on page one.
  const afterCursor  = decodeLeaderboardCursor(after)
  const beforeCursor = afterCursor ? null : decodeLeaderboardCursor(before)
  const cursor    = afterCursor ?? beforeCursor
  const direction = beforeCursor ? 'before' : 'after'

  // Search mode and leaderboard mode are separate reads — a search never pages the board.
  const searching = query !== ''
  const board = searching ? null : await getLeaderboard(eventSlug, passSlug, cursor, direction).catch(() => null)
  const found  = searching ? await searchRace(eventSlug, passSlug, query).catch(() => null) : null

  const race = board?.race ?? found?.race
  if (!race) notFound()

  const rows = searching ? (found?.rows ?? []) : (board?.rows ?? [])
  const baseHref = `/results/${eventSlug}/${passSlug}`

  // RD-RACEOPS-02C · both links carry a real cursor from the page we are on. The rank
  // arithmetic that used to derive "Previous" assumed ranks are contiguous, which ties
  // break — the backward query is the exact previous page.
  const prevHref = board?.prevCursor ? `${baseHref}?before=${encodeLeaderboardCursor(board.prevCursor)}` : null
  const nextHref = board?.nextCursor ? `${baseHref}?after=${encodeLeaderboardCursor(board.nextCursor)}` : null
  const ranked = rows.filter(r => r.overallRank !== null)
  const firstRankShown = ranked[0]?.overallRank ?? 0
  const lastRankShown  = ranked[ranked.length - 1]?.overallRank ?? 0

  // RD-SEO-8C · SEO-05 — this page as a WebPage ABOUT the event (by the event page's stable @id and
  // canonical URL). It used to publish a SportsEvent for the race with `EventCompleted` — not a
  // schema.org EventStatusType — no location, and a superEvent pointing at the results page as if
  // that were the event. See lib/events/resultsStructuredData. Runner data is not in the markup.
  const jsonLd = resultsWebPageJsonLd({
    url:       `${BASE_URL}${baseHref}`,
    name:      `${race.passName} Results — ${race.eventName}`,
    eventName: race.eventName,
    event:     await resultsEventContext(eventSlug),
  })

  return (
    <ResultsShell>
      <script
        type="application/ld+json"
        // RD-SEO-8A · SEO-01 — event and pass names are organizer-written: escaped so no name
        // can close this element (stored XSS). The JSON a parser reads back is unchanged.
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
      />

      <ResultsBreadcrumb items={[
        { label: 'Results',      href: '/results' },
        { label: race.eventName, href: `/results/${eventSlug}` },
        { label: race.passName },
      ]} />

      <ResultsHeader
        eyebrow={race.eventName}
        title={`${race.passName} Results`}
        subtitle={`${race.finisherCount.toLocaleString('en-IN')} finishers · ${race.totalCount.toLocaleString('en-IN')} results published`}
      />

      <ResultsSearch
        action={baseHref}
        initialQuery={query}
        hint="Enter a full bib number, or the start of a participant's name."
      />

      {searching ? (
        <section aria-label="Search results">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-fs-lg font-semibold text-foreground">
              {rows.length === 0
                ? 'No matches'
                : `${rows.length} ${rows.length === 1 ? 'match' : 'matches'}`}
            </h2>
            <Link href={baseHref} className="text-fs-sm font-medium text-action hover:underline">
              Back to full leaderboard
            </Link>
          </div>

          {rows.length === 0 ? (
            <div className="rounded-xl border border-border bg-card px-6 py-12 text-center">
              <div className="mx-auto flex size-11 items-center justify-center rounded-2xl bg-muted" aria-hidden>
                <Users className="size-5 text-muted-foreground" />
              </div>
              <p className="mt-3 text-fs-md font-semibold text-foreground">
                Nothing matched &ldquo;{query}&rdquo;
              </p>
              <p className="mx-auto mt-1 max-w-sm text-fs-base leading-relaxed text-muted-foreground">
                Check the bib number, or try the first few letters of the name as printed on
                the entry list. Name search matches the start of a name, not the middle.
              </p>
            </div>
          ) : (
            <LeaderboardTable rows={rows} eventSlug={eventSlug} passSlug={passSlug} />
          )}
        </section>
      ) : (
        <section aria-label="Leaderboard">
          <h2 className="mb-3 text-fs-lg font-semibold text-foreground">Leaderboard</h2>
          <LeaderboardTable rows={rows} eventSlug={eventSlug} passSlug={passSlug} />

          {/* ═══ RD-RESULTS-PUBLIC-FIX-01 · pagination ═════════════════════
              This was forward-only: a spectator on page 6 of a 10,000-runner race could
              only restart from the top.

              RD-RACEOPS-02C · both directions are real cursors on (overallRank, entry) —
              tied finishers at a page boundary are never skipped, and "Previous" is the
              exact previous page rather than rank arithmetic. */}
          {(nextHref !== null || prevHref !== null) && (
            <nav aria-label="Leaderboard pages" className="mt-4 flex items-center justify-between gap-3">
              <div className="flex-1">
                {prevHref !== null && (
                  <Link
                    href={prevHref}
                    rel="prev"
                    className="inline-flex h-11 items-center gap-2 rounded-xl border border-border px-5 text-fs-base font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                  >
                    <ArrowLeft className="size-4" aria-hidden />
                    Previous
                  </Link>
                )}
              </div>

              {/* Where you are, in ranks rather than page numbers: a cursor-paginated list
                  has no page number to show honestly, and rank is what a reader is
                  actually looking for. */}
              {rows.length > 0 && (
                <p className="shrink-0 text-fs-sm text-muted-foreground" aria-live="polite">
                  Showing {firstRankShown}–{lastRankShown} of{' '}
                  {race.finisherCount.toLocaleString('en-IN')}
                </p>
              )}

              <div className="flex flex-1 justify-end">
                {nextHref !== null && (
                  <Link
                    href={nextHref}
                    rel="next"
                    className="inline-flex h-11 items-center gap-2 rounded-xl border border-border px-5 text-fs-base font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                  >
                    Next
                    <ArrowRight className="size-4" aria-hidden />
                  </Link>
                )}
              </div>
            </nav>
          )}

          {/* RD-RESULTS-PUBLIC-FIX-01 · non-finishers.
              The leaderboard orders by `overallRank`, and Firestore omits documents whose
              ordered field is null — so DNF / DNS / DQ rows are absent by construction, not
              by choice. Saying so is the honest fix: a spectator scanning for a runner who
              did not finish would otherwise conclude they never started. They ARE reachable
              by bib, which is what the search box above does. */}
          {race.totalCount > race.finisherCount && (
            <p className="mt-4 text-center text-fs-sm text-muted-foreground">
              {(race.totalCount - race.finisherCount).toLocaleString('en-IN')} entrant(s) did
              not finish and are not ranked here. Search their bib number above to see their
              result.
            </p>
          )}
        </section>
      )}
    </ResultsShell>
  )
}
