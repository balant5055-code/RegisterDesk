'use client'

// RD-EVENT-02 §4 · The events tab bar — a complete APG tab pattern.
//
// The previous bar carried `role="tablist"`, `role="tab"` and `aria-selected` but no
// panel, no `aria-controls` and no keyboard model, so a screen reader announced "tab 1 of
// 4, selected" about a relationship that did not exist. Incomplete ARIA is worse than
// none, so this either implements the pattern properly or does not claim it.
//
// It is deliberately NOT built on components/admin/FilterTabs: that component is a
// segmented pill control for admin lists, it carries the SAME missing-panel defect, and
// it is shared — changing it to fix this page would reach into the admin surface.

import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils/cn'
import type { EventListingTabKey } from '@/lib/events/listingTabs'
import { actionRequiredLabel } from '@/lib/events/eventContext'

export interface EventsTab {
  key:   EventListingTabKey
  label: string
  /**
   * Events in this tab waiting on the organizer (Action Required). Renders a quiet static dot
   * with the count in screen-reader text; 0 / absent renders nothing.
   */
  attention?: number
  /**
   * RD-EVENTS-TABS-02 · the tab's TOTAL over the whole dataset (/api/organizer/events/counts),
   * never the loaded page. `undefined` = not known (loading or failed) and renders nothing,
   * so a count is never guessed. `countIsLowerBound` appends "+" (the counts scan was capped).
   */
  count?: number
  countIsLowerBound?: boolean
}

/** Stable ids so `aria-controls` / `aria-labelledby` point at real elements. */
export const tabId      = (key: string) => `events-tab-${key}`
export const tabPanelId = (key: string) => `events-tabpanel-${key}`

export function EventsTabs({ tabs, active, onChange, className }: {
  tabs:      readonly EventsTab[]
  active:    EventListingTabKey
  onChange:  (key: EventListingTabKey) => void
  className?: string
}) {
  const listRef   = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  // ONE row, always: the seven tabs never wrap. Where they cannot all fit (a phone), the strip
  // scrolls and a soft right-edge fade says there is more — shown ONLY while content is actually
  // hidden to the right, so it never decorates a bar that fits. ResizeObserver fires on observe,
  // so there is no synchronous setState in the effect body.
  const [moreRight, setMoreRight] = useState(false)
  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => setMoreRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1)
    const ro = new ResizeObserver(update)
    ro.observe(el)
    el.addEventListener('scroll', update, { passive: true })
    return () => { ro.disconnect(); el.removeEventListener('scroll', update) }
  }, [tabs])

  // The selected tab is always visible — a deep link to Archived on a phone must not open on a
  // tab scrolled out of view.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLButtonElement>(`#${CSS.escape(tabId(active))}`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    // `tabs` too (RD-EVENTS-TABS-02): the count badges arrive after first paint and widen every
    // tab, which pushes a selected tab back out of view — re-reveal it once they land.
  }, [active, tabs])

  /**
   * Arrow/Home/End move focus AND selection, which is the APG's automatic-activation
   * variant. It suits this bar because selecting a tab is cheap and reversible, and
   * because it matches what the mouse already does.
   */
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const i = tabs.findIndex(t => t.key === active)
    if (i < 0) return

    let next: number | null = null
    switch (e.key) {
      case 'ArrowRight': next = (i + 1) % tabs.length; break
      case 'ArrowLeft':  next = (i - 1 + tabs.length) % tabs.length; break
      case 'Home':       next = 0; break
      case 'End':        next = tabs.length - 1; break
      default: return
    }

    e.preventDefault()
    const key = tabs[next].key
    onChange(key)
    // Focus follows selection, or the keyboard user would be arrowing through tabs while
    // their focus ring stayed behind on the old one.
    listRef.current?.querySelector<HTMLButtonElement>(`#${CSS.escape(tabId(key))}`)?.focus()
  }

  return (
    // 2026-09-29 luxury pass: a segmented control on a quiet track instead of an
    // underlined strip, so it can share one toolbar row with the search field.
    // RD-EVENTS-TABS-02 · seven tabs with counts need ~1000px, more than the content column has
    // at tablet/laptop widths. So from lg the strip FILLS the row beside a fixed-width search and
    // SHRINKS (min-w-0 + flex-1): whatever does not fit scrolls inside it under the fade cue below,
    // and nothing is ever clipped. Below lg the toolbar stacks and the strip is full width.
    <div className={cn('relative w-full min-w-0 lg:flex-1', className)}>
      <div ref={scrollRef} className="w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <div
        ref={listRef}
        role="tablist"
        aria-label="Event lifecycle"
        onKeyDown={onKeyDown}
        // Full width with equal segments on a phone; hugs its labels from md up. `flex-nowrap`:
        // never two rows.
        className="flex w-full flex-nowrap gap-0.5 rounded-control border border-border/80 bg-muted/40 p-1 md:inline-flex md:w-auto"
      >
        {tabs.map(t => {
          const selected = t.key === active
          return (
            <button
              key={t.key}
              id={tabId(t.key)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={tabPanelId(t.key)}
              // Roving tabindex: one stop for the whole bar, then arrows inside it.
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(t.key)}
              className={cn(
                'inline-flex min-h-11 flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap sm:min-h-9 md:flex-none rounded-[calc(var(--radius-control)-2px)] px-3 lg:px-3.5 text-fs-sm font-medium transition-[color,background-color,box-shadow] duration-150',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                // `--primary-text` rather than `--primary`: the brand pink measures 4.27:1
                // as TEXT on a light ground, and this token is the darkened pair the design
                // system already added for exactly that case.
                selected
                  ? 'bg-card font-semibold text-[color:var(--primary-text)] shadow-[0_1px_2px_rgb(15_23_42_/_0.08)] ring-1 ring-inset ring-border/60'
                  : 'text-muted-foreground hover:bg-card/60 hover:text-foreground',
              )}
            >
              {t.label}
              {t.count !== undefined && (
                <>
                  <span
                    data-testid={`events-tab-count-${t.key}`}
                    aria-hidden
                    className={cn(
                      'min-w-5 rounded-pill px-1.5 text-center text-fs-2xs font-semibold leading-5 tabular-nums',
                      selected ? 'bg-muted text-foreground' : 'bg-muted/70 text-muted-foreground',
                    )}
                  >
                    {t.count.toLocaleString('en-IN')}{t.countIsLowerBound ? '+' : ''}
                  </span>
                  <span className="sr-only">, {t.count}{t.countIsLowerBound ? ' or more' : ''} {t.count === 1 ? 'event' : 'events'}</span>
                </>
              )}
              {(t.attention ?? 0) > 0 && (
                <>
                  <span data-testid={`events-tab-attention-${t.key}`} aria-hidden className="size-1.5 shrink-0 rounded-pill bg-warning ring-2 ring-warning/20" />
                  <span className="sr-only"> ({actionRequiredLabel(t.attention ?? 0)})</span>
                </>
              )}
            </button>
          )
        })}
      </div>
      </div>
      {moreRight && (
        <span
          data-testid="events-tabs-more"
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-0 w-10 rounded-r-control bg-gradient-to-l from-background via-background/70 to-transparent"
        />
      )}
    </div>
  )
}
