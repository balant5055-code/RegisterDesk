'use client'

// 2026-10-31 luxury pass: the passes are the page's ONE tinted band. Each pass is a hairline
// card — index and availability, name, description, the price as the largest numeral on
// the card, seats/close date, then the benefits — the first five, with the rest behind a
// "+N more included" toggle (four passes listing 12–18 benefits each made this band
// 2,000px tall). The featured pass carries an action outline and a gradient CTA; the rest
// are outlined. Data, ordering, the featured-pass rule, availability, milestone notices
// and register links are unchanged.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { motion } from 'framer-motion'
import { buildRegisterHref } from '@/lib/events/registerHref'
import { DownloadTicketLink } from '@/components/event-templates/shared/registration/DownloadTicketLink'
import { Check, Clock, Users, Lock, ArrowRight, ShieldCheck, Plus, Minus } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import type { PassAvailability } from '@/lib/registrations/types'
import type { PassPublic } from '@/components/event-templates/types'
import { hiddenPassNotice, type HiddenPasses } from '@/components/event-templates/shared/registration/hiddenPassNotice'
import { AvailabilityBadge } from '@/components/event-templates/shared/registration/AvailabilityBadge'
import { passDisplayPrice } from '@/components/event-templates/shared/utils/format'
import { organizerFeaturedPassId } from '@/components/event-templates/shared/utils/featuredPass'
import { MilestoneNotice } from '@/components/event-templates/shared/registration/MilestoneNotice'
import { formatBenefits } from '@/components/event-templates/shared/registration/benefitLabels'
import type { ResolvedMilestoneAlert } from '@/lib/events/milestoneAlerts'
import { FEES_ADDED_AT_CHECKOUT_NOTE, TAX_INCLUSIVE_NOTE } from '@/lib/pricing/copy'
import { ConfSection, SectionHead, Aside, FIELD, HEAD_GAP, NUM, idx, type Tone } from './editorial/primitives'

// ─── Helpers ───────────────────────────────────────────────────────────────────

function fmtINR(n: number) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency', currency: 'INR', maximumFractionDigits: 0,
  }).format(n)
}

function fmtDateShort(d: string) {
  if (!d) return ''
  const [y, mo, day] = d.split('-').map(Number)
  return new Date(y!, mo! - 1, day!).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
}

/** How many benefits a card shows before "+N more". */
const BENEFITS_SHOWN = 5

// ─── Props ─────────────────────────────────────────────────────────────────────

interface ConferenceTicketsProps {
  passes:           PassPublic[]
  isFreeEvent:      boolean
  /** Platform fees are added at checkout (attendee-pays) — see EventDetailProps. */
  attendeePaysFees?: boolean
  slug:             string
  availability:     Record<string, PassAvailability>
  /** EVENT-TOTAL milestone, resolved server-side. Absent ⇒ nothing renders. */
  eventMilestoneAlert?: ResolvedMilestoneAlert | null
  registrationOpen: boolean
  /** Registration is open but every public pass is sold out. */
  soldOut?:         boolean
  closedMessage:    string
  /** RD-PRIVREG-01 — see EventDetailProps.hiddenPasses. Absent ⇒ none. */
  hiddenPasses?:    HiddenPasses
  index?:           number
  tone?:            Tone
}

// ─── Component ─────────────────────────────────────────────────────────────────

export function ConferenceTickets({
  passes, isFreeEvent, attendeePaysFees = false, slug, availability, eventMilestoneAlert, registrationOpen, soldOut: allSoldOut = false, closedMessage, hiddenPasses, index, tone = 'paper',
}: ConferenceTicketsProps) {
  const visible = passes.filter(p => {
    if (p.status === 'inactive') return false
    if (p.hideWhenSoldOut && availability[p.id]?.status === 'sold_out') return false
    return true
  })

  const notice = hiddenPassNotice(passes, hiddenPasses)

  // 03B.3: honour the organizer's explicit featured pass; else the prior positional default.
  const flaggedId   = organizerFeaturedPassId(visible)
  const featuredIdx = visible.length <= 1 ? 0
    : visible.length === 2 ? 1
    : Math.floor(visible.length / 2)

  const priceNote = attendeePaysFees ? FEES_ADDED_AT_CHECKOUT_NOTE : TAX_INCLUSIVE_NOTE

  // Phone rail: which badge is centred (for the dots), and open on the most popular pass.
  const railRef = useRef<HTMLUListElement>(null)
  const [railAt, setRailAt] = useState(0)
  const featuredAt = Math.max(0, visible.findIndex((p, i) =>
    (flaggedId ? p.id === flaggedId : i === featuredIdx) && availability[p.id]?.status !== 'sold_out'))
  const cards = () => Array.from(railRef.current?.querySelectorAll<HTMLElement>('[data-pass-card]') ?? [])
  const onRailScroll = () => {
    const el = railRef.current
    if (!el || el.scrollWidth <= el.clientWidth) return
    const mid = el.scrollLeft + el.clientWidth / 2
    let best = 0, bestD = Infinity
    cards().forEach((c, i) => { const d = Math.abs(c.offsetLeft + c.offsetWidth / 2 - mid); if (d < bestD) { bestD = d; best = i } })
    setRailAt(best)
  }
  useEffect(() => {
    const el = railRef.current
    const card = cards()[featuredAt]
    if (!el || !card || el.scrollWidth <= el.clientWidth) return
    el.scrollLeft = card.offsetLeft - (el.clientWidth - card.offsetWidth) / 2
    const t = setTimeout(onRailScroll, 0)
    return () => clearTimeout(t)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [featuredAt])

  return (
    <ConfSection id="tickets" tone={tone}>
      <SectionHead
        index={index}
        kicker="Passes"
        title={allSoldOut ? 'Passes are sold out' : isFreeEvent ? 'Reserve your place' : 'Choose your pass'}
        lead={allSoldOut ? 'Every pass for this conference has been taken.' : !isFreeEvent && visible.length > 0 ? `${priceNote} · Limited seats available` : undefined}
        aside={visible.length > 1 ? <Aside>{visible.length} passes</Aside> : undefined}
      />

      {!registrationOpen ? (
        <div className={cn(HEAD_GAP, 'flex flex-col items-center gap-3 rounded-panel border border-border/70 bg-card px-6 py-10 text-center sm:py-14')}>
          <Lock className="size-6 text-hero-accent-rule" strokeWidth={1.5} aria-hidden />
          <p className="text-fs-xl font-semibold tracking-[-0.02em] text-hero-ink">Registrations closed</p>
          <p className="max-w-sm text-fs-sm text-muted-foreground">
            {closedMessage || 'Registration for this event is no longer available.'}
          </p>
        </div>
      ) : visible.length === 0 ? (
        <div className={cn(HEAD_GAP, 'flex flex-col items-center gap-2 rounded-panel border border-border/70 bg-card px-6 py-10 text-center sm:py-14')}>
          <p className="text-balance text-fs-xl font-semibold tracking-[-0.02em] text-hero-ink">{allSoldOut ? 'Sold out' : notice?.title ?? 'Passes coming soon'}</p>
          <p className="max-w-[60ch] text-balance text-fs-sm leading-relaxed text-muted-foreground">{allSoldOut ? 'There are no passes left for this event.' : notice?.body ?? 'Check back shortly — passes will be available soon.'}</p>
          {allSoldOut && <DownloadTicketLink slug={slug} className="min-h-10" />}
        </div>
      ) : (
        <>
          {/* EVENT-TOTAL milestone — one notice for the whole event, above the pass list. */}
          <MilestoneNotice alert={eventMilestoneAlert} className="mb-0 mt-8" />

          {/* Phones: one badge at a time in a swipeable rail (the next one peeks in), opening on the
              most popular pass, with position dots. From sm: a grid that hangs every badge at once. */}
          <ul
            ref={railRef}
            onScroll={onRailScroll}
            className={cn(
              '-mx-4 mt-6 flex snap-x snap-mandatory items-stretch gap-4 overflow-x-auto px-4 pb-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
              'sm:mx-0 sm:mt-8 sm:grid sm:snap-none sm:gap-6 sm:overflow-visible sm:px-0 sm:pb-0',
              visible.length === 1 ? 'sm:mx-auto sm:max-w-md sm:grid-cols-1'
                : visible.length === 2 ? 'sm:grid-cols-2 lg:mx-auto lg:max-w-4xl'
                : visible.length === 4 ? 'sm:grid-cols-2 xl:grid-cols-4'
                : 'sm:grid-cols-2 lg:grid-cols-3',
              // Two columns and an odd count: the last badge hangs in the middle, not beside a hole.
              visible.length > 1 && visible.length % 2 === 1
                && 'sm:max-lg:[&>li:last-child]:col-span-2 sm:max-lg:[&>li:last-child]:mx-auto sm:max-lg:[&>li:last-child]:w-[calc(50%-0.75rem)]',
            )}
          >
            {visible.map((pass, i) => {
              const avail    = availability[pass.id]
              const soldOut  = avail?.status === 'sold_out'
              const featured = (flaggedId ? pass.id === flaggedId : i === featuredIdx) && !soldOut
              return (
                <PassCard
                  key={pass.id}
                  pass={pass}
                  position={i}
                  avail={avail}
                  soldOut={soldOut}
                  featured={featured && visible.length > 1}
                  isFree={isFreeEvent || pass.price === 0}
                  slug={slug}
                />
              )
            })}
          </ul>

          {visible.length > 1 && (
            <div className="mt-3 flex items-center justify-center gap-1.5 sm:hidden" aria-hidden>
              {visible.map((p, i) => (
                <span key={p.id} className={cn('h-1.5 rounded-full transition-all duration-300', i === railAt ? 'w-6 bg-action' : 'w-1.5 bg-border-strong')} />
              ))}
            </div>
          )}

          {!allSoldOut && (
          <p className="mt-8 flex items-center justify-center gap-2 text-center text-fs-xs text-muted-foreground">
            <ShieldCheck className="size-4 shrink-0 text-action/60" aria-hidden />
            Secure checkout · Instant confirmation · Group discounts available for 10+ attendees
          </p>
          )}

          {/* 2026-10-06: the way back to an existing ticket — this bespoke section never
              carried the shared TicketSection's link. Same placement as there. */}
          <div className="mt-4 flex justify-center">
            <DownloadTicketLink slug={slug} className="min-h-10" />
          </div>
        </>
      )}
    </ConfSection>
  )
}

// ─── One pass ──────────────────────────────────────────────────────────────────

function PassCard({
  pass, position, avail, soldOut, featured, isFree, slug,
}: {
  pass:     PassPublic
  position: number
  avail:    PassAvailability | undefined
  soldOut:  boolean
  featured: boolean
  isFree:   boolean
  slug:     string
}) {
  const [open, setOpen] = useState(false)
  const benefits = formatBenefits(pass.benefits)
  const shown    = open ? benefits : benefits.slice(0, BENEFITS_SHOWN)
  const hidden   = benefits.length - BENEFITS_SHOWN
  const strap    = featured ? { backgroundImage: 'var(--action-gradient)' } : undefined

  // 2026-10-31 · v2 (owner: "passes first, nice and creative"). Each pass is a DELEGATE BADGE
  // hanging from its own lanyard: two straps meeting at a clip, the badge swinging a touch on
  // hover; a coloured header (pass number · name); the price and benefits; and the call to action
  // on a TEAR-OFF STUB below a perforation with punched notches — a conference badge and a ticket.
  return (
    <motion.li
      data-pass-card
      initial={{ opacity: 0, y: 18 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.05 }}
      transition={{ duration: 0.5, delay: position * 0.07, ease: [0.25, 0, 0, 1] }}
      className="group/pass flex w-[84%] min-w-0 shrink-0 snap-center flex-col items-center sm:w-auto"
    >
      {/* The lanyard: two straps that meet at a clip */}
      <div aria-hidden className="relative h-11 w-24">
        <span className={cn('absolute left-2 top-0 h-12 w-2.5 origin-top -rotate-[24deg] rounded-full', !featured && 'bg-hero-ink/85')} style={strap} />
        <span className={cn('absolute right-2 top-0 h-12 w-2.5 origin-top rotate-[24deg] rounded-full', !featured && 'bg-hero-ink/85')} style={strap} />
        <span className="absolute bottom-0 left-1/2 h-4 w-6 -translate-x-1/2 rounded-[3px] border border-border-strong bg-gradient-to-b from-card to-muted shadow-sm" />
      </div>

      <article
        className={cn(
          'relative -mt-1 flex w-full flex-1 flex-col overflow-hidden rounded-panel border bg-card',
          'origin-top transition-transform duration-500 ease-out motion-safe:group-hover/pass:-rotate-[0.8deg]',
          soldOut   ? 'border-border/70 opacity-60'
            : featured ? 'border-action/40 shadow-[0_34px_70px_-34px_rgb(var(--action-rgb)_/_0.8)]'
            : 'border-border/70 shadow-[0_24px_50px_-36px_rgb(11_21_51_/_0.7)]',
        )}
      >
        {/* Badge header — the clip's slot is punched through it */}
        <div className={cn('relative px-6 pb-5 pt-8 text-white', !featured && 'bg-hero-ink')} style={strap}>
          <span aria-hidden className="absolute left-1/2 top-3 h-1.5 w-10 -translate-x-1/2 rounded-full bg-background/90 shadow-[inset_0_1px_2px_rgb(0_0_0_/_0.35)]" />
          <div aria-hidden className="pointer-events-none absolute -right-8 -top-10 size-32 rounded-full bg-white/[0.07]" />
          <div className="relative flex items-center justify-between gap-3">
            <span className="text-fs-2xs font-semibold uppercase tracking-[0.18em] text-white/75">
              {featured ? '★ Most popular' : `Pass ${idx(position)}`}
            </span>
            <AvailabilityBadge avail={avail} />
          </div>
          <h3 className="relative mt-3 line-clamp-2 text-fs-lg font-semibold leading-snug sm:min-h-[2lh]">{pass.name}</h3>
          <p className="relative mt-4 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className={cn('text-[2.25rem] text-white', NUM)}>{isFree ? 'Free' : fmtINR(passDisplayPrice(pass))}</span>
            {!isFree && <span className="whitespace-nowrap text-fs-xs text-white/65">incl. all taxes</span>}
          </p>
        </div>

        {/* Body */}
        <div className="flex flex-1 flex-col px-6 pb-5 pt-5">
          {pass.description && (
            <p className="line-clamp-2 text-fs-sm leading-relaxed text-hero-ink-soft sm:min-h-[2lh]">{pass.description}</p>
          )}

          {!soldOut && (pass.showRemainingSeats || pass.salesEndDate) && (
            <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-fs-xs text-muted-foreground">
              {pass.showRemainingSeats && avail?.remaining != null && (
                <span className="inline-flex items-center gap-1.5">
                  <Users className="size-3.5 shrink-0" aria-hidden />
                  {avail.remaining.toLocaleString('en-IN')} seats left
                </span>
              )}
              {pass.salesEndDate && (
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="size-3.5 shrink-0" aria-hidden />
                  Sales end {fmtDateShort(pass.salesEndDate)}
                </span>
              )}
            </p>
          )}

          {/* Booking Milestone Alert — informational only; resolved server-side. */}
          <MilestoneNotice alert={pass.milestoneAlert} />

          {benefits.length > 0 && (
            <div className="mt-4">
              <p className={FIELD}>Included</p>
              <ul className="mt-3 space-y-2">
                {shown.map((b, i) => (
                  <li key={i} className="flex items-start gap-2.5 text-fs-sm leading-snug text-hero-ink-soft">
                    <span aria-hidden className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-action/10">
                      <Check className="size-2.5 text-action" strokeWidth={3} />
                    </span>
                    {b}
                  </li>
                ))}
              </ul>
              {hidden > 0 && (
                <button
                  type="button"
                  onClick={() => setOpen(o => !o)}
                  aria-expanded={open}
                  className="mt-1 inline-flex min-h-10 items-center gap-1.5 rounded-[var(--radius-control)] text-fs-xs font-semibold text-action hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                >
                  {open ? <Minus className="size-3.5" aria-hidden /> : <Plus className="size-3.5" aria-hidden />}
                  {open ? 'Show fewer' : `${hidden} more included`}
                </button>
              )}
            </div>
          )}
        </div>

        {/* The tear-off stub: a perforation between two punched notches, then the action */}
        <div className="relative mt-auto">
          <span aria-hidden className="absolute -left-3 -top-3 size-6 rounded-full border border-border/70 bg-background" />
          <span aria-hidden className="absolute -right-3 -top-3 size-6 rounded-full border border-border/70 bg-background" />
          <span aria-hidden className="mx-5 block border-t-2 border-dashed border-border-strong/70" />
          <div className="px-6 pb-6 pt-5">
            {soldOut ? (
              <span className="flex h-11 w-full items-center justify-center rounded-[var(--radius-control)] border border-border/70 bg-muted/40 text-fs-sm font-semibold text-muted-foreground">
                Sold out
              </span>
            ) : (
              <Link
                href={buildRegisterHref(slug, pass.id)}
                className={cn(
                  'group flex h-11 w-full items-center justify-center gap-2 rounded-[var(--radius-control)] text-fs-sm font-semibold transition-[filter,background-color,color] active:scale-[0.99]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2',
                  featured
                    ? 'text-white shadow-[0_12px_26px_-14px_rgb(var(--action-rgb)_/_0.75)] hover:brightness-110'
                    : 'bg-hero-ink text-ink-on-media hover:opacity-90',
                )}
                style={strap}
              >
                {isFree ? 'Register free' : 'Get this pass'}
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </Link>
            )}
          </div>
        </div>
      </article>
    </motion.li>
  )
}
