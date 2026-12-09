// GET /api/organizer/notifications
//
// The organizer Notification Center feed (Phase H.4.3). Reads the per-workspace
// inbox `users/{workspaceUid}/notifications`, mirroring the cursor-pagination
// convention of /api/organizer/events. Any active workspace member or the owner
// may read (authorizeAnyWorkspace); categories are permission-filtered via the
// catalog so finance-sensitive items stay scoped. Filters (category / eventId /
// search / unread) are applied in-process so NO composite index is required.
//
// Batch 6.1:
//   • NC-4 — the response names the categories THIS caller may see (the chips render exactly those), and a category
//     filter the caller may not see returns NOTHING (it used to fall back to "all visible").
//   • NC-6 — a FILTERED page is topped up from further back in bounded batches (at most FILTER_SCAN_CAP documents per
//     request), so a filter no longer returns an empty first page while matches exist just behind it. The cursor is the
//     last document actually EXAMINED, so nothing is skipped; `scanLimited` says the page stopped at the cap.
//     An unfiltered page reads exactly what it always did (pageSize + 1).
//   • NC-9 — a malformed cursor, or one that no longer exists, ends the feed (empty page, no cursor) instead of
//     throwing (HTTP 500) or silently restarting from the top (duplicates on the client).

import { NextRequest, NextResponse } from 'next/server'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { adminDb }              from '@/lib/firebase/admin'
import { authorizeAnyWorkspace } from '@/lib/team/workspace'
import { toISO }                from '@/lib/reports/format'
import { isNotificationCategory, canSeeCategory, visibleCategories, isSafeNotificationId, notificationLinkFor, isWellFormedCategoryParam } from '@/lib/notifications/inbox/catalog'
import type { NotificationDoc, NotificationView, NotificationFeedResponse } from '@/lib/notifications/inbox/types'
import type { TeamPermission } from '@/lib/team/types'

const DEFAULT_PAGE_SIZE = 20
const UNREAD_SCAN_CAP    = 200   // bounded scan for the unread badge (index-free)
/** NC-6 — the most documents one FILTERED request examines while filling its page (bounded, index-free). */
const FILTER_SCAN_CAP    = 200

// Batch 6.1.1 — `permissions` choose the link for THIS caller (notificationLinkFor); the stored document is unchanged.
function toView(id: string, d: NotificationDoc & { createdAt?: unknown }, permissions: TeamPermission[]): NotificationView {
  return {
    id,
    category:       d.category,
    type:           d.type,
    title:          d.title,
    body:           d.body,
    severity:       d.severity,
    actionRequired: d.actionRequired ?? false,
    link:           notificationLinkFor(d.category, d.link ?? null, d.eventId ?? null, permissions),
    eventId:        d.eventId ?? null,
    eventName:      d.eventName ?? null,
    read:           d.read ?? false,
    createdAt:      toISO(d.createdAt),
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeAnyWorkspace(req)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  // RD-SRCH-NTF WP1 — per-member feed throttle (focus refetch + snapshot-triggered bursts stay well inside it).
  const limited = rateLimitedResponse(`${authz.workspaceUid}:${authz.callerUid}`, RATE_POLICY.notificationFeed)
  if (limited) return limited
  const uid = authz.workspaceUid

  const url        = new URL(req.url)
  const cursorId   = url.searchParams.get('cursor')
  const categoryQ  = url.searchParams.get('category')
  const eventIdQ   = url.searchParams.get('eventId')
  const search     = (url.searchParams.get('q') ?? '').trim().toLowerCase()
  const unreadOnly = url.searchParams.get('unread') === 'true'
  const limitParam = Number(url.searchParams.get('limit'))
  const pageSize   = Number.isFinite(limitParam) && limitParam > 0 && limitParam <= 100
    ? Math.floor(limitParam) : DEFAULT_PAGE_SIZE

  const visible = visibleCategories(authz.permissions)
  const allowed = new Set(visible)
  const base = adminDb.collection(`users/${uid}/notifications`).orderBy('createdAt', 'desc')

  // Unread badge: bounded, index-free scan of the most recent notifications
  // (computed on the first page only; the client keeps it while paginating).
  const unreadCount = async (): Promise<number> => {
    if (cursorId) return 0
    const scan = await base.limit(UNREAD_SCAN_CAP).get()
    let n = 0
    for (const doc of scan.docs) {
      const d = doc.data() as NotificationDoc
      if (!d.read && canSeeCategory(d.category, authz.permissions)) n++
    }
    return n
  }
  // F6 · ONE unread scan per request, started as soon as the request is valid so it runs IN
  // PARALLEL with the page scan instead of after it. Memoised: every path awaits the same
  // promise, and a failure still surfaces exactly where it did before (at the await).
  let unreadP: Promise<number> | null = null
  const unread = (): Promise<number> => (unreadP ??= unreadCount())
  const empty = async (): Promise<NextResponse> =>
    NextResponse.json({ notifications: [], nextCursor: null, unreadCount: await unread(), visibleCategories: visible } satisfies NotificationFeedResponse)

  // Phase 7.5 (L-4) — a MALFORMED category is a controlled validation error (never a 500, never a silent "all").
  if (categoryQ !== null && !isWellFormedCategoryParam(categoryQ)) {
    return NextResponse.json({ error: 'Unknown notification category.', code: 'INVALID_CATEGORY' }, { status: 400 })
  }
  // NC-4 — a category the caller may not see (or an unknown one) matches nothing.
  if (categoryQ && !(isNotificationCategory(categoryQ) && allowed.has(categoryQ))) return empty()
  const categoryFilter = categoryQ as NotificationDoc['category'] | null
  void unread().catch(() => {})   // F6 · start now; awaited (and its error surfaced) below

  // NC-9 — the cursor must be a usable id of a document that still exists; otherwise the feed has nothing further.
  let query = base
  if (cursorId) {
    if (!isSafeNotificationId(cursorId)) return empty()
    const cursorSnap = await adminDb.doc(`users/${uid}/notifications/${cursorId}`).get()
    if (!cursorSnap.exists) return empty()
    query = query.startAfter(cursorSnap)
  }

  const matches = (d: NotificationDoc): boolean => {
    if (!allowed.has(d.category)) return false                                // permission gate
    if (categoryFilter && d.category !== categoryFilter) return false
    if (eventIdQ && d.eventId !== eventIdQ) return false
    if (unreadOnly && d.read) return false
    if (search) {
      const hay = `${d.title} ${d.body} ${d.eventName ?? ''}`.toLowerCase()
      if (!hay.includes(search)) return false
    }
    return true
  }

  // NC-6 — examine documents in order until the page is full, the inbox ends, or the bounded scan cap is reached. The
  // first batch is exactly the old page read (pageSize + 1); only a page left short by filtering reads further.
  const notifications: NotificationView[] = []
  let lastExamined: FirebaseFirestore.QueryDocumentSnapshot | null = null
  let examined = 0
  let more = false
  let batchSize = pageSize + 1
  let batchQuery = query
  scan: for (;;) {
    const snap = await batchQuery.limit(batchSize).get()
    for (const doc of snap.docs) {
      if (notifications.length === pageSize) { more = true; break scan }     // a further document exists
      lastExamined = doc
      examined++
      const d = doc.data() as NotificationDoc & { createdAt?: unknown }
      if (matches(d)) notifications.push(toView(doc.id, d, authz.permissions))
    }
    if (snap.docs.length < batchSize) break                                   // the inbox ended
    if (examined >= FILTER_SCAN_CAP) { more = true; break }                    // bounded: stop here, the cursor continues
    batchQuery = query.startAfter(lastExamined!)
    batchSize = Math.min(50, FILTER_SCAN_CAP - examined)                       // never examines more than the cap
  }
  const nextCursor = more && lastExamined ? lastExamined.id : null
  const scanLimited = more && notifications.length < pageSize

  return NextResponse.json({ notifications, nextCursor, unreadCount: await unread(), visibleCategories: visible, scanLimited } satisfies NotificationFeedResponse)
}
