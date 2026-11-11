// RD-RACEOPS-01 Sprint 4 · Public read service — SERVER ONLY.
//
// THE only module a public page may call. Every function here reads the Official Snapshot
// and nothing else: `raceImportSessions` and its draft `results` are never imported into
// this file, so a public page physically cannot reach them.
//
// Every return value is a projection built field-by-field in snapshotRepo, so no
// organizerUid / eventId / sessionId can leak into a server-rendered payload.

import {
  fetchByBib, fetchLeaderboardPage, fetchSplitsByBib, getLiveSnapshot, listLiveRacesForEvent,
  listRecentResultEvents, searchByNamePrefix,
} from '@/features/race-operations/repositories/snapshotRepo'
import { toPublicRace } from '@/features/race-operations/utils/publicProjection'
import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { eventResultsArePublic } from '@/lib/events/publicResultsGate'
import { isPlausibleBib, type LeaderboardCursor } from '@/features/race-operations/utils/publicKeys'
import type {
  PublicRaceSummary, PublicResultRow, PublicRunnerResult,
} from '@/features/race-operations/types/snapshot'

/** Leaderboard rows per page. Small enough to render instantly on a phone. */
export const LEADERBOARD_PAGE_SIZE = 50

/** Cap on search results — a search is a lookup, not a second leaderboard. */
export const SEARCH_RESULT_LIMIT = 20

// ─── Event visibility (RBC release prep, 2026-11-10) ──────────────────────────
//
// Every function below answers ONLY for an event whose results the public may see (lib/events/publicResultsGate):
// publicly viewable (lifecycle allow-list, not taken down) AND not private. Otherwise it answers exactly as if
// nothing were published — so no page, banner or list built on this module can show a private or non-public
// event's runners. getEventBySlug is React-cached: the page's own gate and this one cost one read per request.

/** True when the public may see this event's results. A failed read is treated as NOT public (fails closed). */
export async function resultsArePublicFor(eventSlug: string): Promise<boolean> {
  const event = await getEventBySlug(eventSlug).catch(() => null)
  return eventResultsArePublic(event)
}

// ─── Landing ──────────────────────────────────────────────────────────────────

/** Races with published results, newest first. */
export async function getRecentResults(limit = 24): Promise<PublicRaceSummary[]> {
  const races = await listRecentResultEvents(limit)
  // One gate read per distinct event (≤ limit), in parallel.
  const slugs = [...new Set(races.map(r => r.eventSlug))]
  const allowed = new Set((await Promise.all(slugs.map(async s => (await resultsArePublicFor(s)) ? s : null))).filter((s): s is string => s !== null))
  return races.filter(r => allowed.has(r.eventSlug))
}

/** Groups live races by event, for the landing page and the event page. */
export interface PublicEventResults {
  eventSlug: string
  eventName: string
  eventDate: string | null
  races:     PublicRaceSummary[]
}

export async function getEventResults(eventSlug: string): Promise<PublicEventResults | null> {
  if (!(await resultsArePublicFor(eventSlug))) return null
  const snapshots = await listLiveRacesForEvent(eventSlug)
  if (snapshots.length === 0) return null

  const races = snapshots
    .map(toPublicRace)
    .sort((a, b) => a.passName.localeCompare(b.passName))

  return {
    eventSlug,
    eventName: races[0].eventName,
    eventDate: races[0].eventDate,
    races,
  }
}

/** Groups a flat race list by event — used by the landing page. */
export function groupRacesByEvent(races: readonly PublicRaceSummary[]): PublicEventResults[] {
  const byEvent = new Map<string, PublicEventResults>()
  for (const race of races) {
    const existing = byEvent.get(race.eventSlug)
    if (existing) existing.races.push(race)
    else byEvent.set(race.eventSlug, {
      eventSlug: race.eventSlug,
      eventName: race.eventName,
      eventDate: race.eventDate,
      races:     [race],
    })
  }
  return [...byEvent.values()]
}

// ─── Race ─────────────────────────────────────────────────────────────────────

export interface PublicLeaderboard {
  race:       PublicRaceSummary
  rows:       PublicResultRow[]
  /** RD-RACEOPS-02C · tie-safe (rank, entry) cursors — see fetchLeaderboardPage. */
  nextCursor: LeaderboardCursor | null
  prevCursor: LeaderboardCursor | null
}

export async function getLeaderboard(
  eventSlug: string, passSlugParam: string,
  cursor?: LeaderboardCursor | null, direction: 'after' | 'before' = 'after',
): Promise<PublicLeaderboard | null> {
  if (!(await resultsArePublicFor(eventSlug))) return null
  const snapshot = await getLiveSnapshot(eventSlug, passSlugParam)
  if (!snapshot) return null

  const page = await fetchLeaderboardPage(
    snapshot.snapshotId, snapshot.version, LEADERBOARD_PAGE_SIZE, cursor, direction,
  )

  return { race: toPublicRace(snapshot), rows: page.rows, nextCursor: page.nextCursor, prevCursor: page.prevCursor }
}

// ─── Search ───────────────────────────────────────────────────────────────────

export interface PublicSearchOutcome {
  race:    PublicRaceSummary
  rows:    PublicResultRow[]
  /** Which strategy answered — so the UI can explain a miss honestly. */
  matched: 'bib' | 'name' | 'none'
}

/**
 * Bib first (a single document GET, O(1)), then a name PREFIX query.
 *
 * A query that looks like a bib is tried as one even if it is also a plausible name
 * fragment, because an exact bib hit is unambiguous and instant.
 */
export async function searchRace(
  eventSlug: string, passSlugParam: string, query: string,
): Promise<PublicSearchOutcome | null> {
  if (!(await resultsArePublicFor(eventSlug))) return null
  const snapshot = await getLiveSnapshot(eventSlug, passSlugParam)
  if (!snapshot) return null

  const race = toPublicRace(snapshot)
  const q = query.trim()
  if (q === '') return { race, rows: [], matched: 'none' }

  if (isPlausibleBib(q)) {
    const hit = await fetchByBib(snapshot.snapshotId, snapshot.version, q)
    if (hit) return { race, rows: [hit], matched: 'bib' }
  }

  const byName = await searchByNamePrefix(
    snapshot.snapshotId, snapshot.version, q, SEARCH_RESULT_LIMIT,
  )
  return { race, rows: byName, matched: byName.length > 0 ? 'name' : 'none' }
}

// ─── Runner ───────────────────────────────────────────────────────────────────

export async function getRunnerResult(
  eventSlug: string, passSlugParam: string, bib: string,
): Promise<PublicRunnerResult | null> {
  if (!isPlausibleBib(bib)) return null
  if (!(await resultsArePublicFor(eventSlug))) return null

  const snapshot = await getLiveSnapshot(eventSlug, passSlugParam)
  if (!snapshot) return null

  const result = await fetchByBib(snapshot.snapshotId, snapshot.version, bib)
  if (!result) return null

  // RD-RACEOPS-RESULTS-04 · one extra document GET, and only on this page. The leaderboard,
  // the name search, the export, the certificate and the badge all read exactly what they
  // read before — checkpoints live in their own document precisely so that stays true.
  const splits = await fetchSplitsByBib(snapshot.snapshotId, snapshot.version, bib)

  return { race: toPublicRace(snapshot), result, splits }
}
