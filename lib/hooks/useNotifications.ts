'use client'

// Organizer Notification Center — client data hook + API helpers (Phase H.4.3).
//
// The API feed is the single, permission-correct source (it resolves the
// workspace and gates categories server-side). For the workspace OWNER we also
// attach a lightweight Firestore onSnapshot listener to their own inbox path as
// a real-time CHANGE TRIGGER — when a new notification lands, we refetch the
// authoritative feed. Team members (whose own path is empty) fall back to a
// focus-driven refresh. No interval polling anywhere.
//
// Batch 6.1 (NC-1) — a failed request is NEVER shown as an empty inbox or "0 unread": the fetch returns an explicit
// failure, the bell keeps the unread count UNKNOWN (null) and offers a retry, and mark-read / mark-all-read check the
// server's answer and roll their optimistic change back when it failed.

import { useCallback, useEffect, useRef, useState } from 'react'
import { collection, query, orderBy, limit, onSnapshot } from 'firebase/firestore'
import { db } from '@/lib/firebase/firestore'
import { auth } from '@/lib/firebase/auth'
import type {
  NotificationView,
  NotificationFeedResponse,
} from '@/lib/notifications/inbox/types'

async function authHeaders(): Promise<Record<string, string> | null> {
  const user = auth.currentUser
  if (!user) return null

  return {
    Authorization: `Bearer ${await user.getIdToken()}`,
  }
}

export interface NotificationQuery {
  cursor?: string | null
  category?: string | null
  eventId?: string | null
  q?: string | null
  unread?: boolean
  limit?: number
}

/** NC-1 — the feed, or an explicit failure (never a fabricated empty feed). */
export type NotificationFeedResult =
  | { ok: true; feed: NotificationFeedResponse }
  // RD-SRCH-NTF WP1 — `throttled`: the server answered 429 (per-member feed limit). Not a failure of the
  // feed itself, so the bell keeps what it shows instead of switching to "couldn't load".
  | { ok: false; throttled?: true }

/** RD-SRCH-NTF WP1 — true for a 429 answer only. */
export const isThrottledFeed = (r: NotificationFeedResult): boolean => !r.ok && r.throttled === true

export async function fetchNotifications(
  params: NotificationQuery = {},
): Promise<NotificationFeedResult> {
  const headers = await authHeaders()
  if (!headers) return { ok: false }

  const sp = new URLSearchParams()

  if (params.cursor) sp.set('cursor', params.cursor)
  if (params.category) sp.set('category', params.category)
  if (params.eventId) sp.set('eventId', params.eventId)
  if (params.q) sp.set('q', params.q)
  if (params.unread) sp.set('unread', 'true')
  if (params.limit) sp.set('limit', String(params.limit))

  try {
    const res = await fetch(`/api/organizer/notifications?${sp.toString()}`, { headers })
    if (res.status === 429) return { ok: false, throttled: true }
    if (!res.ok) return { ok: false }
    return { ok: true, feed: (await res.json()) as NotificationFeedResponse }
  } catch (error) {
    // aborted (navigation / Strict Mode / unmount) or network — either way not a feed
    if (!(error instanceof DOMException && error.name === 'AbortError')) console.error('Failed to fetch notifications', error)
    return { ok: false }
  }
}

/** NC-1 — true only when the server confirmed it. */
export async function markNotificationRead(id: string): Promise<boolean> {
  const headers = await authHeaders()
  if (!headers) return false
  try {
    const res = await fetch(`/api/organizer/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', headers })
    return res.ok
  } catch {
    return false
  }
}

/** NC-1 — true only when the server confirmed it. */
/** Phase 7.5 (L-5) — the most continuation calls one "Mark all read" makes (each examines ≤ 4,000 unread items). */
export const MARK_ALL_MAX_CALLS = 10

/**
 * RD-SRCH-NTF WP1 — what one "Mark all read" achieved.
 *   done       the server confirmed the WHOLE set was processed
 *   throttled  a pass was answered 429 (the per-member read-all limit). `partial`: earlier passes had already
 *              been committed, so SOME items may be marked read — the caller must not say "nothing was changed"
 *   failed     any other failure — reported exactly as before (WP3 owns the partial-failure wording)
 */
export type MarkAllOutcome = { status: 'done' } | { status: 'throttled'; partial: boolean } | { status: 'failed' }

/**
 * Marks every unread notification the caller may see as read. The server works in bounded passes and answers
 * `complete: false` with a `next` position when more remain; this follows it (at most MARK_ALL_MAX_CALLS passes).
 */
export async function markAllNotificationsReadOutcome(): Promise<MarkAllOutcome> {
  const headers = await authHeaders()
  if (!headers) return { status: 'failed' }
  try {
    let after: string | null = null
    for (let call = 0; call < MARK_ALL_MAX_CALLS; call++) {
      const url = after ? `/api/organizer/notifications/read-all?after=${encodeURIComponent(after)}` : '/api/organizer/notifications/read-all'
      const res = await fetch(url, { method: 'POST', headers })
      if (res.status === 429) return { status: 'throttled', partial: call > 0 }
      if (!res.ok) return { status: 'failed' }
      const body = await res.json().catch(() => null) as { complete?: unknown; next?: unknown } | null
      if (body?.complete !== false) return { status: 'done' }   // older servers omit `complete`: one pass did it all
      if (typeof body.next !== 'string' || !body.next) return { status: 'failed' }
      after = body.next
    }
    return { status: 'failed' }                            // still more after the bounded number of passes
  } catch {
    return { status: 'failed' }
  }
}

/** NC-1 — true only when the server confirmed the WHOLE set was processed (unchanged contract). */
export async function markAllNotificationsRead(): Promise<boolean> {
  return (await markAllNotificationsReadOutcome()).status === 'done'
}

/** RD-SRCH-NTF WP1 — the message for a throttled "Mark all read" (truthful about earlier, committed passes). */
export function throttledMarkAllMessage(partial: boolean): string {
  return partial
    ? 'Too many requests. Some notifications may already be marked read — try again in a minute.'
    : 'Too many requests. Nothing was changed — try again in a minute.'
}

// ─── Bell hook (recent + unread badge, live for the owner) ────────────────────

const BELL_LIMIT = 20

export interface UseNotifications {
  recent: NotificationView[]
  /** null = not known (the last load failed) — never shown as 0. */
  unreadCount: number | null
  loading: boolean
  /** NC-1 — the last load failed (the bell shows "couldn't load" + retry). */
  error: boolean
  markRead: (id: string) => Promise<boolean>
  markAllRead: () => Promise<boolean>
  /** RD-SRCH-NTF WP1 — the same action, reporting a throttled (429) result separately. */
  markAllReadOutcome: () => Promise<MarkAllOutcome>
  refresh: () => void
}

export function useNotifications(): UseNotifications {
  const [recent, setRecent] = useState<NotificationView[]>([])
  const [unreadCount, setUnreadCount] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)

  const mounted = useRef(true)
  // NC-10 — only the NEWEST request may update state (a slow older response never overwrites a newer one)
  const seq = useRef(0)

  const refresh = useCallback(async () => {
    const mine = ++seq.current
    try {
      const r = await fetchNotifications({ limit: BELL_LIMIT })
      if (!mounted.current || mine !== seq.current) return
      if (isThrottledFeed(r)) return          // throttled: keep the items, count and error state as they are
      if (r.ok) {
        setRecent(r.feed.notifications)
        setUnreadCount(r.feed.unreadCount)
        setError(false)
      } else {
        setUnreadCount(null)
        setError(true)
      }
    } finally {
      if (mounted.current && mine === seq.current) setLoading(false)
    }
  }, [])

  // Initial load + refresh when the tab regains focus.
  useEffect(() => {
    mounted.current = true

    void refresh()

    const onFocus = () => {
      void refresh()
    }

    window.addEventListener('focus', onFocus)

    return () => {
      mounted.current = false
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  // Owner real-time: a change to the newest inbox docs triggers a refetch.
  // (For team members the own-path listener is empty and only fires once.)
  useEffect(() => {
    const user = auth.currentUser
    if (!user) return

    const qy = query(
      collection(db, 'users', user.uid, 'notifications'),
      orderBy('createdAt', 'desc'),
      limit(5),
    )

    let first = true

    const unsub = onSnapshot(
      qy,
      () => {
        if (first) {
          first = false
          return
        }

        void refresh()
      },
      () => {
        // Offline / rules — API path still works, ignore.
      },
    )

    return unsub
  }, [refresh])

  const markRead = useCallback(
    async (id: string) => {
      const before = recent.find(n => n.id === id)
      const wasUnread = !!before && !before.read
      setRecent(prev => prev.map(n => (n.id === id ? { ...n, read: true } : n)))
      if (wasUnread) setUnreadCount(c => (c === null ? c : Math.max(0, c - 1)))

      const ok = await markNotificationRead(id)
      if (!ok && mounted.current) {
        // roll back exactly what this call changed
        setRecent(prev => prev.map(n => (n.id === id ? { ...n, read: before?.read ?? false } : n)))
        if (wasUnread) setUnreadCount(c => (c === null ? c : c + 1))
      }
      void refresh()
      return ok
    },
    [recent, refresh],
  )

  const markAllReadOutcome = useCallback(async (): Promise<MarkAllOutcome> => {
    const prevRecent = recent, prevCount = unreadCount
    setRecent(prev => prev.map(n => ({ ...n, read: true })))
    setUnreadCount(c => (c === null ? c : 0))

    const outcome = await markAllNotificationsReadOutcome()
    const ok = outcome.status === 'done'
    if (!ok && mounted.current) { setRecent(prevRecent); setUnreadCount(prevCount) }
    void refresh()                                         // always: after a partial pass this shows what committed
    return outcome
  }, [recent, unreadCount, refresh])

  const markAllRead = useCallback(async () => (await markAllReadOutcome()).status === 'done', [markAllReadOutcome])

  return {
    recent,
    unreadCount,
    loading,
    error,
    markRead,
    markAllRead,
    markAllReadOutcome,
    refresh: () => {
      void refresh()
    },
  }
}
