// ─── RegisterDesk brand lockup ───────────────────────────────────────────────
//
// The ONE public identity: mark, name, tagline, in that spatial relationship.
//
//     [icon]  RegisterDesk
//             POWERING EVENTS. SIMPLIFYING OPERATIONS.
//
// ═══ WHY THIS COMPONENT EXISTS ═══════════════════════════════════════════════
// public/logo/RegisterDesk-Logo.svg used to be a horizontal lockup with the wordmark drawn
// INTO the artwork (658×127). It is the mark ALONE now, so every surface that scaled that file
// to a wordmark's proportions was suddenly rendering a small icon letterboxed inside a wide
// box — the brand name gone. The name and tagline are therefore TEXT now, set in the product's
// own type, and this file is the only place they are written. Nothing else in the public site
// may spell "RegisterDesk" as a logo or repeat the tagline.
//
// ═══ THE ARTWORK IS NOT TOUCHED ══════════════════════════════════════════════
// No recolour, no filter, no gradient, no shadow, no background plate, no CSS reconstruction
// of the mark. It is the source artwork, at its true intrinsic ratio, and only its height is
// set.
//
// ═══ ACCESSIBILITY ═══════════════════════════════════════════════════════════
// The whole lockup is one link to `/` whose accessible name is exactly "RegisterDesk". That
// name comes from the visible wordmark, so the mark is decorative (`alt=""`) and the tagline
// is `aria-hidden` — otherwise a screen reader would announce the brand twice and then read a
// marketing sentence as if it were the destination. There is deliberately no `aria-label` on
// the link: one would silently override the visible text.

import Link from 'next/link'
import Image from 'next/image'
import { cn } from '@/lib/utils/cn'

/** The canonical brand strings. Written once, here, and nowhere else in the public site. */
export const BRAND_NAME = 'RegisterDesk'
export const BRAND_TAGLINE = 'POWERING EVENTS. SIMPLIFYING OPERATIONS.'

/**
 * ═══ THE CANONICAL MARK ══════════════════════════════════════════════════════
 *
 * 2026-11-28 (owner-approved rebrand): the mark is the gradient "RD" ticket with its yellow
 * sparks — `public/logo/RegisterDesk-Mark.png`, 256×256, transparent, the glyph filling the
 * square almost edge to edge (250×229). It is THE asset every surface that draws the mark
 * loads — this lockup on light AND photographic grounds, the dashboard sidebar, and
 * MarketingLogo — and nothing else. It replaced the indigo "R" monogram
 * (`/logo/RegisterDesk-Logo.svg`), which no component references any more.
 *
 * Because it is transparent it needs no per-tone variant: the same file sits on white and on
 * the homepage photograph. (The favicon and app icons are the PLAIN ticket, without the
 * sparks — at 16–48 px the rays read as noise. They live in public/favicon, not here.)
 */
const ICON_SRC = '/logo/RegisterDesk-Mark.png'

/**
 * ═══ WHY `unoptimized` ═══════════════════════════════════════════════════════
 *
 * The mark is a 57 KB first-party PNG already sized for a 2–3× display; routing it through
 * `/_next/image` would only add a request hop and a cache entry per width. `unoptimized` emits
 * `src` verbatim and the static handler serves it.
 *
 * It also keeps this component off the optimizer if the mark ever returns to SVG: that
 * endpoint REFUSES SVG unless `images.dangerouslyAllowSVG` is set, and that global switch must
 * stay off — `images.remotePatterns` admits organiser-supplied hosts, so it would let an uploaded
 * SVG (an active document that can carry script) be served from our own origin.
 *
 * `sizes` is deliberately absent: with no optimizer in the path there is no srcset to steer.
 */
const ICON_UNOPTIMIZED = true

/**
 * The LAYOUT box: the file's own pixel size, 256×256.
 *
 * These reserve the correct box before the image loads, which is what keeps the lockup from
 * shifting mid-load, and they are what `w-auto` resolves the width against. The artwork is
 * square and tightly cropped, so the drawn height IS the glyph's height.
 */
const ICON_W = 256
const ICON_H = 256

export type BrandLockupSize = 'sm' | 'md' | 'lg'

/**
 * Three sizes, one set of proportions.
 *
 * The relationship never changes — only the scale — so the navbar and the footer read as the
 * same identity rather than as two designs. Each step keeps the mark roughly 1.7× the
 * wordmark's cap height and the tagline roughly 0.38× the wordmark, which is what stops it
 * drifting into either "huge icon, tiny text" or "tiny icon, huge text".
 *
 * The tagline sizes are arbitrary values on purpose: the type scale bottoms out at 11px
 * (--fs-2xs), and a 40-character tagline set at 11px would be wider than the navigation it
 * sits beside. 7–8.5px with restrained tracking is small but still read as words; it is never
 * taken below 7px, where it would become texture rather than language.
 */
const SIZES: Record<BrandLockupSize, { icon: string; name: string; tag: string; gap: string }> = {
  // Marketing navbar, marketing footer, mobile drawer.
  sm: {
    // 2026-11-28 — the ticket mark fills its box (the old "R" sat in ~70% of it), so these
    // heights are now the glyph's real height. Raised one step on every size: the homepage mark
    // was drawn at ~28 px of glyph and read as undersized beside the 20 px wordmark.
    icon: 'h-[30px] sm:h-[34px]',
    name: 'text-[16px] sm:text-[17px]',
    tag:  'text-[6.5px] sm:text-[7px] tracking-[0.1em]',
    gap:  'gap-2 sm:gap-2.5',
  },
  // Homepage footer.
  md: {
    icon: 'h-[34px] md:h-[40px]',
    name: 'text-[17px] md:text-[19px]',
    tag:  'text-[7px] md:text-[7.5px] tracking-[0.08em]',
    gap:  'gap-2.5',
  },
  // Homepage navbar — the largest the brand is ever drawn.
  lg: {
    // 46 px wherever the header has room. At lg (1024–1279) the centred primary nav squeezes the
    // left grid column, so the mark stays at 38 px there and never widens the lockup.
    icon: 'h-[38px] md:h-[46px] lg:h-[38px] xl:h-[46px]',
    name: 'text-[18px] md:text-[20px]',
    tag:  'text-[7px] md:text-[7.5px] tracking-[0.08em]',
    gap:  'gap-2.5 md:gap-3',
  },
}

export function BrandLockup({
  size = 'sm',
  className,
  priority = false,
  tone = 'default',
}: {
  size?: BrandLockupSize
  /**
   * 'media' sets the NAME and TAGLINE in the ink-on-media tokens for when the lockup sits
   * directly on photography (the homepage header before it turns solid). The mark itself is
   * never recoloured. Colours transition, so a header changing tone cross-fades.
   */
  tone?: 'default' | 'media'
  /** Layout only — position and spacing. Not for restyling the identity. */
  className?: string
  /** True only where the lockup is above the fold on a landing route. */
  priority?: boolean
}) {
  const s = SIZES[size]

  return (
    <Link
      href="/"
      className={cn(
        'inline-flex shrink-0 items-center transition-opacity duration-200 hover:opacity-80',
        'rounded-none outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2',
        s.gap,
        className,
      )}
    >
      <Image
        src={ICON_SRC}
        // Decorative: the wordmark beside it already names the brand, and a second name here
        // would be announced twice.
        alt=""
        aria-hidden
        width={ICON_W}
        height={ICON_H}
        // See the note on ICON_UNOPTIMIZED: the file is emitted verbatim, never via /_next/image.
        unoptimized={ICON_UNOPTIMIZED}
        // RD-SEO-8D · SEO-04 — `priority` PRELOADS at high fetch priority. The mark is a 57 KB PNG
        // on every tone now (the ~2.4 MB SVG that once made this tone-dependent is gone), so an
        // above-the-fold lockup simply preloads it.
        priority={priority}
        // `w-auto` with the true intrinsic width/height above is what preserves the ratio;
        // only the height is ever set. `max-w-none`: the global `img { max-width: 100% }` makes the
        // mark count as ZERO width when a grid or flex parent measures this lockup, so the header
        // reserved 38 px too little and the tagline ran under the first nav link.
        className={cn('w-auto max-w-none shrink-0', s.icon)}
      />

      {/* 2026-11-10 (owner's reference artwork): a fine vertical rule between the mark and the
          name, in the ink of the wordmark. Drawn BESIDE the artwork, never on it. */}
      <span aria-hidden className={cn('h-6 w-px shrink-0 self-center sm:h-7 md:h-8', tone === 'media' ? 'bg-ink-on-media/50' : 'bg-foreground/60')} />

      {/* The name and the tagline are ONE block, left-aligned to each other, so the tagline
          reads as the line beneath the name rather than as a separate caption floating near
          it. `leading-none` on both keeps that pair tight enough to be one object; the
          wrapper, not a margin, supplies the small space between them. */}
      <span className="flex min-w-0 flex-col justify-center gap-[3px]">
        {/* `leading-none` comes AFTER the font-size class in both spans, deliberately:
            tailwind-merge drops a `leading-*` that precedes a `text-[…]` size, and a lockup
            whose two lines silently inherited normal line-height would sit apart. */}
        {/* 2026-11-10 (owner's reference artwork): a clean semibold sans (owner: "too bold" — was extrabold) — "Register" in the
            ink, "Desk" in the brand's indigo→violet. The two halves are adjacent inline spans
            with no space between them, so the accessible name is still "RegisterDesk". */}
        <span className={cn(s.name, 'font-semibold tracking-[-0.02em] transition-colors duration-300', tone === 'media' ? 'text-ink-on-media' : 'text-foreground', 'leading-none')}>
          {BRAND_NAME.slice(0, 8)}<span className="bg-clip-text text-transparent" style={{ backgroundImage: 'linear-gradient(90deg, var(--action), var(--action-end))' }}>{BRAND_NAME.slice(8)}</span>
        </span>
        <span
          aria-hidden
          className={cn(s.tag, 'mt-[3px] font-medium uppercase whitespace-nowrap transition-colors duration-300', tone === 'media' ? 'text-ink-on-media-muted' : 'text-muted-foreground', 'leading-none')}
        >
          {BRAND_TAGLINE}
        </span>
        {/* The swoosh under the tagline: a thin tapered brand-violet stroke. */}
        <svg aria-hidden viewBox="0 0 200 10" preserveAspectRatio="none" className="ml-[14%] mt-[1px] h-[3px] w-[72%] text-action-end md:h-[4px]">
          <path d="M0 9.5 C 55 2.5, 130 0.5, 200 2.2 C 130 1.8, 55 4.5, 0 9.5 Z" fill="currentColor" />
        </svg>
      </span>
    </Link>
  )
}
