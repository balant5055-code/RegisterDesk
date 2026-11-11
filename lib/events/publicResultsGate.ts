// ─── Which events' race results may the public see? ──────────────────────────
//
// RBC release prep (2026-11-10, owner-approved). Race results are published per event as Official Snapshots
// (raceResultSnapshots, status 'live'). Before this gate, every public results surface served a live snapshot
// whatever its EVENT had become — so a PRIVATE event's runner names were public and listed in the sitemap, and an
// event taken down by moderation, archived or reverted to draft kept public results.
//
// The rule is NOT new. It is the two existing event rules, together:
//   1. isPubliclyViewable (lib/events/publicEventGate) — the lifecycle allow-list (published, registration_closed,
//      completed, cancelled; never draft / pending_review / unpublished / archived / unknown) and not taken down;
//   2. visibility !== 'private' — a private event is invite-only. Its EVENT page stays reachable by link (that is how
//      invitees register), but its RESULTS are hidden entirely (owner decision): results publish third parties'
//      names, times and positions, which an invite-only event never offered to the public.
// A missing event (deleted) has no public results. Every results surface — the sitemap, /results, the event and
// race pages, the runner page and the finisher-badge image — reads THIS function, so they cannot disagree.

import { isPubliclyViewable, type PublicGateSubject } from '@/lib/events/publicEventGate'
import { deriveLifecycleStatus } from '@/lib/events/lifecycleStateMachine'

export interface ResultsGateSubject extends PublicGateSubject {
  visibility?: unknown
}

/** PURE — true when the public may see this event's race results. */
export function eventResultsArePublic(event: ResultsGateSubject | null | undefined): boolean {
  return isPubliclyViewable(event) && event.visibility !== 'private'
}

/**
 * PURE — the same rule for a RAW `events/{slug}` document (a sitemap batch read): the lifecycle is derived exactly as
 * getEventBySlug derives it for every page, so a legacy document without `lifecycleStatus` is judged the same way.
 */
export function rawEventResultsArePublic(raw: Record<string, unknown> | null | undefined): boolean {
  if (!raw) return false
  return eventResultsArePublic({
    lifecycleStatus:  deriveLifecycleStatus(raw),
    moderationStatus: raw.moderationStatus as PublicGateSubject['moderationStatus'],
    visibility:       raw.visibility,
  })
}
