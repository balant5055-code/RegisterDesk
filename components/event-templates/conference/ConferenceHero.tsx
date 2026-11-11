'use client'

// 2026-10-31 · the SUMMIT cover — a centred keynote stage, a widescreen stage screen for the
// banner, then the info bar (see the note above the render). Behaviour is unchanged: the same
// countdown target (sales close, else the start), the same #tickets anchor, the open/closed
// branches and the price label.

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { motion } from 'framer-motion'
import { ArrowRight, CalendarDays, ChevronRight, MapPin, MonitorPlay, Ticket } from 'lucide-react'
import { buildEventBreadcrumbs } from '@/lib/events/breadcrumbs'
import { cn } from '@/lib/utils/cn'
import type { PassPublic } from '@/components/event-templates/types'
import { passDisplayPrice } from '@/components/event-templates/shared/utils/format'
import { AddToCalendarButton } from '@/components/event-templates/shared/ui/AddToCalendarButton'
import { EVENT_CONTAINER } from '@/components/event-templates/shared/ui/framework'
import type {
  PhysicalVenueConfig, Speaker, AgendaSession, ConferenceTrack,
} from '@/components/wizard/eventDetailsConfig'
import { FIELD, NUM } from './editorial/primitives'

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
  isFreeEvent:      boolean
  passes:           PassPublic[]
  speakers:         Speaker[]
  agenda:           AgendaSession[]
  tracks:           ConferenceTrack[]
  totalAttendees:   number
  showAttendeeCount:boolean
}

// ─── Component ─────────────────────────────────────────────────────────────────

export function ConferenceHero({
  eventType, title, tagline, eventSubtype, bannerUrl,
  startDate, startTime, endDate, endTime, doorsOpenTime, description, slug,
  venueName, venueType, physical,
  registrationOpen, isFreeEvent, passes,
  speakers, agenda, tracks,
  totalAttendees, showAttendeeCount,
}: ConferenceHeroProps) {

  const activePasses  = passes.filter(p => p.status !== 'inactive')
  const minPrice      = activePasses.length > 0 ? Math.min(...activePasses.map(p => passDisplayPrice(p))) : 0
  const locationText  = venueType === 'online' ? 'Online event'
    : physical?.city ? `${venueName}, ${physical.city}` : venueName
  const formatLabel   = venueType === 'physical' ? 'In person'
    : venueType === 'online' ? 'Online' : 'Hybrid'

  const closeDate = activePasses.find(p => p.salesEndDate)?.salesEndDate
  const hasClose  = !!closeDate
  const cd        = useCountdown(closeDate ?? startDate, hasClose ? undefined : startTime)

  const multiDay  = !!endDate && endDate !== startDate
  const dateLabel = multiDay ? `${fmtDate(startDate, false)} – ${fmtDate(endDate)}` : fmtDate(startDate)
  const timeLabel = [startTime && fmtTime(startTime), endTime && fmtTime(endTime)].filter(Boolean).join(' – ')

  const isFree     = isFreeEvent || minPrice === 0
  const priceLabel = isFree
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

  const fadein = (delay = 0) => ({
    initial:    { opacity: 0, y: 16 },
    animate:    { opacity: 1, y: 0  },
    transition: { duration: 0.6, delay, ease: [0.25, 0, 0, 1] as const },
  })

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
                    <a href={c.href} className="font-medium text-ink-on-media/60 transition-colors hover:text-ink-on-media focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">{c.label}</a>
                  ) : (
                    <span aria-current="page" title={c.label} className="truncate font-semibold text-ink-on-media">{c.label}</span>
                  )}
                </li>
              )
            })}
          </ol>
        </nav>

        <div
          className={cn(EVENT_CONTAINER, 'relative pb-[calc(var(--stage-screen-h,9rem)+2rem)] pt-10 text-center sm:pt-12 lg:pt-14')}
          style={{ ['--stage-screen-h' as string]: 'clamp(4.5rem, 8vw, 7.5rem)' }}
        >
          <motion.div {...fadein(0)} className="flex flex-wrap items-center justify-center gap-2.5">
            <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.06] px-3.5 py-1.5 text-fs-2xs font-semibold uppercase tracking-[0.2em] text-ink-on-media/85">
              <span aria-hidden className="size-1.5 rounded-full" style={{ backgroundImage: 'var(--action-gradient)' }} />
              {eventSubtype ? `${eventSubtype} · Conference` : 'Conference'}
            </span>
            <span className="inline-flex items-center gap-2 rounded-full border border-white/10 px-3.5 py-1.5 text-fs-2xs font-semibold uppercase tracking-[0.2em] text-ink-on-media/70">
              <span aria-hidden className={cn('size-1.5 rounded-full', registrationOpen ? 'bg-success' : 'bg-white/40')} />
              {registrationOpen ? 'Registration open' : 'Registration closed'}
            </span>
          </motion.div>

          <motion.h1
            {...fadein(0.05)}
            className="mx-auto mt-6 max-w-[22ch] text-balance text-[clamp(2rem,3.7vw,3.5rem)] font-semibold leading-[1.05] tracking-[-0.035em] text-ink-on-media"
          >
            {title}
          </motion.h1>

          {tagline && (
            <motion.p {...fadein(0.1)} className="mx-auto mt-4 max-w-[56ch] text-fs-md leading-relaxed text-ink-on-media/70">
              {tagline}
            </motion.p>
          )}

          {stats.length > 0 && (
            <motion.p {...fadein(0.13)} className="mt-5 flex flex-wrap items-center justify-center gap-x-5 gap-y-1 text-fs-sm text-ink-on-media/60">
              {stats.map(({ val, label }, i) => (
                <span key={label} className="inline-flex items-center gap-5">
                  {i > 0 && <span aria-hidden className="size-1 rounded-full bg-white/25" />}
                  <span><span className="font-semibold tabular-nums text-ink-on-media">{val.toLocaleString('en-IN')}</span> {label.toLowerCase()}</span>
                </span>
              ))}
            </motion.p>
          )}

          <motion.div {...fadein(0.18)} className="mt-8 flex flex-wrap items-center justify-center gap-3">
            {registrationOpen && activePasses.length > 0 ? (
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
                Registration closed
              </span>
            )}
            <a href="#schedule" className="inline-flex h-12 items-center rounded-full border border-white/20 bg-white/[0.04] px-6 text-fs-sm font-semibold text-ink-on-media transition-colors hover:border-white/45 hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">
              View programme
            </a>
          </motion.div>

          {/* Countdown — one slim glass strip */}
          {registrationOpen && !cd.done && (
            <motion.div {...fadein(0.22)} className="mt-6 flex justify-center">
              <div className="inline-flex items-center gap-4 rounded-full border border-white/10 bg-white/[0.05] py-2 pl-5 pr-2 backdrop-blur-sm">
                <span className="text-fs-2xs font-semibold uppercase tracking-[0.16em] text-ink-on-media/55">
                  {hasClose ? 'Closes in' : 'Opens in'}
                </span>
                <span className="flex items-center gap-1">
                  {[
                    { val: cd.d, label: 'd' },
                    { val: cd.h, label: 'h' },
                    { val: cd.m, label: 'm' },
                    { val: cd.s, label: 's' },
                  ].map(({ val, label }) => (
                    <span key={label} className="inline-flex items-baseline gap-0.5 rounded-full bg-white/[0.07] px-2.5 py-1">
                      <span className={cn('text-fs-md text-ink-on-media', NUM)} suppressHydrationWarning>{pad2(val)}</span>
                      <span className="text-fs-2xs font-semibold text-ink-on-media/50">{label}</span>
                    </span>
                  ))}
                </span>
              </div>
            </motion.div>
          )}
        </div>
      </div>

      {/* ── The stage screen — straddles the dark/light edge ────────────────── */}
      <div className={cn(EVENT_CONTAINER, 'relative z-[2] -mt-[clamp(4.5rem,8vw,7.5rem)]')}>
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.8, delay: 0.15, ease: [0.25, 0, 0, 1] }}
          className="mx-auto max-w-[34rem] rounded-[1.25rem] border border-white/10 bg-white/[0.06] p-1.5 shadow-[0_50px_100px_-40px_rgb(11_21_51_/_0.75)] backdrop-blur-md sm:p-2"
        >
          <div className="relative aspect-[16/9] overflow-hidden rounded-[1rem] bg-hero-ink">
            {bannerUrl?.trim() ? (
              <>
                {/* the poster, blurred, fills the screen; the whole poster sits on top */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img aria-hidden alt="" src={bannerUrl} className="absolute inset-0 size-full scale-110 object-cover opacity-60 blur-2xl" />
                <div aria-hidden className="absolute inset-0 bg-hero-ink/55" />
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={bannerUrl} alt={title} className="relative size-full object-contain" />
              </>
            ) : (
              <div aria-hidden className="absolute inset-0 flex items-center justify-center" style={{ backgroundImage: 'var(--action-gradient)' }}>
                <span className="text-[5rem] font-semibold text-white/30">{title.charAt(0)}</span>
              </div>
            )}
          </div>
        </motion.div>
      </div>

      {/* ── The info bar ────────────────────────────────────────────────────── */}
      <div className={cn(EVENT_CONTAINER, 'relative mt-8 sm:mt-10')}>
        <motion.div
          {...fadein(0.3)}
          className="grid overflow-hidden rounded-[1.25rem] border border-border/70 bg-card shadow-[0_20px_50px_-36px_rgb(11_21_51_/_0.5)] md:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1.45fr)] md:divide-x md:divide-border/70 max-md:divide-y max-md:divide-border/70"
        >
          {rail.map(({ Icon, label, value, sub }) => (
            <div key={label} className="flex min-w-0 gap-3.5 p-5">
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
          <div className="flex min-w-0 items-center justify-between gap-4 bg-surface-3/50 p-5">
            <div className="flex min-w-0 gap-3.5">
              <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full text-white" style={{ backgroundImage: 'var(--action-gradient)' }}>
                <Ticket className="size-[18px]" strokeWidth={1.75} />
              </span>
              <div className="min-w-0">
                <p className={cn(FIELD, 'whitespace-nowrap')}>{isFree ? 'Entry' : 'Passes from'}</p>
                <p className="mt-0.5 text-fs-xl font-semibold tabular-nums tracking-[-0.02em] text-hero-ink">{priceLabel}</p>
              </div>
            </div>
            {startDate && (
              <div className="shrink-0 [&_button]:whitespace-nowrap">
              <AddToCalendarButton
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
        </motion.div>
      </div>
    </section>
  )
}
