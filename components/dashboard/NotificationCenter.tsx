'use client'

// Notification Center — full feed (Phase H.4.3).
//
// The organizer's inbox of platform events: category + event filters, search,
// unread toggle, infinite scroll, mark-read / mark-all, and deep-link to each
// destination. Data comes from the permission-gated feed API; rendering is
// metadata-driven via the catalog.
//
// Batch 6.1:
//   NC-1  a failed load is its own state ("couldn't load" + Try again), never "Nothing here yet" / 0 unread; mark-read
//         and mark-all-read roll back when the server did not confirm.
//   NC-4  the chips are exactly the categories the SERVER says this caller may see (`visibleCategories`).
//   NC-6  a filtered page that is empty or short while more exists further back says so ("none in the most recent
//         ones checked") with Load more, instead of the empty-inbox message.
//   NC-8  long unbroken titles / bodies / event names wrap inside the card.
//   NC-10 only the newest request may update the list (a slower older response is discarded).
//   NC-11 chips expose aria-pressed; unread items say "Unread" to screen readers; loading is a labelled status.
//
// Batch 7.4 (M-1) — a filter change can no longer mix two filters' results: the list carries the filter key it was
// loaded for and its own cursor; "load more" is refused while a reset is in flight or for a list of another key; a
// page is appended only to the list it was requested for; and the previous filter's items are not shown under the new
// filter (rules: ./notifications/feedPaging).
//
// Phase 7.5 (L-7) — accessibility, same look on desktop: on touch screens (pointer: coarse) every control — category
// chips, the unread-only checkbox, the event picker, search, Mark all read, Try again, Load more — is at least 44 px
// tall; "Mark all read" announces its result and keeps focus on the page heading when the button disappears.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Bell, CheckCheck, Loader2, RefreshCw, Search } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import {
  fetchNotifications, markNotificationRead, markAllNotificationsReadOutcome, isThrottledFeed, throttledMarkAllMessage,
} from '@/lib/hooks/useNotifications'
import { categoryMeta } from '@/lib/notifications/inbox/catalog'
import { iconForKey, SEVERITY_ICON, SEVERITY_DOT, relativeTime } from './notifications/presentation'
import type { NotificationCategory, NotificationView } from '@/lib/notifications/inbox/types'
import { feedFilterKey, moreRequest, applyPage, shownList, type FeedList, type FeedRequest } from './notifications/feedPaging'

const PAGE = 20

export function NotificationCenter() {
  const router = useRouter()

  // M-1 — ONE loaded list, tagged with the filter key it was loaded for and carrying its own cursor
  const [list, setList]             = useState<FeedList | null>(null)
  const [unreadCount, setUnreadCount] = useState(0)
  const [loading, setLoading]       = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [failed, setFailed]         = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [visible, setVisible]       = useState<NotificationCategory[] | null>(null)
  const [announcement, setAnnouncement] = useState('')     // L-7 — polite status for screen readers
  const headingRef = useRef<HTMLHeadingElement>(null)

  const [category, setCategory] = useState<NotificationCategory | null>(null)
  const [eventId, setEventId]   = useState<string | null>(null)
  const [unread, setUnread]     = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch]     = useState('')

  // NC-10 — every load takes a ticket; only the newest ticket may write state
  const seqRef = useRef(0)
  // M-1 — the list as last committed (read synchronously by "load more"), and the key of a reset still in flight
  const listRef = useRef<FeedList | null>(null)
  const resetKeyRef = useRef<string | null>(null)
  const key = feedFilterKey({ category, eventId, search, unread })

  // Debounce the search box.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 200)
    return () => clearTimeout(t)
  }, [searchInput])

  // await-first so no setState runs synchronously in the effect that calls it.
  const load = useCallback(async (reset: boolean) => {
    // M-1 — a reset is marked in flight SYNCHRONOUSLY, before anything else can run; "load more" is decided from the
    // list's own key + cursor, never from a cursor or `hasMore` left over from another filter. A refused "load more"
    // takes no ticket, so it can never supersede (and discard) the reset.
    let req: FeedRequest | null
    if (reset) { req = { key, reset: true, cursor: null }; resetKeyRef.current = key }
    else req = moreRequest(listRef.current, key, resetKeyRef.current !== null)
    if (!req) { setLoadingMore(false); return }
    const ticket = ++seqRef.current
    const r = await fetchNotifications({
      cursor: req.cursor,
      category, eventId, q: search, unread, limit: PAGE,
    })
    if (ticket !== seqRef.current) return                         // a newer request superseded this one
    if (reset) resetKeyRef.current = null
    // RD-SRCH-NTF WP1 — a 429 while a list for THESE filters is already shown keeps it (with a notice) instead of
    // replacing it with the error state. With nothing loaded for these filters, the error state below is the truth.
    if (isThrottledFeed(r) && listRef.current?.key === key) {
      setActionError('Too many requests — showing the notifications already loaded. Try again in a minute.')
      setLoading(false)
      setLoadingMore(false)
      return
    }
    if (!r.ok) {
      setFailed(true)
      setLoading(false)
      setLoadingMore(false)
      return
    }
    const feed = r.feed
    setFailed(false)
    // M-1 — appended only to the list it was requested for (same key, same cursor); anything else is discarded
    const next = applyPage(listRef.current, req, feed)
    if (next) { listRef.current = next; setList(next) }
    if (reset) setUnreadCount(feed.unreadCount)
    if (feed.visibleCategories) setVisible(feed.visibleCategories)
    setLoading(false)
    setLoadingMore(false)
  }, [key, category, eventId, search, unread])

  // Reload from scratch whenever a filter changes.
  useEffect(() => { void load(true) }, [load])

  const loadMore = useCallback(() => { setLoadingMore(true); void load(false) }, [load])
  const retry = useCallback(() => { setLoading(true); setFailed(false); void load(true) }, [load])

  // M-1 — what the screen shows: only a list loaded for the CURRENT filters (after a filter change the previous
  // filter's items are not shown; the list reads as loading until the reset answers).
  const shown = shownList(list, key)
  const items = useMemo(() => shown?.items ?? [], [shown])
  const hasMore = Boolean(shown?.cursor)
  const scanLimited = shown?.scanLimited ?? false
  const switching = !failed && list !== null && shown === null
  /** M-1 — item edits (mark read / rollback) apply to the list they were made on, and keep the ref in step */
  const editItems = (fn: (prev: NotificationView[]) => NotificationView[]) =>
    setList(prev => { const next = prev ? { ...prev, items: fn(prev.items) } : prev; listRef.current = next; return next })

  // Infinite scroll.
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const obs = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting && hasMore && !loadingMore && !failed) loadMore()
    }, { rootMargin: '200px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [hasMore, loadingMore, loadMore, failed])

  // the event picker lists the events of the LAST loaded list (kept while a new filter loads, so the control the
  // organizer is using does not disappear mid-change)
  const eventOptions = useMemo(() => {
    const m = new Map<string, string>()
    ;(list?.items ?? []).forEach(n => { if (n.eventId) m.set(n.eventId, n.eventName ?? n.eventId) })
    return [...m.entries()]
  }, [list])

  function openNotification(n: NotificationView) {
    if (!n.read) {
      editItems(prev => prev.map(x => (x.id === n.id ? { ...x, read: true } : x)))
      setUnreadCount(c => Math.max(0, c - 1))
      void markNotificationRead(n.id).then(ok => {
        if (ok) return
        // NC-1 — not confirmed: put it back exactly as it was
        editItems(prev => prev.map(x => (x.id === n.id ? { ...x, read: false } : x)))
        setUnreadCount(c => c + 1)
      })
    }
    if (n.link) router.push(n.link)
  }

  async function markAll() {
    const prevItems = items, prevCount = unreadCount
    setActionError(null)
    headingRef.current?.focus()                                // L-7 — the button disappears: keep focus on the page
    editItems(prev => prev.map(x => ({ ...x, read: true })))
    setUnreadCount(0)
    const o = await markAllNotificationsReadOutcome()
    if (o.status === 'throttled') {                            // RD-SRCH-NTF WP1 — a 429
      editItems(() => prevItems); setUnreadCount(prevCount)
      setActionError(throttledMarkAllMessage(o.partial))
      if (o.partial) void load(true)                           // earlier passes committed: show what is now true
      return
    }
    if (o.status !== 'done') {
      editItems(() => prevItems); setUnreadCount(prevCount)
      setActionError('Couldn’t mark notifications as read. Nothing was changed — try again.')
      return
    }
    setAnnouncement('All notifications marked as read')
    void load(true)
  }

  const filtered = category !== null || eventId !== null || unread || search !== ''

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 ref={headingRef} tabIndex={-1} className="text-[20px] font-semibold text-foreground outline-none">Notifications</h1>
          <span role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="notification-center-announcer">{announcement}</span>
          <p className="mt-0.5 text-[13.5px] text-muted-foreground">
            Platform events for your workspace{!failed && unreadCount > 0 ? ` · ${unreadCount} unread` : ''}.
          </p>
        </div>
        {!failed && unreadCount > 0 && (
          <button
            type="button"
            onClick={() => void markAll()}
            className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-[13px] font-medium text-foreground transition-colors hover:bg-muted/60 pointer-coarse:min-h-11"
          >
            <CheckCheck className="size-3.5" aria-hidden /> Mark all read
          </button>
        )}
      </div>
      {actionError && <p className="text-[13px] text-destructive" role="alert">{actionError}</p>}

      {/* Controls */}
      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            type="search"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            placeholder="Search notifications…"
            aria-label="Search notifications"
            className="h-9 w-full rounded-lg border border-border bg-card pl-9 pr-3 text-[14px] text-foreground placeholder:text-muted-foreground focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/20 pointer-coarse:h-11 pointer-coarse:text-[16px]"
          />
        </div>

        {visible && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by category">
            <FilterChip active={category === null} onClick={() => setCategory(null)}>All</FilterChip>
            {visible.map(c => (
              <FilterChip key={c} active={category === c} onClick={() => setCategory(c)}>
                {categoryMeta(c).label}
              </FilterChip>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {eventOptions.length > 0 && (
            <select
              value={eventId ?? ''}
              onChange={e => setEventId(e.target.value || null)}
              aria-label="Filter by event"
              className="h-8 max-w-full rounded-lg border border-border bg-card px-2 text-[13px] text-foreground focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/20 pointer-coarse:h-11"
            >
              <option value="">All events</option>
              {eventOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
          <label className="flex cursor-pointer items-center gap-1.5 text-[13px] text-foreground pointer-coarse:min-h-11 pointer-coarse:gap-2.5">
            <input type="checkbox" checked={unread} onChange={e => setUnread(e.target.checked)} className="size-3.5 accent-[var(--primary)] pointer-coarse:size-5" />
            Unread only
          </label>
        </div>
      </div>

      {/* List */}
      <div className="overflow-hidden rounded-xl border border-border bg-card" aria-busy={loading || loadingMore}>
        {loading || switching ? (
          <div className="flex items-center justify-center py-16 text-muted-foreground" role="status" aria-label="Loading notifications">
            <Loader2 className="size-5 animate-spin" aria-hidden />
            <span className="sr-only">Loading notifications…</span>
          </div>
        ) : failed && items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-16 text-center" role="status">
            <Bell className="size-6 text-muted-foreground/50" aria-hidden />
            <p className="text-[14px] font-medium text-foreground">Notifications couldn&rsquo;t be loaded</p>
            <p className="text-[13px] text-muted-foreground">This doesn&rsquo;t mean there are none. Check your connection and try again.</p>
            <button type="button" onClick={retry} className="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[13px] font-medium text-foreground hover:bg-muted pointer-coarse:min-h-11">
              <RefreshCw className="size-3.5" aria-hidden /> Try again
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-16 text-center">
            <Bell className="size-6 text-muted-foreground/50" aria-hidden />
            {hasMore ? (
              <>
                <p className="text-[14px] font-medium text-foreground">No matches in the most recent notifications</p>
                <p className="text-[13px] text-muted-foreground">Older notifications haven&rsquo;t been checked yet — load more to keep looking.</p>
              </>
            ) : filtered ? (
              <>
                <p className="text-[14px] font-medium text-foreground">No notifications match these filters</p>
                <p className="text-[13px] text-muted-foreground">Try a different category, event or search.</p>
              </>
            ) : (
              <>
                <p className="text-[14px] font-medium text-foreground">Nothing here yet</p>
                <p className="text-[13px] text-muted-foreground">Platform events will appear here as they happen.</p>
              </>
            )}
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {items.map(n => {
              const Icon = iconForKey(categoryMeta(n.category).iconKey)
              return (
                <li key={n.id}>
                  <button
                    onClick={() => openNotification(n)}
                    className={cn(
                      'flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/40',
                      !n.read && 'bg-primary/[0.03]',
                    )}
                  >
                    <span className="relative mt-0.5 shrink-0">
                      <Icon className={cn('size-[18px]', SEVERITY_ICON[n.severity])} aria-hidden />
                      {!n.read && <span className={cn('absolute -right-1 -top-1 size-2 rounded-full', SEVERITY_DOT[n.severity])} aria-hidden />}
                    </span>
                    <span className="min-w-0 flex-1">
                      {!n.read && <span className="sr-only">Unread: </span>}
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className={cn('min-w-0 text-[14px] leading-snug [overflow-wrap:anywhere]', !n.read ? 'font-semibold text-foreground' : 'text-foreground/90')}>
                          {n.title}
                        </span>
                        {n.actionRequired && (
                          <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
                            Action
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-[13px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">{n.body}</span>
                      <span className="mt-1 flex min-w-0 items-center gap-2 text-[11.5px] text-muted-foreground/80">
                        <span className="shrink-0">{categoryMeta(n.category).label}</span>
                        {n.eventName && <><span aria-hidden>·</span><span className="min-w-0 truncate">{n.eventName}</span></>}
                        <span aria-hidden>·</span><span className="shrink-0 whitespace-nowrap">{relativeTime(n.createdAt)}</span>
                      </span>
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}

        {/* a short filtered page that stopped at the scan limit says so */}
        {!loading && !failed && items.length > 0 && scanLimited && (
          <p className="border-t border-border px-4 py-2 text-center text-[12px] text-muted-foreground">Only the most recent notifications were checked for these filters — load more to keep looking.</p>
        )}
        {/* a failed LOAD MORE keeps what is shown and offers a retry */}
        {!loading && failed && items.length > 0 && (
          <div className="flex items-center justify-center gap-2 border-t border-border py-3 text-[13px] text-muted-foreground" role="status">
            More notifications couldn&rsquo;t be loaded.
            <button type="button" onClick={loadMore} className="font-medium text-primary hover:underline pointer-coarse:min-h-11">Try again</button>
          </div>
        )}

        {/* Infinite-scroll sentinel + fallback */}
        {!loading && !failed && hasMore && (
          <div ref={sentinelRef} className="flex items-center justify-center py-4">
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="flex items-center gap-2 text-[13px] font-medium text-primary hover:underline disabled:opacity-50 pointer-coarse:min-h-11"
            >
              {loadingMore && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function FilterChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors pointer-coarse:min-h-11 pointer-coarse:px-4',
        active
          ? 'border-primary bg-primary/10 text-primary'
          : 'border-border bg-card text-muted-foreground hover:text-foreground',
      )}
    >
      {children}
    </button>
  )
}
