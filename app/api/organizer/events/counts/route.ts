// GET /api/organizer/events/counts
//
// RD-EVENTS-TABS-02 · the TOTAL number of the organizer's events in each Events tab, over the
// whole dataset — never the loaded page. Query params:
//   search — optional; when present the response ALSO carries `matches`, the per-tab totals of
//            events matching the search (the list's own predicate). `counts` never depends on
//            search: a tab's badge does not silently change while the organizer types.
//
// ═══ WHY A PROJECTED SCAN AND NOT count() AGGREGATES ═════════════════════════
// A tab is decided by `effectiveLifecycleStatus`, which reads three fields: `lifecycleStatus`,
// the legacy `status`, and `archivedAt`. Firestore aggregates can only count documents that
// HAVE the queried field, and a large class of documents does not have `lifecycleStatus`:
// every never-submitted wizard draft (app/api/organizer/drafts writes `status: 'draft'` only),
// plus legacy events from before the field existed. "Field absent" cannot be queried, so any
// aggregate-only answer would silently miscount Drafts (and, for legacy data, Published,
// Action Required and Archived). Correctness wins.
//
// So this reads the organizer's own drafts with a FIELD MASK (`select`) — the three lifecycle
// fields, plus the six search fields only when searching. That transfers a few bytes per event
// instead of the full document, and classifies each with `tallyListingDoc`: the SAME function
// the list filter uses, so a badge and its tab's results agree by construction.
//
// Cost: one document read per event, ONCE per Events-page visit and after a lifecycle change
// (the client does not refetch it on tab switch or paging). The list's own filter path already
// reads FULL documents up to the whole collection for a sparse tab, so this is strictly cheaper
// than what the page already does. Bounded by COUNT_SCAN_CAP; beyond it the totals are reported
// as lower bounds (`complete: false`) rather than as exact.
//
// Tenancy: the path `users/{workspaceUid}/eventDrafts` and the uid come from the session
// (authorizeAnyWorkspace) — the same boundary as the list. Deleted events are absent by
// construction (permanent deletion removes the draft document). Counts are not financial, so no
// `transactions` gate applies.

import { NextRequest, NextResponse } from 'next/server'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { FieldPath }                 from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeAnyWorkspace }     from '@/lib/team/workspace'
import {
  LISTING_SEARCH_FIELDS, LISTING_TAB_FIELDS, draftMatchesSearch, emptyListingCounts,
  normalizeListingSearch, tallyListingDoc, type EventListingCounts,
} from '@/lib/events/listingTabs'

export interface EventsCountsResponse {
  /** Per-tab totals over every event the workspace owns. `all` is the union. */
  counts:   EventListingCounts
  /** Per-tab totals of events matching `search`; null when no search was given. */
  matches:  EventListingCounts | null
  /** false ⇒ the scan stopped at COUNT_SCAN_CAP and the totals are lower bounds. */
  complete: boolean
}

const SCAN_BATCH     = 1000
const COUNT_SCAN_CAP = 10_000

export async function GET(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeAnyWorkspace(req)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })

  const term   = normalizeListingSearch(new URL(req.url).searchParams.get('search'))
  // RD-SRCH-NTF WP1 — a search re-scans up to SCAN_CAP drafts: throttled per member (shared with the list).
  if (term) {
    const limited = rateLimitedResponse(`${authz.workspaceUid}:${authz.callerUid}`, RATE_POLICY.organizerSearch)
    if (limited) return limited
  }
  const fields = term ? [...LISTING_TAB_FIELDS, ...LISTING_SEARCH_FIELDS] : [...LISTING_TAB_FIELDS]

  const counts  = emptyListingCounts()
  const matches = term ? emptyListingCounts() : null
  let complete  = true

  try {
    const col = adminDb.collection(`users/${authz.workspaceUid}/eventDrafts`)
    let after: string | null = null
    let scanned = 0
    for (;;) {
      let q = col.orderBy(FieldPath.documentId()).select(...fields).limit(SCAN_BATCH)
      if (after) q = q.startAfter(after)
      const batch = await q.get()
      for (const doc of batch.docs) {
        const d = doc.data() as Record<string, unknown>
        tallyListingDoc(counts, d)
        if (matches && draftMatchesSearch(d, term)) tallyListingDoc(matches, d)
      }
      scanned += batch.size
      if (batch.size < SCAN_BATCH) break
      after = batch.docs[batch.docs.length - 1].id
      if (scanned >= COUNT_SCAN_CAP) {
        // A full last batch cannot say whether anything follows it. One 1-document probe (1 read,
        // only for workspaces at the cap) keeps an organizer with EXACTLY the cap reported exact.
        const probe = await col.orderBy(FieldPath.documentId()).select(LISTING_TAB_FIELDS[0]).startAfter(after).limit(1).get()
        complete = probe.empty
        break
      }
    }
  } catch (err) {
    // Unknown, not zero: the client hides the badges rather than show a confident 0.
    console.error('[organizer/events/counts] scan failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Event counts are temporarily unavailable.' }, { status: 503 })
  }

  return NextResponse.json({ counts, matches, complete } satisfies EventsCountsResponse)
}
