// The RegisterDesk MARK on its own — no wordmark, no tagline.
//
// ═══ WHAT CHANGED, AND WHY THIS FILE STILL EXISTS ════════════════════════════
// public/logo/RegisterDesk-Logo.svg used to be a horizontal lockup with the wordmark drawn
// into the artwork (658×127). It is the mark ALONE now. Every public surface therefore moved
// to BrandLockup, which draws that mark beside "RegisterDesk" and the tagline as real text.
//
// This component remains for the ONE surface that is not part of the marketing site: the
// checkout top bar in app/events/[slug]/register. That route is deliberately out of scope for
// the branding pass, so it keeps a mark-only brand rather than silently gaining a tagline in
// a 56px-tall payment header.
//
// ═══ THE INTRINSIC SIZE IS THE BUG THIS FILE HAD ═════════════════════════════
// It once declared width={658} height={127} after the asset was replaced — a 5.18:1 box for a
// square image. `next/image` writes that ratio onto the element, so `h-6 w-auto` reserved
// roughly 124×24px and the mark letterboxed inside it, leaving ~100px of empty bar. The
// numbers below are the file's real viewBox, so the box fits the artwork.
//
// The artwork itself is untouched: no recolour, no filter, no gradient, no shadow, no plate.
//
// ═══ IT LOADS THE SAME CANONICAL MARK AS BrandLockup ═════════════════════════
// One asset, one path: /logo/RegisterDesk-Mark.png (the gradient "RD" ticket, 2026-11-28; it
// replaced the "R" monogram SVG). It once pointed at a derived `-optimized.webp` that is not in
// public/ — that 404 was the broken image in this bar. `unoptimized` emits the file verbatim;
// see the note in BrandLockup.tsx. Only the asset path changed here — the checkout bar's composition, size
// and placement are untouched.

import Link from 'next/link'
import Image from 'next/image'

export function MarketingLogo({
  className = 'h-7 w-auto',
  priority = false,
}: {
  className?: string
  priority?:  boolean
}) {
  return (
    <Link
      href="/"
      aria-label="RegisterDesk home"
      className="inline-flex items-center transition-opacity duration-200 hover:opacity-80"
    >
      <Image
        src="/logo/RegisterDesk-Mark.png"
        // The link carries the accessible name, so a second one here would be announced twice.
        alt=""
        aria-hidden
        // The file's own pixel size (256×256). next/image uses these only for the aspect ratio,
        // which `h-7 w-auto` then resolves the width against.
        width={256}
        height={256}
        // Emitted verbatim, never via /_next/image — see the note in BrandLockup.tsx.
        unoptimized
        priority={priority}
        className={className}
      />
    </Link>
  )
}
