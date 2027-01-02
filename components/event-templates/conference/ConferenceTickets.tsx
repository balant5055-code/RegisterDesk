'use client'

// 2026-10-31 luxury pass: the passes are the page's ONE tinted band. Each pass is a hairline
// card — index and availability, name, description, the price as the largest numeral on
// the card, seats/close date, then the benefits — the first five, with the rest behind a
// "+N more included" toggle (four passes listing 12–18 benefits each made this band
// 2,000px tall). Data, ordering, availability, milestone notices and register links are unchanged.
//
// RD-CONF-PASS-01 (2027-01-02):
//   • a coordinated jewel-tone palette by price level (editorial/passTones.ts) instead of eight navy clones;
//     the organiser's featured pass keeps the RegisterDesk action gradient;
//   • "Recommended" ONLY for a pass the organiser selected — no positional guess, no "Most popular" claim;
//   • the pass's server-resolved saleState is respected: a pass not yet on sale / no longer on sale shows
//     why, never a "Get this pass" button the registration gate would refuse;
//   • the price note follows the event's fee mode ("+ platform fees at checkout" when attendees pay them);
//   • no unsupported claims (group discounts; "limited seats" when every pass is unlimited);
//   • sales dates are read date-first, so a datetime sales end never prints "Invalid Date";
//   • the phone rail opens on the FIRST pass; sold-out passes read as unavailable without dimming text;
//     long descriptions expand; an unavailable pass KEEPS its colour and says why (status pill + disabled stub); cards are visible without JavaScript (CSS entrance, inert under reduced motion).

import { useRef, useState, type CSSProperties } from 'react'
import Link from 'next/link'
import { buildRegisterHref } from '@/lib/events/registerHref'
import { DownloadTicketLink } from '@/components/event-templates/shared/registration/DownloadTicketLink'
import { Check, Clock, Users, Lock, ArrowRight, ShieldCheck, Plus, Minus, CalendarClock, Ban } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import type { PassAvailability } from '@/lib/registrations/types'
import type { PassPublic } from '@/components/event-templates/types'
import { hiddenPassNotice, type HiddenPasses } from '@/components/event-templates/shared/registration/hiddenPassNotice'
import { passDisplayPrice, parseCalendarDate } from '@/components/event-templates/shared/utils/format'
import { organizerFeaturedPassId } from '@/components/event-templates/shared/utils/featuredPass'
import { MilestoneNotice } from '@/components/event-templates/shared/registration/MilestoneNotice'
import { formatBenefits } from '@/components/event-templates/shared/registration/benefitLabels'
import type { ResolvedMilestoneAlert } from '@/lib/events/milestoneAlerts'
import { FEES_ADDED_AT_CHECKOUT_NOTE, FEES_ADDED_AT_CHECKOUT_NOTE_SHORT, TAX_INCLUSIVE_NOTE } from '@/lib/pricing/copy'
import { ConfSection, SectionHead, Aside, FIELD, HEAD_GAP, NUM, idx, type Tone } from './editorial/primitives'
import { PASS_TONES, assignPassTones, type PassTone } from './editorial/passTones'

// ─── Helpers ───────────────────────────────────────────────────────────────────

function fmtINR(n: number) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency', currency: 'INR', maximumFractionDigits: 0,
  }).format(n)
}

/** '14 Aug' from 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm'; '' for anything else (never "Invalid Date"). */
export function fmtDateShort(d: string | undefined) {
  const date = parseCalendarDate(d)
  return date ? date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : ''
}

/** How many benefits a card shows before "+N more". */
const BENEFITS_SHOWN = 5
/** A description longer than this gets a "Read more" toggle (it is clamped to two lines). */
export const DESCRIPTION_CLAMP_CHARS = 110
/** Card entrance stagger: CSS only (globals.css .rd-hero-fade), capped so a long list is not slow to appear. */
const STAGGER_MS = 70, STAGGER_CAP_MS = 420

/** The tax-inclusive per-card note (unchanged wording). */
export const CARD_TAX_NOTE = 'incl. all taxes'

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

type SaleState = 'scheduled' | 'open' | 'ended'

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

  // RD-CONF-PASS-01 — only the organiser's explicit choice is highlighted; nothing is guessed.
  const flaggedId = organizerFeaturedPassId(visible)
  const tones     = assignPassTones(visible.map(p => ({ id: p.id, price: passDisplayPrice(p), free: isFreeEvent || p.price === 0 })))

  const priceNote = attendeePaysFees ? FEES_ADDED_AT_CHECKOUT_NOTE : TAX_INCLUSIVE_NOTE
  // "Limited seats" is only true when at least one listed pass has a fixed quantity.
  const anyLimited = visible.some(p => !p.unlimited && p.quantity != null)

  // Phone rail: which badge is centred (for the dots). The rail opens on the FIRST pass.
  const railRef = useRef<HTMLUListElement>(null)
  const [railAt, setRailAt] = useState(0)
  const onRailScroll = () => {
    const el = railRef.current
    if (!el || el.scrollWidth <= el.clientWidth) return
    const mid = el.scrollLeft + el.clientWidth / 2
    let best = 0, bestD = Infinity
    Array.from(el.querySelectorAll<HTMLElement>('[data-pass-card]')).forEach((c, i) => {
      const d = Math.abs(c.offsetLeft + c.offsetWidth / 2 - mid); if (d < bestD) { bestD = d; best = i }
    })
    setRailAt(best)
  }

  return (
    <ConfSection id="tickets" tone={tone}>
      <SectionHead
        index={index}
        kicker="Passes"
        title={allSoldOut ? 'Passes are sold out' : isFreeEvent ? 'Reserve your place' : 'Choose your pass'}
        lead={allSoldOut ? 'Every pass for this conference has been taken.'
          : !isFreeEvent && visible.length > 0 ? (anyLimited ? `${priceNote} · Limited seats available` : priceNote) : undefined}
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
              first pass, with position dots. From sm: a grid that hangs every badge at once. */}
          <ul
            ref={railRef}
            onScroll={onRailScroll}
            data-pass-count={visible.length}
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
              const avail     = availability[pass.id]
              const soldOut   = avail?.status === 'sold_out'
              const saleState: SaleState = pass.saleState ?? 'open'
              const buyable   = !soldOut && saleState === 'open'
              const featured  = visible.length > 1 && !!flaggedId && pass.id === flaggedId && buyable
              // The tone is the pass's own, whatever its availability: status is a label, not a colour.
              const toneKey   = tones.get(pass.id) ?? 'indigo'
              return (
                <PassCard
                  key={pass.id}
                  pass={pass}
                  position={i}
                  avail={avail}
                  soldOut={soldOut}
                  saleState={saleState}
                  featured={featured}
                  tone={PASS_TONES[toneKey]}
                  isFree={isFreeEvent || pass.price === 0}
                  attendeePaysFees={attendeePaysFees}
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
            Secure checkout · Instant confirmation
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
  pass, position, avail, soldOut, saleState, featured, tone, isFree, attendeePaysFees, slug,
}: {
  pass:      PassPublic
  position:  number
  avail:     PassAvailability | undefined
  soldOut:   boolean
  saleState: SaleState
  featured:  boolean
  tone:      PassTone
  isFree:    boolean
  attendeePaysFees: boolean
  slug:      string
}) {
  const [open, setOpen]         = useState(false)
  const [readMore, setReadMore] = useState(false)
  const benefits = formatBenefits(pass.benefits)
  const shown    = open ? benefits : benefits.slice(0, BENEFITS_SHOWN)
  const hidden   = benefits.length - BENEFITS_SHOWN
  const longDesc = (pass.description?.trim().length ?? 0) > DESCRIPTION_CLAMP_CHARS
  const buyable  = !soldOut && saleState === 'open'
  const opensOn  = fmtDateShort(pass.salesStartDate)
  const endsOn   = fmtDateShort(pass.salesEndDate)

  // Small header labels: white/85 on a tone (≥5.9:1); SOLID white on the gradient (white/85 on #7C3AED is 4.55:1 — too thin a margin).
  // The badge's colour: the action gradient for the organiser's featured pass, else its tone.
  const paint: CSSProperties = featured ? { backgroundImage: 'var(--action-gradient)' } : { backgroundColor: tone.header }
  const delay = { '--rd-hero-delay': `${Math.min(position * STAGGER_MS, STAGGER_CAP_MS)}ms` } as CSSProperties

  // 2026-10-31 · v2 (owner: "passes first, nice and creative"). Each pass is a DELEGATE BADGE
  // hanging from its own lanyard: two straps meeting at a clip, the badge swinging a touch on
  // hover; a coloured header (pass number · name); the price and benefits; and the call to action
  // on a TEAR-OFF STUB below a perforation with punched notches — a conference badge and a ticket.
  return (
    <li
      data-pass-card
      data-pass-tone={featured ? 'featured' : tone.key}
      data-sale-state={soldOut ? 'sold_out' : saleState}
      // CSS entrance (globals.css): visible without JavaScript, inert under prefers-reduced-motion.
      className="rd-hero-fade group/pass flex w-[84%] min-w-0 shrink-0 snap-center flex-col items-center sm:w-auto"
      style={delay}
    >
      {/* The lanyard: two straps that meet at a clip */}
      <div aria-hidden className="relative h-11 w-24">
        <span className="absolute left-2 top-0 h-12 w-2.5 origin-top -rotate-[24deg] rounded-full opacity-90" style={paint} />
        <span className="absolute right-2 top-0 h-12 w-2.5 origin-top rotate-[24deg] rounded-full opacity-90" style={paint} />
        <span className="absolute bottom-0 left-1/2 h-4 w-6 -translate-x-1/2 rounded-[3px] border border-border-strong bg-gradient-to-b from-card to-muted shadow-sm" />
      </div>

      <article
        className={cn(
          'relative -mt-1 flex w-full flex-1 flex-col overflow-hidden rounded-panel border bg-card',
          'origin-top transition-transform duration-500 ease-out motion-safe:group-hover/pass:-rotate-[0.8deg]',
          featured ? 'border-action/40 shadow-[0_34px_70px_-34px_rgb(var(--action-rgb)_/_0.8)]'
            : 'border-border/70 shadow-[0_24px_50px_-36px_rgb(11_21_51_/_0.7)]',
        )}
      >
        {/* Badge header — the clip's slot is punched through it */}
        <div className="relative px-6 pb-5 pt-8 text-white" style={paint}>
          <span aria-hidden className="absolute left-1/2 top-3 h-1.5 w-10 -translate-x-1/2 rounded-full bg-background/90 shadow-[inset_0_1px_2px_rgb(0_0_0_/_0.35)]" />
          <div aria-hidden className="pointer-events-none absolute -right-8 -top-10 size-32 rounded-full bg-white/[0.07]" />
          <div className="relative flex items-center justify-between gap-3">
            <span className={cn('text-fs-2xs font-semibold uppercase tracking-[0.18em]', featured ? 'text-white' : 'text-white/85')}>
              {featured ? <><span aria-hidden>★ </span>Recommended</> : `Pass ${idx(position)}`}
            </span>
            <PassStatus soldOut={soldOut} saleState={saleState} avail={avail} opensOn={opensOn} />
          </div>
          <h3 className="relative mt-3 line-clamp-2 text-fs-lg font-semibold leading-snug sm:min-h-[2lh]" title={pass.name}>{pass.name}</h3>
          <p className="relative mt-4 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className={cn('text-[2.25rem] text-white', NUM)}>{isFree ? 'Free' : fmtINR(passDisplayPrice(pass))}</span>
            {!isFree && (
              <span className={cn('whitespace-nowrap text-fs-xs', featured ? 'text-white' : 'text-white/85')}>
                {attendeePaysFees ? FEES_ADDED_AT_CHECKOUT_NOTE_SHORT : CARD_TAX_NOTE}
              </span>
            )}
          </p>
        </div>

        {/* Body */}
        <div className="flex flex-1 flex-col px-6 pb-5 pt-5">
          {pass.description && (
            <div>
              <p id={`pass-desc-${pass.id}`} className={cn('text-fs-sm leading-relaxed text-hero-ink-soft', !readMore && 'line-clamp-2 sm:min-h-[2lh]')}>{pass.description}</p>
              {longDesc && (
                <button
                  type="button"
                  onClick={() => setReadMore(r => !r)}
                  aria-expanded={readMore}
                  aria-controls={`pass-desc-${pass.id}`}
                  className="mt-1 inline-flex min-h-10 items-center rounded-[var(--radius-control)] text-fs-xs font-semibold text-action hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                >
                  {readMore ? 'Show less' : 'Read more'}
                </button>
              )}
            </div>
          )}

          {/* A scheduled pass's opening date is on its status pill and its stub — not repeated here. */}
          {!soldOut && saleState === 'open' && (pass.showRemainingSeats || endsOn) && (
            <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-fs-xs text-muted-foreground">
              {saleState === 'open' && pass.showRemainingSeats && avail?.remaining != null && (
                <span className="inline-flex items-center gap-1.5">
                  <Users className="size-3.5 shrink-0" aria-hidden />
                  {avail.remaining.toLocaleString('en-IN')} seats left
                </span>
              )}
              {saleState === 'open' && endsOn && (
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="size-3.5 shrink-0" aria-hidden />
                  Sales end {endsOn}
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
                    <span aria-hidden className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full', featured && 'bg-action/10')}
                      style={featured ? undefined : { backgroundColor: tone.tint }}>
                      <Check className={cn('size-2.5', featured && 'text-action')} strokeWidth={3} style={featured ? undefined : { color: tone.header }} />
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
            {buyable ? (
              <Link
                href={buildRegisterHref(slug, pass.id)}
                className={cn(
                  'group flex h-11 w-full items-center justify-center gap-2 rounded-[var(--radius-control)] text-fs-sm font-semibold text-white transition-[filter] hover:brightness-110 active:scale-[0.99]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2',
                  featured && 'shadow-[0_12px_26px_-14px_rgb(var(--action-rgb)_/_0.75)]',
                )}
                style={paint}
              >
                {isFree ? 'Register free' : 'Get this pass'}
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </Link>
            ) : (
              // Not purchasable: say why, with no link — the registration gate would refuse it. The stub wears the
              // pass's own light tint and tone-coloured text (≥6.6:1), so it reads as part of this pass, not as a
              // grey placeholder, and never as a live button (no arrow, no hover, aria-disabled).
              <span
                aria-disabled="true"
                className="flex h-11 w-full cursor-not-allowed items-center justify-center gap-2 rounded-[var(--radius-control)] border border-dashed text-fs-sm font-semibold"
                style={{ backgroundColor: tone.tint, color: tone.header, borderColor: `${tone.header}40` }}
              >
                {saleState === 'scheduled' && !soldOut
                  ? <CalendarClock className="size-4 shrink-0" aria-hidden />
                  : <Ban className="size-4 shrink-0" aria-hidden />}
                {soldOut ? 'Sold out' : saleState === 'scheduled' ? (opensOn ? `Sales open ${opensOn}` : 'Sales open soon') : 'Sales closed'}
              </span>
            )}
          </div>
        </div>
      </article>
    </li>
  )
}

// ─── Status pill (badge header) ─────────────────────────────────────────────────

/**
 * The pass's availability, on its header: a white pill with dark text, legible on every tone and on the
 * gradient (rose-700 on white 6.29:1, slate-700 10.35:1, amber-800 on white 7.1:1). The shared AvailabilityBadge's
 * "Sold Out" (rose-600 on rose-100) is 3.91:1, so the Conference badge carries its own. Unavailable passes keep
 * their tone; this label and the disabled stub are what say so.
 */
function PassStatus({ soldOut, saleState, avail, opensOn }: { soldOut: boolean; saleState: SaleState; avail: PassAvailability | undefined; opensOn: string }) {
  const pill = 'shrink-0 whitespace-nowrap rounded-full bg-white px-2.5 py-1 text-[11px] font-bold uppercase leading-none tracking-[0.06em] shadow-sm'
  if (soldOut)                   return <span data-pass-status="sold_out" className={cn(pill, 'text-rose-700')}>Sold out</span>
  if (saleState === 'ended')     return <span data-pass-status="ended" className={cn(pill, 'text-slate-700')}>Sales closed</span>
  if (saleState === 'scheduled') return <span data-pass-status="scheduled" className={cn(pill, 'text-slate-700')}>{opensOn ? `Opens ${opensOn}` : 'Opens soon'}</span>
  if (avail?.status === 'low' && avail.remaining != null)
    return <span data-pass-status="low" className={cn(pill, 'text-amber-800')}>Only {avail.remaining.toLocaleString('en-IN')} left</span>
  return null
}
