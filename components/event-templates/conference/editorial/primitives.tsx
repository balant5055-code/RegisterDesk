// ─── The conference "summit" system ─────────────────────────────────────────
//
// CONFERENCE-ONLY. 2026-10-31 (owner: "it looks like the custom template — I need a
// UNIQUE design for conferences"). The custom template is a white invitation: serif
// titles, bronze rules, a sticky admission card. The conference page is a SUMMIT instead:
//
//   · a dark, stage-lit cover and a dark "on stage" speakers band — the page alternates
//     ink and light bands (tone: 'ink' | 'white' | 'paper'), like a keynote hall,
//   · bold SANS titles with a large OUTLINED section numeral beside them, and an indigo
//     kicker — no serif, no bronze rule,
//   · a sticky section bar (Overview · Speakers · Programme · Passes · Venue · FAQ),
//   · conference objects as the compositions: a timetable with a column per day, passes
//     as lanyard badges, the venue as a full-width map with a floating card.
//
// Directive-free: pure presentational pieces, usable from server and client sections.

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils/cn'
import { EVENT_CONTAINER, SECTION_SCROLL_MT } from '@/components/event-templates/shared/ui/framework'

/** Anchor offset: clears the site header AND the sticky section bar. */
export const CONF_SCROLL_MT = cn(SECTION_SCROLL_MT, 'scroll-mt-[calc(var(--disc-nav-h,4.5rem)+3rem)]')

/** Band rhythm — 48 / 56 / 72px (2026-10-31: was 56/72/96 — 192px between bands read as bulky). */
export const CONF_BAND = 'py-12 sm:py-14 lg:py-[4.5rem]'

/** The ONE gap between a band's heading and its content. */
export const HEAD_GAP = 'mt-8 sm:mt-10'

export type Tone = 'white' | 'paper' | 'ink'

// Type roles (sans throughout — the summit voice).
export const FIELD   = 'text-fs-2xs font-semibold uppercase tracking-[0.14em] text-muted-foreground'
export const ITEM    = 'text-fs-md font-semibold leading-snug text-hero-ink'
export const VALUE   = 'text-fs-md font-semibold leading-snug text-hero-ink'
export const NUM     = 'font-semibold leading-none tabular-nums tracking-[-0.03em]'
export const BODY    = 'text-fs-base leading-relaxed text-hero-ink-soft'
export const CAPTION = 'text-fs-xs leading-relaxed text-muted-foreground'

/** On a dark band. */
export const ON_INK       = 'text-ink-on-media'
export const ON_INK_SOFT  = 'text-ink-on-media/70'
export const ON_INK_FIELD = 'text-fs-2xs font-semibold uppercase tracking-[0.14em] text-ink-on-media/55'

/** A card on a light band. */
export const CARD = 'rounded-panel border border-border/70 bg-card shadow-[0_1px_2px_rgb(15_23_42_/_0.04)]'
/** A glass card on a dark band. */
export const GLASS = 'rounded-panel border border-white/10 bg-white/[0.04]'

export const OUTLINE_ACTION =
  'inline-flex h-11 items-center justify-center gap-2 rounded-[var(--radius-control)] border border-border/80 bg-card px-4 text-fs-sm font-semibold text-hero-ink transition-colors hover:border-action/40 hover:text-action focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2'

export const INK_ACTION =
  'inline-flex h-11 items-center justify-center gap-2 rounded-[var(--radius-control)] bg-hero-ink px-4 text-fs-sm font-semibold text-ink-on-media transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2'

/** `01` for 0. */
export const idx = (n: number) => String(n + 1).padStart(2, '0')

/** A short gradient bar — the summit's accent mark. */
export function Bar({ className }: { className?: string }) {
  return <span aria-hidden className={cn('block h-1 w-10 rounded-full', className)} style={{ backgroundImage: 'var(--action-gradient)' }} />
}

/** One band. */
export function ConfSection({
  id, tone = 'white', className, containerClassName, children,
}: {
  id?:                 string
  tone?:               Tone
  className?:          string
  containerClassName?: string
  children:            ReactNode
}) {
  return (
    <section
      id={id}
      className={cn(
        // `clip`, not `hidden`: `hidden` makes the band a scroll container, which switched off
        // position:sticky inside it ("At a glance") and cut off anything reaching past its edge.
        CONF_SCROLL_MT, CONF_BAND, 'relative overflow-x-clip',
        tone === 'ink'   && 'bg-hero-ink text-ink-on-media',
        tone === 'paper' && 'bg-surface-3/60',
        tone === 'white' && 'bg-background',
        className,
      )}
    >
      {tone === 'ink' && (
        // Stage light: two soft indigo/violet pools, never a flat block of colour.
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(50%_60%_at_85%_0%,rgb(var(--action-rgb)_/_0.28),transparent_70%),radial-gradient(40%_50%_at_0%_100%,rgb(var(--action-end-rgb)_/_0.18),transparent_70%)]" />
      )}
      <div className={cn(EVENT_CONTAINER, 'relative', containerClassName)}>{children}</div>
    </section>
  )
}

/**
 * The heading for every band — an OUTLINED numeral beside a kicker and a bold sans title:
 *
 *    ┌──┐   SPEAKERS
 *    │04│   The voices on stage                          aside
 *    └──┘   A sentence on a reading measure.
 */
export function SectionHead({
  index, kicker, title, lead, aside, tone = 'white', align = 'left', className,
}: {
  index?:     number
  kicker:     string
  title:      string
  lead?:      ReactNode
  aside?:     ReactNode
  tone?:      Tone
  align?:     'left' | 'center'
  className?: string
}) {
  const dark = tone === 'ink'
  return (
    <header className={cn(
      'flex flex-col gap-5',
      align === 'center' ? 'items-center text-center' : 'sm:flex-row sm:items-end sm:justify-between sm:gap-10',
      className,
    )}>
      <div className={cn('flex min-w-0 gap-4 sm:gap-5', align === 'center' ? 'flex-col items-center' : 'items-start')}>
        {index !== undefined && (
          <span
            aria-hidden
            className={cn(
              'select-none text-[2.5rem] font-semibold leading-[0.85] tabular-nums tracking-[-0.04em] text-transparent sm:text-[3.25rem]',
              dark ? '[-webkit-text-stroke:1px_rgb(255_255_255_/_0.35)]' : '[-webkit-text-stroke:1px_rgb(var(--action-rgb)_/_0.45)]',
            )}
          >
            {idx(index)}
          </span>
        )}
        <div className="min-w-0">
          <p className={cn('text-fs-2xs font-semibold uppercase tracking-[0.2em]', dark ? 'text-ink-on-media/70' : 'text-action')}>
            {kicker}
          </p>
          <h2 className={cn(
            'mt-1.5 max-w-[24ch] text-balance text-fs-2xl font-semibold leading-[1.1] tracking-[-0.025em] sm:text-fs-3xl lg:text-[2.25rem]',
            dark ? 'text-ink-on-media' : 'text-hero-ink',
          )}>
            {title}
          </h2>
          {lead && (
            <div className={cn(
              'mt-2.5 max-w-[60ch] text-fs-base leading-relaxed',
              dark ? 'text-ink-on-media/70' : 'text-hero-ink-soft',
              align === 'center' && 'mx-auto',
            )}>
              {lead}
            </div>
          )}
        </div>
      </div>
      {aside && <div className="shrink-0 sm:pb-1">{aside}</div>}
    </header>
  )
}

/** A quiet count or state for a SectionHead `aside`. */
export function Aside({ children, tone = 'white' }: { children: ReactNode; tone?: Tone }) {
  return (
    <p className={cn(
      'inline-flex items-center gap-2 rounded-[var(--radius-control)] border px-3 py-1.5 text-fs-2xs font-semibold uppercase tracking-[0.14em]',
      tone === 'ink' ? 'border-white/15 text-ink-on-media/80' : 'border-border/80 bg-card text-hero-ink-soft',
    )}>
      <span aria-hidden className="size-1.5 rounded-full bg-action" />
      {children}
    </p>
  )
}

/** Initials for a person or organisation with no picture. */
export function initialsOf(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || '?'
}
