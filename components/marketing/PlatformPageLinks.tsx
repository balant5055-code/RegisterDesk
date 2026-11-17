// ─── The commercial pages, as in-content links (RD-SEO-8B · SEO-03) ─────────────
//
// A SERVER component module. Zero client JavaScript: every link is a plain <a> in the HTML.
//
// ═══ WHY THIS EXISTS ═════════════════════════════════════════════════════════
// The six commercial pages (/event-management-software … /marathon-registration) had no
// server-rendered link from /, /pricing or /about, and the header's Platform dropdown mounts its
// links only while it is open. The owner approved (2026-11-16) a footer Platform line plus
// natural, contextual links from those three pages. This module serves the contextual half.
//
// ═══ ONE SOURCE OF URLS ══════════════════════════════════════════════════════
// Every href comes from the header registry's 'product' menu (content/marketing/navigation.ts) —
// the same entries the header dropdown and the footer Platform line render. Not one URL is typed
// here or by a caller: a page writes its own sentence and asks for a link by registry id.

import Link from 'next/link'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils/cn'
import { container } from '@/lib/ds/containers'
import { PRIMARY_NAV } from '@/content/marketing/navigation'
import { SectionHead } from '@/components/discovery/home/SectionHead'

export type PlatformPageId = 'management' | 'registration' | 'ticketing' | 'booking' | 'checkin' | 'marathon'

export interface PlatformPage { id: string; title: string; description: string; href: string }

/** The commercial pages, in the registry's order. */
export const PLATFORM_PAGES: readonly PlatformPage[] =
  (PRIMARY_NAV.find(m => m.id === 'product')?.groups ?? [])
    .flatMap(g => g.items)
    .map(i => ({ id: i.id, title: i.title, description: i.description ?? '', href: i.href }))

/** A commercial page's href by registry id. Throws at build/render time if the registry loses it. */
export function platformHref(id: PlatformPageId): string {
  const page = PLATFORM_PAGES.find(p => p.id === id)
  if (!page) throw new Error(`content/marketing/navigation.ts has no 'product' item '${id}'`)
  return page.href
}

/** The link style for a link inside running copy: action ink, underline on hover and focus. */
const INLINE =
  'font-medium text-action underline-offset-4 transition-colors hover:underline ' +
  'focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2'

/** A link inside a sentence, to one commercial page. The caller supplies the anchor text. */
export function PlatformLink({ id, children }: { id: PlatformPageId; children: ReactNode }) {
  return <Link href={platformHref(id)} className={INLINE}>{children}</Link>
}

/**
 * The homepage's organizer band: the six pages as a quiet ruled index, each with the registry's
 * own one-line description. Sits after the event sections as the page's closing note to
 * organizers — the homepage stays an attendee discovery page first.
 *
 * Same voice as the footer ledger above which it sits: hairline rules, no cards, no fills, no
 * shadows; the hover hairline grows under the title exactly as the footer's links do.
 */
export function OrganizerPlatformBand() {
  return (
    <section aria-labelledby="organizer-platform-heading" className="pb-16 lg:pb-20">
      <div className={container.page}>
        <div className="border-t border-border/60 pt-10 lg:pt-12">
          <SectionHead
            id="organizer-platform-heading"
            eyebrow="For organizers"
            title="Run your own event on RegisterDesk"
            lede="RegisterDesk is an event registration, ticketing and check-in platform built in India — for conferences and seminars, corporate events, workshops, expos, Rotary and community events, college fests, marathons and sports events, and fundraisers. Creating and publishing an event is free."
            level="secondary"
          />
          <ul className="mx-auto mt-8 grid max-w-5xl grid-cols-1 gap-x-8 sm:grid-cols-2 lg:mt-10 lg:grid-cols-3">
            {PLATFORM_PAGES.map(p => (
              <li key={p.id} className="border-t border-border/50">
                <Link
                  href={p.href}
                  className={cn(
                    'group/l flex min-h-11 flex-col justify-center gap-0.5 py-3.5',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-4',
                  )}
                >
                  <span className="relative w-fit text-fs-sm font-medium text-hero-ink transition-colors duration-200 group-hover/l:text-action">
                    {p.title}
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-x-0 -bottom-px h-px origin-left scale-x-0 bg-action transition-[scale] duration-200 ease-out group-hover/l:scale-x-100 motion-reduce:transition-none"
                    />
                  </span>
                  {p.description ? <span className="text-fs-xs leading-relaxed text-hero-ink-soft">{p.description}</span> : null}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  )
}
