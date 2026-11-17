'use client'

// ─── VideoFacade — a click-to-load video embed (RD-SEO-8D · SEO-25) ───────────────────────────────
//
// The event pages mounted the organizer's YouTube / Vimeo <iframe> as soon as the page rendered.
// An embedded player is a document of its own: ~1 MB of third-party script, plus the provider's
// cookies, requested on page load whether or not anyone presses play — and two of the four call
// sites had no `loading="lazy"` at all, so they loaded even far below the fold.
//
// This renders the player's exact footprint as a native <button> (keyboard: Tab, then Enter or
// Space; touch: one tap). Nothing is requested from the video host until it is activated — not even
// a thumbnail, deliberately: fetching one from the provider's image CDN would itself be a third-party
// request on load. Activating mounts the real iframe with autoplay, so one press still starts the
// video, and moves focus into the player.
//
// The caller passes the SAME embed URL it used for the iframe (getVideoEmbed), and the class that
// sizes the box (the facade and the player occupy the identical box, so nothing shifts on activation).

import { useEffect, useRef, useState } from 'react'
import { Play } from 'lucide-react'
import { cn } from '@/lib/utils/cn'

export function VideoFacade({ src, title, className, allow }: {
  /** The embed URL (getVideoEmbed output). */
  src:        string
  /** The video's accessible name; the button reads "Play <title>". */
  title:      string
  /** Sizing for BOTH states (e.g. `absolute inset-0 size-full` or `aspect-video w-full`). */
  className?: string
  /** The iframe `allow` list, unchanged from the call site. */
  allow?:     string
}) {
  const [active, setActive] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => { if (active) frame.current?.focus() }, [active])

  if (active) {
    const auto = `${src}${src.includes('?') ? '&' : '?'}autoplay=1`
    return (
      <iframe
        ref={frame}
        src={auto}
        title={title}
        className={cn('border-0', className)}
        allow={allow ?? 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture'}
        allowFullScreen
      />
    )
  }
  return (
    <button
      type="button"
      onClick={() => setActive(true)}
      aria-label={`Play ${title}`}
      className={cn(
        'group flex cursor-pointer items-center justify-center bg-hero-ink text-white',
        'bg-[radial-gradient(60%_80%_at_50%_40%,rgb(var(--action-rgb)_/_0.35),transparent_70%)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white',
        className,
      )}
    >
      <span className="flex flex-col items-center gap-3">
        <span
          aria-hidden
          className="flex size-16 items-center justify-center rounded-full bg-white/95 text-hero-ink shadow-[0_12px_30px_-10px_rgb(0_0_0_/_0.6)] transition-transform duration-200 group-hover:scale-105 motion-reduce:transform-none sm:size-[4.5rem]"
        >
          <Play className="ml-1 size-7 fill-current" strokeWidth={1.5} />
        </span>
        <span className="text-fs-sm font-semibold text-white/90">Play video</span>
      </span>
    </button>
  )
}
