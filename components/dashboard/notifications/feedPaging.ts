// Batch 7.4 (M-1) — the Notification Center's paging rules. PURE (no React, no I/O), so every race is testable.
//
// The defect (Phase 7 M-1): a filter change ran load(true) (a reset); the re-subscribed infinite-scroll observer then
// fired load(false) with the OLD filter's cursor while `hasMore` was still the old filter's. That newer request
// superseded the reset (whose response was discarded as stale), and its page was APPENDED to the old filter's items —
// the old filter's notifications stayed on screen with a page of the new filter after them.
//
// The rules:
//   • a loaded list is tagged with the filter KEY that produced it, and its cursor lives with it (never a free-floating
//     cursor that outlives a filter change);
//   • a page is only ever APPENDED to the list of the same key, from the cursor that list ended at — anything else is
//     discarded (so a page can never land on a list it was not requested for);
//   • "load more" is refused while a reset is in flight, when the shown list belongs to another key, or when there is
//     no next page;
//   • the screen shows a list only for the CURRENT key — after a filter change the previous filter's items are not
//     shown (the list reads as loading until the reset answers).

import type { NotificationCategory, NotificationView } from '@/lib/notifications/inbox/types'

export interface FeedFilters { category: NotificationCategory | null; eventId: string | null; search: string; unread: boolean }

/** The identity of one filter combination (two equal combinations have the same key). */
export function feedFilterKey(f: FeedFilters): string {
  return JSON.stringify([f.category ?? null, f.eventId ?? null, f.search, f.unread === true])
}

/** One loaded list: its filter key, its items, and where its next page starts. */
export interface FeedList {
  key: string
  items: NotificationView[]
  /** the server's cursor for the next page of THIS list (null = no more) */
  cursor: string | null
  scanLimited: boolean
}

/** What one request asked for: the key it was made under, reset or append, and (append) the cursor it continued from. */
export interface FeedRequest { key: string; reset: boolean; cursor: string | null }

/** A page as the server returned it. */
export interface FeedPage { notifications: NotificationView[]; nextCursor: string | null; scanLimited?: boolean }

/**
 * The "load more" request, or null when it must not be made: a reset is in flight, nothing is loaded yet, the loaded
 * list belongs to another filter key, or that list has no next page.
 */
export function moreRequest(list: FeedList | null, currentKey: string, resetInFlight: boolean): FeedRequest | null {
  if (resetInFlight || !list || list.key !== currentKey || !list.cursor) return null
  return { key: currentKey, reset: false, cursor: list.cursor }
}

/**
 * The list after a page arrives, or null to DISCARD the page. A reset replaces the list outright. An append is applied
 * only to the list it was requested for: same key, and the list still ends at the cursor the request continued from
 * (otherwise a reset or another append got there first — the page belongs to a list that is no longer shown).
 */
export function applyPage(list: FeedList | null, req: FeedRequest, page: FeedPage): FeedList | null {
  if (req.reset) return { key: req.key, items: page.notifications, cursor: page.nextCursor ?? null, scanLimited: Boolean(page.scanLimited) }
  if (!list || list.key !== req.key || list.cursor !== req.cursor) return null
  return { key: list.key, items: [...list.items, ...page.notifications], cursor: page.nextCursor ?? null, scanLimited: Boolean(page.scanLimited) }
}

/** The list the screen may show for the current filters: only one loaded FOR them. */
export function shownList(list: FeedList | null, currentKey: string): FeedList | null {
  return list && list.key === currentKey ? list : null
}
