'use client'

// Notification Center — header bell (Phase H.4.3).
//
// Replaces the empty placeholder menu. Shows the live unread badge and a recent
// list from the real inbox (useNotifications), with mark-all-read and a link to
// the full /dashboard/notifications center. Rendering is metadata-driven via the
// catalog iconKey + severity.
//
// Batch 6.1 — NC-1: a failed load shows "couldn't load" + Try again, and the unread count stays UNKNOWN (never "0" /
// "all caught up"); NC-7: below the `sm` breakpoint the panel is pinned inside the viewport (it overflowed the left
// edge at 390 px); NC-8: long unbroken titles wrap; NC-11: each unread item says "Unread" to screen readers.
//
// Phase 7.5 (L-7) — accessibility, same look:
//   • opening moves focus INTO the panel (its heading); Escape closes it and RETURNS focus to the bell; choosing an
//     item or "View all" also returns focus first. A click elsewhere closes it without stealing focus back.
//   • the bell keeps its 32 px look but has a 44 px hit area (an invisible ::before); "Mark all read" and "View all"
//     get ≥ 44 px targets on touch screens.
//   • unread-count CHANGES are announced politely ("3 unread notifications"); "Mark all read" announces its result,
//     and focus moves to the panel heading when that button disappears (focus is never dropped onto <body>).

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { AnimatePresence, motion } from 'framer-motion'
import { Bell, CheckCheck, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { useNotifications, throttledMarkAllMessage } from '@/lib/hooks/useNotifications'
import { categoryMeta } from '@/lib/notifications/inbox/catalog'
import { iconForKey, SEVERITY_ICON, relativeTime } from './notifications/presentation'
import type { NotificationView } from '@/lib/notifications/inbox/types'

const EASE = [0.22, 1, 0.36, 1] as const
const MAX_IN_DROPDOWN = 8

export function NotificationBell() {
  const router = useRouter()
  const { recent, unreadCount, error, markRead, markAllReadOutcome, refresh } = useNotifications()
  const [open, setOpen] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const buttonRef    = useRef<HTMLButtonElement>(null)
  const headingRef   = useRef<HTMLHeadingElement>(null)
  const prevCount    = useRef<number | null>(null)

  /** Close the panel and give focus back to the bell (keyboard / item choice — not an outside click). */
  const closeAndReturnFocus = () => { setOpen(false); buttonRef.current?.focus() }

  useEffect(() => {
    if (!open) return
    headingRef.current?.focus()                          // L-7 — focus moves INTO the panel when it opens
    const onDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); buttonRef.current?.focus() } }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // L-7 — announce unread-count CHANGES (not the first load), politely, without moving focus. Deferred, so no setState
  // runs synchronously in the effect body.
  useEffect(() => {
    const prev = prevCount.current
    prevCount.current = unreadCount
    if (unreadCount === null || prev === null || prev === unreadCount) return
    const t = setTimeout(() => setAnnouncement(unreadCount === 0 ? 'No unread notifications' : `${unreadCount} unread notification${unreadCount === 1 ? '' : 's'}`), 0)
    return () => clearTimeout(t)
  }, [unreadCount])

  function handleOpen(n: NotificationView) {
    if (!n.read) void markRead(n.id)
    closeAndReturnFocus()
    if (n.link) router.push(n.link)
  }

  async function handleMarkAll() {
    headingRef.current?.focus()                          // the button disappears on success: keep focus in the panel
    const o = await markAllReadOutcome()
    setAnnouncement(o.status === 'done' ? 'All notifications marked as read'
      : o.status === 'throttled' ? throttledMarkAllMessage(o.partial)          // RD-SRCH-NTF WP1 — a 429
      : 'Couldn’t mark notifications as read. Nothing was changed.')
  }

  const known = unreadCount !== null
  const badge = known && unreadCount > 9 ? '9+' : String(unreadCount ?? '')
  const shown = recent.slice(0, MAX_IN_DROPDOWN)
  const label = error || !known ? 'Notifications — unread count unavailable' : `Notifications — ${unreadCount} unread`

  return (
    <div ref={containerRef} className="relative">
      {/* L-7 — polite announcements (count changes, mark-all result); always mounted so screen readers are listening */}
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="notification-announcer">{announcement}</span>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? 'notification-bell-panel' : undefined}
        // L-7 — 32 px visual, 44 px hit area (::before extends 6 px on each side)
        className="relative flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors before:absolute before:-inset-1.5 before:content-[''] hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <Bell className="size-[18px]" aria-hidden />
        {known && unreadCount > 0 && (
          <span
            aria-hidden
            className="absolute right-0.5 top-0.5 flex min-w-[14px] items-center justify-center rounded-full bg-primary px-1 text-[8px] font-bold leading-[14px] text-primary-foreground"
          >
            {badge}
          </span>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            variants={{ hidden: { opacity: 0, y: -6, scale: 0.97 }, show: { opacity: 1, y: 0, scale: 1 } }}
            initial="hidden" animate="show" exit="hidden" transition={{ duration: 0.14, ease: EASE }}
            id="notification-bell-panel"
            role="dialog"
            aria-labelledby="notification-bell-heading"
            // NC-7 — phones: fixed and inset from both edges (always inside the viewport); sm and up: anchored as before
            className="fixed inset-x-2 top-16 z-50 overflow-hidden rounded-xl border border-border bg-card shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[22rem]"
          >
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
              <h2 ref={headingRef} id="notification-bell-heading" tabIndex={-1} className="text-[14px] font-semibold text-foreground outline-none">Notifications</h2>
              {!error && known && unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleMarkAll()}
                  className="-my-2 flex items-center gap-1 rounded-md px-1 py-2 text-[13px] font-medium text-primary hover:underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary pointer-coarse:min-h-11"
                >
                  <CheckCheck className="size-3.5" aria-hidden /> Mark all read
                </button>
              )}
            </div>

            {error ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center" role="status">
                <p className="text-[13px] text-muted-foreground">Notifications couldn&rsquo;t be loaded. This doesn&rsquo;t mean there are none.</p>
                <button type="button" onClick={refresh} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[13px] font-medium text-foreground hover:bg-muted">
                  <RefreshCw className="size-3.5" aria-hidden /> Try again
                </button>
              </div>
            ) : (
              <ul aria-label="Recent notifications" className="max-h-80 divide-y divide-border overflow-y-auto">
                {shown.length === 0 && (
                  <li className="px-4 py-8 text-center text-[13px] text-muted-foreground">
                    You&rsquo;re all caught up.
                  </li>
                )}
                {shown.map(n => {
                  const Icon = iconForKey(categoryMeta(n.category).iconKey)
                  return (
                    <li key={n.id}>
                      <button
                        onClick={() => handleOpen(n)}
                        className={cn(
                          'flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50',
                          !n.read && 'bg-primary/[0.03]',
                        )}
                      >
                        <Icon className={cn('mt-0.5 size-4 shrink-0', SEVERITY_ICON[n.severity])} aria-hidden />
                        <span className="min-w-0 flex-1">
                          {!n.read && <span className="sr-only">Unread: </span>}
                          <span className={cn('block text-[13px] leading-snug [overflow-wrap:anywhere]', !n.read ? 'font-semibold text-foreground' : 'text-foreground/90')}>
                            {n.title}
                          </span>
                          <span className="mt-0.5 block truncate text-[12.5px] text-muted-foreground">{n.body}</span>
                          <span className="mt-0.5 block text-[11px] text-muted-foreground/80">{relativeTime(n.createdAt)}</span>
                        </span>
                        {!n.read && <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}

            <div className="border-t border-border px-4 py-2.5">
              <Link
                href="/dashboard/notifications"
                onClick={closeAndReturnFocus}
                className="inline-flex items-center text-[13px] font-medium text-primary hover:underline underline-offset-4 pointer-coarse:min-h-11"
              >
                View all notifications
              </Link>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
