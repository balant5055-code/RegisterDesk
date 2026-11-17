'use client'

// RegistrationUI — the presentation layer for /events/[slug]/register.
//
// RD-RT4.0 "Ticket Desk". RT1.0–RT3.5 tokenised this route and fixed its information
// architecture, but the surface it produced was still white cards on a white page: every
// element sat on the same plane, so nothing could be quiet and nothing could be loud.
// This pass rebuilds the COMPOSITION on three ideas and nothing else:
//
//   1 · A CANVAS. The page sits on a tinted surface (--rd-canvas, derived from the
//       existing --muted/--background tokens), so the white panels finally read as
//       elevated objects rather than as regions of the page. Everything else — depth,
//       grouping, hierarchy — follows from that one change.
//   2 · ONE PANEL LANGUAGE. A single radius, hairline and layered shadow (PANEL) that
//       the form sections, the journey, the pass selector and the summary all inherit.
//   3 · ONE ACCENT. The brand gradient is spent on exactly three things — the completed
//       journey rail, the selected pass and the primary action — and nowhere else. The
//       remaining 95% of the page is neutral.
//
// Every component here is presentation only. No validation, no pricing maths, no
// Firestore, no Razorpay, no field generation. They receive already-computed values and
// render them; RegisterClient keeps 100% of the logic it had.
//
// Nothing is fabricated: each block renders only when its value exists, and the whole
// row/panel collapses when it does not.

import Link from 'next/link'
import type { ReactNode } from 'react'
// RD-RT5.0: framer-motion left with the two progress indicators (see section 3) — the
// remaining components animate with CSS transitions only.
import {
  Calendar, MapPin, Globe, ShieldCheck, Zap, Check, CalendarClock, QrCode,
  ArrowLeft, Ticket, Clock3, Lock, RotateCcw, ChevronRight,
} from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { Breadcrumbs } from '@/components/ui/Breadcrumbs'
import { BrandLockup, BRAND_NAME } from '@/components/marketing/BrandLockup'
import { FOOTER_LEGAL } from '@/content/marketing/footer'
import { PassPrice } from './PassPrice'
import { TYPE, BRAND_GRADIENT } from '@/components/event-templates/shared/ui/framework'
// RD-RT4.0: the route's surface tokens live in a server-safe module so the pass picker
// (a server component) and this client layer paint on exactly the same canvas.
import { CANVAS, PAGE, PANEL, PANEL_HEAD, PANEL_BODY, FOCUS_RING } from './registerTheme'
import { imageDimensionAttrs, type ImageDimensions } from '@/lib/media/imageDimensions'

// ─── Shared shapes ──────────────────────────────────────────────────────────────

export interface EventIdentity {
  eventSlug:  string
  eventName:  string
  bannerUrl:  string
  /** RD-SEO-8F.2 · SEO-32 — the poster's stored size, when known. */
  bannerDims?: ImageDimensions | null
  dateLabel:  string        // '' when the organiser set no date
  timeLabel:  string
  venueLabel: string | null
  isOnline:   boolean
  closesLabel: string | null // from the pass's salesEndDate; null when unset
}

// ═══ 1 · Checkout chrome ════════════════════════════════════════════════════════
// A real checkout bar: brand left, security + exit right, pinned to the top of the
// viewport for the whole flow. RT3.2 had this as a 48px rule inside the page container
// that scrolled away with the content — so the one piece of chrome that tells you where
// you are and how to leave was gone by the second field.

export function CheckoutTopBar({ eventSlug, secure = true }: {
  eventSlug: string
  /** False on free registrations, where a payment-security claim would be noise. */
  secure?:   boolean
}) {
  return (
    <header className="sticky top-0 z-50 border-b border-border/70 bg-card/85 backdrop-blur-xl">
      <div className={cn(PAGE, 'flex h-16 items-center justify-between gap-4')}>
        {/* The full lockup (mark + name + tagline): the same identity the public header
            carries, so arriving here from "Register now" does not read as a different site. */}
        <BrandLockup size="sm" />

        <div className="flex items-center gap-2.5 sm:gap-3.5">
          {secure && (
            <span className="hidden items-center gap-1.5 rounded-full bg-emerald-500/[0.08] px-2.5 py-1 text-fs-2xs font-semibold text-emerald-700 sm:inline-flex">
              <Lock className="size-3 shrink-0" aria-hidden />
              Secure checkout
            </span>
          )}
          <span aria-hidden className="hidden h-4 w-px bg-border sm:block" />
          <Link
            href={`/events/${eventSlug}`}
            className={cn(
              // min-h-9 / px-2: at `py-1` the hit area measured ~22px tall, under the
              // 24×24 CSS px floor (WCAG 2.5.8). The negative margin keeps the optical
              // position identical inside the 56px bar.
              '-mx-2 inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md px-2 text-fs-xs font-semibold text-muted-foreground transition-colors hover:text-foreground',
              FOCUS_RING,
            )}
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            {/* Under 380px the lockup + full label overflowed the bar by ~22px.
                PL-A9B · P3-6 — and still by 8px at 390px: the full label only from sm; the accessible name is unchanged. */}
            <span aria-hidden>Back<span className="hidden sm:inline"> to Event</span></span>
            <span className="sr-only">Back to event</span>
          </Link>
        </div>
      </div>
    </header>
  )
}

/**
 * The crumb trail for every screen of this route (form masthead, invite gate, auth gate).
 * The SAME Breadcrumbs component the event page uses, so the trail does not change
 * character between the two pages.
 */
export function CheckoutBreadcrumb({ eventSlug, eventName, className }: {
  eventSlug: string; eventName: string; className?: string
}) {
  return (
    <Breadcrumbs
      className={className}
      items={[
        { label: 'Home',   href: '/' },
        { label: 'Events', href: '/events' },
        { label: eventName, href: `/events/${eventSlug}` },
        { label: 'Registration' },
      ]}
    />
  )
}

/**
 * The checkout footer. Deliberately NOT the public HomeFooter: /register is a focused
 * checkout and must not reach the public chrome (publicChromeRetirement §6,
 * publicChromeUnification §G). It carries only what a checkout needs (whose page this is,
 * and the legal links) from the same FOOTER_LEGAL registry the public footer reads.
 *
 * `clearMobileBar` adds room under it for the form's fixed mobile checkout bar.
 */
export function CheckoutFooter({ clearMobileBar = false }: { clearMobileBar?: boolean }) {
  return (
    <footer className={cn('border-t border-border/70 bg-card/60', clearMobileBar && 'pb-28 lg:pb-0')}>
      <div className={cn(PAGE, 'flex flex-col items-center gap-3 py-5 text-fs-xs text-muted-foreground sm:flex-row sm:justify-between')}>
        <p className="flex items-center gap-1.5">
          <Lock className="size-3 shrink-0" aria-hidden />
          © {new Date().getFullYear()} {BRAND_NAME} · Secure event registration
        </p>
        <nav aria-label="Legal" className="flex flex-wrap items-center justify-center gap-x-5 gap-y-1">
          {FOOTER_LEGAL.map(l => (
            <Link
              key={l.href}
              href={l.href}
              className={cn('rounded-sm transition-colors hover:text-foreground', FOCUS_RING)}
            >
              {l.label}
            </Link>
          ))}
        </nav>
      </div>
    </footer>
  )
}

// ═══ 2 · Masthead ═══════════════════════════════════════════════════════════════
// Breadcrumb → eyebrow → title → one sentence → three quiet facts. ~150px, and every
// line answers a different question: where am I, what is this, how long will it take,
// and is it safe. The poster, pass, price and venue deliberately do NOT appear here —
// they live in the summary, which is on screen the whole way down.

export function RegistrationMasthead({ eventSlug, eventName, estimate, isPaid }: {
  eventSlug: string
  eventName: string
  /** Derived from the real visible-field count; null falls back to generic copy. */
  estimate:  string | null
  isPaid:    boolean
}) {
  const chips = [
    estimate && { key: 'time',   Icon: Clock3,      text: `About ${estimate}` },
    { key: 'secure', Icon: ShieldCheck, text: isPaid ? 'Encrypted payment' : 'Sent securely' },
    { key: 'ticket', Icon: Zap,         text: 'Instant e-ticket' },
  ].filter(Boolean) as { key: string; Icon: typeof Clock3; text: string }[]

  return (
    <div className="pt-6 pb-5 sm:pt-8 sm:pb-6">
      {/* The SAME breadcrumb component the event page uses, so the crumb trail does not
          change character between the two pages. */}
      <CheckoutBreadcrumb eventSlug={eventSlug} eventName={eventName} />

      {/* Editorial voice, matching the public event page: bronze-ruled small caps over a
          light serif title. */}
      <p className="mt-5 flex items-center gap-2.5 text-fs-2xs font-semibold uppercase tracking-[0.22em] text-hero-eyebrow">
        <span aria-hidden className="h-px w-6 shrink-0 bg-hero-accent-rule" />
        Event registration
      </p>

      {/* 2026-09-27 luxury pass (owner): the EVENT is the title — "Register for" is said
          by the eyebrow above, so it is read out to assistive tech but not repeated in
          display type. Owner, second pass: "reduce the title size and keep in one line" —
          this is a checkout, not a landing page, so it sits BELOW the shared PAGE_TITLE
          scale (24 → 28 → 32px) and holds one line from sm up, truncating an unusually
          long name (the full name is in `title` and in the summary card). A phone lets
          it wrap: truncating most of the name at 390px would hide what you are buying. */}
      <h1
        title={eventName}
        className="mt-2.5 text-balance font-display text-fs-xl font-light leading-tight tracking-[-0.01em] text-hero-ink sm:truncate md:text-fs-2xl lg:text-fs-3xl"
      >
        <span className="sr-only">Register for </span>{eventName}
      </h1>

      {/* The sentence and the facts share ONE ruled row on desktop, stacking on a phone.
          The time estimate lives in the facts, NOT the sentence: stating the same number
          twice within 40px reads as a template that forgot to pick a placement. */}
      <div className="mt-4 flex flex-col gap-3 border-t border-border/60 pt-4 lg:flex-row lg:items-center lg:justify-between lg:gap-8">
      <p className="text-fs-sm leading-relaxed text-hero-ink-soft">
        {/* PL-A9B · P3-1 — a free registration involves no payment */}
        {isPaid ? 'A few details, one secure payment, and your ticket is on its way.' : 'A few details, and your ticket is on its way.'}
      </p>

      {/* One line of small caps, not three pills. */}
      <ul className="flex flex-wrap items-center gap-x-5 gap-y-2 lg:shrink-0">
        {chips.map(c => (
          <li
            key={c.key}
            className="inline-flex items-center gap-2 text-fs-2xs font-semibold uppercase tracking-[0.14em] text-hero-ink-soft"
          >
            <c.Icon className="size-3.5 shrink-0 text-hero-accent-rule" strokeWidth={1.75} aria-hidden />
            {c.text}
          </li>
        ))}
      </ul>
      </div>
    </div>
  )
}

// ═══ 3 · REMOVED — journey stepper and form-section progress ════════════════════
//
// RD-RT5.0 "One Page". This module used to export two progress indicators:
//
//   JourneyStepper — Registration → Review → Payment → Confirmation, with a literal
//                    "Step 1 of 4" counter.
//   StepWizard     — a segmented "2 of 4 complete" meter across the organiser's sections.
//
// Both described a multi-step flow that no longer exists. Registration is now ONE page:
// the fields, the consent gate and the total are on screen together and Pay opens Razorpay
// directly, so there is no step 2 for a counter to count toward. An indicator that
// promises stages the product does not have is worse than no indicator — it tells the
// attendee to expect more work after the button they are looking at.
//
// What survives is per-section state, which answers "where am I" without implying a
// wizard: FormSectionCard still takes `complete` and `active`, derived from exactly the
// same `sectionCompleteness` computation RegisterClient always did.

// ═══ 4 · Form section card ══════════════════════════════════════════════════════
// A pure shell so every logical group gets the SAME rhythm — one card language, one
// header treatment, one padding. Fields are rendered by RegisterClient and passed as
// children; this component never knows what a field is.
//
// RD-RT4.0 adds a third state. Before, a section was either "complete" or not, so a
// twelve-field form presented twelve identical fields with no sense of place. Now the
// section you are actually on carries a soft brand edge and a little extra lift, the
// ones behind you settle back with a green tick, and the ones ahead stay quiet.

export function FormSectionCard({ title, description, index, complete, active, children }: {
  title?:       string
  description?: string
  /** Ordinal shown in the header chip; purely visual grouping. */
  index:        number
  /**
   * RD-RT3.3: true when every required field in this section is filled. Derived from
   * state the page already computes — no new source.
   */
  complete?:    boolean
  /** RD-RT4.0: the first not-yet-complete section. Same derivation, presentation only. */
  active?:      boolean
  children:     ReactNode
}) {
  return (
    // `overflow-hidden` is deliberately ABSENT: it would clip any absolutely-positioned
    // dropdown opened by a field inside the card (RD-RT3.2.2 BUG 2). The header rounds
    // its own top corners instead.
    <section
      className={cn(
        PANEL,
        'transition-shadow duration-300',
        active && 'border-hero-ink/25 shadow-[0_1px_2px_rgb(15_23_42_/_0.04),0_24px_48px_-30px_rgb(15_23_42_/_0.35)]',
      )}
    >
      {title && (
        <div className={cn(PANEL_HEAD, 'flex items-start gap-3 rounded-t-xl')}>
          {/* 2026-09-27: a squared numeral — ink when current, bronze outline ahead,
              a success outline with a tick once done. */}
          <span
            aria-hidden
            className={cn(
              'mt-px flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] border text-fs-xs font-semibold tabular-nums transition-colors duration-200',
              complete
                ? 'border-success/40 text-success'
                : active
                  ? 'border-hero-ink bg-hero-ink text-ink-on-media'
                  : 'border-hero-accent-rule/40 text-hero-accent-rule',
            )}
          >
            {complete ? <Check className="size-4" strokeWidth={2.5} /> : String(index).padStart(2, '0')}
          </span>

          <div className="min-w-0 flex-1">
            <h2 className="font-display text-fs-lg font-light tracking-[-0.01em] text-hero-ink leading-snug sm:text-fs-xl">{title}</h2>
            {description && <p className={cn('mt-0.5', TYPE.cardBody)}>{description}</p>}
          </div>

          {complete && (
            <span className="mt-1.5 inline-flex shrink-0 items-center gap-1.5 text-fs-2xs font-semibold uppercase tracking-[0.14em] text-success">
              <span aria-hidden className="h-px w-4 bg-success/60" />
              Complete
            </span>
          )}
        </div>
      )}
      {/* gap-5: related fields need a little more air than the 16px that made a long
          section read as one undifferentiated wall. */}
      <div className={cn(PANEL_BODY, 'flex flex-col gap-5')}>{children}</div>
    </section>
  )
}

// ═══ 6 · Pass selector ══════════════════════════════════════════════════════════
// Unchanged behaviour (role=radiogroup, same onSelect, same disabled rule); the paint
// is entirely new. Each pass is a card that states its own case: name, eligibility
// window and price at real scale, with the selected one carrying a gradient edge, a
// tinted surface and a filled check — so "which one did I pick" is answerable from
// across the room rather than by finding a 4px dot.

export function PassSwitcher({ passes, selectedId, onSelect, switching }: {
  passes:     { id: string; name: string; price: number; regularPrice: number; isFree: boolean; ageLabel?: string | null }[]
  selectedId: string
  onSelect:   (id: string) => void
  switching:  boolean
}) {
  return (
    <section className={cn(PANEL, 'mb-4')}>
      <div className={cn(PANEL_HEAD, 'flex items-center justify-between gap-3 rounded-t-xl')}>
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Ticket className="size-3.5" />
          </span>
          <div className="min-w-0">
            <h2 className="font-display text-fs-lg font-normal text-hero-ink leading-snug">Choose your pass</h2>
            <p className={cn('mt-0.5', TYPE.cardBody)}>Switch any time — your answers are kept.</p>
          </div>
        </div>
        {/* Hidden below sm: at 390px this count squeezed the description to 67% of the
            available measure, forcing a two-line wrap with an orphaned word right beside
            it. The three cards immediately below already convey how many options exist. */}
        <span className="hidden shrink-0 text-fs-2xs font-semibold text-muted-foreground sm:block">
          {passes.length} options
        </span>
      </div>

      <div className={cn(PANEL_BODY, 'flex flex-col gap-2.5')} role="radiogroup" aria-label="Select your pass">
        {passes.map(p => {
          const active = p.id === selectedId
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={switching}
              onClick={() => onSelect(p.id)}
              className={cn(
                'group relative flex items-center gap-3.5 overflow-hidden rounded-lg border p-3.5 text-left',
                'transition-[border-color,background-color,box-shadow,transform] duration-200',
                'disabled:cursor-not-allowed disabled:opacity-60',
                FOCUS_RING,
                active
                  ? 'border-primary/50 bg-[rgb(var(--primary-rgb)_/_0.035)] shadow-[0_2px_16px_-6px_rgb(var(--primary-rgb)_/_0.35)]'
                  : 'border-border bg-card hover:border-border-strong hover:bg-muted/30 motion-safe:hover:-translate-y-px',
              )}
            >
              {/* Gradient edge — grows from the top on selection. */}
              <span
                aria-hidden
                className={cn(
                  'absolute inset-y-0 left-0 w-[3px] origin-top rounded-r-full transition-transform duration-300 motion-reduce:transition-none',
                  BRAND_GRADIENT,
                  active ? 'scale-y-100' : 'scale-y-0',
                )}
              />

              {/* Selection mark. */}
              <span
                aria-hidden
                className={cn(
                  'ml-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border-2 transition-all duration-200',
                  active
                    ? cn(BRAND_GRADIENT, 'border-transparent text-white shadow-[0_2px_8px_rgb(var(--primary-rgb)_/_0.40)]')
                    : 'border-border-strong bg-card group-hover:border-primary/50',
                )}
              >
                <Check className={cn('size-3 transition-opacity duration-150', active ? 'opacity-100' : 'opacity-0')} strokeWidth={3} />
              </span>

              <span className="min-w-0 flex-1">
                <span className={cn('block truncate text-fs-md font-bold leading-snug', active ? 'text-foreground' : 'text-foreground')}>
                  {p.name}
                </span>
                {/* RD-RT3.2.3: the age window, shown only from real configured values
                    and hidden entirely when the pass is unrestricted. */}
                {p.ageLabel && (
                  <span className="mt-1 inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-fs-2xs font-medium text-muted-foreground">
                    Age {p.ageLabel}
                  </span>
                )}
              </span>

              <PassPrice price={p.price} regularPrice={p.regularPrice} isFree={p.isFree} size="md" className="shrink-0" />
            </button>
          )
        })}
      </div>
    </section>
  )
}

// ═══ 7 · Summary panel ══════════════════════════════════════════════════════════
// The desktop checkout surface, composed as a TICKET: poster, what you are buying,
// a punched perforation, then the money and the one action that authorises it.
//
// The notches are the only place on this route that needs to know the page colour, and
// they read it from --rd-canvas rather than a hex — so the illusion survives a retheme.
//
// `action` is the sticky checkout affordance (see RegisterClient). Passing it in keeps
// this component free of any submit logic.

export interface SummaryPricing {
  isPaid:        boolean
  priceLabel:    string
  /** Regular price label, shown struck through when an early bird or coupon is active. */
  strikeLabel:   string | null
  discountLabel: string | null
  couponCode:    string | null
  isEarlyBird:   boolean
  taxNote:       string | null
}

export function SummaryPanel({
  identity, passName, pricing, action,
}: {
  identity: EventIdentity
  passName: string
  pricing:  SummaryPricing
  action?:  ReactNode
}) {
  const { eventName, bannerUrl, bannerDims, dateLabel, timeLabel, venueLabel, isOnline, closesLabel } = identity
  const { isPaid, priceLabel, strikeLabel, discountLabel, couponCode, isEarlyBird, taxNote } = pricing

  const facts = [
    dateLabel   && { key: 'date',  Icon: Calendar, text: timeLabel ? `${dateLabel} · ${timeLabel}` : dateLabel },
    venueLabel  && { key: 'venue', Icon: isOnline ? Globe : MapPin, text: venueLabel },
    closesLabel && { key: 'closes', Icon: CalendarClock, text: `Registration closes ${closesLabel}` },
  ].filter(Boolean) as { key: string; Icon: typeof Calendar; text: string }[]

  // RD-RT4.0 QA: a payment-security line was dropped from this list. It is not missing —
  // the line directly above this strip, under the CTA, already says "Encrypted, secure
  // payment". Before RT4.0 the trust list and the CTA sat in separate blocks and the
  // repetition was invisible; putting the guarantees in a footer directly beneath the
  // action made the two adjacent, and the same claim twice in 40px reads as padding.
  const guarantees = [
    { key: 'instant', Icon: Zap,       text: 'Ticket emailed instantly' },
    { key: 'qr',      Icon: QrCode,    text: 'QR ticket for entry' },
    { key: 'refund',  Icon: RotateCcw, text: 'Organiser refund policy' },
  ]

  return (
    // No `overflow-hidden`: the perforation notches deliberately paint OUTSIDE the card
    // edge. The poster clips itself instead.
    <div className={PANEL}>
      {/* ── Poster ── Always present: a real banner when the organiser set one, the
          brand surface when they did not, so the panel never opens on a blank rectangle. */}
      {/* The poster is organiser artwork, usually dense with its own type. It is shown
          WHOLE on a recessed mat (object-contain) instead of cropped under a dark scrim with
          the event name laid over it, where the two sets of lettering fought. */}
      {bannerUrl ? (
        <>
          <div className="rounded-t-xl border-b border-border/60 bg-surface-3/60 p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={bannerUrl} alt="" {...imageDimensionAttrs(bannerDims)} className="mx-auto block h-auto max-h-48 w-full rounded-md object-contain" />
          </div>
          <div className="px-5 pt-4">
            <p className="flex items-center gap-2 text-fs-2xs font-semibold uppercase tracking-[0.2em] text-hero-eyebrow">
              <span aria-hidden className="h-px w-5 shrink-0 bg-hero-accent-rule" />
              You are registering for
            </p>
            <p className="mt-1.5 text-balance font-display text-fs-lg text-hero-ink leading-snug">{eventName}</p>
          </div>
        </>
      ) : (
        // 2026-09-27: with no poster, the card opens on the event's own ink — the ticket
        // header — instead of an empty gradient rectangle.
        <div className="rounded-t-xl bg-hero-ink px-5 pb-5 pt-5">
          <p className="flex items-center gap-2 text-fs-2xs font-semibold uppercase tracking-[0.2em] text-hero-accent-rule">
            <span aria-hidden className="h-px w-5 shrink-0 bg-hero-accent-rule" />
            You are registering for
          </p>
          <p className="mt-2 text-balance font-display text-fs-lg font-light text-ink-on-media leading-snug">{eventName}</p>
        </div>
      )}

      {/* ── What you are buying ── */}
      <div className="px-5 pt-4 pb-5">
        <div className="flex items-start justify-between gap-3 border-t border-border/60 pt-4">
          <div className="min-w-0">
            <p className={TYPE.label}>Your pass</p>
            <p className="mt-1 truncate text-fs-md font-semibold text-hero-ink">{passName}</p>
          </div>
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-full border border-hero-accent-rule/50 text-hero-accent-rule">
            <Ticket className="size-4" />
          </span>
        </div>

        {facts.length > 0 && (
          <ul className="mt-4 flex flex-col gap-2.5">
            {facts.map(f => (
              <li key={f.key} className="flex items-start gap-2.5 text-fs-xs leading-relaxed">
                <f.Icon className="mt-px size-3.5 shrink-0 text-hero-accent-rule" aria-hidden />
                <span className="min-w-0 text-hero-ink">{f.text}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* ── Perforation ──
          RD-RT4.0 QA: these were full 18px circles straddling the card edge (-left-9px /
          -right-9px). Geometrically that was symmetrical and did not clip — but the OUTER
          half of each circle is opaque canvas paint sitting on top of the card's ambient
          shadow, so it erased a bite out of the shadow and rendered as a BLISTER on the
          outside of the card instead of a hole punched into it. Confirmed at 4× zoom.

          They are now HALF-discs that stop exactly at the card's outer edge: 10px wide
          (1px to cover the border + a 9px radius), flat side flush with the edge, bulging
          inward. Nothing paints outside the border box, so the shadow is untouched and the
          edge reads as genuinely cut. The single-side border arcs are gone with them —
          they outlined the disc, which was the other half of the blister illusion. */}
      <div className="relative">
        <span aria-hidden className={cn('absolute -left-px top-1/2 h-[18px] w-[10px] -translate-y-1/2 rounded-r-full', CANVAS)} />
        <span aria-hidden className={cn('absolute -right-px top-1/2 h-[18px] w-[10px] -translate-y-1/2 rounded-l-full', CANVAS)} />
        {/* mx-5 matches the panel's px-5 gutter, so the rule lines up with the content
            above and below it rather than sitting on its own inset. */}
        <div aria-hidden className="mx-5 border-t border-dashed border-border" />
      </div>

      {/* ── Money ── the strongest block in the panel, immediately above the action it
          authorises. */}
      <div className="px-5 pt-5 pb-5">
        {discountLabel && (
          <div className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-emerald-500/[0.07] px-3 py-2 text-fs-xs">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-emerald-700">
              Discount
              {couponCode && (
                <span className="truncate rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-fs-2xs font-bold">{couponCode}</span>
              )}
            </span>
            <span className="shrink-0 font-bold tabular-nums text-emerald-700">{discountLabel}</span>
          </div>
        )}

        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <p className={TYPE.label}>{isPaid ? 'Total payable' : 'Total'}</p>
            {taxNote && <p className="mt-1 text-fs-2xs text-muted-foreground">{taxNote}</p>}
          </div>
          <div className="shrink-0 text-right">
            {strikeLabel && (
              <p className="text-fs-2xs text-muted-foreground line-through">{strikeLabel}</p>
            )}
            <p className={cn(
              'font-display text-fs-3xl font-light leading-none tabular-nums',
              strikeLabel ? 'text-emerald-600' : 'text-hero-ink',
            )}>
              {priceLabel}
            </p>
            {isEarlyBird && (
              <p className="mt-1 text-fs-2xs font-bold uppercase tracking-wide text-emerald-600">Early bird</p>
            )}
          </div>
        </div>

        {action && <div className="mt-4">{action}</div>}
      </div>

      {/* ── Guarantees ── quiet, factual, and last: they exist to support the button
          above, not to compete with it. */}
      <ul className="flex flex-col gap-2 rounded-b-xl border-t border-border/60 bg-muted/40 px-5 py-4">
        {guarantees.map(g => (
          <li key={g.key} className="flex items-center gap-2 text-fs-2xs text-muted-foreground">
            <g.Icon className="size-3.5 shrink-0 text-hero-accent-rule" strokeWidth={1.75} aria-hidden />
            {g.text}
          </li>
        ))}
      </ul>
    </div>
  )
}

// ═══ 8 · Compact summary (mobile disclosure) ════════════════════════════════════
// The same facts as SummaryPanel, laid out for the sheet that opens above the mobile
// checkout bar. Presentation only — it renders the identical `identity` / `pricing`
// objects the desktop panel receives, so the two can never disagree.

export function SummaryDigest({ identity, passName, pricing }: {
  identity: EventIdentity
  passName: string
  pricing:  SummaryPricing
}) {
  const { dateLabel, timeLabel, venueLabel, isOnline, closesLabel, eventName } = identity

  const facts = [
    dateLabel   && { key: 'date',  Icon: Calendar, text: timeLabel ? `${dateLabel} · ${timeLabel}` : dateLabel },
    venueLabel  && { key: 'venue', Icon: isOnline ? Globe : MapPin, text: venueLabel },
    closesLabel && { key: 'closes', Icon: CalendarClock, text: `Registration closes ${closesLabel}` },
  ].filter(Boolean) as { key: string; Icon: typeof Calendar; text: string }[]

  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className={TYPE.label}>Event</p>
        <p className="mt-0.5 text-fs-sm font-semibold text-foreground">{eventName}</p>
      </div>
      <div>
        <p className={TYPE.label}>Pass</p>
        <p className="mt-0.5 text-fs-sm font-semibold text-foreground">{passName}</p>
      </div>
      {facts.length > 0 && (
        <ul className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
          {facts.map(f => (
            <li key={f.key} className="flex items-start gap-2 text-fs-xs">
              <f.Icon className="mt-0.5 size-3.5 shrink-0 text-hero-accent-rule" aria-hidden />
              <span className="text-foreground">{f.text}</span>
            </li>
          ))}
        </ul>
      )}
      {pricing.discountLabel && (
        <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3 text-fs-xs">
          <span className="font-medium text-emerald-700">
            Discount{pricing.couponCode ? ` · ${pricing.couponCode}` : ''}
          </span>
          <span className="font-bold tabular-nums text-emerald-700">{pricing.discountLabel}</span>
        </div>
      )}
      {pricing.taxNote && (
        <p className="border-t border-border/60 pt-3 text-fs-2xs text-muted-foreground">{pricing.taxNote}</p>
      )}
    </div>
  )
}

// ═══ 9 · Estimated completion ═══════════════════════════════════════════════════
// DERIVED, not stored. There is no "estimated time" field in the schema and none was
// invented: this is arithmetic over the real number of visible fields the user must
// fill, at roughly six fields per minute, floored at one minute. If the count is zero
// the caller gets null and the chip is not rendered.

export function estimateMinutes(visibleFieldCount: number): string | null {
  if (visibleFieldCount <= 0) return null
  const mins = Math.max(1, Math.ceil(visibleFieldCount / 6))
  return `${mins} minute${mins === 1 ? '' : 's'}`
}

export { Check, ChevronRight }
