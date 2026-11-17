// RD-SEO-8F.1 · SEO-30 — which leaderboard request gets a canonical.
//
// A race leaderboard (/results/{event}/{race}) is public but `noindex, follow` (SEO-06, owner decision). It pages with
// opaque cursors (`?after=` / `?before=`) and has a search view (`?q=`). Only the BOARD ITSELF — its first page,
// un-searched — declares a canonical, and it is self-referencing. A cursor page or a search view declares none: every
// variant is noindex, and pointing a noindex page's canonical at a DIFFERENT URL is the contradictory signal the SEO-28
// rule removed elsewhere. A malformed cursor renders page one, so it is treated as page one. Pure; client-safe.

import { decodeLeaderboardCursor } from '@/features/race-operations/utils/publicKeys'

export interface LeaderboardQuery { q?: string; after?: string; before?: string }

export function isLeaderboardFirstPage(sp: LeaderboardQuery | undefined | null): boolean {
  if (!sp) return true
  if ((typeof sp.q === 'string' ? sp.q : '').trim() !== '') return false
  // A repeated parameter arrives as an array — not a cursor the page can use, so it is page one (and never throws here).
  const str = (v: unknown) => (typeof v === 'string' ? v : null)
  return decodeLeaderboardCursor(str(sp.after)) === null && decodeLeaderboardCursor(str(sp.before)) === null
}
