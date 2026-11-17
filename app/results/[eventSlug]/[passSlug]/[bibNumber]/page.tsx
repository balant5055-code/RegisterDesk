// Runner result — /results/{eventSlug}/{passSlug}/{bibNumber}
//
// Mobile-first. Server component; the bib lookup is a single Firestore document GET
// (the entry id IS the normalised bib), so this page costs two reads total.

import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { Award, Camera, Clock, Hash, ImageOff, Medal, Timer } from 'lucide-react'
import {
  ResultsBreadcrumb, ResultsShell,
} from '@/features/race-operations/components/public/ResultsChrome'
import { getRunnerResult, resultsArePublicFor } from '@/features/race-operations/services/publicResults'
import { formatRaceTime } from '@/features/race-operations/import/validation/time'
import { formatDistance } from '@/features/race-operations/import/validation/distance'
import { formatPaceWithUnit, formatSpeed } from '@/features/race-operations/utils/performance'
import { SplitTable } from '@/features/race-operations/components/public/SplitTable'
import { RACE_RESULT_STATUS_LABEL } from '@/features/race-operations/types/results'
import { BadgeShare } from '@/features/finisher-badges/components/BadgeShare'
// RD-RESULTS-PUBLIC-FIX-01 · the EXISTING gallery readers, through one resolver.
import { resolveResultPhotos } from '@/features/race-operations/services/resultPhotos'
import { PrintResultButton } from '@/features/race-operations/components/public/PrintResultButton'
import { cn } from '@/lib/utils/cn'
// RD-SEO-8E · SEO-12 — the shared env-derived base URL (lib/env), not a page-local copy of it.
import { BASE_URL } from '@/lib/env'

export const revalidate = 300

type Params = { params: Promise<{ eventSlug: string; passSlug: string; bibNumber: string }> }

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { eventSlug, passSlug, bibNumber } = await params
  // RBC (2026-11-10) — a private, non-public or deleted event has no public results: a real 404, nothing rendered.
  if (!(await resultsArePublicFor(eventSlug))) notFound()
  const found = await getRunnerResult(eventSlug, passSlug, decodeURIComponent(bibNumber)).catch(() => null)
  if (!found) return { title: 'Result not found | RegisterDesk', robots: { index: false } }

  const { race, result } = found
  const who   = result.name ?? `Bib ${result.bibNumber}`
  const title = `${who} — ${race.passName} Result`
  const time  = result.chipTimeMs !== null ? formatRaceTime(result.chipTimeMs) : null
  const pace = formatPaceWithUnit(result.paceMsPerKm)
  const description = time
    ? `${who} finished ${race.passName} at ${race.eventName} in ${time}${pace !== '' ? ` (${pace})` : ''}.`
    : `${who} — ${race.passName} result at ${race.eventName}.`
  const url = `${BASE_URL}/results/${eventSlug}/${passSlug}/${encodeURIComponent(result.bibNumber)}`

  return {
    title, description,
    metadataBase: new URL(BASE_URL),
    alternates: { canonical: url },
    // RD-SEO-D — one runner's result, by NAME. It stays public and shareable (robots.txt does
    // not block it, so link previews keep working) but is kept out of search indexes: a
    // person's name and race time should not be a search result, and thousands of near-
    // identical per-runner pages would dilute the race's own results page. `follow` lets
    // crawlers still reach the race and event pages it links to.
    robots: { index: false, follow: true },
    openGraph: { type: 'profile', url, siteName: 'RegisterDesk', title, description },
    // RD-RESULTS-PUBLIC-FIX-01 · large card: this page has a finisher badge to show, and a
    // shared result is the single most likely thing to be posted from this product.
    twitter:   { card: 'summary_large_image', title, description },
  }
}

/**
 * RD-RACEOPS-RESULTS-04 · one ranking, as "4 / 60".
 *
 * A position means nothing without the size of the field it was taken in, so the two are
 * rendered by one component and a missing total collapses the whole line rather than showing
 * a bare "4". Returns null when there is no rank at all — §17: never a fake rank, never a
 * zero, and no empty row left behind.
 */
function RankLine({ label, rank, total }: { label: string; rank: number | null; total: number | null }) {
  if (rank === null) return null
  return (
    <div className="flex items-baseline justify-between gap-3 py-2.5">
      <dt className="text-fs-sm text-muted-foreground">{label}</dt>
      <dd className="text-fs-base font-semibold tabular-nums text-foreground">
        {rank}
        {total !== null && (
          <span className="font-normal text-muted-foreground"> / {total.toLocaleString('en-IN')}</span>
        )}
      </dd>
    </div>
  )
}

/** One identity fact in the header strip. Rendered only when the file actually carried it. */
function Fact({ label, value }: { label: string; value: string | null }) {
  if (value === null || value.trim() === '') return null
  return (
    <div>
      <dt className="text-fs-2xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-fs-base font-semibold text-foreground">{value}</dd>
    </div>
  )
}

function Stat({
  icon: Icon, label, value, emphasis = false,
}: { icon: typeof Clock; label: string; value: string; emphasis?: boolean }) {
  return (
    <div className={cn(
      'rounded-xl border p-4',
      emphasis ? 'border-action/30 bg-action/[0.04]' : 'border-border bg-card',
    )}>
      <div className="flex items-center gap-1.5 text-fs-2xs font-semibold uppercase tracking-wide text-muted-foreground">
        <Icon className="size-3.5" aria-hidden />
        {label}
      </div>
      <p className={cn(
        'mt-1.5 font-bold tabular-nums text-foreground',
        emphasis ? 'text-[28px] leading-none' : 'text-fs-xl leading-none',
      )}>
        {value}
      </p>
    </div>
  )
}

export default async function RunnerResultPage({ params }: Params) {
  const { eventSlug, passSlug, bibNumber } = await params
  // RBC (2026-11-10) — a private, non-public or deleted event has no public results: a real 404, nothing rendered.
  if (!(await resultsArePublicFor(eventSlug))) notFound()
  const bib = decodeURIComponent(bibNumber)

  const found = await getRunnerResult(eventSlug, passSlug, bib).catch(() => null)

  // Resolved in parallel with nothing else to wait on. Fails soft to `unavailable`, so a
  // gallery problem can never stop a runner seeing their finish time.
  const photos = found ? await resolveResultPhotos(eventSlug) : null
  if (!found) notFound()

  const { race, result, splits } = found
  const who      = result.name ?? `Bib ${result.bibNumber}`
  const finished = result.status === 'finished'
  // RD-RACEOPS-RESULTS-04 · derived on the server from the published time and distance —
  // formatted to '' when either is missing, and every consumer below hides the tile rather
  // than printing a zero (§17).
  const paceText  = formatPaceWithUnit(result.paceMsPerKm)
  const speedText = formatSpeed(result.speedKmh)
  // The distance the FILE stated, falling back to the race's own name — which is what this
  // page showed before a distance could be imported at all.
  const distanceText = formatDistance(result.distanceMeters) || (result.distanceRaw ?? '')

  return (
    <ResultsShell>
      <ResultsBreadcrumb items={[
        { label: 'Results',      href: '/results' },
        { label: race.eventName, href: `/results/${eventSlug}` },
        { label: race.passName,  href: `/results/${eventSlug}/${passSlug}` },
        { label: `Bib ${result.bibNumber}` },
      ]} />

      {/* ── Hero ── */}
      <header className="mb-6 rounded-2xl border border-border bg-card p-6 sm:p-8">
        <p className="text-fs-2xs font-semibold uppercase tracking-[0.12em] text-action">
          {race.eventName} · {race.passName}
        </p>
        <h1 className="mt-2 text-fs-xl font-bold tracking-tight text-foreground sm:text-[28px]">
          {who}
        </h1>
        <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-fs-base text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Hash className="size-3.5" aria-hidden />
            {result.bibNumber}
          </span>
          <span className={cn(
            'inline-flex rounded-md px-2 py-0.5 text-fs-2xs font-semibold',
            finished ? 'bg-success/10 text-success' : 'bg-warning/10 text-warning',
          )}>
            {RACE_RESULT_STATUS_LABEL[result.status]}
          </span>
        </p>

        {/* RD-RACEOPS-RESULTS-04 · the identity facts the timing file carried. Each one
            renders only when it exists, so a file with bibs and times alone produces the
            same header this page has always shown. */}
        <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border pt-5 sm:grid-cols-4">
          <Fact label="Bib"       value={result.bibNumber} />
          <Fact label="Distance"  value={distanceText || race.passName} />
          <Fact label="Gender"    value={result.gender} />
          <Fact label="Age group" value={result.ageGroup} />
          <Fact label="Category"  value={result.category} />
        </dl>
      </header>

      {/* ── Official numbers ── */}
      <section aria-label="Official result" className="mb-6 grid gap-3 sm:grid-cols-2">
        <Stat
          icon={Timer}
          label="Official chip time"
          value={result.chipTimeMs !== null ? formatRaceTime(result.chipTimeMs) : '—'}
          emphasis
        />
        <Stat
          icon={Medal}
          label="Overall position"
          value={result.overallRank !== null ? `#${result.overallRank}` : '—'}
          emphasis
        />
        {result.gunTimeMs !== null && (
          <Stat icon={Clock} label="Gun time" value={formatRaceTime(result.gunTimeMs)} />
        )}
        <Stat
          icon={Hash}
          label="Finishers in this race"
          value={race.finisherCount.toLocaleString('en-IN')}
        />
      </section>

      {/* ── RD-RACEOPS-RESULTS-04 · Ranking and performance ───────────────────
          Two panels, because they answer two questions: "where did I come" and "how fast was
          that". Every line is omitted when RegisterDesk could not compute it — a participant
          reading this page must never be shown a rank, pace or speed that was guessed.

          Gender and age-group positions are RegisterDesk's own, computed from the published
          set in the same pass as the overall position (ranking/groups.ts). A timing
          provider's rank columns are recognised on import and deliberately not stored. */}
      {(result.genderRank !== null || result.ageGroupRank !== null || paceText !== '' || speedText !== '') && (
        <section aria-label="Ranking and performance" className="mb-6 grid gap-3 sm:grid-cols-2">
          {(result.genderRank !== null || result.ageGroupRank !== null) && (
            <div className="rounded-xl border border-border bg-card p-5">
              <h2 className="text-fs-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                Position
              </h2>
              <dl className="mt-1 divide-y divide-border/60">
                <RankLine label="Overall"   rank={result.overallRank}  total={race.finisherCount} />
                <RankLine label="Gender"    rank={result.genderRank}   total={result.genderTotal} />
                <RankLine label="Age group" rank={result.ageGroupRank} total={result.ageGroupTotal} />
              </dl>
            </div>
          )}

          {(paceText !== '' || speedText !== '') && (
            <div className="rounded-xl border border-border bg-card p-5">
              <h2 className="text-fs-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                Pace and speed
              </h2>
              <dl className="mt-1 divide-y divide-border/60">
                {paceText !== '' && (
                  <div className="flex items-baseline justify-between gap-3 py-2.5">
                    <dt className="text-fs-sm text-muted-foreground">Average pace</dt>
                    <dd className="text-fs-base font-semibold tabular-nums text-foreground">{paceText}</dd>
                  </div>
                )}
                {speedText !== '' && (
                  <div className="flex items-baseline justify-between gap-3 py-2.5">
                    <dt className="text-fs-sm text-muted-foreground">Average speed</dt>
                    <dd className="text-fs-base font-semibold tabular-nums text-foreground">{speedText}</dd>
                  </div>
                )}
                {distanceText !== '' && (
                  <div className="flex items-baseline justify-between gap-3 py-2.5">
                    <dt className="text-fs-sm text-muted-foreground">Over</dt>
                    <dd className="text-fs-base font-semibold tabular-nums text-foreground">{distanceText}</dd>
                  </div>
                )}
              </dl>
            </div>
          )}
        </section>
      )}

      {/* ── RD-RACEOPS-RESULTS-04 · Split times ──
          Renders nothing at all when the race published no checkpoints. */}
      <SplitTable splits={splits} />

      {/* ── Finisher badge (RD-BADGE-01) ──
          The image endpoint generates the PNG on first request from the OFFICIAL SNAPSHOT and
          serves the stored one thereafter. It is safe to render unconditionally: this page
          only exists when a live snapshot already contains this bib. */}
      <BadgeShare
        badgeUrl={`/api/public/badges/${eventSlug}/${passSlug}/${encodeURIComponent(result.bibNumber)}`}
        shareUrl={`${BASE_URL}/results/${eventSlug}/${passSlug}/${encodeURIComponent(result.bibNumber)}`}
        runnerName={who}
        raceName={race.passName}
      />

      {/* ── Certificate ──
          Links to the EXISTING certificate module. It deliberately does NOT serve a PDF
          from this page: a certificate is reached by registrationId, which is a
          non-guessable capability token, while a bib is printed on a shirt and published
          right here. Serving by bib would make every participant's certificate publicly
          enumerable. The participant signs in and downloads through the flow that already
          exists. */}
      <section aria-label="Certificate" className="mb-6">
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3.5">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted" aria-hidden>
              <Award className="size-[18px] text-muted-foreground" />
            </div>
            <div className="min-w-0">
              <h2 className="text-fs-md font-semibold text-foreground">Your certificate</h2>
              <p className="mt-1 text-fs-sm leading-relaxed text-muted-foreground">
                Certificates carry your finish time and position. Sign in with the email you
                registered with to download yours.
              </p>
            </div>
          </div>
          <Link
            href="/attendee/certificates"
            className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl px-5 text-fs-base font-semibold text-action-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2"
            style={{ backgroundImage: 'var(--action-gradient)' }}
          >
            <Award className="size-4" aria-hidden />
            Get certificate
          </Link>
        </div>
      </section>

      {/* ── RD-RESULTS-PUBLIC-FIX-01 · Photos ────────────────────────────────
          The comment that used to sit here said photos and badges were "out of scope
          … an empty promise is worse than no promise". The badge above it had since
          shipped, and so had both photo surfaces — so the promise was no longer empty and
          the journey ended for no reason.

          Three states, three different sentences. "None yet" is a promise, "no gallery"
          is a decision, and saying one when the other is true is the mistake that comment
          was guarding against. When there is no gallery this renders NOTHING. */}
      {photos && photos.state !== 'unavailable' && (
        <section aria-label="Photos" className="mb-6">
          <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3.5">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted" aria-hidden>
                {photos.state === 'available'
                  ? <Camera className="size-[18px] text-muted-foreground" />
                  : <ImageOff className="size-[18px] text-muted-foreground" />}
              </div>
              <div className="min-w-0">
                <h2 className="text-fs-md font-semibold text-foreground">Race photos</h2>
                <p className="mt-1 text-fs-sm leading-relaxed text-muted-foreground">
                  {photos.state === 'available'
                    ? `${photos.photoCount.toLocaleString('en-IN')} photos from this event are published. Find yours, or browse the full gallery.`
                    : 'Photos from this event have not been published yet. Check back after the organizer uploads them.'}
                </p>
              </div>
            </div>

            {photos.state === 'available' && photos.myPhotosHref && photos.galleryHref && (
              <div className="flex shrink-0 flex-wrap gap-2">
                {/* The participant page verifies identity itself — the bib is never a
                    parameter, so this link reveals nothing about who ran. */}
                <Link
                  href={photos.myPhotosHref}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-xl px-5 text-fs-base font-semibold text-action-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2"
                  style={{ backgroundImage: 'var(--action-gradient)' }}
                >
                  <Camera className="size-4" aria-hidden />
                  View my photos
                </Link>
                <Link
                  href={photos.galleryHref}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border px-5 text-fs-base font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                >
                  Full gallery
                </Link>
              </div>
            )}
          </div>
        </section>
      )}

      {/* RD-RESULTS-PUBLIC-FIX-01 · print. A client island for one button rather than a
          client page — the result itself stays server-rendered and indexable. */}
      <div className="mb-6">
        <PrintResultButton />
      </div>

      <Link
        href={`/results/${eventSlug}/${passSlug}`}
        className="inline-flex items-center gap-1.5 text-fs-base font-semibold text-action hover:underline"
      >
        View the full {race.passName} leaderboard
      </Link>
    </ResultsShell>
  )
}
