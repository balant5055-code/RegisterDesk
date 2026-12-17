'use client'

// 2026-10-31 · the SUMMIT cover — a centred keynote stage, a widescreen stage screen for the
// banner, then the info bar (see the note above the render). Behaviour is unchanged: the same
// countdown target (sales close, else the start), the same #tickets anchor, the open/closed
// branches and the price label.

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { HeroIn } from '@/components/event-templates/shared/ui/HeroIn'
import { ArrowRight, CalendarDays, ChevronRight, MapPin, MonitorPlay, Ticket } from 'lucide-react'
import { buildEventBreadcrumbs } from '@/lib/events/breadcrumbs'
import { cn } from '@/lib/utils/cn'
import { hiddenPassNotice, type HiddenPasses } from '@/components/event-templates/shared/registration/hiddenPassNotice'
import type { PassPublic } from '@/components/event-templates/types'
import { passDisplayPrice } from '@/components/event-templates/shared/utils/format'
import { AddToCalendarButton } from '@/components/event-templates/shared/ui/AddToCalendarButton'
import { EVENT_CONTAINER } from '@/components/event-templates/shared/ui/framework'
import type {
  PhysicalVenueConfig, Speaker, AgendaSession, ConferenceTrack,
} from '@/components/wizard/eventDetailsConfig'
import { FIELD, NUM } from './editorial/primitives'
import { hallName, joinPlace } from './editorial/place'

// ─── Helpers ───────────────────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, '0')

function fmtDate(d: string, withYear = true) {
  if (!d) return ''
  const [y, mo, day] = d.split('-').map(Number)
  return new Date(y!, mo! - 1, day!).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' as const } : {}),
  })
}

function fmtTime(t: string) {
  if (!t) return ''
  const [h, m] = t.split(':').map(Number)
  return `${h! % 12 || 12}:${String(m ?? 0).padStart(2, '0')} ${h! < 12 ? 'AM' : 'PM'}`
}

function useCountdown(target: string, time?: string) {
  const [s, set] = useState({ d: 0, h: 0, m: 0, s: 0, done: false })
  useEffect(() => {
    const end = target ? new Date(`${target}T${time ?? '23:59:00'}`) : null
    const tick = () => {
      const diff = end ? end.getTime() - Date.now() : 0
      if (diff <= 0) { set({ d: 0, h: 0, m: 0, s: 0, done: true }); return }
      const ts = Math.floor(diff / 1000)
      set({ d: Math.floor(ts / 86400), h: Math.floor((ts % 86400) / 3600), m: Math.floor((ts % 3600) / 60), s: ts % 60, done: false })
    }
    // First tick from a timer callback (not synchronously in the effect), then every second.
    const first = setTimeout(tick, 0)
    const id    = setInterval(tick, 1000)
    return () => { clearTimeout(first); clearInterval(id) }
  }, [target, time])
  return s
}

// ─── Props ─────────────────────────────────────────────────────────────────────

export interface ConferenceHeroProps {
  /** Event type slug — drives the breadcrumb's category crumb. */
  eventType?:       string | null
  title:            string
  tagline:          string
  eventSubtype?:    string
  bannerUrl:        string
  startDate:        string
  startTime:        string
  endDate:          string
  endTime?:         string
  doorsOpenTime?:   string
  description?:     string
  slug:             string
  venueName:        string
  venueType:        'physical' | 'online' | 'hybrid'
  physical?:        PhysicalVenueConfig
  registrationOpen: boolean
  /** Registration is open but every public pass is sold out. */
  soldOut?:         boolean
  isFreeEvent:      boolean
  passes:           PassPublic[]
  /** RD-PRIVREG-01 — see EventDetailProps.hiddenPasses. Absent ⇒ none. */
  hiddenPasses?:    HiddenPasses
  speakers:         Speaker[]
  agenda:           AgendaSession[]
  tracks:           ConferenceTrack[]
  totalAttendees:   number
  showAttendeeCount:boolean
  /** The secondary action — only ever a section that is on the page; absent ⇒ no button. */
  secondaryAction?: { href: string; label: string }
}

// ─── Component ─────────────────────────────────────────────────────────────────

export function ConferenceHero({
  eventType, title, tagline, eventSubtype, bannerUrl,
  startDate, startTime, endDate, endTime, doorsOpenTime, description, slug,
  venueName, venueType, physical,
  registrationOpen, soldOut = false, isFreeEvent, passes, hiddenPasses,
  speakers, agenda, tracks,
  totalAttendees, showAttendeeCount, secondaryAction,
}: ConferenceHeroProps) {

  const activePasses  = passes.filter(p => p.status !== 'inactive')
  const minPrice      = activePasses.length > 0 ? Math.min(...activePasses.map(p => passDisplayPrice(p))) : 0
  const locationText  = venueType === 'online' ? 'Online event'
    : joinPlace([hallName(venueType, venueName, physical), physical?.city]) || venueName
  const formatLabel   = venueType === 'physical' ? 'In person'
    : venueType === 'online' ? 'Online' : 'Hybrid'

  // Nothing is left to close when every pass is sold out: the countdown runs to the event instead.
  const closeDate = soldOut ? undefined : activePasses.find(p => p.salesEndDate)?.salesEndDate
  const hasClose  = !!closeDate
  const cd        = useCountdown(closeDate ?? startDate, hasClose ? undefined : startTime)

  const multiDay  = !!endDate && endDate !== startDate
  const dateLabel = multiDay ? `${fmtDate(startDate, false)} – ${fmtDate(endDate)}` : fmtDate(startDate)
  const timeLabel = [startTime && fmtTime(startTime), endTime && fmtTime(endTime)].filter(Boolean).join(' – ')

  const isFree     = isFreeEvent || minPrice === 0
  // No pass is listed publicly: the price is not known here, and must not read as "Free".
  const unpriced   = !isFreeEvent && activePasses.length === 0
  const accessText = hiddenPasses?.linkOnly ? 'By direct link' : hiddenPasses?.inviteOnly ? 'By invitation' : 'To be announced'
  const priceLabel = soldOut ? 'Sold out' : unpriced ? accessText : isFree
    ? 'Free'
    : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(minPrice)

  const sessionCount = agenda.filter(s => !s.isBreak).length
  const stats = [
    speakers.length > 0 && { val: speakers.length, label: speakers.length === 1 ? 'Speaker' : 'Speakers' },
    sessionCount > 0    && { val: sessionCount,    label: sessionCount === 1 ? 'Session' : 'Sessions' },
    tracks.length > 0   && { val: tracks.length,   label: tracks.length === 1 ? 'Track' : 'Tracks' },
    multiDay            && { val: Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000) + 1, label: 'Days' },
    showAttendeeCount && totalAttendees > 0 && { val: totalAttendees, label: 'Attending' },
  ].filter(Boolean) as { val: number; label: string }[]

  const hasBanner = !!bannerUrl?.trim()
  // A long title steps down a size and gets a wider measure, so it stays a title, not a wall.
  const longTitle = title.length > 70

  const rail = [
    { Icon: CalendarDays, label: multiDay ? 'Dates' : 'Date', value: dateLabel, sub: timeLabel },
    locationText ? { Icon: MapPin, label: 'Venue', value: locationText, sub: physical?.state ?? '' } : null,
    { Icon: MonitorPlay, label: 'Format', value: formatLabel, sub: doorsOpenTime ? `Doors open ${fmtTime(doorsOpenTime)}` : '' },
  ].filter(Boolean) as { Icon: typeof CalendarDays; label: string; value: string; sub: string }[]

  // 2026-10-31 · v3 (owner: "the hero is bulky and still the custom template's structure").
  // A centred KEYNOTE STAGE instead of two columns: kicker → a two-line title → tagline →
  // the counts as one meta line → actions → a slim glass countdown; then the banner as a
  // widescreen STAGE SCREEN straddling the dark/light edge (the poster is shown WHOLE,
  // contained over a blurred copy of itself, never cropped); then the info bar.
  // 2026-12-17: with no banner there is no empty screen — the info bar takes its place on the edge.
  return (
    <section className="relative">
      {/* ── The stage ───────────────────────────────────────────────────────── */}
      <div className="relative overflow-hidden bg-hero-ink text-ink-on-media">
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(45%_60%_at_50%_0%,rgb(var(--action-rgb)_/_0.42),transparent_70%),radial-gradient(35%_50%_at_0%_100%,rgb(var(--action-end-rgb)_/_0.22),transparent_70%),radial-gradient(35%_50%_at_100%_100%,rgb(var(--action-rgb)_/_0.18),transparent_70%)]" />
        <div aria-hidden className="pointer-events-none absolute inset-0 opacity-[0.06] [background-image:linear-gradient(rgb(255_255_255)_1px,transparent_1px),linear-gradient(90deg,rgb(255_255_255)_1px,transparent_1px)] [background-size:56px_56px] [mask-image:radial-gradient(70%_80%_at_50%_30%,black,transparent)]" />
        {/* a spotlight cone from the top centre */}
        <div aria-hidden className="pointer-events-none absolute left-1/2 top-0 h-full w-[60rem] -translate-x-1/2 bg-[conic-gradient(from_180deg_at_50%_0%,transparent_160deg,rgb(255_255_255_/_0.06)_180deg,transparent_200deg)]" />

        {/* The breadcrumb — the stage's first row, on the dark ground. */}
        <nav aria-label="Breadcrumb" className="relative border-b border-white/10">
          <ol className={cn(EVENT_CONTAINER, 'flex h-12 min-w-0 items-center gap-1.5 text-fs-xs')}>
            {buildEventBreadcrumbs(eventType, title).map((c, i, all) => {
              const last = i === all.length - 1
              return (
                <li key={c.label + i} className={cn('flex items-center gap-1.5', last ? 'min-w-0' : 'shrink-0')}>
                  {i > 0 && <ChevronRight className="size-3 shrink-0 text-white/30" aria-hidden />}
                  {c.href && !last ? (
                    <a href={c.href} className="inline-flex h-12 items-center font-medium text-ink-on-media/60 transition-colors hover:text-ink-on-media focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">{c.label}</a>
                  ) : (
                    <span aria-current="page" title={c.label} className="truncate font-semibold text-ink-on-media">{c.label}</span>
                  )}
                </li>
              )
            })}
          </ol>
        </nav>

        <div
          className={cn(EVENT_CONTAINER, 'relative pt-10 text-center sm:pt-12 lg:pt-14', hasBanner ? 'pb-[calc(var(--stage-screen-h,9rem)+2rem)]' : 'pb-24')}
          style={{ ['--stage-screen-h' as string]: 'clamp(4.5rem, 8vw, 7.5rem)' }}
        >
          <HeroIn delay={0} className="flex flex-wrap items-center justify-center gap-2.5">
            <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.06] px-3.5 py-1.5 text-fs-2xs font-semibold uppercase tracking-[0.2em] text-ink-on-media/85">
              <span aria-hidden className="size-1.5 rounded-full" style={{ backgroundImage: 'var(--action-gradient)' }} />
              {eventSubtype ? `${eventSubtype} · Conference` : 'Conference'}
            </span>
            <span className="inline-flex items-center gap-2 rounded-full border border-white/10 px-3.5 py-1.5 text-fs-2xs font-semibold uppercase tracking-[0.2em] text-ink-on-media/70">
              <span aria-hidden className={cn('size-1.5 rounded-full', registrationOpen && !soldOut ? 'bg-success' : 'bg-white/40')} />
              {soldOut ? 'Sold out' : registrationOpen ? 'Registration open' : 'Registration closed'}
            </span>
          </HeroIn>

          <HeroIn as="h1" variant="rise" delay={0.05}
            className={cn(
              'mx-auto mt-6 text-balance break-words font-semibold tracking-[-0.035em] text-ink-on-media',
              longTitle
                ? 'max-w-[30ch] text-[clamp(1.625rem,3vw,2.75rem)] leading-[1.12]'
                : 'max-w-[22ch] text-[clamp(2rem,3.7vw,3.5rem)] leading-[1.05]',
            )}
          >
            {title}
          </HeroIn>

          {tagline && (
            <HeroIn as="p" delay={0.1} className="mx-auto mt-4 max-w-[56ch] text-fs-md leading-relaxed text-ink-on-media/70">
              {tagline}
            </HeroIn>
          )}

          {stats.length > 0 && (
            <HeroIn as="p" delay={0.13} className="mt-5 flex flex-wrap items-center justify-center gap-x-5 gap-y-1 text-fs-sm text-ink-on-media/60">
              {stats.map(({ val, label }, i) => (
                <span key={label} className="inline-flex items-center gap-5">
                  {/* dots only where the row does not wrap — a wrapped row used to start with one */}
                  {i > 0 && <span aria-hidden className="hidden size-1 rounded-full bg-white/25 sm:block" />}
                  <span><span className="font-semibold tabular-nums text-ink-on-media">{val.toLocaleString('en-IN')}</span> {label.toLowerCase()}</span>
                </span>
              ))}
            </HeroIn>
          )}

          <HeroIn delay={0.18} className="mt-8 flex flex-wrap items-center justify-center gap-3">
            {registrationOpen && !soldOut && activePasses.length > 0 ? (
              <Link
                href="#tickets"
                className="group inline-flex h-12 items-center gap-2.5 rounded-full px-7 text-fs-base font-semibold text-white shadow-[0_18px_40px_-14px_rgb(var(--action-rgb)_/_0.95)] transition-[filter,transform] hover:brightness-110 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-hero-ink"
                style={{ backgroundImage: 'var(--action-gradient)' }}
              >
                {isFreeEvent ? 'Register free' : 'Get your pass'}
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </Link>
            ) : (
              <span className="inline-flex h-12 items-center rounded-full border border-white/20 px-6 text-fs-sm font-semibold text-ink-on-media/80">
                {soldOut ? 'Sold out' : registrationOpen ? (hiddenPassNotice(passes, hiddenPasses)?.title ?? 'Passes coming soon') : 'Registration closed'}
              </span>
            )}
            {secondaryAction && (
              <a href={secondaryAction.href} className="inline-flex h-12 items-center rounded-full border border-white/20 bg-white/[0.04] px-6 text-fs-sm font-semibold text-ink-on-media transition-colors hover:border-white/45 hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">
                {secondaryAction.label}
              </a>
            )}
          </HeroIn>

          {/* Countdown — one slim glass strip */}
          {registrationOpen && !cd.done && (
            <HeroIn delay={0.22} className="mt-6 flex justify-center">
              <div className="inline-flex max-w-full items-center gap-2 rounded-full border border-white/10 bg-white/[0.05] py-2 pl-3.5 pr-2 backdrop-blur-sm min-[360px]:gap-4 min-[360px]:pl-5">
                <span className="whitespace-nowrap text-fs-2xs font-semibold uppercase tracking-[0.06em] text-ink-on-media/55 min-[360px]:tracking-[0.16em]">
                  {/* The second countdown runs to the event itself; "Opens in" read as registration opening. */}
                  {hasClose ? 'Closes in' : 'Starts in'}
                </span>
                <span className="flex items-center gap-1">
                  {[
                    { val: cd.d, label: 'd' },
                    { val: cd.h, label: 'h' },
                    { val: cd.m, label: 'm' },
                    { val: cd.s, label: 's' },
                  ].map(({ val, label }) => (
                    <span key={label} className="inline-flex items-baseline gap-0.5 rounded-full bg-white/[0.07] px-1.5 py-1 min-[360px]:px-2.5">
                      <span className={cn('text-fs-md text-ink-on-media', NUM)} suppressHydrationWarning>{pad2(val)}</span>
                      <span className="text-fs-2xs font-semibold text-ink-on-media/50">{label}</span>
                    </span>
                  ))}
                </span>
              </div>
            </HeroIn>
          )}
        </div>
      </div>

      {/* ── The stage screen — straddles the dark/light edge ────────────────── */}
      {hasBanner && (
      <div className={cn(EVENT_CONTAINER, 'relative z-[2] -mt-[clamp(4.5rem,8vw,7.5rem)]')}>
        <HeroIn variant="rise" delay={0.15} rise={24}
          className="mx-auto max-w-[34rem] rounded-[1.25rem] border border-border/60 bg-card p-1.5 shadow-[0_24px_48px_-32px_rgb(11_21_51_/_0.55)] sm:p-2"
        >
          <div className="relative aspect-[16/9] overflow-hidden rounded-[1rem] bg-hero-ink">
            {/* the poster, blurred, fills the screen; the whole poster sits on top */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img aria-hidden alt="" src={bannerUrl} className="absolute inset-0 size-full scale-110 object-cover opacity-60 blur-2xl" />
            <div aria-hidden className="absolute inset-0 bg-hero-ink/55" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={bannerUrl} alt={title} fetchPriority="high" className="relative size-full object-contain" />
          </div>
        </HeroIn>
      </div>
      )}

      {/* ── The info bar ────────────────────────────────────────────────────── */}
      <div className={cn(EVENT_CONTAINER, 'relative z-[2]', hasBanner ? 'mt-8 sm:mt-10' : '-mt-12')}>
        <HeroIn delay={0.3}
          // One column on a phone, two by two on a tablet, one row from xl: four columns at 768px
          // were too narrow and the calendar button covered the price. The 1px gaps are the rules.
          className={cn(
            'grid gap-px overflow-hidden rounded-[1.25rem] border border-border/70 bg-border shadow-[0_20px_50px_-36px_rgb(11_21_51_/_0.5)] sm:grid-cols-2',
            rail.length === 3
              ? 'xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,0.85fr)_minmax(0,1.45fr)]'
              : 'xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.45fr)]',
          )}
        >
          {rail.map(({ Icon, label, value, sub }) => (
            <div key={label} className="flex min-w-0 gap-3.5 bg-card p-5">
              <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full bg-action/[0.08] text-action">
                <Icon className="size-[18px]" strokeWidth={1.75} />
              </span>
              <div className="min-w-0">
                <p className={FIELD}>{label}</p>
                <p className="mt-1 break-words text-fs-sm font-semibold leading-snug text-hero-ink">{value}</p>
                {sub && <p className="mt-0.5 text-fs-xs text-muted-foreground">{sub}</p>}
              </div>
            </div>
          ))}
          <div className={cn('flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-4 bg-surface-3 p-5', rail.length === 2 && 'sm:max-xl:col-span-2')}>
            <div className="flex min-w-0 gap-3.5">
              <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full text-white" style={{ backgroundImage: 'var(--action-gradient)' }}>
                <Ticket className="size-[18px]" strokeWidth={1.75} />
              </span>
              <div className="min-w-0">
                <p className={cn(FIELD, 'whitespace-nowrap')}>{soldOut ? 'Passes' : isFree || unpriced ? 'Entry' : 'Passes from'}</p>
                <p className={cn('font-semibold text-hero-ink', unpriced ? 'mt-1 text-fs-sm leading-snug' : 'mt-0.5 whitespace-nowrap text-fs-xl tabular-nums tracking-[-0.02em]')}>{priceLabel}</p>
              </div>
            </div>
            {startDate && (
              // A phone gives the button its own full-width row; from sm it sits beside the price.
              <div className="max-sm:w-full sm:shrink-0 [&_button]:whitespace-nowrap max-sm:[&>div]:block max-sm:[&_button]:w-full max-sm:[&_button]:justify-center">
              <AddToCalendarButton
                floating
                className="h-11 rounded-[var(--radius-control)] sm:h-10"
                title={title}
                startDate={startDate}
                endDate={endDate || startDate}
                startTime={startTime}
                endTime={endTime ?? ''}
                location={locationText}
                description={description ?? ''}
                slug={slug}
              />
              </div>
            )}
          </div>
        </HeroIn>
      </div>
    </section>
  )
}
