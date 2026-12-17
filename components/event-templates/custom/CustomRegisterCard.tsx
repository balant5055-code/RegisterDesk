'use client'

// Custom Event template — the registration card. Sticky in the aside on desktop, the
// first thing after the hero on mobile. It is the page's ONE summary of when / where /
// how much, and its status reads the same admission resolver as the Admission section,
// so the two can never disagree.

import { useState } from 'react'
import Link from 'next/link'
import { ArrowRight, Share2, Check, CalendarDays, Clock, MapPin, Globe, CalendarClock, Users } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { marketingButton } from '@/lib/marketing/theme'
import { AddToCalendarButton } from '@/components/event-templates/shared/ui/AddToCalendarButton'
import { DownloadTicketLink } from '@/components/event-templates/shared/registration/DownloadTicketLink'
import { formatDateShort, formatTime, formatINR } from '@/components/event-templates/shared/utils/format'
import type { EventDetailProps } from '@/components/event-templates/types'
import { resolveAdmissionPrice, type AdmissionState } from './admissionModel'
import { LUXE_CARD, LUXE_LABEL, longDateParts, formatSalesMoment } from './luxe'

interface Row { Icon: LucideIcon; label: string; value: string; sub?: string }

/**
 * RD-CUSTOM-AUDIT-02 — the place to print for a physical or hybrid event. The shared `venueName`
 * label is the ONLINE platform for a hybrid event ("Zoom"), so a hybrid card read "Zoom · Kochi ·
 * In person & online" instead of the hall the organizer entered. Hybrid uses the physical name.
 */
function placeName(p: EventDetailProps): string {
  if (p.venueType === 'hybrid') return p.physical?.name?.trim() || ''
  return p.venueName?.trim() ?? ''
}

function buildRows(p: EventDetailProps): Row[] {
  const rows: Row[] = []
  const start = longDateParts(p.startDate)
  if (start) {
    rows.push(p.endDate && p.endDate !== p.startDate
      ? { Icon: CalendarDays, label: 'Dates', value: `${formatDateShort(p.startDate)} – ${formatDateShort(p.endDate)}` }
      : { Icon: CalendarDays, label: 'Date', value: start.date, sub: start.weekday })
  }
  if (p.startTime) {
    rows.push({
      Icon:  Clock,
      label: 'Time',
      value: `${formatTime(p.startTime)}${p.endTime ? ` – ${formatTime(p.endTime)}` : ''}`,
      sub:   p.doorsOpenTime ? `Doors open ${formatTime(p.doorsOpenTime)}` : undefined,
    })
  }
  const city  = p.physical?.city?.trim() ?? ''
  const venue = placeName(p)
  if (p.venueType === 'online') {
    rows.push({ Icon: Globe, label: 'Venue', value: 'Online event' })
  } else if (venue || city) {
    // Never print the city twice ("Samalapuram, Tiruppur, Tiruppur" on the old page).
    const sub = city && !venue.toLowerCase().includes(city.toLowerCase()) ? city : undefined
    rows.push({
      Icon:  MapPin,
      label: 'Venue',
      value: venue || city,
      sub:   p.venueType === 'hybrid' ? [sub, 'In person & online'].filter(Boolean).join(' · ') : sub,
    })
  }
  // RD-CUSTOM-AUDIT-02 — the organizer's "Registration Closes" date (Passes & Pricing). Only while
  // registration is open: once closed, the status line already says so.
  if (p.registrationOpen && p.registrationClosesOn) {
    const closes = formatSalesMoment(p.registrationClosesOn)
    if (closes) rows.push({ Icon: CalendarClock, label: 'Deadline', value: `Registration closes ${closes}` })
  }
  // RD-CUSTOM-AUDIT-02 — "Show attendee count" (Details → Public page). Off by default.
  const registered = Object.values(p.availability ?? {})[0]?.eventTotalCount ?? 0
  if (p.showAttendeeCount && registered > 0) {
    rows.push({ Icon: Users, label: 'Attendance', value: `${registered.toLocaleString('en-IN')} registered` })
  }
  return rows
}

export function CustomRegisterCard({ props, admission }: { props: EventDetailProps; admission: AdmissionState }) {
  const { title, slug, description, startDate, endDate, startTime, endTime, venueName, physical, isFreeEvent, passes } = props
  const [copied, setCopied] = useState(false)
  const rows   = buildRows(props)
  const isOpen = admission.kind === 'open'
  const { free, from } = resolveAdmissionPrice(admission, passes, props.availability, isFreeEvent)

  const price = from === null ? null : free ? 'Free' : `From ${formatINR(from)}`

  const status =
    admission.kind === 'open'    ? 'Registration open'
    : admission.kind === 'opens' ? (formatSalesMoment(admission.opensOn) ? `Opens ${formatSalesMoment(admission.opensOn)}` : 'Opens soon')
    : admission.kind === 'soldout' ? 'Sold out'
    : admission.kind === 'soon'    ? 'Opening soon'
    : admission.kind === 'link_only'   ? 'Registration by direct link'
    : admission.kind === 'invite_only' ? 'By invitation'
    : 'Registration closed'

  const remaining = isOpen && admission.purchasable.length === 1
    ? props.availability[admission.purchasable[0].id]?.remaining
    : null
  const showRemaining = isOpen && admission.purchasable.length === 1
    && admission.purchasable[0].showRemainingSeats && remaining != null

  const handleShare = () => {
    if (typeof window === 'undefined') return
    const url = window.location.href
    if (navigator.share) { navigator.share({ title, url }).catch(() => null); return }
    navigator.clipboard?.writeText(url).then(() => {
      setCopied(true); window.setTimeout(() => setCopied(false), 2000)
    }).catch(() => null)
  }

  // 2026-10-31 (owner: "improve the design — nice and luxury"). The card is an ADMISSION TICKET:
  //   · the head — a soft tinted band with a faint glow: the status as a pill, the price set large
  //     in the display serif, the places left, the one call to action;
  //   · a PERFORATION with punched notches (desktop, where the head shows);
  //   · the details — each one an icon in a bronze-edged medallion, a small-caps label, the value;
  //   · the actions as two quiet pills, and the ticket-recovery line in a tinted foot.
  return (
    <div className={cn(LUXE_CARD, 'relative overflow-hidden shadow-[0_2px_4px_rgb(15_23_42_/_0.04),0_30px_60px_-36px_rgb(11_21_51_/_0.45)]')}>
      <span
        aria-hidden
        className={cn('absolute inset-x-0 top-0 z-10 h-1', !isOpen && 'bg-hero-accent-rule/70')}
        style={isOpen ? { backgroundImage: 'var(--action-gradient)' } : undefined}
      />

      {/* ── The head. Desktop only: below lg the Admission section follows this card directly,
          so repeating the price and button here would stack them twice. */}
      <div className="relative hidden overflow-hidden bg-gradient-to-b from-surface-3/70 via-surface-3/25 to-card px-6 pb-6 pt-7 lg:block">
        <div aria-hidden className="pointer-events-none absolute -right-16 -top-20 size-48 rounded-full bg-[rgb(var(--action-rgb)_/_0.08)] blur-2xl" />
        <div className="relative flex flex-wrap items-center justify-between gap-2">
          <p className={LUXE_LABEL}>Admission</p>
          <p className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-pill border border-border/70 bg-card/80 px-2.5 py-1 text-fs-2xs font-semibold uppercase tracking-[0.12em] text-hero-ink-soft shadow-sm">
            <span aria-hidden className="relative flex size-1.5">
              {isOpen && <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-60 motion-reduce:hidden" />}
              <span className={cn('relative inline-flex size-1.5 rounded-full', isOpen ? 'bg-success' : 'bg-hero-accent-rule')} />
            </span>
            {status}
          </p>
        </div>

        {price && (
          <p className="relative mt-5 font-display text-[2.75rem] font-light tabular-nums tracking-[-0.02em] text-hero-ink leading-none">{price}</p>
        )}
        {showRemaining && (
          <p className="relative mt-3 inline-flex items-center gap-1.5 rounded-pill bg-hero-accent-rule/10 px-2.5 py-1 text-fs-xs font-medium text-hero-ink">
            <Users className="size-3.5 text-hero-accent-rule" aria-hidden />
            {remaining!.toLocaleString('en-IN')} places left
          </p>
        )}

        <Link
          href={isOpen && admission.directHref ? admission.directHref : '#tickets'}
          className={cn(
            isOpen
              ? marketingButton({ emphasis: 'gradient', variant: 'primary', size: 'lg' })
              : marketingButton({ variant: 'outline', size: 'lg' }),
            'group relative mt-6 w-full gap-2 overflow-hidden',
            !isOpen && 'bg-card',
          )}
        >
          {/* A slow sheen across the button on hover. */}
          {isOpen && (
            <span aria-hidden className="pointer-events-none absolute inset-y-0 -left-1/2 w-1/3 -skew-x-12 bg-white/25 opacity-0 transition-[left,opacity] duration-700 ease-out group-hover:left-[120%] group-hover:opacity-100 motion-reduce:hidden" />
          )}
          {isOpen ? (free ? 'Register now' : 'Get tickets') : 'View admission'}
          <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
        </Link>
      </div>

      {/* ── The perforation: punched notches (the page tint, layered as the body draws it) and a
          dashed tear line. Desktop only, with the head. */}
      <div aria-hidden className="relative hidden h-0 lg:block">
        <span className="absolute -left-3 top-0 size-6 -translate-y-1/2 overflow-hidden rounded-full border border-border/60 bg-background"><span className="block size-full bg-surface-3/35" /></span>
        <span className="absolute -right-3 top-0 size-6 -translate-y-1/2 overflow-hidden rounded-full border border-border/60 bg-background"><span className="block size-full bg-surface-3/35" /></span>
        <span className="absolute inset-x-5 top-0 border-t-2 border-dashed border-border" />
      </div>

      {/* ── The details */}
      {rows.length > 0 && (
        <ul className="space-y-4 px-5 pb-5 pt-6 lg:px-6">
          {rows.map((r, i) => (
            <li key={i} className="flex items-start gap-3.5">
              <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full border border-hero-accent-rule/30 bg-gradient-to-b from-card to-surface-3/60 shadow-[0_4px_10px_-6px_rgb(11_21_51_/_0.35)]">
                <r.Icon className="size-4 text-hero-accent-rule" />
              </span>
              <div className="min-w-0 pt-px">
                <p className="text-[0.625rem] font-semibold uppercase tracking-[0.18em] text-hero-eyebrow">{r.label}</p>
                <p className="mt-0.5 text-fs-sm font-medium text-hero-ink leading-snug">{r.value}</p>
                {r.sub && <p className="mt-0.5 text-fs-xs text-hero-ink-soft">{r.sub}</p>}
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* ── Actions: two quiet pills */}
      <div className={cn('grid grid-cols-2 gap-2.5 px-5 pb-5 lg:px-6', rows.length === 0 && 'pt-5')}>
        <button
          type="button"
          onClick={handleShare}
          className="inline-flex h-10 items-center justify-center gap-1.5 rounded-pill border border-border/70 bg-card text-fs-sm font-medium text-hero-ink-soft shadow-sm transition-colors hover:border-hero-accent-rule/50 hover:text-hero-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
        >
          {copied ? <Check className="size-4 text-success" aria-hidden /> : <Share2 className="size-4" aria-hidden />}
          {copied ? 'Link copied' : 'Share'}
        </button>
        {startDate ? (
          // Floating: this card clips its own edge, which cut the last option off.
          <AddToCalendarButton
            floating
            title={title}
            startDate={startDate}
            endDate={endDate || startDate}
            startTime={startTime}
            endTime={endTime}
            location={[placeName(props) || (props.venueType === 'online' ? venueName : ''), physical?.city].filter((v, i, a) => v && a.indexOf(v) === i).join(', ')}
            description={description}
            slug={slug}
            label="Calendar"
            className="h-10 w-full justify-center rounded-pill border border-border/70 bg-card text-fs-sm font-medium text-hero-ink-soft shadow-sm hover:border-hero-accent-rule/50 hover:bg-card hover:text-hero-ink"
          />
        ) : <span />}
      </div>

      {/* The way back for attendees who already registered (lost email, new phone). */}
      {passes.length > 0 && (
        <div className="border-t border-border/60 bg-surface-3/40 px-5 py-3.5 text-center">
          <DownloadTicketLink slug={slug} className="text-fs-xs" />
        </div>
      )}
    </div>
  )
}
