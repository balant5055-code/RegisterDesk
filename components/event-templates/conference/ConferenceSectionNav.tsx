'use client'

// 2026-10-31 · the summit's sticky section bar — Overview · Speakers · Programme · Passes ·
// Venue · FAQ — pinned just under the site header, the current band underlined (picked by
// PAGE POSITION, not list order, so it is right whatever order the bands render in), and a
// "Get passes" action on the right from md. Only bands that actually render are listed.

import { useEffect, useRef, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { EVENT_CONTAINER } from '@/components/event-templates/shared/ui/framework'

export interface ConfNavItem { id: string; label: string }

export function ConferenceSectionNav({ items, showCta }: { items: ConfNavItem[]; showCta: boolean }) {
  const [active, setActive] = useState<string>(items[0]?.id ?? '')
  const listRef = useRef<HTMLUListElement>(null)

  // On a phone the tabs scroll sideways: keep the current one in view. Moves the list only,
  // never the page.
  useEffect(() => {
    const list = listRef.current
    const tab  = list?.querySelector<HTMLElement>('[aria-current]')
    if (!list || !tab || list.scrollWidth <= list.clientWidth) return
    const l = list.getBoundingClientRect(), t = tab.getBoundingClientRect()
    list.scrollTo({ left: list.scrollLeft + t.left - l.left - (l.width - t.width) / 2 })
  }, [active])

  useEffect(() => {
    const onScroll = () => {
      // The band whose top has most recently passed the bar's lower edge.
      const line = 150
      let current = items[0]?.id ?? ''
      let best = -Infinity
      for (const it of items) {
        const el = document.getElementById(it.id)
        if (!el) continue
        const top = el.getBoundingClientRect().top - line
        if (top <= 0 && top > best) { best = top; current = it.id }
      }
      // At the very end of the page a short last band can never reach the line.
      const doc = document.documentElement
      if (doc.scrollHeight > window.innerHeight && window.scrollY + window.innerHeight >= doc.scrollHeight - 2) {
        current = items[items.length - 1]?.id ?? current
      }
      setActive(current)
    }
    const first = setTimeout(onScroll, 0)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => { clearTimeout(first); window.removeEventListener('scroll', onScroll) }
  }, [items])

  if (items.length < 2) return null

  return (
    <nav
      aria-label="Conference sections"
      className="sticky top-[var(--disc-nav-h,4rem)] z-30 mt-8 border-y border-border/70 bg-background/90 backdrop-blur-md"
    >
      <div className={cn(EVENT_CONTAINER, 'flex items-center gap-4')}>
        {/* The faded right edge on narrow screens says "there are more tabs". */}
        <ul
          ref={listRef}
          className="-mb-px -ml-3.5 flex min-w-0 flex-1 overflow-x-auto overflow-y-hidden pr-8 [mask-image:linear-gradient(to_right,black_calc(100%-2.5rem),transparent)] [scrollbar-width:none] sm:-ml-4 lg:pr-0 lg:[mask-image:none] [&::-webkit-scrollbar]:hidden"
        >
          {items.map(it => {
            const on = active === it.id
            return (
              <li key={it.id} className="shrink-0">
                <a
                  href={`#${it.id}`}
                  aria-current={on ? 'true' : undefined}
                  className={cn(
                    'relative inline-flex h-12 items-center px-3.5 text-fs-sm font-semibold transition-colors sm:px-4',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset',
                    on ? 'text-hero-ink' : 'text-muted-foreground hover:text-hero-ink',
                  )}
                >
                  {it.label}
                  <span
                    aria-hidden
                    className={cn('absolute inset-x-3.5 bottom-0 h-0.5 rounded-full transition-opacity sm:inset-x-4', on ? 'opacity-100' : 'opacity-0')}
                    style={{ backgroundImage: 'var(--action-gradient)' }}
                  />
                </a>
              </li>
            )
          })}
        </ul>
        {showCta && (
          <a
            href="#tickets"
            className="hidden h-9 shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] px-4 text-fs-sm font-semibold text-white transition-[filter] hover:brightness-110 md:inline-flex"
            style={{ backgroundImage: 'var(--action-gradient)' }}
          >
            Get passes
            <ArrowRight className="size-3.5" aria-hidden />
          </a>
        )}
      </div>
    </nav>
  )
}
