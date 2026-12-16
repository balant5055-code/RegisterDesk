'use client'

// Custom Event template — the hero poster, framed like a gallery piece, and enlargeable.
//
// 2026-10-31 (owner: "the banner should have an option to enlarge nicely"). The poster sits on
// a double mat (a bronze-edged outer frame, a white inner mat) with a second sheet offset behind
// it, lifts a touch on hover, and opens in the shared ImageLightbox — the same accessible viewer
// (ESC / click-out, focus trap, scroll lock) the other templates use — from a click anywhere on
// it or from the "Enlarge" pill. Shown whole, never cropped.

import { useEffect, useRef, useState } from 'react'
import { ImageOff, Maximize2 } from 'lucide-react'
import { ImageLightbox } from '@/components/event-templates/shared/ui/ImageLightbox'
// RD-SEO-8F.2 · SEO-32 — a known size reserves the poster's box before it loads; unknown renders exactly as before.
import { imageDimensionAttrs, type ImageDimensions } from '@/lib/media/imageDimensions'

export function CustomPoster({ src, title, dims }: { src: string; title: string; dims?: ImageDimensions | null }) {
  const [open, setOpen] = useState(false)
  // RD-POSTER-01 — a poster URL that is well-formed but does not load (deleted / moved object, host down)
  // used to leave a broken image showing only its alt text. It now shows a labelled "Poster unavailable"
  // plate in the same frame. The error is not swallowed: it is said on the page and logged once.
  const [failed, setFailed] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const alt = `${title} — event poster`

  // The server-rendered <img> can fail BEFORE hydration attaches onError; catch that on mount.
  useEffect(() => {
    const img = imgRef.current
    if (img && img.complete && img.naturalWidth === 0) setFailed(true)
  }, [src])
  useEffect(() => {
    if (failed) console.warn('[CustomPoster] event poster failed to load', { src: src.slice(0, 200) })
  }, [failed, src])

  if (failed) {
    return (
      <div role="img" aria-label={`${title} — poster unavailable`} className="rounded-surface border border-hero-accent-rule/25 bg-gradient-to-b from-surface-3/80 to-surface-3/30 p-2 sm:p-2.5">
        <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-3 rounded-control border border-border/60 bg-card px-8 text-center">
          <ImageOff aria-hidden className="size-6 text-hero-accent-rule" />
          <span className="font-display text-fs-md text-hero-ink">{title}</span>
          <span className="text-fs-xs text-muted-foreground">Poster unavailable</span>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="group relative">
        {/* The second sheet behind the frame — a quiet stacked-print depth. */}
        <span aria-hidden className="absolute inset-0 translate-x-2.5 translate-y-2.5 rounded-surface border border-hero-accent-rule/20 bg-surface-3/70 transition-transform duration-500 ease-out group-hover:translate-x-3.5 group-hover:translate-y-3.5 motion-reduce:transition-none" />

        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`Enlarge the ${title} poster`}
          className="relative block w-full cursor-zoom-in rounded-surface border border-hero-accent-rule/35 bg-card p-2 text-left shadow-[0_34px_70px_-44px_rgb(11_21_51_/_0.6)] transition-[transform,box-shadow] duration-500 ease-out hover:-translate-y-1 hover:shadow-[0_44px_80px_-44px_rgb(11_21_51_/_0.7)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-4 motion-reduce:transition-none motion-reduce:hover:translate-y-0 sm:p-2.5"
        >
          <span className="relative block overflow-hidden rounded-control bg-surface-3/40 ring-1 ring-inset ring-border/50">
            {/* eslint-disable-next-line @next/next/no-img-element -- organizer artwork of arbitrary aspect; shown whole */}
            <img
              ref={imgRef}
              src={src}
              onError={() => setFailed(true)}
              alt={alt}
              {...imageDimensionAttrs(dims)}
              className="mx-auto block h-auto max-h-[26rem] w-full object-contain transition-transform duration-700 ease-out group-hover:scale-[1.015] motion-reduce:transition-none"
              fetchPriority="high"
            />
            {/* A soft vignette rises on hover so the pill reads over any artwork. */}
            <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/35 to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100" />
            <span
              aria-hidden
              className="absolute bottom-3 right-3 inline-flex items-center gap-1.5 rounded-pill border border-white/40 bg-black/45 px-3 py-1.5 text-fs-2xs font-semibold uppercase tracking-[0.14em] text-white shadow-lg backdrop-blur-md transition-[background-color,transform] duration-300 group-hover:scale-105 group-hover:bg-black/65"
            >
              <Maximize2 className="size-3" />
              Enlarge
            </span>
          </span>
        </button>
      </div>

      <ImageLightbox
        open={open}
        src={src}
        alt={alt}
        onClose={() => setOpen(false)}
        downloadHref={src}
        downloadName={`${title} poster`}
      />
    </>
  )
}
