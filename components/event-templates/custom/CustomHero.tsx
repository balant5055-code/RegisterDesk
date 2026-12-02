// Custom Event template — the invitation hero.
//
// Custom events are usually promoted with a designed POSTER dense with its own type, so the
// poster is shown whole beside the title — never darkened behind it — and both sit INSIDE the
// page container, on the same edges as every section below.
//
// 2026-10-31 redesign (owner: "make the hero more attractive — think and redesign"):
//   · ATMOSPHERE FROM THE POSTER — the event's own artwork, blurred far past recognition and
//     washed with the page colour, tints the hero; every event's hero takes its poster's palette.
//   · THE INVITATION LINE — date, time and place as glass chips under the title (the card below
//     stays the full summary); a status chip says whether registration is open.
//   · ONE CALL TO ACTION, read from the same admission resolver as the card and the passes.
//   · A DATE SEAL pressed onto the poster's corner, like a wax seal on an invitation.

import Link from 'next/link'
import { ArrowRight, CalendarDays, Clock, MapPin, Globe } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { marketingButton } from '@/lib/marketing/theme'
import { Breadcrumbs } from '@/components/ui/Breadcrumbs'
import { buildEventBreadcrumbs } from '@/lib/events/breadcrumbs'
import { EVENT_CONTAINER } from '@/components/event-templates/shared/ui/framework'
import { parseCalendarDate, formatDateShort, formatTime } from '@/components/event-templates/shared/utils/format'
import type { EventDetailProps } from '@/components/event-templates/types'
import { resolveAdmissionPrice, type AdmissionState } from './admissionModel'
import { LuxeEyebrow } from './luxe'
import { CustomPoster } from './CustomPoster'

function inviteChips(p: EventDetailProps): { Icon: LucideIcon; text: string }[] {
  const chips: { Icon: LucideIcon; text: string }[] = []
  const start = parseCalendarDate(p.startDate)
  if (start) {
    const day = start.toLocaleDateString('en-IN', { weekday: 'short' })
    chips.push({
      Icon: CalendarDays,
      text: p.endDate && p.endDate !== p.startDate
        ? `${formatDateShort(p.startDate)} – ${formatDateShort(p.endDate)}`
        : `${day}, ${formatDateShort(p.startDate)}`,
    })
  }
  if (p.startTime) chips.push({ Icon: Clock, text: `${formatTime(p.startTime)}${p.endTime ? ` – ${formatTime(p.endTime)}` : ''}` })
  if (p.venueType === 'online') {
    chips.push({ Icon: Globe, text: 'Online event' })
  } else {
    // Hybrid: the shared venueName is the ONLINE platform, so print the hall (RD-CUSTOM-AUDIT-02).
    const venue = (p.venueType === 'hybrid' ? p.physical?.name : p.venueName)?.trim() || ''
    const city  = p.physical?.city?.trim() || ''
    const place = venue && city && !venue.toLowerCase().includes(city.toLowerCase()) ? `${venue}, ${city}` : venue || city
    if (place) chips.push({ Icon: MapPin, text: place })
  }
  return chips
}

export function CustomHero({ props, kicker, admission }: {
  props: EventDetailProps; kicker: string | null; admission: AdmissionState
}) {
  const { title, tagline, shortDesc, bannerUrl, logoUrl, passes, availability, isFreeEvent } = props
  const lede = shortDesc?.trim() || ''
  const presentedBy = props.showOrg && props.organizer?.name?.trim() ? props.organizer.name.trim() : null
  const chips = inviteChips(props)

  const isOpen = admission.kind === 'open'
  const { free } = resolveAdmissionPrice(admission, passes, availability, isFreeEvent)
  const status =
    admission.kind === 'open'      ? 'Registration open'
    : admission.kind === 'opens'   ? 'Opening soon'
    : admission.kind === 'soldout' ? 'Sold out'
    : admission.kind === 'soon'    ? 'Opening soon'
    : admission.kind === 'link_only'   ? 'Registration by direct link'
    : admission.kind === 'invite_only' ? 'By invitation'
    : 'Registration closed'

  const seal = parseCalendarDate(props.startDate)

  return (
    <section aria-label="Event overview" className="relative isolate overflow-hidden border-b border-border/60 bg-background">
      {/* ── Atmosphere ─────────────────────────────────────────────── */}
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
        {bannerUrl ? (
          // The poster's own colours, blurred to a wash — no detail survives.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={bannerUrl} alt="" className="absolute inset-0 size-full scale-125 object-cover opacity-45 blur-3xl saturate-[1.35]" />
        ) : (
          <div className="absolute -right-32 -top-40 size-[34rem] rounded-full bg-[rgb(var(--action-rgb)_/_0.08)] blur-3xl" />
        )}
        <div className="absolute inset-0 bg-gradient-to-r from-background via-background/85 to-background/40" />
        <div className="absolute inset-x-0 bottom-0 h-24 bg-gradient-to-b from-transparent to-background/80" />
        <div className="absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-hero-accent-rule/50 to-transparent" />
      </div>

      <div className={cn(EVENT_CONTAINER, 'pb-10 pt-5 sm:pb-12 lg:pb-14')}>
        <Breadcrumbs items={buildEventBreadcrumbs(null, title)} />

        <div className="mt-5 grid items-center gap-7 sm:mt-8 sm:gap-9 md:grid-cols-12 lg:gap-14">
          {/* ── The invitation ───────────────────────────────────────── */}
          {/* Phones (one column, under the poster): the invitation is CENTRED, like a printed card. */}
          <div className="min-w-0 max-md:text-center md:col-span-7">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-3 max-md:justify-center">
              {/* RD-CUSTOM-PUBLIC-01 — the event logo (Branding & Media). With a logo, the logo and
                  the kicker share ONE row (owner, 2026-10-31): logo left, a bronze divider, the
                  kicker right — on phones too, the pair centred. */}
              {logoUrl?.trim() ? (
                <div className="flex min-w-0 max-w-full items-center gap-3 max-md:w-full max-md:justify-center">
                  {/* eslint-disable-next-line @next/next/no-img-element -- organizer artwork of arbitrary aspect */}
                  <img
                    src={logoUrl}
                    alt={`${title} logo`}
                    className="block size-11 shrink-0 rounded-control border border-border/60 bg-card object-contain p-1 shadow-sm"
                  />
                  {kicker && (
                    <>
                      <span aria-hidden className="h-7 w-px shrink-0 bg-hero-accent-rule/50" />
                      {/* A long subtype WRAPS (owner: "should break, don't hide") — never cut off. */}
                      <p className="min-w-0 text-balance break-words text-center text-fs-2xs max-md:max-w-[14rem] md:text-left leading-relaxed font-semibold uppercase tracking-[0.2em] text-hero-eyebrow">{kicker}</p>
                    </>
                  )}
                </div>
              ) : kicker && (
                <LuxeEyebrow className="min-w-0 max-w-full max-md:w-full max-md:justify-center">
                  <span className="min-w-0 text-balance break-words">{kicker}</span>
                </LuxeEyebrow>
              )}
              {/* Phones: the status sits on its own centred line under the logo row. */}
              <span className="inline-flex items-center gap-1.5 rounded-pill border border-border/70 bg-card/80 px-2.5 py-1 text-fs-2xs font-semibold uppercase tracking-[0.14em] text-hero-ink-soft shadow-sm backdrop-blur-sm">
                <span aria-hidden className="relative flex size-1.5">
                  {isOpen && <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-60 motion-reduce:hidden" />}
                  <span className={cn('relative inline-flex size-1.5 rounded-full', isOpen ? 'bg-success' : 'bg-hero-accent-rule')} />
                </span>
                {status}
              </span>
            </div>

            {/* 24px on a phone, 30px → 44px from sm up (owner: "reduce the main title size").
                Phones: never more than TWO lines (owner) — longer titles end in an ellipsis; the
                full text stays in the DOM (and in the page <title>) for search and screen readers. */}
            <h1 className="mt-4 text-balance font-display text-[1.5rem] font-light tracking-[-0.02em] text-hero-ink leading-[1.15] max-md:line-clamp-2 sm:mt-5 sm:text-[clamp(1.875rem,3.3vw,2.75rem)] sm:leading-[1.1]">
              {title}
            </h1>

            {/* rule · diamond · rule, in bronze */}
            <div aria-hidden className="mt-4 flex items-center gap-2 max-md:justify-center">
              <span className="h-px w-10 bg-gradient-to-r from-transparent to-hero-accent-rule" />
              <span className="size-1.5 rotate-45 bg-hero-accent-rule" />
              <span className="h-px w-10 bg-gradient-to-l from-transparent to-hero-accent-rule" />
            </div>

            {tagline?.trim() && (
              <p className="mt-4 max-w-xl font-display text-fs-md italic max-md:mx-auto font-light text-hero-ink-soft leading-snug sm:text-fs-lg">
                {tagline}
              </p>
            )}
            {lede && lede !== tagline?.trim() && (
              <p className="mt-3 max-w-xl text-fs-base text-hero-ink-soft leading-relaxed max-md:mx-auto max-md:text-fs-sm">{lede}</p>
            )}

            {chips.length > 0 && (
              <ul aria-label="When and where" className="mt-6 flex flex-wrap gap-2 max-md:justify-center">
                {chips.map(c => (
                  <li key={c.text} className="inline-flex max-w-full items-center gap-2 rounded-pill border border-border/70 bg-card/75 py-1.5 pl-2 pr-3.5 text-fs-sm font-medium text-hero-ink shadow-[0_8px_20px_-16px_rgb(11_21_51_/_0.5)] backdrop-blur-md">
                    <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full bg-hero-accent-rule/12">
                      <c.Icon className="size-3.5 text-hero-accent-rule" />
                    </span>
                    <span className="truncate">{c.text}</span>
                  </li>
                ))}
              </ul>
            )}

            <div className="mt-7 flex flex-wrap items-center gap-x-6 gap-y-4 max-md:flex-col max-md:justify-center">
              <Link
                href={isOpen && admission.directHref ? admission.directHref : '#tickets'}
                className={cn(
                  isOpen
                    ? marketingButton({ emphasis: 'gradient', variant: 'primary', size: 'lg' })
                    : marketingButton({ variant: 'outline', size: 'lg' }),
                  'group gap-2 bg-card/70 backdrop-blur-sm max-sm:w-full',
                )}
              >
                {isOpen ? (free ? 'Register now' : 'Get tickets') : 'View admission'}
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </Link>
              {presentedBy && (
                <p className="flex min-w-0 flex-col leading-tight max-md:items-center">
                  <span className="text-fs-2xs font-semibold uppercase tracking-[0.18em] text-hero-accent-rule">Presented by</span>
                  <span className="mt-1 truncate text-fs-sm font-semibold text-hero-ink">{presentedBy}</span>
                </p>
              )}
            </div>
          </div>

          {/* ── The poster, framed and enlargeable ───────────────────── */}
          {/* pb/pr leave room for the offset sheet behind the frame; pt/pl for the seal. Phones:
              the poster leads, so the first screen opens on the artwork. */}
          <figure className="relative order-first min-w-0 pb-2.5 pl-3 pr-2.5 pt-3 md:order-none md:col-span-5">
            {bannerUrl ? (
              <CustomPoster src={bannerUrl} title={title} dims={props.bannerDims} />
            ) : (
              // No artwork: a typographic plate rather than an empty frame.
              <div className="rounded-surface border border-hero-accent-rule/25 bg-gradient-to-b from-surface-3/80 to-surface-3/30 p-2 shadow-[0_30px_60px_-42px_rgb(11_21_51_/_0.55)] sm:p-2.5">
                <div className="flex aspect-[16/10] w-full flex-col items-center justify-center rounded-control border border-border/60 bg-card px-8 text-center">
                  <span aria-hidden className="font-display text-fs-5xl font-light text-hero-accent-rule leading-none">
                    {title.trim().charAt(0).toUpperCase()}
                  </span>
                  <span aria-hidden className="mt-4 h-px w-8 bg-hero-accent-rule" />
                  <span className="mt-4 font-display text-fs-md text-hero-ink">{title}</span>
                </div>
              </div>
            )}

            {/* The date seal, pressed onto the corner. Decorative — the chips carry the date. */}
            {seal && (
              <div aria-hidden className="pointer-events-none absolute left-0 top-0 z-10 flex size-[4.5rem] flex-col items-center justify-center rounded-full border border-hero-accent-rule/50 bg-card text-center shadow-[0_14px_30px_-14px_rgb(11_21_51_/_0.55)] ring-4 ring-card/60 sm:size-20">
                <span className="absolute inset-1 rounded-full border border-dashed border-hero-accent-rule/40" />
                <span className="font-display text-fs-2xl font-light leading-none text-hero-ink sm:text-[1.75rem]">{seal.getDate()}</span>
                <span className="mt-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.2em] text-hero-accent-rule">
                  {seal.toLocaleDateString('en-IN', { month: 'short' })}
                </span>
              </div>
            )}
          </figure>
        </div>
      </div>
    </section>
  )
}
