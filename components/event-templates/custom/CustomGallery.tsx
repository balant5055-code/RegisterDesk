'use client'

// Custom Event template — the gallery wall.
//
// 2026-10-31 (owner: "improve the gallery — nice and luxury"). A COUNT-AWARE BENTO instead of a
// flat 3-up grid: the first photograph leads at 2×2, the rest fill the wall around it, and the
// last tile widens so the wall always ends square — no empty cell. Each tile carries a quiet
// number, its caption on a fade when the organizer wrote one, and opens the shared ImageLightbox
// with previous / next (←/→), a counter, and the usual ESC / click-out / focus handling.
// Every image the organizer added is rendered (RD-CUSTOM-AUDIT-02), lazy-loaded.

import { useCallback, useState } from 'react'
import { Maximize2, Images } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { ImageLightbox } from '@/components/event-templates/shared/ui/ImageLightbox'

export interface GalleryPhoto { id: string; url: string; thumb: string; title: string }

// Literal class strings, so Tailwind sees every one.
const SM_COL = ['', 'sm:col-span-1', 'sm:col-span-2', 'sm:col-span-3', 'sm:col-span-4'] as const

/** Grid placement for tile `i` of `n` — phones (2 columns) and sm+ (4 columns). */
function tileSpan(i: number, n: number): string {
  if (i === 0) return 'col-span-2 row-span-2 sm:col-span-2 sm:row-span-2'
  const k = i - 1, m = n - 1
  // Phones: the lead fills the width; an odd last tile widens to close the row.
  const phone = m % 2 === 1 && k === m - 1 ? 'col-span-2' : 'col-span-1'
  // sm+: four tiles sit beside the lead (a 2×2 block); after that, rows of four.
  let sm: string
  if (m === 1)      sm = 'sm:col-span-2 sm:row-span-2'
  else if (m === 2) sm = 'sm:col-span-2'
  else if (m === 3) sm = k === 2 ? 'sm:col-span-2' : SM_COL[1]
  else if (m === 4) sm = SM_COL[1]
  else {
    const r = (m - 4) % 4
    sm = r > 0 && k === m - 1 ? SM_COL[4 - r + 1] : SM_COL[1]
  }
  return cn(phone, sm)
}

export function CustomGallery({ photos }: { photos: GalleryPhoto[] }) {
  const [at, setAt] = useState<number | null>(null)
  const n = photos.length
  const close = useCallback(() => setAt(null), [])
  const prev  = useCallback(() => setAt(i => (i === null ? i : (i - 1 + n) % n)), [n])
  const next  = useCallback(() => setAt(i => (i === null ? i : (i + 1) % n)), [n])

  return (
    <>
      <ul className={cn(
        'grid gap-2.5',
        n === 1 ? 'grid-cols-1' : 'auto-rows-[8.5rem] grid-cols-2 sm:auto-rows-[9.5rem] sm:grid-cols-4',
      )}>
        {photos.map((p, i) => (
          <li key={p.id} className={cn('min-w-0', n > 1 && tileSpan(i, n))}>
            <button
              type="button"
              onClick={() => setAt(i)}
              aria-label={`Open photo ${i + 1} of ${n}${p.title ? ` — ${p.title}` : ''}`}
              className={cn(
                'group relative block w-full cursor-zoom-in overflow-hidden rounded-control bg-surface-3 ring-1 ring-inset ring-border/50',
                'shadow-[0_14px_30px_-24px_rgb(11_21_51_/_0.6)] transition-shadow duration-300 hover:shadow-[0_22px_44px_-26px_rgb(11_21_51_/_0.7)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2',
                n === 1 ? 'aspect-video' : 'h-full',
              )}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={p.thumb}
                alt={p.title}
                loading="lazy"
                className="absolute inset-0 size-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.05] motion-reduce:transition-none"
              />
              {/* A fade that rises on hover (always on for a captioned tile). */}
              <span aria-hidden className={cn(
                'pointer-events-none absolute inset-0 bg-gradient-to-t from-black/60 via-black/10 to-transparent transition-opacity duration-300',
                p.title ? 'opacity-80 group-hover:opacity-100' : 'opacity-0 group-hover:opacity-100',
              )} />
              <span aria-hidden className="absolute left-3 top-3 rounded-pill bg-black/35 px-2 py-0.5 text-[0.625rem] font-semibold tabular-nums tracking-[0.14em] text-white/90 opacity-0 backdrop-blur-sm transition-opacity duration-300 group-hover:opacity-100">
                {String(i + 1).padStart(2, '0')}
              </span>
              <span aria-hidden className="absolute right-3 top-3 flex size-8 items-center justify-center rounded-full bg-white/90 text-hero-ink opacity-0 shadow-md transition-[opacity,transform] duration-300 group-hover:opacity-100 group-hover:scale-100 motion-safe:scale-90">
                <Maximize2 className="size-3.5" />
              </span>
              {p.title && (
                <span className="absolute inset-x-3 bottom-3 line-clamp-2 text-left text-fs-xs font-medium leading-snug text-white">{p.title}</span>
              )}
              {/* The lead tile names the collection. */}
              {i === 0 && n > 1 && !p.title && (
                <span aria-hidden className="absolute bottom-3 left-3 inline-flex items-center gap-1.5 rounded-pill bg-black/40 px-2.5 py-1 text-[0.625rem] font-semibold uppercase tracking-[0.16em] text-white backdrop-blur-md">
                  <Images className="size-3" />
                  {n} photos
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>

      <ImageLightbox
        open={at !== null}
        src={at !== null ? photos[at].url : ''}
        alt={at !== null ? photos[at].title || `Photo ${at + 1}` : ''}
        onClose={close}
        onPrev={n > 1 ? prev : undefined}
        onNext={n > 1 ? next : undefined}
        index={at !== null ? at + 1 : undefined}
        total={n > 1 ? n : undefined}
      />
    </>
  )
}
