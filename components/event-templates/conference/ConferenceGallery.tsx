'use client'

// 2026-10-31 · the summit's GALLERY — the shared gallery's own heading and spacing did not
// match the rest of the page. A bento grid (the first picture large) of up to five photos,
// "+N" on the last tile when there are more, and a lightbox (Esc / ← →) over all of them.

import { useCallback, useEffect, useState } from 'react'
import { X, ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import type { MediaAsset } from '@/components/wizard/eventDetailsConfig'
import { ConfSection, SectionHead, Aside, HEAD_GAP, type Tone } from './editorial/primitives'

/** Five fill the bento exactly (one large + four); a sixth sat alone on a row of its own. */
const SHOWN = 5

export function ConferenceGallery({ gallery, index, tone = 'white' }: { gallery: MediaAsset[]; index?: number; tone?: Tone }) {
  const images = gallery.filter(a => a.value?.trim())
  const [open, setOpen] = useState<number | null>(null)

  const close = useCallback(() => setOpen(null), [])
  const step  = useCallback((d: number) => setOpen(i => (i === null ? i : (i + d + images.length) % images.length)), [images.length])

  useEffect(() => {
    if (open === null) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
      else if (e.key === 'ArrowRight') step(1)
      else if (e.key === 'ArrowLeft') step(-1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, close, step])

  if (!images.length) return null
  const shown = images.slice(0, SHOWN)
  const more  = images.length - shown.length

  return (
    <ConfSection id="gallery" tone={tone}>
      <SectionHead
        index={index}
        kicker="Gallery"
        title="Moments from the conference"
        aside={<Aside>{images.length} {images.length === 1 ? 'photo' : 'photos'}</Aside>}
      />

      {/* The layout follows the count: one wide picture, two halves, a feature + two, then
          the bento from four — never a half-empty row. */}
      <ul className={cn(HEAD_GAP, 'grid gap-3 sm:gap-4',
        shown.length === 1 ? 'grid-cols-1 auto-rows-[14rem] sm:auto-rows-[22rem]'
          : shown.length === 2 ? 'grid-cols-2 auto-rows-[10rem] sm:auto-rows-[18rem]'
          : shown.length === 3 ? 'grid-cols-2 auto-rows-[8.5rem] sm:auto-rows-[11rem] lg:grid-cols-3'
          : 'grid-cols-2 auto-rows-[8.5rem] sm:auto-rows-[10rem] lg:grid-cols-4 lg:auto-rows-[11rem]')}>
        {shown.map((img, i) => {
          const last = i === shown.length - 1 && more > 0
          return (
            <li key={img.value + i} className={cn(i === 0 && shown.length >= 3 && 'col-span-2 row-span-2', i === 0 && shown.length === 3 && 'lg:col-span-2',
              // Four: the last one is wide, so the bento has no hole.
              i === 3 && shown.length === 4 && 'col-span-2')}>
              <button
                type="button"
                onClick={() => setOpen(i)}
                aria-label={last ? `View all ${images.length} photos` : `View photo ${i + 1}`}
                className="group relative size-full overflow-hidden rounded-panel bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.value} alt="" loading="lazy" className="absolute inset-0 size-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.04]" />
                {last && (
                  <span className="absolute inset-0 flex items-center justify-center bg-hero-ink/70 text-fs-2xl font-semibold text-white">+{more + 1}</span>
                )}
              </button>
            </li>
          )
        })}
      </ul>

      {open !== null && (
        <div role="dialog" aria-modal="true" aria-label="Photo viewer" className="fixed inset-0 z-[80] flex items-center justify-center bg-black/90 p-4" onClick={close}>
          {/* RD-SEO-8D · SEO-38 — the enlarged photo IS the dialog's content, so it needs a text
              alternative (it had alt=""). The stored record carries only a file name, which is not
              a description, so the alt states what is verifiably true: which conference photo it is.
              The grid thumbnails keep alt="": their buttons already carry "View photo N". */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={images[open]!.value} alt={`Conference photo ${open + 1} of ${images.length}`} className="max-h-[85vh] max-w-full rounded-panel object-contain" onClick={e => e.stopPropagation()} />
          <p className="absolute bottom-5 left-1/2 -translate-x-1/2 text-fs-sm tabular-nums text-white/70">{open + 1} / {images.length}</p>
          <button type="button" aria-label="Close" onClick={close} className="absolute right-4 top-4 flex size-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20">
            <X className="size-5" aria-hidden />
          </button>
          {images.length > 1 && (
            <>
              <button type="button" aria-label="Previous photo" onClick={e => { e.stopPropagation(); step(-1) }} className="absolute left-3 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20">
                <ChevronLeft className="size-5" aria-hidden />
              </button>
              <button type="button" aria-label="Next photo" onClick={e => { e.stopPropagation(); step(1) }} className="absolute right-3 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20">
                <ChevronRight className="size-5" aria-hidden />
              </button>
            </>
          )}
        </div>
      )}
    </ConfSection>
  )
}
