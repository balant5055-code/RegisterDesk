'use client'

import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { CalendarPlus, ChevronDown, Globe, Mail, Download } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { googleCalendarUrl, outlookCalendarUrl } from '@/lib/calendar/ics'
import { stripMarkdown } from './RichText'

// ─── Props ────────────────────────────────────────────────────────────────────

export interface AddToCalendarButtonProps {
  title:       string
  startDate:   string   // YYYY-MM-DD
  endDate:     string   // YYYY-MM-DD
  startTime:   string   // HH:MM or ''
  endTime:     string   // HH:MM or ''
  location:    string
  description: string
  slug:        string   // used to build /api/events/[slug]/calendar.ics
  /** 'light' (default) renders on white/gray backgrounds; 'dark' for zinc-900 heroes. */
  variant?:    'light' | 'dark'
  /** Extra classes merged onto the trigger (tailwind-merge wins) — lets callers align it
   *  with a surrounding button group. Default appearance is unchanged. */
  className?:  string
  /** Which edge of the trigger the menu aligns to. Default 'right' (unchanged); a
   *  trigger at the LEFT of its row (the sports cover) passes 'left' so the menu opens
   *  inward rather than off the left edge of a phone. */
  menuAlign?:  'left' | 'right'
  /** Trigger label (default 'Add to Calendar'). */
  label?:      string
  /** Draw the menu above the whole page instead of inside the trigger's box, so no parent
   *  can clip it or cover it. It opens below the trigger, or above it when there is no room
   *  below, and stays inside the screen. Default off: every other caller is unchanged. */
  floating?:   boolean
}

// ─── Floating placement ───────────────────────────────────────────────────────

/** Gap kept from the edges of the screen. */
const EDGE = 8
/** The fixed site header: the menu never opens underneath it. */
const HEADER = 80

// ─── Component ────────────────────────────────────────────────────────────────

export function AddToCalendarButton({
  title, startDate, endDate, startTime, endTime, location, description, slug, variant = 'light', className, menuAlign = 'right', label = 'Add to Calendar', floating = false,
}: AddToCalendarButtonProps) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  // Close on outside click
  useEffect(() => {
    if (!open) return
    function handler(e: MouseEvent) {
      const t = e.target as Node
      if (ref.current && !ref.current.contains(t) && !menuRef.current?.contains(t)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  // Floating: placed in PAGE coordinates, so the menu scrolls with its trigger.
  const place = useCallback(() => {
    const trigger = ref.current?.getBoundingClientRect()
    const menu    = menuRef.current
    if (!trigger || !menu) return
    const { offsetWidth: w, offsetHeight: h } = menu
    const vw    = document.documentElement.clientWidth
    const below = trigger.bottom + 4
    const above = trigger.top - 4 - h
    const top   = below + h > window.innerHeight - EDGE && above >= HEADER ? above : below
    const left  = menuAlign === 'left' ? trigger.left : trigger.right - w
    menu.style.top  = `${top + window.scrollY}px`
    menu.style.left = `${Math.max(EDGE, Math.min(left, vw - w - EDGE)) + window.scrollX}px`
  }, [menuAlign])

  useLayoutEffect(() => {
    if (!open || !floating) return
    place()
    menuRef.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus({ preventScroll: true })
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open, floating, place])

  // The floating menu sits at the end of the document, so it carries its own keyboard movement.
  function onMenuKey(e: ReactKeyboardEvent) {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])
    const at    = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault()
      ref.current?.querySelector('button')?.focus({ preventScroll: true })
      setOpen(false)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
    }
  }

  // RD-MARKDOWN-01 — calendars show plain text, not the organizer's Markdown markers.
  const calInput = { title, startDate, endDate: endDate || startDate, startTime, endTime, location, description: stripMarkdown(description) }

  const isDark = variant === 'dark'

  const btnCls = cn(
    'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-fs-xs font-semibold transition-colors select-none',
    isDark
      ? 'border-zinc-700 bg-zinc-800 text-zinc-300 hover:border-zinc-600 hover:text-zinc-100'
      : 'border-border bg-background text-muted-foreground hover:border-action/30 hover:text-foreground',
    className,
  )

  const dropdownCls = cn(
    'absolute min-w-[180px] overflow-hidden rounded-xl border shadow-lg',
    // Floating: above the page and the sticky register bar, below the site header (z-100).
    floating ? 'left-0 top-0 z-[90] w-max' : cn('z-50 mt-1', menuAlign === 'left' ? 'left-0' : 'right-0'),
    isDark
      ? 'border-zinc-700 bg-zinc-800'
      : 'border-border bg-card',
  )

  const itemCls = cn(
    'flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-fs-sm font-medium transition-colors',
    floating && 'min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-action',
    isDark
      ? 'text-zinc-300 hover:bg-zinc-700'
      : 'text-foreground hover:bg-muted/60',
  )

  const dividerCls = isDark ? 'border-zinc-700' : 'border-border'

  const menu = open && (
    <div
      ref={menuRef}
      className={dropdownCls}
      role="menu"
      aria-label={floating ? label : undefined}
      onKeyDown={floating ? onMenuKey : undefined}
    >

      {/* Google Calendar */}
      <a
        href={googleCalendarUrl(calInput)}
        target="_blank"
        rel="noopener noreferrer"
        className={itemCls}
        role="menuitem"
        onClick={() => setOpen(false)}
      >
        <Globe className="size-4 shrink-0 text-[#4285f4]" aria-hidden />
        Google Calendar
      </a>

      <div className={cn('border-t', dividerCls)} />

      {/* Outlook */}
      <a
        href={outlookCalendarUrl(calInput)}
        target="_blank"
        rel="noopener noreferrer"
        className={itemCls}
        role="menuitem"
        onClick={() => setOpen(false)}
      >
        <Mail className="size-4 shrink-0 text-[#0078d4]" aria-hidden />
        Outlook Calendar
      </a>

      <div className={cn('border-t', dividerCls)} />

      {/* Download ICS */}
      <a
        href={`/api/events/${slug}/calendar.ics`}
        download={`${slug}.ics`}
        className={itemCls}
        role="menuitem"
        onClick={() => setOpen(false)}
      >
        <Download className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        Download .ics
      </a>
    </div>
  )

  return (
    <div ref={ref} className="relative inline-block">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-haspopup="true"
        aria-expanded={open}
        className={btnCls}
      >
        <CalendarPlus className="size-3.5 shrink-0" aria-hidden />
        {label}
        <ChevronDown className={cn('size-3 shrink-0 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>

      {floating && menu ? createPortal(menu, document.body) : menu}
    </div>
  )
}
